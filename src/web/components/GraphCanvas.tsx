import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { BundleResponse, ViewModel, ViewModelNode } from '../../core/types.js';
import { edgeTitle, statusMeta } from '../format.js';
import type { GraphLayout, Highlight } from '../layout.js';
import { computeHighlight } from '../layout.js';

interface GraphCanvasProps {
  vm: ViewModel;
  layout: GraphLayout;
  selectedNodeId: string | null;
  highlightRoot: string | null;
  busy: boolean;
  focusRequest: { nodeId: string; nonce: number } | null;
  fitNonce: number;
  onNodeClick: (node: ViewModelNode) => void;
  onExpandBucket: (entryIds: string[], count: number) => void;
  onChipAction: (nodeId: string, kind: 'hidden' | 'revealed', hiddenCallerIds: string[], tempCallerIds: string[]) => void;
  onCollapseEntries: () => void;
  onViewMode: (mode: 'focus' | 'all') => void;
  onClearHighlight: () => void;
  onBackgroundClick: () => void;
  onShowIsolated: () => void;
  onToggleConfig: () => void;
}

interface Transform {
  x: number;
  y: number;
  k: number;
}

function clamp(v: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, v));
}

const NODE_STATUS_LABEL: Record<ViewModelNode['state'], string> = {
  modified: '修改',
  added: '新增',
  deleted: '删除',
  context: '上下文',
};

function nodeAriaLabel(n: ViewModelNode): string {
  if (n.changeId) return `${n.display}，${NODE_STATUS_LABEL[n.state]}，点击查看方法级 diff`;
  if (n.temp) return `${n.display}，临时展开的上游调用方，点击高亮到变更的完整路径`;
  if (n.entry) return `${n.display}，入口，点击高亮到变更的完整路径`;
  return `${n.display}，上下文节点，点击查看节点信息与只读源码`;
}

function nodeTitle(n: ViewModelNode): string {
  if (n.changeId) return `${n.ownerKind} · ${n.display}`;
  return nodeAriaLabel(n);
}

function splitPillLabel(label: string, kind: 'base' | 'head' | 'union'): { main: string; sub: string | null } {
  if (kind === 'union') return { main: label, sub: null };
  const idx = label.lastIndexOf(' · ');
  if (idx <= 0) return { main: label, sub: null };
  return { main: label.slice(0, idx), sub: label.slice(idx + 3) };
}

export function GraphCanvas(props: GraphCanvasProps) {
  const { vm, layout, selectedNodeId, highlightRoot } = props;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [transform, setTransformState] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const transformRef = useRef(transform);
  const [animating, setAnimating] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean; pointerId: number } | null>(null);

  const setTransform = useCallback((t: Transform, animate = false): void => {
    const next = { x: t.x, y: t.y, k: clamp(t.k, 0.45, 1.75) };
    transformRef.current = next;
    setTransformState(next);
    setAnimating(animate);
  }, []);

  const fitView = useCallback(
    (animate: boolean): void => {
      const el = viewportRef.current;
      if (!el) return;
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      if (!cw || !ch) return;
      const W = layoutRef.current.width;
      const H = layoutRef.current.height;
      const inset = { l: 24, r: 24, t: 62, b: 62 };
      const aw = Math.max(10, cw - inset.l - inset.r);
      const ah = Math.max(10, ch - inset.t - inset.b);
      const k = clamp(Math.min(aw / W, ah / H), 0.45, 1.04);
      const x = inset.l + (aw - W * k) / 2;
      const y = inset.t + (ah - H * k) / 2;
      setTransform({ x, y, k }, animate);
    },
    [setTransform],
  );

  const zoomAt = useCallback(
    (clientX: number, clientY: number, factor: number): void => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const { x, y, k } = transformRef.current;
      const nk = clamp(k * factor, 0.45, 1.75);
      const nx = mx - (mx - x) * (nk / k);
      const ny = my - (my - y) * (nk / k);
      setTransform({ x: nx, y: ny, k: nk }, false);
    },
    [setTransform],
  );

  const zoomBy = useCallback(
    (factor: number): void => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
    },
    [zoomAt],
  );

  /* 初始适应 + 重置时重新适应 */
  useEffect(() => {
    fitView(false);
  }, [fitView]);

  const prevFit = useRef(props.fitNonce);
  useEffect(() => {
    if (prevFit.current !== props.fitNonce) {
      prevFit.current = props.fitNonce;
      fitView(true);
    }
  }, [props.fitNonce, fitView]);

  /* 打开抽屉 / 定位节点时平移到左侧可视区 */
  const lastFocus = useRef(0);
  useEffect(() => {
    const req = props.focusRequest;
    if (!req || req.nonce === lastFocus.current) return;
    lastFocus.current = req.nonce;
    const n = layoutRef.current.nodes.get(req.nodeId);
    const el = viewportRef.current;
    if (!n || !el) return;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const drawerW = Math.min(486, cw - 24) + 24;
    const usableW = Math.max(250, cw - drawerW - 8);
    const k = clamp(Math.max(transformRef.current.k, 0.82), 0.78, 1.0);
    const x = usableW / 2 + 4 - (n.x + n.w / 2) * k;
    const y = ch / 2 - 4 - (n.y + n.h / 2) * k;
    setTransform({ x, y, k }, true);
  }, [props.focusRequest, setTransform]);

  /* 滚轮缩放（以指针为中心） */
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0012));
    };
    const onSelectStart = (e: Event): void => {
      const t = e.target as Element | null;
      if (t && typeof t.closest === 'function' && t.closest('input,textarea,[contenteditable]')) return;
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('selectstart', onSelectStart);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('selectstart', onSelectStart);
    };
  }, [zoomAt]);

  /* 窗口尺寸变化 → 重新适应 */
  useEffect(() => {
    let timer: number | undefined;
    const onResize = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => fitView(false), 140);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', onResize);
    };
  }, [fitView]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    const t = e.target as Element;
    if (t.closest('.node,button,.boundary-chip,.collapse-chip,.cycle-pill,.elabel')) return;
    // 阻止浏览器把空白处按下当作文本选择的起点（否则拖动会变成选字）
    e.preventDefault();
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
    dragRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      ox: transformRef.current.x,
      oy: transformRef.current.y,
      moved: false,
      pointerId: e.pointerId,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setDragging(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
    if (d.moved) {
      setTransform({ x: d.ox + dx, y: d.oy + dy, k: transformRef.current.k }, false);
    }
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(d.pointerId);
    } catch {
      /* ignore */
    }
    if (!d.moved) {
      const t = e.target as Element;
      if (t && !t.closest('.node,button,.boundary-chip,.collapse-chip,.cycle-pill')) {
        props.onBackgroundClick();
      }
    }
  };

  const hl: Highlight | null = computeHighlight(vm, highlightRoot);
  const hlRootNode = highlightRoot ? vm.nodes.find((n) => n.id === highlightRoot) : undefined;
  const hlReachedChanges = hl
    ? vm.nodes.filter((n) => hl.nodes.has(n.id) && !!n.changeId).length
    : 0;

  const viewFocusActive = !vm.effective.expandAllEntries && vm.effective.expandedEntryIds.length === 0;
  const viewAllActive = vm.effective.expandAllEntries;

  const focusModeLabel = `聚焦 ${vm.effective.upstreamDepth} 跳`;

  return (
    <main className="graph-wrap" id="graph-wrap">
      <div
        className={`viewport${dragging ? ' dragging' : ''}`}
        id="viewport"
        ref={viewportRef}
        aria-label="调用图画布"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={() => {
          dragRef.current = null;
          setDragging(false);
        }}
        style={{
          backgroundSize: `${24 * transform.k}px ${24 * transform.k}px`,
          backgroundPosition: `${transform.x}px ${transform.y}px`,
        }}
      >
        <div
          className="world"
          id="world"
          style={{
            width: layout.width,
            height: layout.height,
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.k})`,
            transition: animating ? 'transform .34s cubic-bezier(.2,.75,.2,1)' : 'none',
          }}
        >
          <svg
            id="edge-layer"
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            style={{ width: layout.width, height: layout.height }}
            aria-hidden="true"
          >
            <defs>
              <marker id="arr-existing" viewBox="0 0 8 8" refX="7.4" refY="4" markerWidth="6.4" markerHeight="6.4" orient="auto">
                <path d="M0.6 0.9 L7.4 4 L0.6 7.1 z" fill="#8C94A3" />
              </marker>
              <marker id="arr-added" viewBox="0 0 8 8" refX="7.4" refY="4" markerWidth="6.4" markerHeight="6.4" orient="auto">
                <path d="M0.6 0.9 L7.4 4 L0.6 7.1 z" fill="#1C7C54" />
              </marker>
              <marker id="arr-removed" viewBox="0 0 8 8" refX="7.4" refY="4" markerWidth="6.4" markerHeight="6.4" orient="auto">
                <path d="M0.6 0.9 L7.4 4 L0.6 7.1 z" fill="#B23A2F" />
              </marker>
              <marker id="arr-accent" viewBox="0 0 8 8" refX="7.4" refY="4" markerWidth="6.2" markerHeight="6.2" orient="auto">
                <path d="M0.6 0.9 L7.4 4 L0.6 7.1 z" fill="#2557D6" />
              </marker>
            </defs>
            {layout.buckets.map((pb) => {
              const d = layout.bucketRoutes.get(pb.bucket.targetNodeId);
              if (!d) return null;
              return (
                <path
                  key={`bucket:${pb.bucket.targetNodeId}`}
                  className="edge st-existing"
                  d={d}
                  data-edge={`bucket:${pb.bucket.targetNodeId}`}
                />
              );
            })}
            {vm.edges.map((e) => {
              const d = layout.edgeRoutes.get(e.id);
              if (!d) return null;
              let cls = `edge st-${e.state}`;
              if (e.confidence === 'INFERRED') cls += ' conf-inferred';
              if (e.confidence === 'AMBIGUOUS') cls += ' conf-ambiguous';
              if (e.temp) cls += ' is-temp-edge';
              if (hl) cls += hl.edges.has(e.id) ? ' is-hl' : ' dim';
              return (
                <path key={e.id} className={cls} d={d} data-edge={e.id}>
                  <title>{edgeTitle(e)}</title>
                </path>
              );
            })}
          </svg>

          <div id="label-layer">
            {layout.edgeLabels.map((l) => {
              let cls = `elabel ${l.cls}`;
              if (hl) cls += hl.edges.has(l.edgeId) ? ' hl' : ' dim';
              return (
                <span
                  key={l.edgeId}
                  className={cls}
                  style={{ left: l.x, top: l.y }}
                  data-label-edge={l.edgeId}
                >
                  {l.text}
                </span>
              );
            })}
          </div>

          <div id="node-layer">
            {layout.buckets.map((pb) => (
              <button
                key={`bucket:${pb.bucket.targetNodeId}`}
                type="button"
                className="node fold-node"
                data-fold={pb.bucket.targetNodeId}
                aria-label="折叠的上游入口，点击展开"
                title={`展开 ${pb.bucket.count} 个被折叠的上游入口（仅本次会话）`}
                style={{ left: pb.x, top: pb.y, width: pb.w, height: pb.h }}
                onClick={() => props.onExpandBucket(pb.bucket.entryIds, pb.bucket.count)}
              >
                <span className="fold-icon">⋯</span>
                <span className="fold-text">
                  <span className="fold-title">{pb.bucket.count} 个上游入口</span>
                  <span className="fold-sub">已折叠 · 点击展开</span>
                </span>
                <span className="fold-arrow">›</span>
              </button>
            ))}
            {vm.nodes.map((n) => {
              const p = layout.nodes.get(n.id);
              if (!p) return null;
              let cls = `node state-${n.state}`;
              if (n.temp) cls += ' is-temp';
              if (hl) {
                if (!hl.nodes.has(n.id)) cls += ' dim';
                if (highlightRoot === n.id) cls += ' is-hl-root';
              } else if (selectedNodeId === n.id) {
                cls += ' is-selected';
              }
              let badge: ReactNode = null;
              if (n.changeId && n.state !== 'context') {
                const st = statusMeta(n.state as 'modified' | 'added' | 'deleted');
                badge = (
                  <span className={`nbadge ${st.cls}`}>
                    {st.glyph} {st.label}
                  </span>
                );
              } else if (n.temp) {
                badge = <span className="ntag temp">临时展开</span>;
              } else if (n.entry) {
                badge = <span className="ntag">入口</span>;
              } else if (n.isMerge) {
                badge = <span className="ntag">汇合点</span>;
              } else if (n.cycle) {
                badge = <span className="ntag cycle">调用环</span>;
              }
              return (
                <button
                  key={n.id}
                  type="button"
                  className={cls}
                  style={{ left: p.x, top: p.y, width: p.w, height: p.h }}
                  data-node={n.id}
                  data-state={n.state}
                  aria-label={nodeAriaLabel(n)}
                  title={nodeTitle(n)}
                  onClick={() => props.onNodeClick(n)}
                >
                  <span className="n-top">
                    <span className="n-owner">{n.owner}</span>
                    {badge}
                  </span>
                  <span className="n-name">{n.name}</span>
                  <span className="n-bot">
                    <span className="n-file">
                      {n.fileShort}:{n.line}
                    </span>
                    {n.stats && (
                      <span className="n-stat">
                        {n.stats.add > 0 && <i className="plus">+{n.stats.add}</i>}
                        {n.stats.del > 0 && <i className="minus">−{n.stats.del}</i>}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          <div id="overlay-layer">
            {layout.pills.map((pill, i) => {
              const dim = hl ? !pill.nodeIds.some((id) => hl.nodes.has(id)) : false;
              const { main, sub } = splitPillLabel(pill.label, pill.kind);
              return (
                <div
                  key={`pill:${i}`}
                  className={`cycle-pill${dim ? ' dim' : ''}`}
                  data-cycle-pill={pill.kind}
                  style={{ left: pill.x, top: pill.y }}
                >
                  {main}
                  {sub && <span className="cp-sub">{sub}</span>}
                </div>
              );
            })}

            {layout.chips.map((chip) => {
              const dim = hl ? !hl.nodes.has(chip.nodeId) : false;
              const revealed = chip.kind === 'revealed';
              const title = revealed
                ? '收起临时展开的调用方'
                : chip.allHidden
                  ? '该变更方法的所有上游调用方均被排除规则隐藏；点击临时展开一层'
                  : `点击临时展开 ${chip.hiddenCallerIds.length} 个被排除的上游调用方，不写入配置`;
              return (
                <button
                  key={chip.key}
                  type="button"
                  className={`boundary-chip${revealed ? ' revealed' : ''}${dim ? ' dim' : ''}`}
                  data-chip={chip.nodeId}
                  data-chip-kind={chip.kind}
                  style={{ left: chip.x, top: chip.y, width: chip.w }}
                  title={title}
                  onClick={() =>
                    props.onChipAction(chip.nodeId, chip.kind, chip.hiddenCallerIds, chip.tempCallerIds)
                  }
                >
                  {revealed ? (
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3.2 8.4l3 3 6.6-7" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="5.7" />
                      <path d="M3.9 3.9l8.2 8.2" />
                    </svg>
                  )}
                  <span>{chip.text}</span>
                </button>
              );
            })}

            {layout.collapseChip && (
              <button
                type="button"
                className="collapse-chip"
                data-action="collapse-entries"
                style={{ left: layout.collapseChip.x, top: layout.collapseChip.y }}
                title="把已展开的入口重新折叠为计数节点"
                onClick={props.onCollapseEntries}
              >
                {layout.collapseChip.label}
                <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 7.4L6 3.9L9.5 7.4" />
                </svg>
              </button>
            )}
          </div>
        </div>

        {vm.nodes.length === 0 && (
          <div className="graph-empty">
            <h3>当前视图没有可绘制的节点</h3>
            <p>
              所有上游调用方与变更对象可能都被排除规则隐藏，或变更都不在方法图中。可以调整排除规则，或到「孤立」页查看未进入链路的变更。
            </p>
            <div className="ge-actions">
              <button type="button" className="ghost-btn" data-action="open-config" onClick={props.onToggleConfig}>
                调整排除规则
              </button>
              {vm.changeLists.isolated.length > 0 && (
                <button type="button" className="ghost-btn" data-action="show-isolated" onClick={props.onShowIsolated}>
                  查看孤立变更（{vm.changeLists.isolated.length}）
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="graph-toolbar" role="toolbar" aria-label="画布工具">
        <button type="button" className="tb-btn" data-action="zoom-out" title="缩小" aria-label="缩小" onClick={() => zoomBy(1 / 1.16)}>
          −
        </button>
        <span className="tb-zoom" id="zoom-label">
          {Math.round(transform.k * 100)}%
        </span>
        <button type="button" className="tb-btn" data-action="zoom-in" title="放大" aria-label="放大" onClick={() => zoomBy(1.16)}>
          +
        </button>
        <span className="tb-sep" />
        <button type="button" className="tb-btn" data-action="fit" title="适应画布" aria-label="适应画布" onClick={() => fitView(true)}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
          </svg>
        </button>
        <span className="tb-sep" />
        <div className="seg" role="group" aria-label="上游展开范围">
          <button
            type="button"
            data-view="focus"
            id="view-focus"
            className={viewFocusActive ? 'active' : ''}
            title={`仅展开变更上游 ${vm.effective.upstreamDepth} 跳以内的入口；更远的入口折叠为计数节点`}
            onClick={() => props.onViewMode('focus')}
          >
            {focusModeLabel}
          </button>
          <button
            type="button"
            data-view="all"
            id="view-all"
            className={viewAllActive ? 'active' : ''}
            title="展开全部上游入口"
            onClick={() => props.onViewMode('all')}
          >
            全部入口
          </button>
        </div>
      </div>

      <div className="legend" aria-label="图例">
        <div className="lg-group">
          <span className="lg-item">
            <i className="lg-glyph mod">~</i>修改
          </span>
          <span className="lg-item">
            <i className="lg-glyph add">+</i>新增
          </span>
          <span className="lg-item">
            <i className="lg-glyph del">−</i>删除
          </span>
          <span className="lg-item">
            <i className="lg-glyph ctx">·</i>上下文
          </span>
        </div>
        <span className="lg-sep" />
        <div className="lg-group">
          <span className="lg-item">
            <i className="lg-line" />
            原有
          </span>
          <span className="lg-item">
            <i className="lg-line add" />
            新增
          </span>
          <span className="lg-item">
            <i className="lg-line del" />
            删除
          </span>
          <span className="lg-item">
            <i className="lg-line inf" />
            推断 / 低置信
          </span>
          <span className="lg-item">
            <i className="lg-cycle">↻</i>调用环
          </span>
        </div>
      </div>

      <div
        className={`highlight-bar${hl && hlRootNode ? ' show' : ''}`}
        id="highlight-bar"
        role="status"
        aria-live="polite"
      >
        {hl && hlRootNode && (
          <>
            <span className="hl-icon" aria-hidden="true">
              ↳
            </span>
            <span className="hl-text">
              入口 <b>{hlRootNode.display}</b> 的完整链路
            </span>
            <span className="hl-stat">
              {hlReachedChanges} 个变更 · {hl.edges.size} 条边
            </span>
            <button
              type="button"
              className="hl-clear"
              data-action="clear-highlight"
              title="清除高亮 (Esc)"
              onClick={props.onClearHighlight}
            >
              清除
            </button>
          </>
        )}
      </div>

      {vm.budget.overBudget && vm.budget.message && (
        <div className="budget-banner" role="status">
          {vm.budget.message}
        </div>
      )}
    </main>
  );
}

import { useEffect, useState } from 'react';
import type { ChangeObject, MethodSource, ViewModelNode, ViewRelation } from '../../core/types.js';
import { errText, statusMeta } from '../format.js';
import { getSource } from '../api.js';
import { hl } from '../syntax.js';
import { Relations } from './Relations.js';

interface ContextDrawerProps {
  node: ViewModelNode;
  reachableChanges: ChangeObject[];
  navIndex: number;
  navTotal: number;
  onOpenChange: (id: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onGotoRelation: (rel: ViewRelation) => void;
  onClose: () => void;
}

interface SourceError {
  message: string;
  hint?: string;
}

export function ContextDrawer({
  node,
  reachableChanges,
  navIndex,
  navTotal,
  onOpenChange,
  onPrev,
  onNext,
  onGotoRelation,
  onClose,
}: ContextDrawerProps) {
  const [source, setSource] = useState<MethodSource | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SourceError | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSource(null);
    getSource(node.id)
      .then((s) => {
        if (cancelled) return;
        setSource(s);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const body = (e as { body?: { hint?: string } }).body;
        setError({ message: errText(e), hint: body?.hint });
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [node.id]);

  let note: string;
  if (node.entry) {
    note = '入口是并集图中没有上游调用方的节点。点击入口会高亮它到所有可达变更方法的完整路径；下面的源码与可达变更对象可帮助你确认入口的调用逻辑和改动。';
  } else if (node.isMerge) {
    note = '共享汇合点：多个上游入口在这里合并为同一条链路，图中只绘制一次，入边来自各个入口。它本身没有代码变更，但仍可读下面的完整源码，确认它如何调用下游计算。';
  } else if (node.cycle) {
    note =
      '该节点位于调用环中（画布上用 ↻ 标注）。它本身没有变更；下面的只读源码可用来理清回调用位置与调用逻辑。';
  } else {
    note = '该节点本身没有代码变更，仅作为连接上游入口与变更方法的上下文保留；下面的只读源码可用来理清调用逻辑。';
  }

  const kicker = node.temp
    ? `${node.owner} · 临时展开的上游调用方`
    : node.entry
      ? `${node.owner} · 入口 · 无代码变更`
      : `${node.owner} · 无代码变更`;

  const upstreamCount = node.relations.upstream.filter((r) => !r.excluded).length;
  const hasPrev = navIndex > 0;
  const hasNext = navIndex >= 0 && navIndex < navTotal - 1;

  return (
    <>
      <div className="dr-head">
        <div className="dr-topline">
          <span className="pill ctx">
            <b>·</b>上下文节点
          </span>
          <span className="dr-file mono" title={node.path}>
            {node.fileShort}:{node.line}
          </span>
          <button type="button" className="icon-close" data-action="close-drawer" aria-label="关闭弹层" title="关闭 (Esc)" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="dr-title">
          <div className="dr-kicker">{kicker}</div>
          <h2 className="dr-name">{node.name}</h2>
        </div>
        {node.signature ? <div className="dr-sig mono">{node.signature}</div> : null}
        <div className="dr-chips">
          <span className="chip">无代码变更</span>
          {node.entry ? (
            <span className="chip">入口 · {upstreamCount} 个上游调用方</span>
          ) : null}
          {node.isMerge ? <span className="chip">共享汇合点 · 只绘制一次</span> : null}
          {node.cycle ? <span className="chip cyc">↻ 调用环成员</span> : null}
          {node.temp ? <span className="chip accent">临时展开 · 仅本次会话</span> : null}
        </div>
      </div>

      <div className="dr-scroll">
        <div className="dr-callout">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
            <circle cx="8" cy="8" r="5.8" />
            <path d="M8 7.2v3.3M8 5.1v.3" />
          </svg>
          <span>{note}</span>
        </div>

        {node.entry && reachableChanges.length > 0 && (
          <section className="rel-block entry-reachable" aria-label="入口可达的变更对象">
            <div className="rel-head">
              <strong>入口可达的变更对象</strong>
              <span>{reachableChanges.length} 项 · 点击查看 diff</span>
            </div>
            <div className="rel-list">
              {reachableChanges.map((c) => {
                const st = statusMeta(c.status);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className="rel-row"
                    data-entry-change={c.id}
                    title={`查看 ${c.display} 的 diff`}
                    onClick={() => onOpenChange(c.id)}
                  >
                    <span className={`mini-pill ${st.cls === 'add' ? 'add' : st.cls === 'del' ? 'del' : 'muted'}`}>{st.glyph}</span>
                    <span className="r-name">{c.kind === 'method' ? c.name : c.display}</span>
                    <span className="rel-badges">
                      <span className="mini-pill muted">
                        {c.simpleFile}:{c.lineRange[0]}
                        {c.lineRange[1] !== c.lineRange[0] ? `–${c.lineRange[1]}` : ''}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {loading && <div className="src-loading">正在读取节点源码…</div>}
        {!loading && error && (
          <div className="src-error" role="alert">
            <strong>无法读取节点源码：</strong>
            {error.message}
            {error.hint ? (
              <>
                <br />
                <span>{error.hint}</span>
              </>
            ) : null}
            <br />
            <code>{node.path}</code>
          </div>
        )}
        {!loading && source && (
          <section className="code-block" aria-label="节点源码，未变更">
            <div className="rel-head">
              <strong>节点源码</strong>
              <span>{source.identicalInBase ? '未变更 · base 与 head 相同 · 只读' : 'head 版本 · 只读'}</span>
            </div>
            <div className="code-wrap">
              <div className="code-head">
                <span className="cpath" title={source.path}>
                  {source.path}:{source.startLine}–{source.endLine}
                </span>
                <span className="ctag">
                  <b />
                  无 diff
                </span>
              </div>
              <div className="code-body" role="group" aria-label={`${node.display} 的完整源码，未变更`}>
                {source.text.split('\n').map((line, i) => (
                  <div className="code-row" key={i}>
                    <span className="ln">{source.startLine + i}</span>
                    <code>{hl(line, `s${i}_`)}</code>
                  </div>
                ))}
              </div>
            </div>
            <div className="more-code-note">已显示该节点的完整方法代码（{source.startLine}–{source.endLine} 行）。</div>
          </section>
        )}

        <Relations node={node} onGoto={onGotoRelation} />
      </div>

      <div className="dr-foot">
        <button type="button" className="ghost-btn" data-action="prev" disabled={!hasPrev} title="上一节点" onClick={onPrev}>
          ← 上一节点
        </button>
        <span className="dr-pos">
          <b>{navIndex + 1}</b> / {navTotal}
          <span className="esc-hint">Esc</span>
        </span>
        <button type="button" className="ghost-btn" data-action="next" disabled={!hasNext} title="下一节点" onClick={onNext}>
          下一节点 →
        </button>
      </div>
    </>
  );
}

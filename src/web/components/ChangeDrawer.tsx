import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  BundleResponse,
  ChangeObject,
  DiffLine,
  EffectiveConfig,
  UnifiedLine,
  ViewModel,
  ViewModelNode,
  ViewRelation,
} from '../../core/types.js';
import { shortSha, statusMeta } from '../format.js';
import { matchedPatterns } from '../glob.js';
import { hl } from '../syntax.js';
import { Relations } from './Relations.js';

export type DiffTab = 'unified' | 'before' | 'after';

interface ChangeDrawerProps {
  change: ChangeObject;
  bundle: BundleResponse;
  vm: ViewModel;
  config: EffectiveConfig;
  diffTab: DiffTab;
  navIndex: number;
  navTotal: number;
  onDiffTab: (t: DiffTab) => void;
  onPrev: () => void;
  onNext: () => void;
  onExclude: (ids: string[]) => void;
  onClose: () => void;
  onGotoRelation: (rel: ViewRelation) => void;
}

const DIFF_CAPTIONS: Record<DiffTab, string> = {
  unified: '整行底色 = 行级变化；深色片段 = 行内变化；未变更上下文默认折叠',
  before: '改动前代码 · 深色片段 = 被替换或删除的片段',
  after: '改动后代码 · 深色片段 = 新增或替换后的片段',
};

/** 默认在变更点上下保留的未变更行数；其余未变更行折叠为「查看更多内容」。 */
const CONTEXT_LINES = 3;

function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 7.2v3.3M8 5.1v.3" />
    </svg>
  );
}

function lineLabel(c: { lineRange: [number, number] }): string {
  const [a, b] = c.lineRange;
  return `${a}–${b}`;
}

function Spans({ spans, code, prefix }: { spans: ChangeObject['diff']['unified'][number]['spans']; code: string; prefix: string }): ReactNode {
  if (!spans || !spans.some((s) => s.kind !== 'eq')) return <>{hl(code, prefix)}</>;
  return (
    <>
      {spans.map((s, i) =>
        s.kind === 'eq' ? (
          <span key={`${prefix}e${i}`}>{hl(s.text, `${prefix}${i}_`)}</span>
        ) : s.kind === 'del' ? (
          <del key={`${prefix}d${i}`} className="inl inl-del" title="此行内被删除或替换的片段">
            {s.text}
          </del>
        ) : (
          <ins key={`${prefix}i${i}`} className="inl inl-add" title="此行内新增或替换后的片段">
            {s.text}
          </ins>
        ),
      )}
    </>
  );
}

function DiffRow(props: {
  kind: 'add' | 'del' | 'ctx';
  oldN?: number;
  newN?: number;
  sign: string;
  code: string;
  spans: DiffLine['spans'] | UnifiedLine['spans'];
  rowKey: string;
}) {
  const cls = props.kind === 'add' ? 'add' : props.kind === 'del' ? 'del' : 'plain';
  return (
    <div className={`diff-row ${cls}`}>
      <span className="ln">{props.oldN ?? ''}</span>
      <span className="ln">{props.newN ?? ''}</span>
      <span className="sg">{props.sign}</span>
      <code>
        <Spans spans={props.spans} code={props.code} prefix={props.rowKey} />
      </code>
    </div>
  );
}

interface RenderRow {
  key: string;
  kind: 'hunk' | 'add' | 'del' | 'ctx';
  oldN?: number;
  newN?: number;
  sign: string;
  code: string;
  spans: DiffLine['spans'] | UnifiedLine['spans'];
  isContext: boolean;
  isChanged: boolean;
}

interface HiddenBlock {
  key: string;
  hidden: true;
  start: number;
  end: number;
  count: number;
  direction: 'above' | 'below' | 'middle';
}

type DiffItem = { hidden?: false; row: RenderRow } | HiddenBlock;

function buildItems(rows: RenderRow[], tabKey: string, expanded: Set<string>): { items: DiffItem[]; hiddenCount: number } {
  const items: DiffItem[] = [];
  let hiddenCount = 0;

  const pushHidden = (start: number, end: number, direction: HiddenBlock['direction']): void => {
    const key = `${tabKey}:${start}:${end}`;
    const count = end - start + 1;
    if (expanded.has(key)) {
      for (let i = start; i <= end; i++) items.push({ row: rows[i] });
      return;
    }
    hiddenCount++;
    items.push({ key, hidden: true, start, end, count, direction });
  };

  const hasChangedBefore = (idx: number): boolean => {
    for (let i = 0; i < idx; i++) if (rows[i].isChanged) return true;
    return false;
  };
  const hasChangedAfter = (idx: number): boolean => {
    for (let i = idx; i < rows.length; i++) if (rows[i].isChanged) return true;
    return false;
  };

  let i = 0;
  while (i < rows.length) {
    if (!rows[i].isContext) {
      items.push({ row: rows[i] });
      i++;
      continue;
    }
    let end = i;
    while (end + 1 < rows.length && rows[end + 1].isContext) end++;
    const runStart = i;
    const length = end - runStart + 1;
    const before = hasChangedBefore(runStart);
    const after = hasChangedAfter(end + 1);
    if (!before && !after) {
      for (let k = runStart; k <= end; k++) items.push({ row: rows[k] });
    } else if (!before && after) {
      // 前导上下文：保留紧邻变更点的 CONTEXT_LINES 行，其余在顶部折叠
      const keepFrom = Math.max(runStart, end - CONTEXT_LINES + 1);
      if (keepFrom > runStart) pushHidden(runStart, keepFrom - 1, 'above');
      for (let k = keepFrom; k <= end; k++) items.push({ row: rows[k] });
    } else if (before && !after) {
      // 尾部上下文：保留紧邻变更点的 CONTEXT_LINES 行，其余在底部折叠
      const keepTo = Math.min(end, runStart + CONTEXT_LINES - 1);
      for (let k = runStart; k <= keepTo; k++) items.push({ row: rows[k] });
      if (keepTo < end) pushHidden(keepTo + 1, end, 'below');
    } else {
      // 两个变更点之间：上下各保留 CONTEXT_LINES 行，中间折叠
      if (length <= CONTEXT_LINES * 2) {
        for (let k = runStart; k <= end; k++) items.push({ row: rows[k] });
      } else {
        const topEnd = runStart + CONTEXT_LINES - 1;
        const bottomStart = end - CONTEXT_LINES + 1;
        for (let k = runStart; k <= topEnd; k++) items.push({ row: rows[k] });
        pushHidden(topEnd + 1, bottomStart - 1, 'middle');
        for (let k = bottomStart; k <= end; k++) items.push({ row: rows[k] });
      }
    }
    i = end + 1;
  }
  return { items, hiddenCount };
}

function rowsFromUnified(change: ChangeObject): RenderRow[] {
  return change.diff.unified.map((l, i) => {
    if (l.t === 'hunk') {
      return {
        key: `u${i}`,
        kind: 'hunk',
        sign: '',
        code: l.code,
        spans: null,
        isContext: false,
        isChanged: false,
      };
    }
    if (l.t === 'add') {
      return {
        key: `u${i}`,
        kind: 'add',
        newN: l.newN,
        sign: '+',
        code: l.code,
        spans: l.spans,
        isContext: false,
        isChanged: true,
      };
    }
    if (l.t === 'del') {
      return {
        key: `u${i}`,
        kind: 'del',
        oldN: l.oldN,
        sign: '−',
        code: l.code,
        spans: l.spans,
        isContext: false,
        isChanged: true,
      };
    }
    return {
      key: `u${i}`,
      kind: 'ctx',
      oldN: l.oldN,
      newN: l.newN,
      sign: '',
      code: l.code,
      spans: null,
      isContext: true,
      isChanged: false,
    };
  });
}

function rowsFromSide(lines: DiffLine[], side: 'before' | 'after'): RenderRow[] {
  const changedKind = side === 'before' ? 'del' : 'add';
  return lines.map((l, i) => {
    const changed = l.k === changedKind;
    return {
      key: `${side === 'before' ? 'b' : 'a'}${i}`,
      kind: changed ? changedKind : 'ctx',
      oldN: side === 'before' ? l.n : undefined,
      newN: side === 'after' ? l.n : undefined,
      sign: changed ? (side === 'before' ? '−' : '+') : '',
      code: l.code,
      spans: changed ? l.spans : null,
      isContext: !changed,
      isChanged: changed,
    };
  });
}

function renderRow(row: RenderRow): ReactNode {
  if (row.kind === 'hunk') {
    return (
      <div key={row.key} className="diff-row hunk">
        {row.code}
      </div>
    );
  }
  return (
    <DiffRow
      key={row.key}
      rowKey={row.key}
      kind={row.kind}
      oldN={row.oldN}
      newN={row.newN}
      sign={row.sign}
      code={row.code}
      spans={row.spans}
    />
  );
}

function DiffView({
  change,
  tab,
  metaRight,
}: {
  change: ChangeObject;
  tab: DiffTab;
  metaRight: Record<DiffTab, string>;
}) {
  const c = change;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  useEffect(() => {
    setExpanded(new Set());
  }, [c.id, tab]);

  const rows = tab === 'unified' ? rowsFromUnified(c) : rowsFromSide(tab === 'before' ? c.diff.before : c.diff.after, tab);
  const { items, hiddenCount } = buildItems(rows, `${c.id}:${tab}`, expanded);

  let meta: ReactNode;
  let emptyText: ReactNode;
  if (tab === 'unified') {
    meta = (
      <div className="diff-meta">
        <span className="dpath">{c.path}</span>
        <span>{metaRight.unified}</span>
      </div>
    );
    emptyText = '没有可显示的差异片段。';
  } else if (tab === 'before') {
    meta = (
      <div className="diff-meta">
        <span className="dpath">{c.path}</span>
        <span>{metaRight.before}</span>
      </div>
    );
    emptyText = c.status === 'added' ? '该方法在改动前不存在，没有 Before 内容。' : '没有可显示的 Before 内容。';
  } else {
    meta = (
      <div className="diff-meta">
        <span className="dpath">{c.path}</span>
        <span>{metaRight.after}</span>
      </div>
    );
    emptyText = c.status === 'deleted' ? '该方法在改动后已删除，没有 After 内容。' : '没有可显示的 After 内容。';
  }

  const expand = (key: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  return (
    <div className="diff-shell" data-collapsed={hiddenCount > 0 ? '1' : undefined} data-difftab={tab}>
      {meta}
      {rows.length ? (
        <div className="diff-view" role="table" aria-label={tab === 'unified' ? 'Unified diff' : tab === 'before' ? 'Before 视图' : 'After 视图'}>
          {items.map((it) => {
            if ('row' in it) return renderRow(it.row);
            const where = it.direction === 'above' ? '上方' : it.direction === 'below' ? '下方' : '中间';
            return (
              <button
                key={it.key}
                type="button"
                className="diff-more-row"
                data-action="expand-context"
                data-count={it.count}
                title={`展开${where}剩余 ${it.count} 行未变更内容`}
                aria-label={`查看更多内容（${where} ${it.count} 行）`}
                onClick={() => expand(it.key)}
              >
                <span className="dm-eq">====</span>
                <span className="dm-text">查看更多内容</span>
                <span className="dm-count">
                  {where} {it.count} 行
                </span>
                <span className="dm-eq">====</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="diff-empty">{emptyText}</div>
      )}
    </div>
  );
}

export function ChangeDrawer(props: ChangeDrawerProps) {
  const { change: c, bundle, vm, config, diffTab, navIndex, navTotal } = props;
  const st = statusMeta(c.status);
  const meta = bundle.meta;
  const revealed = vm.changeLists.revealedExcluded.includes(c.id);
  const isolated = vm.changeLists.isolated.includes(c.id);
  const vmNode: ViewModelNode | undefined = c.nodeId ? vm.nodes.find((n) => n.id === c.nodeId) : undefined;

  const metaRight: Record<DiffTab, string> = {
    unified: `base ${shortSha(meta.base)} → head ${shortSha(meta.head)}`,
    before: `base @ ${shortSha(meta.base)}`,
    after: `head @ ${shortSha(meta.head)}`,
  };

  const upstream = vmNode?.relations.upstream ?? [];
  const visibleCallers = upstream.filter((r) => !r.excluded).length;
  const hiddenCallers = upstream.filter((r) => r.excluded).length;

  const idx = navIndex;
  const hasPrev = idx > 0;
  const hasNext = idx >= 0 && idx < navTotal - 1;

  const isoLabel = c.kind === 'nonmethod' ? '非方法变更' : '孤立方法变更';
  let relationsBlock: ReactNode;
  if (vmNode) {
    relationsBlock = <Relations node={vmNode} onGoto={props.onGotoRelation} />;
  } else if (revealed) {
    const pats = matchedPatterns(config.exclude.asChanged.patterns, c.path);
    const patCodes = pats.length ? pats.join('、') : '当前规则';
    relationsBlock = (
      <>
        <div className="dr-callout warn">
          <InfoIcon />
          <span>
            该文件被 <code>asChanged</code> 规则 {patCodes} 隐藏。你正在临时查看它；它不参与方法链路，也不会改变默认统计，除非关闭或调整该规则。
          </span>
        </div>
        <section className="rel-block">
          <div className="rel-head">
            <strong>调用关系</strong>
            <span>非方法变更不产生节点</span>
          </div>
          <div className="rel-empty">被排除的变更对象不在方法图内；它没有方法级调用边，也不会出现在上游入口链路中。</div>
        </section>
      </>
    );
  } else if (c.kind === 'method') {
    relationsBlock = (
      <>
        <div className="dr-callout">
          <InfoIcon />
          <span>该方法没有图内调用方，也没有指向其他变更方法的调用路径，因此作为{isoLabel}列出。</span>
        </div>
        <section className="rel-block">
          <div className="rel-head">
            <strong>方法图关系</strong>
            <span>孤立变更区</span>
          </div>
          <div className="rel-empty">
            不在方法图内：没有可高亮的入口链路。它按文件归入「孤立」页，与图内变更享有同样的 diff 审阅能力。
          </div>
        </section>
      </>
    );
  } else {
    const unparsed = c.ownerKind.includes('未解析文件');
    const aggregated = !!c.memberIds && c.memberIds.length > 1;
    relationsBlock = (
      <>
        <div className="dr-callout">
          <InfoIcon />
          <span>
            {aggregated
              ? `该文件包含 ${c.memberIds!.length} 项孤立变更，已合并为一个文件级条目展示；diff 只包含这些孤立变更自身的内容，不包含链路图中的方法 diff。`
              : unparsed
                ? '这是非 Java 文件变更，不做语法解析，按文件保留完整 diff 与代码上下文。'
                : '这是非方法变更（静态常量、配置或类型定义），没有方法节点，因此不进入上游链路；完整 diff 仍在这里保留。'}
          </span>
        </div>
        <section className="rel-block">
          <div className="rel-head">
            <strong>方法图关系</strong>
            <span>孤立变更区</span>
          </div>
          <div className="rel-empty">
            不在方法图内：没有可高亮的入口链路。它按文件归入「孤立」页，与图内变更享有同样的 diff 审阅能力。
          </div>
        </section>
      </>
    );
  }

  const tabs: [DiffTab, string, string][] = [
    ['unified', 'Unified', '合并 diff'],
    ['before', 'Before', '改动前代码'],
    ['after', 'After', '改动后代码'],
  ];

  return (
    <>
      <div className="dr-head">
        <div className="dr-topline">
          <span className={`pill ${st.cls}`}>
            <b>{st.glyph}</b>
            {st.label}
          </span>
          {revealed ? (
            <span className="pill warn">
              <b>⊘</b>临时显示
            </span>
          ) : c.kind === 'nonmethod' ? (
            <span className="pill ctx">
              <b>≡</b>非方法变更
            </span>
          ) : null}
          <span className="dr-file mono" title={c.path}>
            {c.simpleFile}:{lineLabel(c)}
          </span>
          <button type="button" className="icon-close" data-action="close-drawer" aria-label="关闭弹层" title="关闭 (Esc)" onClick={props.onClose}>
            ×
          </button>
        </div>
        <div className="dr-title">
          <div className="dr-kicker">{c.ownerKind}</div>
          <h2 className="dr-name">{c.name === '<init>' ? `${c.owner.split('.').pop() ?? c.owner} 构造器` : c.name}</h2>
        </div>
        {c.display && c.kind === 'method' && c.display !== c.name ? <div className="dr-sig mono">{c.display}</div> : null}
        {c.signature ? <div className="dr-sig mono">{c.signature}</div> : null}
        <div className="dr-chips">
          <span className="chip stat">
            <i className="plus">+{c.stats.add}</i> <i className="minus">−{c.stats.del}</i>
          </span>
          {vmNode ? (
            <span className="chip">
              {visibleCallers} 个调用方{hiddenCallers ? ` · ${hiddenCallers} 被排除` : ''}
            </span>
          ) : null}
          {vmNode?.cycle ? <span className="chip cyc">↻ 调用环成员</span> : null}
          {c.kind === 'nonmethod' ? <span className="chip">不进入方法图</span> : null}
          {revealed ? <span className="chip warn">配置排除 · 临时显示</span> : null}
          {c.kind === 'method' && isolated && !revealed ? (
            <span className="chip warn">0 个图内调用方 · 孤立</span>
          ) : null}
          {!revealed && (
            <button
              type="button"
              className="chip chip-btn excl-action"
              data-action="exclude-change-drawer"
              title="仅本次会话临时排除该变更节点，不写入排除配置"
              onClick={() => props.onExclude(c.memberIds ?? [c.id])}
            >
              <b>⊘</b>排除本次会话
            </button>
          )}
        </div>
      </div>

      <div className="dr-scroll">
        <div className="diff-bar">
          <div className="seg diff-seg" role="tablist" aria-label="diff 视图">
            {tabs.map(([id, label, title]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={diffTab === id}
                className={diffTab === id ? 'active' : ''}
                data-difftab={id}
                title={title}
                onClick={() => props.onDiffTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="diff-caption">{DIFF_CAPTIONS[diffTab]}</span>
        </div>

        <DiffView change={c} tab={diffTab} metaRight={metaRight} />

        {relationsBlock}
      </div>

      <div className="dr-foot">
        <button type="button" className="ghost-btn" data-action="prev" disabled={!hasPrev} title="上一节点" onClick={props.onPrev}>
          ← 上一节点
        </button>
        <span className="dr-pos">
          <b>{idx + 1}</b> / {navTotal}
          <span className="esc-hint">Esc</span>
        </span>
        <button type="button" className="ghost-btn" data-action="next" disabled={!hasNext} title="下一节点" onClick={props.onNext}>
          下一节点 →
        </button>
      </div>
    </>
  );
}

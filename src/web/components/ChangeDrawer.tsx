import { useEffect, useRef, useState } from 'react';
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
import { getLines, getSourceSide, type LinesResponse } from '../api.js';
import { buildDiffArtifacts } from '../../core/diff.js';
import { Relations } from './Relations.js';

export type DiffTab = 'unified' | 'before' | 'after';

interface MoreData {
  base: LinesResponse | null;
  head: LinesResponse | null;
}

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
  onExclude: (id: string) => void;
  onClose: () => void;
  onGotoRelation: (rel: ViewRelation) => void;
}

const DIFF_CAPTIONS: Record<DiffTab, string> = {
  unified: '整行底色 = 行级变化；深色片段 = 行内变化',
  before: '改动前完整方法 · 深色片段 = 被替换或删除的片段',
  after: '改动后完整方法 · 深色片段 = 新增或替换后的片段',
};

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

function buildFullUnified(more: MoreData): UnifiedLine[] {
  const out: UnifiedLine[] = [];
  if (more.base && more.head) {
    const a = more.base.lines;
    const b = more.head.lines;
    const oldStart = a[0]?.n ?? 1;
    const newStart = b[0]?.n ?? 1;
    return buildDiffArtifacts(a.map((l) => l.code), oldStart, b.map((l) => l.code), newStart).unified;
  }
  if (more.base) {
    const a = more.base.lines;
    if (!a.length) return out;
    out.push({ t: 'hunk', code: `@@ -${a[0].n},${a.length} +0,0 @@ 完整代码`, spans: null });
    for (const l of a) out.push({ t: 'del', oldN: l.n, code: l.code, spans: null });
    return out;
  }
  if (more.head) {
    const b = more.head.lines;
    if (!b.length) return out;
    out.push({ t: 'hunk', code: `@@ -0,0 +${b[0].n},${b.length} @@ 完整代码`, spans: null });
    for (const l of b) out.push({ t: 'add', newN: l.n, code: l.code, spans: null });
  }
  return out;
}

function fullRangeLabel(data: LinesResponse): string {
  if (!data.lines.length) return '';
  return `完整行 ${data.lines[0].n}–${data.lines[data.lines.length - 1].n}`;
}

function DiffView({
  change,
  tab,
  metaRight,
  more,
}: {
  change: ChangeObject;
  tab: DiffTab;
  metaRight: Record<DiffTab, string>;
  more: MoreData | null;
}) {
  const c = change;
  const d = c.diff;
  let meta: ReactNode;
  let body: ReactNode;
  let full = false;

  if (tab === 'unified') {
    const rows = more ? buildFullUnified(more) : d.unified;
    full = !!more && rows.length > 0;
    meta = (
      <div className="diff-meta">
        <span className="dpath">{c.path}</span>
        <span>
          {metaRight.unified}
          {full ? ' · 完整代码' : ''}
        </span>
      </div>
    );
    body = rows.length ? (
      <div className="diff-view" role="table" aria-label="Unified diff">
        {rows.map((l, i) => {
          if (l.t === 'hunk') {
            return (
              <div key={i} className="diff-row hunk">
                {l.code}
              </div>
            );
          }
          if (l.t === 'add') {
            return (
              <DiffRow key={i} rowKey={`u${i}`} kind="add" oldN={undefined} newN={l.newN} sign="+" code={l.code} spans={l.spans} />
            );
          }
          if (l.t === 'del') {
            return (
              <DiffRow key={i} rowKey={`u${i}`} kind="del" oldN={l.oldN} newN={undefined} sign="−" code={l.code} spans={l.spans} />
            );
          }
          return (
            <DiffRow key={i} rowKey={`u${i}`} kind="ctx" oldN={l.oldN} newN={l.newN} sign="" code={l.code} spans={null} />
          );
        })}
      </div>
    ) : (
      <div className="diff-empty">没有可显示的差异片段。</div>
    );
  } else if (tab === 'before') {
    const baseFull = more?.base ?? null;
    let rows: DiffLine[] = d.before;
    if (baseFull && baseFull.lines.length) {
      const byN = new Map(d.before.map((l) => [l.n, l]));
      rows = baseFull.lines.map((l) => {
        const orig = byN.get(l.n);
        const isDel = orig?.k === 'del';
        return { n: l.n, code: l.code, k: isDel ? 'del' : 'ctx', spans: isDel ? orig?.spans ?? null : null };
      });
      full = true;
    }
    meta = (
      <div className="diff-meta">
        <span className="dpath">{c.path}</span>
        <span>
          {metaRight.before}
          {full && baseFull ? ` · ${fullRangeLabel(baseFull)}` : ''}
        </span>
      </div>
    );
    body = rows.length ? (
      <div className="diff-view" role="table" aria-label="Before 视图">
        {rows.map((l, i) => (
          <DiffRow
            key={i}
            rowKey={`b${full ? 'f' : ''}${i}`}
            kind={l.k === 'del' ? 'del' : 'ctx'}
            oldN={l.n}
            newN={undefined}
            sign={l.k === 'del' ? '−' : ''}
            code={l.code}
            spans={l.k === 'del' ? l.spans : null}
          />
        ))}
      </div>
    ) : (
      <div className="diff-empty">
        {c.status === 'added' ? '该方法在改动前不存在，没有 Before 内容。' : '没有可显示的 Before 内容。'}
      </div>
    );
  } else {
    const headFull = more?.head ?? null;
    let rows: DiffLine[] = d.after;
    if (headFull && headFull.lines.length) {
      const byN = new Map(d.after.map((l) => [l.n, l]));
      rows = headFull.lines.map((l) => {
        const orig = byN.get(l.n);
        const isAdd = orig?.k === 'add';
        return { n: l.n, code: l.code, k: isAdd ? 'add' : 'ctx', spans: isAdd ? orig?.spans ?? null : null };
      });
      full = true;
    }
    meta = (
      <div className="diff-meta">
        <span className="dpath">{c.path}</span>
        <span>
          {metaRight.after}
          {full && headFull ? ` · ${fullRangeLabel(headFull)}` : ''}
        </span>
      </div>
    );
    body = rows.length ? (
      <div className="diff-view" role="table" aria-label="After 视图">
        {rows.map((l, i) => (
          <DiffRow
            key={i}
            rowKey={`a${full ? 'f' : ''}${i}`}
            kind={l.k === 'add' ? 'add' : 'ctx'}
            oldN={undefined}
            newN={l.n}
            sign={l.k === 'add' ? '+' : ''}
            code={l.code}
            spans={l.k === 'add' ? l.spans : null}
          />
        ))}
      </div>
    ) : (
      <div className="diff-empty">
        {c.status === 'deleted' ? '该方法在改动后已删除，没有 After 内容。' : '没有可显示的 After 内容。'}
      </div>
    );
  }
  return (
    <div className="diff-shell" data-more-code={full ? '1' : undefined}>
      {meta}
      {body}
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

  /* --- 显示更多代码：把上下文扩展为该方法 / 文件的完整代码 --- */
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreLoading, setMoreLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [moreData, setMoreData] = useState<MoreData | null>(null);
  const moreSeq = useRef(0);

  useEffect(() => {
    setMoreOpen(false);
    setMoreData(null);
    setMoreError(null);
    setMoreLoading(false);
    moreSeq.current++;
  }, [c.id]);

  const loadMore = (): void => {
    if (moreOpen) {
      setMoreOpen(false);
      return;
    }
    if (moreData) {
      setMoreOpen(true);
      return;
    }
    const seq = ++moreSeq.current;
    setMoreLoading(true);
    setMoreError(null);
    const isMethod = c.kind === 'method' && !!vmNode;
    const jobs: Promise<void>[] = [];
    let baseRes: LinesResponse | null = null;
    let headRes: LinesResponse | null = null;
    const fromSource = (s: { path: string; side: 'base' | 'head'; startLine: number; endLine: number; text: string }): LinesResponse => {
      const textLines = s.text.split(/\r?\n/);
      return {
        path: s.path,
        side: s.side,
        startLine: s.startLine,
        endLine: s.endLine,
        totalLines: Math.max(s.endLine, textLines.length + s.startLine - 1),
        lines: textLines.map((code, i) => ({ n: s.startLine + i, code })),
      };
    };
    if (isMethod && c.nodeId) {
      if (c.status !== 'added') {
        jobs.push(
          getSourceSide(c.nodeId, 'base').then((r) => {
            baseRes = fromSource(r);
          }),
        );
      }
      if (c.status !== 'deleted') {
        jobs.push(
          getSourceSide(c.nodeId, 'head').then((r) => {
            headRes = fromSource(r);
          }),
        );
      }
    } else {
      const [a, b] = c.lineRange;
      const end = Math.max(b, 1, 401);
      if (c.status !== 'added') {
        jobs.push(
          getLines(c.oldPath ?? c.path, 'base', 1, end).then((r) => {
            baseRes = r;
          }),
        );
      }
      if (c.status !== 'deleted') {
        jobs.push(
          getLines(c.path, 'head', 1, end).then((r) => {
            headRes = r;
          }),
        );
      }
      void a;
    }
    Promise.all(jobs)
      .then(() => {
        if (seq !== moreSeq.current) return;
        setMoreData({ base: baseRes, head: headRes });
        setMoreOpen(true);
        setMoreLoading(false);
      })
      .catch((e: unknown) => {
        if (seq !== moreSeq.current) return;
        setMoreError((e as Error)?.message || String(e));
        setMoreLoading(false);
      });
  };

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
    relationsBlock = (
      <>
        <div className="dr-callout">
          <InfoIcon />
          <span>
            {unparsed
              ? '这是非 Java 文件变更，不做语法解析，作为孤立条目保留完整 diff 与代码上下文。'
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
    ['before', 'Before', '改动前完整方法'],
    ['after', 'After', '改动后完整方法'],
  ];

  const moreAvailable = c.kind === 'method' ? !!vmNode : true;
  const maxLabel = c.kind === 'method' ? '上限：该方法完整代码' : '上限：文件完整内容（前 400 行）';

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
              onClick={() => props.onExclude(c.id)}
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

        <DiffView change={c} tab={diffTab} metaRight={metaRight} more={moreOpen && moreData ? moreData : null} />

        {moreAvailable && (
          <div className="more-code-bar">
            <button
              type="button"
              className="mini-btn"
              data-action="show-more-code"
              aria-expanded={moreOpen}
              title={moreOpen ? '收起完整代码，回到 diff 视图' : '在当前代码区域展开完整代码上下文'}
              disabled={moreLoading}
              onClick={loadMore}
            >
              {moreLoading ? '正在读取…' : moreOpen ? '收起更多代码' : '显示更多代码'}
            </button>
            <span className="more-code-hint">
              {moreError
                ? `读取失败：${moreError}`
                : moreOpen
                  ? `已在当前代码区域展开为完整${c.kind === 'method' ? '方法' : '文件'}代码 · ${maxLabel}`
                  : `diff 只含变更附近上下文；展开后直接在当前代码区域补全 · ${maxLabel}`}
            </span>
          </div>
        )}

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

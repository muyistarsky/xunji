import type { BundleResponse, ChangeObject, EffectiveConfig, EntryGroup, ViewModel } from '../../core/types.js';
import { fileBadge, statusMeta } from '../format.js';
import { matchedPatterns } from '../glob.js';

export type SidebarTab = 'changes' | 'entries' | 'isolated';

interface SidebarProps {
  bundle: BundleResponse;
  vm: ViewModel;
  config: EffectiveConfig;
  tab: SidebarTab;
  currentChangeId: string | null;
  highlightRoot: string | null;
  onTab: (t: SidebarTab) => void;
  onOpenChange: (id: string) => void;
  onEntryClick: (entry: EntryGroup) => void;
  onRevealChanges: (ids: string[]) => void;
  onHideChanges: (ids: string[]) => void;
  onExcludeChange: (ids: string[]) => void;
  onRestoreChange: (id: string) => void;
}

interface FileGroup {
  file: string;
  list: ChangeObject[];
  add: number;
  del: number;
}

function groupByFile(ids: string[], byId: Map<string, ChangeObject>): FileGroup[] {
  const groups: FileGroup[] = [];
  const index = new Map<string, number>();
  for (const id of ids) {
    const c = byId.get(id);
    if (!c) continue;
    let i = index.get(c.path);
    if (i === undefined) {
      i = groups.length;
      index.set(c.path, i);
      groups.push({ file: c.path, list: [], add: 0, del: 0 });
    }
    groups[i].list.push(c);
    groups[i].add += c.stats.add;
    groups[i].del += c.stats.del;
  }
  return groups;
}

function StatInline({ add, del }: { add: number; del: number }) {
  return (
    <span className="row-stat">
      {add > 0 ? <i className="plus">+{add}</i> : null}
      {del > 0 ? <i className="minus">−{del}</i> : null}
      {add === 0 && del === 0 ? <i className="plus">±0</i> : null}
    </span>
  );
}

function PatternCode({ patterns }: { patterns: string[] }) {
  if (!patterns.length) return <>…</>;
  return (
    <>
      {patterns.map((p, i) => (
        <span key={p + i}>
          {i > 0 ? '、' : ''}
          <code>{p}</code>
        </span>
      ))}
    </>
  );
}

function baseName(p: string): string {
  const parts = p.split('/');
  return parts[parts.length - 1] || p;
}

/** 文件分组头只显示文件名，悬浮时通过 title 显示完整路径。 */
function FileHead({ group }: { group: FileGroup }) {
  return (
    <div className="file-head" title={group.file}>
      <span className="file-badge">{fileBadge(group.file)}</span>
      <span className="file-path" title={group.file}>
        {baseName(group.file)}
      </span>
      <span className="file-stat">
        <StatInline add={group.add} del={group.del} />
      </span>
    </div>
  );
}

/** 变更行显示方法名（而不是文件名）；构造器显示为「类名 构造器」。 */
function changeShortName(c: ChangeObject): string {
  if (c.kind === 'method') {
    if (c.name === '<init>') return `${c.owner.split('.').pop() ?? c.owner} 构造器`;
    return c.name;
  }
  if (c.ownerKind.includes('未解析文件')) return '非 Java 文件变更';
  return c.display || c.label;
}

function lineLabel(c: { lineRange: [number, number] }): string {
  const [a, b] = c.lineRange;
  return a === b ? `L${a}` : `L${a}–${b}`;
}

export function Sidebar(props: SidebarProps) {
  const { bundle, vm, config, tab, currentChangeId, highlightRoot, onTab, onOpenChange } = props;
  const byId = new Map([...bundle.changes, ...vm.isolated].map((c) => [c.id, c]));
  const nodeById = new Map(vm.nodes.map((n) => [n.id, n]));

  /* ------------------------------ 变更页 ------------------------------ */
  const graphGroups = groupByFile(vm.changeLists.graph, byId);

  const reachCount = (c: ChangeObject): number => {
    if (!c.nodeId) return 0;
    const node = nodeById.get(c.nodeId);
    if (!node) return 0;
    return vm.entries.filter((e) => e.state !== 'hidden' && e.nodeIds.includes(node.id)).length;
  };

  const graphMeta = (c: ChangeObject): { text: string; warn: boolean } => {
    const base = lineLabel(c);
    const node = c.nodeId ? nodeById.get(c.nodeId) : undefined;
    if (!node) return { text: base, warn: false };
    const reach = reachCount(c);
    if (reach === 0 && node.hiddenCallerIds.length > 0) return { text: `${base} · 上游均被排除`, warn: true };
    return { text: `${base} · ${reach} 个入口`, warn: false };
  };

  const changeRow = (c: ChangeObject, isolated = false) => {
    const st = statusMeta(c.status);
    const glyph = isolated || c.kind === 'nonmethod' ? (c.status === 'added' ? '+' : c.status === 'deleted' ? '−' : '~') : st.glyph;
    const glyphCls = isolated || c.kind === 'nonmethod' ? (c.status === 'added' ? 'add' : c.status === 'deleted' ? 'del' : 'mod') : st.cls;
    const active = currentChangeId === c.id;
    const revealed = vm.changeLists.revealedExcluded.includes(c.id);
    let meta = graphMeta(c);
    let extraCls = '';
    if (isolated) {
      const base = lineLabel(c);
      const kindText = c.memberIds ? c.ownerKind : c.kind === 'method' ? '孤立方法变更' : c.ownerKind;
      if (revealed) {
        meta = { text: `${base} · 临时显示 · 配置排除`, warn: true };
        extraCls = ' is-temp-row';
      } else {
        meta = { text: `${base} · ${kindText}`, warn: false };
      }
    }
    const rowName = isolated && c.memberIds ? baseName(c.path) : changeShortName(c);
    const rowTitle = c.memberIds ? `查看 ${c.path} 的孤立变更 diff（已合并 ${c.memberIds.length} 项）` : `查看 ${c.display} 的 diff（${c.path}）`;
    return (
      <div className="change-row-wrap" key={c.id}>
        <button
          type="button"
          className={`item-row has-exclude${isolated ? ' iso-row' : ''}${extraCls}${active ? ' active' : ''}`}
          data-change={c.id}
          title={rowTitle}
          onClick={() => onOpenChange(c.id)}
        >
          <span className={`glyph ${glyphCls}`}>{glyph}</span>
          <span className="row-main">
            <span className="row-name">{rowName}</span>
            <span className={`row-meta${meta.warn ? ' warn' : ''}`}>{meta.text}</span>
          </span>
          <span className="row-side">
            <StatInline add={c.stats.add} del={c.stats.del} />
          </span>
        </button>
        <button
          type="button"
          className="row-exclude-btn"
          data-action="exclude-change"
          data-change-id={c.id}
          title="临时排除此变更对象（仅本次会话，不写入排除配置）"
          onClick={(e) => {
            e.stopPropagation();
            props.onExcludeChange(c.memberIds ?? [c.id]);
          }}
        >
          排除
        </button>
      </div>
    );
  };

  const tempExcludedChanges = vm.changeLists.tempExcluded
    .map((id) => byId.get(id))
    .filter((c): c is ChangeObject => !!c);
  const tempExcludedCard = tempExcludedChanges.length > 0 && (
    <div className="excluded-card temp-excluded" data-temp-excluded>
      <div className="excl-title">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.7" />
          <path d="M4 8h8" />
        </svg>
        本次临时排除 {tempExcludedChanges.length} 个变更对象
      </div>
      {tempExcludedChanges.map((c) => (
        <div className="temp-excl-row" key={c.id}>
          <span className="temp-excl-main">
            <span className="row-name">{changeShortName(c)}</span>
            <span className="row-meta">
              {c.simpleFile}:{lineLabel(c)}
            </span>
          </span>
          <button
            type="button"
            className="mini-btn"
            data-action="restore-change"
            data-change-id={c.id}
            title="恢复该变更对象（仅本次会话）"
            onClick={() => props.onRestoreChange(c.id)}
          >
            恢复
          </button>
        </div>
      ))}
      <div className="excl-hint">仅本次分析会话有效，不写入排除配置；重绘后已从视图与统计中移除。</div>
    </div>
  );

  const excludedGroups = groupByFile(vm.changeLists.excluded, byId);
  const revealedGroups = groupByFile(vm.changeLists.revealedExcluded, byId);
  const isolatedGroups = groupByFile(
    [...vm.changeLists.isolated, ...vm.changeLists.revealedExcluded],
    byId,
  );

  const changesBody = (
    <>
      <div className="side-intro">
        图内 {vm.changeLists.graph.length} 个方法变更。
        <br />
        点击条目查看方法级 diff，并在图中定位对应节点。
      </div>
      {graphGroups.map((g) => (
        <div className="file-group" key={g.file}>
          <FileHead group={g} />
          {g.list.map((c) => changeRow(c))}
        </div>
      ))}

      {tempExcludedCard}

      {excludedGroups.map((g) => {
        const pats = matchedPatterns(config.exclude.asChanged.patterns, g.file);
        const ids = g.list.map((c) => c.id);
        return (
          <div className="excluded-card" key={`ex:${g.file}`}>
            <div className="excl-title">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
                <circle cx="8" cy="8" r="5.7" />
                <path d="M3.9 3.9l8.2 8.2" />
              </svg>
              {g.list.length} 个变更对象被排除
            </div>
            <div className="excl-path">{g.file}</div>
            <div className="excl-reason">
              匹配 <PatternCode patterns={pats} /> · 不进入种子集合
            </div>
            <div className="excl-actions">
              <button
                type="button"
                className="mini-btn primary"
                data-action="reveal-changes"
                data-ids={ids.join(',')}
                onClick={() => props.onRevealChanges(ids)}
              >
                临时显示
              </button>
              <span className="excl-hint">不改配置，仅本次会话</span>
            </div>
          </div>
        );
      })}

      {revealedGroups.map((g) => {
        const ids = g.list.map((c) => c.id);
        return (
          <div className="excluded-card revealed" key={`rv:${g.file}`}>
            <div className="excl-title">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3.2 8.4l3 3 6.6-7" />
              </svg>
              已临时显示 {g.list.length} 个变更对象
            </div>
            <div className="excl-path">{g.file}</div>
            <div className="excl-reason">已放入「孤立」页，仅本次会话有效。</div>
            <div className="excl-actions">
              <button
                type="button"
                className="mini-btn"
                data-action="hide-changes"
                data-ids={ids.join(',')}
                onClick={() => props.onHideChanges(ids)}
              >
                收起
              </button>
              <span className="excl-hint">仅本次会话有效，不写入排除配置</span>
            </div>
          </div>
        );
      })}

      {excludedGroups.length === 0 && !vm.effective.asChanged && (
        <div className="info-card">
          <strong>变更对象排除规则已关闭。</strong> 被排除的变更对象目前作为普通孤立变更显示在「孤立」页；重新开启后才会被隐藏。
        </div>
      )}

      <div className="side-note">
        孤立变更（{vm.stats.isolatedCount} 项）不参与任何反向链路，统一列在「孤立」页。
      </div>
    </>
  );

  /* ------------------------------ 入口页 ------------------------------ */
  const expandedEntries = vm.entries.filter((e) => e.state === 'expanded');
  const foldedEntries = vm.entries.filter((e) => e.state === 'folded');
  const hiddenEntries = vm.entries.filter((e) => e.state === 'hidden');

  const entryRow = (entry: EntryGroup) => {
    const node = nodeById.get(entry.rootNodeId);
    const isTemp = entry.temp;
    const active = highlightRoot === entry.rootNodeId;
    const flag =
      entry.state === 'folded' ? (
        <span className="row-flag folded">折叠</span>
      ) : isTemp ? (
        <span className="row-flag open">临时展开</span>
      ) : (
        <span className="row-flag open">已展开</span>
      );
    const suffix = isTemp
      ? ' · 临时展开的上游调用方'
      : entry.kind === 'cycle'
        ? ' · 调用环入口组'
        : '';
    const display = entry.label || node?.display || entry.rootNodeId;
    return (
      <button
        key={entry.id}
        type="button"
        className={`item-row entry-row${active ? ' is-hl' : ''}`}
        data-entry={entry.id}
        title={display}
        onClick={() => props.onEntryClick(entry)}
      >
        <span className="glyph entry">{isTemp ? 'T' : '◇'}</span>
        <span className="row-main">
          <span className="row-name">{display}</span>
          <span className="row-meta">
            到达 {entry.reachesChanges} 个变更{suffix}
          </span>
        </span>
        {flag}
      </button>
    );
  };

  const hiddenPatterns = [...new Set(hiddenEntries.flatMap((e) => e.excludedBy ?? []))];

  const entriesBody = (
    <>
      <div className="side-intro">
        入口 = 并集图中没有上游调用方的节点；不预设入口类型。点击入口会高亮其到变更方法的完整路径，同时可查看入口代码、可达变更对象与其 diff。
      </div>

      <div className="section-head">
        已展开 <span className="sh-count">{expandedEntries.length}</span>
      </div>
      <div className="entry-list entry-section">
        {expandedEntries.length ? (
          expandedEntries.map(entryRow)
        ) : (
          <div className="rel-empty">还没有已展开的入口。</div>
        )}
      </div>

      {foldedEntries.length > 0 && (
        <>
          <div className="section-head">
            折叠在计数节点中 <span className="sh-count">{foldedEntries.length}</span>
          </div>
          <div className="entry-list entry-section">{foldedEntries.map(entryRow)}</div>
          <div className="side-hint">
            画布上的计数节点可一次展开全部；点击单个入口只展开该组并高亮路径；工具栏「聚焦 {vm.effective.upstreamDepth} 跳」可重新折叠。
          </div>
        </>
      )}

      {hiddenEntries.length > 0 ? (
        <>
          <div className="section-head">
            被排除的上游调用方 <span className="sh-count">{hiddenEntries.length}</span>
          </div>
          <div className="entry-list entry-section">
            {hiddenEntries.map((entry) => (
              <div key={entry.id} className="excl-row">
                <div className="excl-row-main">
                  <div className="row-name" title={entry.label}>
                    {entry.label}
                  </div>
                  <div className="row-meta">
                    调用图上游调用方 · 匹配 <PatternCode patterns={entry.excludedBy ?? []} />
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="side-hint">
            匹配 <PatternCode patterns={hiddenPatterns} /> 的调用方不参与反向遍历，也不出现在入口列表，不提供临时展开。
          </div>
        </>
      ) : !vm.effective.asUpstream ? (
        <div className="info-card">
          <strong>上游排除规则已关闭。</strong> 被排除的上游调用方已作为普通入口直接显示在画布中。
        </div>
      ) : (
        <div className="side-hint">
          上游排除规则已开启（<PatternCode patterns={config.exclude.asUpstream.patterns} />）：匹配的调用方不参与反向遍历，
          {vm.excluded.callers > 0 ? `当前有 ${vm.excluded.callers} 个上游调用方被排除，` : ''}
          不会出现在入口列表，也不提供临时展开。
        </div>
      )}
    </>
  );

  /* ------------------------------ 孤立页 ------------------------------ */
  const revealedIds = [...vm.changeLists.revealedExcluded];

  const isolatedBody = (
    <>
      <div className="side-intro">
        没有参与任何反向调用链路的变更。按文件分组列出，点击同样打开 diff；非方法变更与非 Java 文件不会被丢弃。
      </div>
      {tempExcludedCard}
      {revealedIds.length > 0 && (
        <div className="info-card temp">
          <span>
            <strong>{revealedIds.length} 个被排除的变更对象</strong>正在临时显示，仅本次会话有效。
          </span>
          <button
            type="button"
            className="mini-btn"
            data-action="hide-changes"
            data-ids={revealedIds.join(',')}
            onClick={() => props.onHideChanges(revealedIds)}
          >
            收起
          </button>
        </div>
      )}
      {!vm.effective.asChanged && (
        <div className="info-card">
          <strong>变更对象排除规则已关闭。</strong> 被规则排除的变更对象现在作为普通孤立变更显示。
        </div>
      )}
      {isolatedGroups.map((g) => (
        <div className="file-group" key={g.file}>
          <FileHead group={g} />
          {g.list.map((c) => changeRow(c, true))}
        </div>
      ))}
      {isolatedGroups.length === 0 && <div className="rel-empty">当前没有孤立变更。</div>}
      <div className="side-note">
        非方法变更包括静态常量、字段、类型定义、注解以及非 Java 文件（如 <code>.yml</code>、<code>.properties</code>）等。它们没有方法节点，因此不进入上游链路，但仍在此完整保留 diff 并可查看完整代码。
      </div>
    </>
  );

  const counts: Record<SidebarTab, number> = {
    changes: vm.changeLists.graph.length,
    entries: expandedEntries.length + foldedEntries.length,
    isolated: vm.isolated.length,
  };
  const tabs: [SidebarTab, string][] = [
    ['changes', '变更'],
    ['entries', '入口'],
    ['isolated', '孤立'],
  ];

  return (
    <aside className="sidebar" id="sidebar" aria-label="审查导航">
      <div className="tabs" role="tablist" aria-label="审查导航">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`tab${tab === id ? ' active' : ''}`}
            role="tab"
            aria-selected={tab === id}
            data-tab={id}
            onClick={() => onTab(id)}
          >
            {label}
            <b>{counts[id]}</b>
          </button>
        ))}
      </div>
      <div className="sidebar-body" id="sidebar-body">
        {tab === 'changes' ? changesBody : tab === 'entries' ? entriesBody : isolatedBody}
      </div>
      <div className="sidebar-foot">
        <span className="foot-dot" />
        <span>确定性分析 · 本地运行 · 不调用 LLM</span>
        <span className="foot-note" title={bundle.configPath || '尚未保存项目配置（使用默认配置）'}>
          {bundle.configSource === 'file' ? bundle.configPath : '默认配置（尚未保存）'}
        </span>
      </div>
    </aside>
  );
}

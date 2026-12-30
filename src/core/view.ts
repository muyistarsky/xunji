import path from 'node:path';
import { applySessionExclude, cloneConfig, defaultConfig } from './config.js';
import { normalizePattern } from './glob.js';
import { matchAnyPath } from './glob.js';
import { computeCyclicScc, tarjanScc } from './scc.js';
import type {
  AnalysisBundle,
  CallEdge,
  ChangeObject,
  Confidence,
  EffectiveConfig,
  EntryGroup,
  FoldBucket,
  MethodNode,
  PreviewResult,
  ViewModel,
  ViewModelEdge,
  ViewModelNode,
  ViewRelation,
  ViewSession,
} from './types.js';

const BUDGET_NODES = 260;

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted<T>(arr: Iterable<T>): T[] {
  return [...new Set(arr)].sort();
}

function clampDepth(d: number): number {
  if (!Number.isFinite(d)) return 2;
  return Math.max(1, Math.min(3, Math.round(d)));
}

function fileShort(p: string): string {
  return path.posix.basename(p.replace(/\\/g, '/'));
}

interface GroupDraft {
  id: string;
  rootNodeId: string;
  memberNodeIds: string[];
  kind: EntryGroup['kind'];
  label: string;
  temp: boolean;
  /** V_raw 或 E0 上的可达集合 */
  nodeIds: string[];
  reachesChanges: number;
  depth: number;
  raw: boolean;
  excludedBy?: string[];
}

export function buildViewModel(bundle: AnalysisBundle, baseConfig: EffectiveConfig, session: ViewSession = {}): ViewModel {
  const config = applySessionExclude(baseConfig, session.exclude);
  const depthRequested = clampDepth(session.upstreamDepth ?? config.view.upstreamDepth);
  const expandAll = !!session.expandAllEntries;
  const sessionExpanded = new Set(session.expandedEntryIds ?? []);
  const revealedChangeIds = new Set(session.revealedChangeIds ?? []);
  const revealedCallerCandidates = new Set(session.revealedCallerIds ?? []);
  const tempExcludeCandidates = new Set(session.excludedChangeIds ?? []);

  const nodesById = new Map<string, MethodNode>();
  for (const n of bundle.nodes) nodesById.set(n.id, n);
  const changesById = new Map<string, ChangeObject>();
  for (const c of bundle.changes) changesById.set(c.id, c);
  const changeOrder = new Map<string, number>();
  bundle.changes.forEach((c, i) => changeOrder.set(c.id, i));
  const methodChangeByNode = new Map<string, ChangeObject>();
  for (const c of bundle.changes) {
    if (c.kind === 'method' && c.nodeId) methodChangeByNode.set(c.nodeId, c);
  }
  const allChangedNodeIds = new Set(methodChangeByNode.keys());

  const nodeKey = (id: string) => nodesById.get(id)?.key ?? id;
  const sortByNodeKey = (ids: Iterable<string>) => [...new Set(ids)].sort((a, b) => cmp(nodeKey(a), nodeKey(b)) || cmp(a, b));
  const sortByChangeOrder = (ids: Iterable<string>) => [...new Set(ids)].sort((a, b) => (changeOrder.get(a) ?? 0) - (changeOrder.get(b) ?? 0) || cmp(a, b));

  /* ------------------------------ 并集图邻接 ------------------------------ */
  const unionOut = new Map<string, CallEdge[]>();
  const unionIn = new Map<string, CallEdge[]>();
  for (const n of bundle.nodes) {
    unionOut.set(n.id, []);
    unionIn.set(n.id, []);
  }
  for (const e of bundle.edges) {
    if (!unionOut.has(e.from)) unionOut.set(e.from, []);
    if (!unionIn.has(e.to)) unionIn.set(e.to, []);
    unionOut.get(e.from)!.push(e);
    unionIn.get(e.to)!.push(e);
  }
  for (const arr of unionOut.values()) arr.sort((a, b) => cmp(nodeKey(a.to), nodeKey(b.to)) || cmp(a.id, b.id));
  for (const arr of unionIn.values()) arr.sort((a, b) => cmp(nodeKey(a.from), nodeKey(b.from)) || cmp(a.id, b.id));

  const inducedEdges = (set: Set<string>): CallEdge[] => bundle.edges.filter((e) => set.has(e.from) && set.has(e.to));
  const reachForward = (starts: Iterable<string>, outMap: Map<string, CallEdge[]>, allowed: Set<string>): Set<string> => {
    const seen = new Set<string>();
    const queue: string[] = [];
    for (const s of starts) {
      if (!seen.has(s)) {
        seen.add(s);
        queue.push(s);
      }
    }
    while (queue.length > 0) {
      const v = queue.shift()!;
      for (const e of outMap.get(v) ?? []) {
        if (!allowed.has(e.to) || seen.has(e.to)) continue;
        seen.add(e.to);
        queue.push(e.to);
      }
    }
    return seen;
  };
  const reachBackward = (starts: Iterable<string>, inMap: Map<string, CallEdge[]>, allowed: Set<string>): Set<string> => {
    const seen = new Set<string>();
    const queue: string[] = [];
    for (const s of starts) {
      if (allowed.has(s) && !seen.has(s)) {
        seen.add(s);
        queue.push(s);
      }
    }
    while (queue.length > 0) {
      const v = queue.shift()!;
      for (const e of inMap.get(v) ?? []) {
        if (!allowed.has(e.from) || seen.has(e.from)) continue;
        seen.add(e.from);
        queue.push(e.from);
      }
    }
    return seen;
  };

  /* ------------------------------ 排除：asChanged ------------------------------ */
  const excludedChangeMap = new Map<string, { pattern: string; path: string }>();
  if (config.exclude.asChanged.enabled) {
    for (const c of bundle.changes) {
      const hit = matchAnyPath(config.exclude.asChanged.patterns, [c.path, c.oldPath]);
      if (hit.matched && hit.pattern && hit.path) excludedChangeMap.set(c.id, { pattern: hit.pattern, path: hit.path });
    }
  }
  const excludedChangeIds = sortByChangeOrder(excludedChangeMap.keys());
  const excludedChangeIdSet = new Set(excludedChangeIds);

  /* ------------------------------ 本次会话临时排除的单个变更对象 ------------------------------ */
  const tempExcludedIds = sortByChangeOrder(
    [...tempExcludeCandidates].filter((id) => changesById.has(id) && !excludedChangeIdSet.has(id)),
  );
  const tempExcludedIdSet = new Set(tempExcludedIds);
  const hiddenChangeIdSet = new Set<string>([...excludedChangeIdSet, ...tempExcludedIdSet]);
  /** 被排除的变更对象对应的节点：不应再出现在调用图（节点/边）或关系列表中。 */
  const hiddenChangedNodeIds = new Set<string>();
  for (const id of hiddenChangeIdSet) {
    const c = changesById.get(id);
    if (c?.kind === 'method' && c.nodeId) hiddenChangedNodeIds.add(c.nodeId);
  }
  const visibleChangedNodeIds = new Set<string>([...allChangedNodeIds].filter((id) => !hiddenChangedNodeIds.has(id)));

  /* ------------------------------ 排除：asUpstream ------------------------------ */
  const upstreamCache = new Map<string, { matched: boolean; pattern?: string; path?: string }>();
  const upstreamMatch = (nodeId: string): { matched: boolean; pattern?: string; path?: string } => {
    const cached = upstreamCache.get(nodeId);
    if (cached) return cached;
    const n = nodesById.get(nodeId);
    if (!n || !config.exclude.asUpstream.enabled || config.exclude.asUpstream.patterns.length === 0) {
      const r = { matched: false };
      upstreamCache.set(nodeId, r);
      return r;
    }
    const hit = matchAnyPath(config.exclude.asUpstream.patterns, [n.head?.path ?? n.base?.path, n.base?.path, n.head?.path]);
    const r = hit.matched ? { matched: true, pattern: hit.pattern!, path: hit.path! } : { matched: false };
    upstreamCache.set(nodeId, r);
    return r;
  };
  const tempRevealed = new Set<string>();
  for (const id of revealedCallerCandidates) {
    const n = nodesById.get(id);
    if (n && upstreamMatch(id).matched) tempRevealed.add(id);
  }

  /* ------------------------------ 种子集合 C 与孤立判定 ------------------------------ */
  const methodChangeList = bundle.changes.filter((c) => c.kind === 'method' && c.nodeId && nodesById.has(c.nodeId));
  const cAll = methodChangeList.filter((c) => !hiddenChangeIdSet.has(c.id)).map((c) => c.nodeId!);
  const cAllSet = new Set(cAll);
  const cMain = new Set<string>();
  for (const c of cAll) {
    const indeg = (unionIn.get(c) ?? []).length;
    if (indeg > 0) {
      cMain.add(c);
      continue;
    }
    const reach = reachForward([c], unionOut, new Set(nodesById.keys()));
    let hitsOther = false;
    for (const v of reach) {
      if (v !== c && cAllSet.has(v)) {
        hitsOther = true;
        break;
      }
    }
    if (hitsOther) cMain.add(c);
  }
  const cIso = cAll.filter((id) => !cMain.has(id));

  const R = reachBackward([...cMain], unionIn, new Set(nodesById.keys()));
  const eRaw = inducedEdges(R);

  /* ------------------------------ 原始入口组（无排除图） ------------------------------ */
  const rawDepth = (() => {
    const d = new Map<string, number>();
    const queue: string[] = [];
    for (const c of cMain) {
      d.set(c, 0);
      queue.push(c);
    }
    const inRaw = new Map<string, string[]>();
    for (const e of eRaw) {
      if (!inRaw.has(e.to)) inRaw.set(e.to, []);
      inRaw.get(e.to)!.push(e.from);
    }
    while (queue.length > 0) {
      const v = queue.shift()!;
      const dv = d.get(v)!;
      for (const u of inRaw.get(v) ?? []) {
        if (!d.has(u)) {
          d.set(u, dv + 1);
          queue.push(u);
        }
      }
    }
    return d;
  })();

  const rawIndeg = new Map<string, number>();
  for (const v of R) rawIndeg.set(v, 0);
  for (const e of eRaw) rawIndeg.set(e.to, (rawIndeg.get(e.to) ?? 0) + 1);
  const rawScc = tarjanScc(R, eRaw);

  // 入口组深度：到「终端变更」（不再通向其他变更 SCC 的 C_main 方法）的最少跳数。
  // 与设计方案示例一致：submit→quote→calculate→apply 记为 3，legacy-entry→legacyAdapter→apply 记为 2；
  // 节点可见性仍用「到最近变更 d=0」的 depthD，两者分工不同。
  const terminalChangeRoots: string[] = [];
  for (const c of cMain) {
    const compC = rawScc.compOf.get(c);
    const seen = new Set<string>([c]);
    const queue = [c];
    let reachesOtherChange = false;
    while (queue.length > 0 && !reachesOtherChange) {
      const v = queue.shift()!;
      for (const e of unionOut.get(v) ?? []) {
        if (!R.has(e.to)) continue;
        if (cMain.has(e.to) && rawScc.compOf.get(e.to) !== compC) {
          reachesOtherChange = true;
          break;
        }
        if (!seen.has(e.to)) {
          seen.add(e.to);
          queue.push(e.to);
        }
      }
    }
    if (!reachesOtherChange) terminalChangeRoots.push(c);
  }
  const bfsReverseDepth = (sources: Iterable<string>, inMap: Map<string, CallEdge[]>, allowed: Set<string>): Map<string, number> => {
    const d = new Map<string, number>();
    const queue: string[] = [];
    for (const s of sources) {
      if (!allowed.has(s) || d.has(s)) continue;
      d.set(s, 0);
      queue.push(s);
    }
    while (queue.length > 0) {
      const v = queue.shift()!;
      const dv = d.get(v)!;
      for (const e of inMap.get(v) ?? []) {
        if (!allowed.has(e.from) || d.has(e.from)) continue;
        d.set(e.from, dv + 1);
        queue.push(e.from);
      }
    }
    return d;
  };
  const entryDepthRaw = bfsReverseDepth(terminalChangeRoots, unionIn, R);

  const rawRootGroups: GroupDraft[] = [];
  const rawGroupByRoot = new Map<string, GroupDraft>();
  const rawGroupByMember = new Map<string, GroupDraft>();
  const addRawGroup = (g: GroupDraft) => {
    rawRootGroups.push(g);
    rawGroupByRoot.set(g.rootNodeId, g);
    for (const m of g.memberNodeIds) if (!rawGroupByMember.has(m)) rawGroupByMember.set(m, g);
  };
  const naturalRawRoots = sortByNodeKey([...R].filter((v) => (rawIndeg.get(v) ?? 0) === 0));
  for (const r of naturalRawRoots) {
    const reach = reachForward([r], unionOut, R);
    let reaches = 0;
    for (const c of cMain) if (reach.has(c)) reaches++;
    addRawGroup({
      id: `entry:${r}`,
      rootNodeId: r,
      memberNodeIds: [r],
      kind: 'natural',
      label: nodesById.get(r)!.display,
      temp: false,
      nodeIds: sortByNodeKey(reach),
      reachesChanges: reaches,
      depth: entryDepthRaw.get(r) ?? 99,
      raw: true,
    });
  }
  // 根 SCC（无外部入边）
  const compIsCycle = (comp: string[]) => comp.length > 1 || eRaw.some((e) => e.from === comp[0] && e.to === comp[0]);
  const externalIncoming = new Map<number, boolean>();
  for (const e of eRaw) {
    const ca = rawScc.compOf.get(e.from);
    const cb = rawScc.compOf.get(e.to);
    if (ca !== undefined && cb !== undefined && ca !== cb) externalIncoming.set(cb, true);
  }
  rawScc.comps.forEach((comp, cid) => {
    if (!compIsCycle(comp)) return;
    if (externalIncoming.get(cid)) return;
    const members = sortByNodeKey(comp);
    const root = members[0];
    const reach = reachForward(members, unionOut, R);
    let reaches = 0;
    for (const c of cMain) if (reach.has(c)) reaches++;
    const depth = Math.min(...members.map((m) => entryDepthRaw.get(m) ?? 99));
    addRawGroup({
      id: `entry:${root}`,
      rootNodeId: root,
      memberNodeIds: members,
      kind: 'cycle',
      label: `↻ 调用环（${members.length} 个方法）`,
      temp: false,
      nodeIds: sortByNodeKey(reach),
      reachesChanges: reaches,
      depth,
      raw: true,
    });
  });

  /* ------------------------------ V₀ / E₀（排除与临时展开后） ------------------------------ */
  const V0 = new Set<string>();
  for (const v of R) {
    // 被排除的变更节点即使作为上游调用方位于反向闭包内，也不进入可见图
    if (hiddenChangedNodeIds.has(v) && !cMain.has(v)) continue;
    if (cMain.has(v) || visibleChangedNodeIds.has(v)) V0.add(v);
    else if (!upstreamMatch(v).matched) V0.add(v);
    else if (tempRevealed.has(v)) V0.add(v);
  }
  for (const id of tempRevealed) if (R.has(id)) V0.add(id);
  const e0 = inducedEdges(V0);

  const inE0 = new Map<string, CallEdge[]>();
  const outE0 = new Map<string, CallEdge[]>();
  for (const v of V0) {
    inE0.set(v, []);
    outE0.set(v, []);
  }
  for (const e of e0) {
    outE0.get(e.from)!.push(e);
    inE0.get(e.to)!.push(e);
  }
  const indegE0 = new Map<string, number>();
  for (const v of V0) indegE0.set(v, (inE0.get(v) ?? []).length);

  // 节点深度 d(v)：沿 E₀ 到最近「终端变更」的跳数（多源反向 BFS）。
  // 终端变更（不再通向其他变更 SCC 的 C_main 方法）d = 0；变更节点始终属于 Core，不因深度被折叠隐藏。
  const depthD = bfsReverseDepth(
    terminalChangeRoots.filter((c) => V0.has(c)),
    inE0,
    V0,
  );
  const entryDepthE0 = depthD;

  const e0Scc = tarjanScc(V0, e0);
  const e0ExternalIncoming = new Map<number, boolean>();
  for (const e of e0) {
    const ca = e0Scc.compOf.get(e.from);
    const cb = e0Scc.compOf.get(e.to);
    if (ca !== undefined && cb !== undefined && ca !== cb) e0ExternalIncoming.set(cb, true);
  }
  const e0SelfLoops = new Set<string>();
  for (const e of e0) if (e.from === e.to) e0SelfLoops.add(e.from);

  interface VisibleGroupDraft extends GroupDraft {
    rootDepth: number;
    state: 'expanded' | 'folded';
    foldedInto?: string;
  }
  const visibleGroups: VisibleGroupDraft[] = [];
  const usedRawIds = new Set<string>();
  const usedRawMembers = new Set<string>();

  const makeVisibleGroup = (
    members: string[],
    kind: EntryGroup['kind'],
    rawReuse?: GroupDraft,
    rootOverride?: string,
    temp?: boolean,
  ): VisibleGroupDraft => {
    const memberNodeIds = sortByNodeKey(members);
    const rootNodeId = rootOverride ?? memberNodeIds[0];
    const reach = reachForward(memberNodeIds, outE0, V0);
    let reaches = 0;
    for (const c of cMain) if (reach.has(c)) reaches++;
    const rootDepth = Math.min(...memberNodeIds.map((m) => entryDepthE0.get(m) ?? 99));
    const base: VisibleGroupDraft = rawReuse
      ? {
          id: rawReuse.id,
          rootNodeId: rawReuse.rootNodeId,
          memberNodeIds,
          kind: rawReuse.kind,
          label: rawReuse.label,
          temp: !!temp,
          nodeIds: sortByNodeKey(reach),
          reachesChanges: reaches,
          depth: rootDepth,
          raw: false,
          rootDepth,
          state: 'folded',
        }
      : {
          id: kind === 'cycle' ? `entry:cycle:${rootNodeId}` : `entry:b:${rootNodeId}`,
          rootNodeId,
          memberNodeIds,
          kind,
          label: kind === 'cycle' ? `↻ 调用环（${memberNodeIds.length} 个方法）` : nodesById.get(rootNodeId)!.display,
          temp: !!temp,
          nodeIds: sortByNodeKey(reach),
          reachesChanges: reaches,
          depth: rootDepth,
          raw: false,
          rootDepth,
          state: 'folded',
        };
    if (rawReuse) {
      usedRawIds.add(rawReuse.id);
      for (const m of memberNodeIds) usedRawMembers.add(m);
      base.rootNodeId = rawReuse.rootNodeId;
    }
    return base;
  };

  // 自然根：只有原始无排除图上的自然根才成为入口组；原入口被排除后露出「无入边」的节点是边界入口（不进入口清单）
  for (const v of sortByNodeKey([...V0].filter((x) => (indegE0.get(x) ?? 0) === 0))) {
    const raw = rawGroupByRoot.get(v);
    if (!raw || raw.kind !== 'natural') continue;
    const g = makeVisibleGroup([v], 'natural', raw, raw.rootNodeId, tempRevealed.has(v));
    visibleGroups.push(g);
  }
  // 根 SCC
  e0Scc.comps.forEach((comp, cid) => {
    const self = e0SelfLoops.has(comp[0]);
    if (!(comp.length > 1 || self)) return;
    if (e0ExternalIncoming.get(cid)) return;
    const members = sortByNodeKey(comp);
    const raw = rawRootGroups.find((rg) => rg.kind === 'cycle' && rg.memberNodeIds.some((m) => comp.includes(m)));
    const g = makeVisibleGroup(members, 'cycle', raw, raw?.rootNodeId ?? members[0], tempRevealed.has(members[0]));
    visibleGroups.push(g);
  });

  // 隐藏入口：原始入口组但根不在 V0
  const hiddenEntries: EntryGroup[] = [];
  for (const rg of rawRootGroups) {
    if (usedRawIds.has(rg.id)) continue;
    const rootVisible = rg.memberNodeIds.some((m) => V0.has(m));
    if (rootVisible) continue;
    const rootNode = nodesById.get(rg.rootNodeId)!;
    const match = upstreamMatch(rg.rootNodeId);
    hiddenEntries.push({
      id: rg.id,
      rootNodeId: rg.rootNodeId,
      memberNodeIds: rg.memberNodeIds,
      state: 'hidden',
      reachesChanges: rg.reachesChanges,
      depth: rg.depth,
      label: rootNode.display,
      kind: rg.kind,
      temp: false,
      nodeIds: rg.nodeIds,
      excludedBy: match.matched ? [match.pattern!] : [],
    });
  }

  /* ------------------------------ 折叠 ------------------------------ */
  const computeFold = (K: number): {
    groups: VisibleGroupDraft[];
    vvis: Set<string>;
    buckets: FoldBucket[];
    folded: VisibleGroupDraft[];
  } => {
    const groups = visibleGroups.map((g) => ({ ...g }));
    for (const g of groups) {
      let state: 'expanded' | 'folded';
      if (expandAll || g.temp || g.rootDepth <= K || sessionExpanded.has(g.id)) state = 'expanded';
      else state = 'folded';
      g.state = state;
      g.foldedInto = undefined;
    }
    const vvis = new Set<string>();
    for (const v of V0) {
      if (cMain.has(v) || visibleChangedNodeIds.has(v) || (depthD.get(v) ?? 99) <= K) vvis.add(v);
    }
    const addReach = (g: VisibleGroupDraft) => {
      for (const n of g.nodeIds) if (V0.has(n)) vvis.add(n);
    };
    for (const g of groups) if (g.state === 'expanded') addReach(g);
    // 不折叠实际上已在可见集中的入口
    let changed = true;
    while (changed) {
      changed = false;
      for (const g of groups) {
        if (g.state === 'folded' && g.memberNodeIds.some((m) => vvis.has(m))) {
          g.state = 'expanded';
          addReach(g);
          changed = true;
        }
      }
    }
    const bucketMap = new Map<string, string[]>();
    const folded = groups.filter((g) => g.state === 'folded');
    for (const g of folded) {
      const starts = g.memberNodeIds.filter((m) => !vvis.has(m));
      const visited = new Set<string>(starts);
      const queue = [...starts];
      const targets = new Set<string>();
      while (queue.length > 0) {
        const u = queue.shift()!;
        for (const e of outE0.get(u) ?? []) {
          const w = e.to;
          if (vvis.has(w)) {
            targets.add(w);
          } else if (!visited.has(w)) {
            visited.add(w);
            queue.push(w);
          }
        }
      }
      for (const t of [...targets].sort((a, b) => cmp(nodeKey(a), nodeKey(b)) || cmp(a, b))) {
        const arr = bucketMap.get(t) ?? [];
        arr.push(g.id);
        bucketMap.set(t, arr);
      }
    }
    const buckets: FoldBucket[] = [...bucketMap.entries()]
      .map(([targetNodeId, entryIds]) => ({ targetNodeId, entryIds: entryIds.sort(), count: entryIds.length }))
      .sort((a, b) => cmp(nodeKey(a.targetNodeId), nodeKey(b.targetNodeId)));
    for (const g of folded) {
      const b = buckets.find((x) => x.entryIds.includes(g.id));
      g.foldedInto = b?.targetNodeId;
    }
    return { groups, vvis, buckets, folded };
  };

  let kUsed = depthRequested;
  let foldResult = computeFold(kUsed);
  let overBudget = false;
  let budgetMessage: string | null = null;
  if (foldResult.vvis.size > BUDGET_NODES && kUsed > 1) {
    kUsed = 1;
    foldResult = computeFold(kUsed);
    overBudget = true;
    budgetMessage = `已折叠 ${foldResult.folded.length} 个远入口；当前 ${foldResult.vvis.size} 个节点，建议逐桶展开或缩小审查范围`;
  } else if (foldResult.vvis.size > BUDGET_NODES) {
    overBudget = true;
    budgetMessage = `当前 ${foldResult.vvis.size} 个节点，已折叠 ${foldResult.folded.length} 个远入口，建议逐桶展开`;
  }
  const { groups: finalGroups, vvis, buckets } = foldResult;
  const Vvis = vvis;
  const eVis = inducedEdges(Vvis);

  /* ------------------------------ 边界（被排除的直接调用方） ------------------------------ */
  const hiddenCallersOf = (nodeId: string): string[] => {
    const out: string[] = [];
    for (const e of unionIn.get(nodeId) ?? []) {
      // 被排除的变更节点视为不存在，不作为「被排除的上游调用方」计数
      if (!V0.has(e.from) && !hiddenChangedNodeIds.has(e.from)) out.push(e.from);
    }
    return sortByNodeKey(out);
  };
  const hiddenCallersByNode = new Map<string, string[]>();
  for (const v of V0) hiddenCallersByNode.set(v, hiddenCallersOf(v));
  const boundary = Vvis.size > 0
    ? sortByNodeKey([...Vvis].filter((v) => (hiddenCallersByNode.get(v) ?? []).length > 0)).map((nodeId) => ({
        nodeId,
        hiddenCallerIds: hiddenCallersByNode.get(nodeId)!,
        allHidden: (indegE0.get(nodeId) ?? 0) === 0,
      }))
    : [];
  const allHiddenCallerIds = new Set<string>();
  for (const v of V0) for (const h of hiddenCallersByNode.get(v) ?? []) allHiddenCallerIds.add(h);

  /* ------------------------------ 调用环（base / head / 并集） ------------------------------ */
  const allNodeIds = new Set(bundle.nodes.map((n) => n.id));
  const baseNodeIds = new Set(bundle.nodes.filter((n) => !!n.base).map((n) => n.id));
  const headNodeIds = new Set(bundle.nodes.filter((n) => !!n.head).map((n) => n.id));
  const allEdges = bundle.edges;
  const baseEdges = bundle.edges.filter((e) => e.state !== 'added' && baseNodeIds.has(e.from) && baseNodeIds.has(e.to));
  const headEdges = bundle.edges.filter((e) => e.state !== 'removed' && headNodeIds.has(e.from) && headNodeIds.has(e.to));
  const unionScc = tarjanScc(allNodeIds, allEdges);
  const baseCyc = computeCyclicScc(baseNodeIds, baseEdges);
  const headCyc = computeCyclicScc(headNodeIds, headEdges);
  const unionSelfLoops = new Set<string>();
  for (const e of allEdges) if (e.from === e.to) unionSelfLoops.add(e.from);
  const unionCyclicComp = new Map<number, boolean>();
  unionScc.comps.forEach((comp, cid) => {
    unionCyclicComp.set(cid, comp.length > 1 || unionSelfLoops.has(comp[0]));
  });

  const nodeCycleInfo = (id: string): ViewModelNode['cycle'] => {
    const cid = unionScc.compOf.get(id);
    if (cid === undefined || !unionCyclicComp.get(cid)) return null;
    const inBase = baseCyc.has(id);
    const inHead = headCyc.has(id);
    return {
      inBase,
      inHead,
      unionOnly: !inBase && !inHead,
      size: unionScc.comps[cid].length,
    };
  };

  const cyclePills: ViewModel['cyclePills'] = [];
  unionScc.comps.forEach((comp, cid) => {
    if (!unionCyclicComp.get(cid)) return;
    const visibleMembers = sortByNodeKey(comp.filter((id) => Vvis.has(id)));
    if (visibleMembers.length === 0) return;
    const hasBase = comp.some((id) => baseCyc.has(id));
    const hasHead = comp.some((id) => headCyc.has(id));
    if (hasBase || hasHead) {
      const where = hasBase && hasHead ? 'base 与 head 存在' : hasBase ? 'base 存在' : 'head 存在';
      cyclePills.push({
        nodeIds: visibleMembers,
        label: `↻ 调用环 · ${comp.length} 个方法 · ${where}`,
        kind: hasBase ? 'base' : 'head',
      });
    } else {
      cyclePills.push({
        nodeIds: visibleMembers,
        label: `跨快照叠加环 · ${comp.length} 个方法`,
        kind: 'union',
      });
    }
  });

  /* ------------------------------ 可见节点 / 边 ------------------------------ */
  const nonExcludedChangeByNode = new Map<string, ChangeObject>();
  for (const [nodeId, c] of methodChangeByNode) {
    if (!hiddenChangeIdSet.has(c.id)) nonExcludedChangeByNode.set(nodeId, c);
  }

  const visibleGroupByRoot = new Map<string, VisibleGroupDraft[]>();
  const visibleGroupByMember = new Map<string, VisibleGroupDraft[]>();
  for (const g of finalGroups) {
    const arr = visibleGroupByRoot.get(g.rootNodeId) ?? [];
    arr.push(g);
    visibleGroupByRoot.set(g.rootNodeId, arr);
    for (const m of g.memberNodeIds) {
      const a = visibleGroupByMember.get(m) ?? [];
      a.push(g);
      visibleGroupByMember.set(m, a);
    }
  }
  const entryMemberIds = new Set<string>();
  for (const g of finalGroups) for (const m of g.memberNodeIds) entryMemberIds.add(m);

  const ambiguousSiteCount = new Map<string, Set<string>>();
  for (const e of bundle.edges) {
    if (e.confidence !== 'AMBIGUOUS') continue;
    for (const ev of e.evidence) {
      const s = ambiguousSiteCount.get(ev.siteId) ?? new Set<string>();
      s.add(e.id);
      ambiguousSiteCount.set(ev.siteId, s);
    }
  }

  const visibleEdges: ViewModelEdge[] = eVis.map((e) => {
    const strategies = uniqueSorted(e.evidence.map((x) => x.strategy));
    let candidateCount: number | undefined;
    if (e.confidence === 'AMBIGUOUS') {
      let max = 1;
      for (const ev of e.evidence) {
        const s = ambiguousSiteCount.get(ev.siteId);
        if (s) max = Math.max(max, s.size);
      }
      candidateCount = max;
    }
    const headEvs = e.evidence.filter((x) => x.snapshot === 'head');
    const pool = headEvs.length > 0 ? headEvs : e.evidence;
    let callOrder: { line: number; col: number } | undefined;
    for (const x of pool) {
      if (!callOrder || x.startLine < callOrder.line || (x.startLine === callOrder.line && x.startCol < callOrder.col)) {
        callOrder = { line: x.startLine, col: x.startCol };
      }
    }
    return {
      id: e.id,
      from: e.from,
      to: e.to,
      state: e.state,
      confidence: e.confidence,
      cycle: e.cycle,
      temp: tempRevealed.has(e.from),
      siteChanged: e.siteChanged,
      strategies,
      candidateCount,
      callOrder,
    };
  });
  visibleEdges.sort((a, b) => cmp(nodeKey(a.from), nodeKey(b.from)) || cmp(nodeKey(a.to), nodeKey(b.to)) || cmp(a.id, b.id));
  const eVisById = new Map(visibleEdges.map((e) => [e.id, e]));

  const makeRelation = (otherId: string, edge: CallEdge, excluded: boolean): ViewRelation => {
    const other = nodesById.get(otherId);
    const n = other!;
    const vmEdge = eVisById.get(edge.id);
    const strategies = uniqueSorted(edge.evidence.map((x) => x.strategy));
    return {
      nodeId: otherId,
      display: n.display,
      owner: n.ownerChain.join('.'),
      name: n.name,
      edgeId: edge.id,
      state: edge.state,
      confidence: edge.confidence,
      cycle: edge.cycle,
      excluded,
      entry: excluded ? false : entryMemberIds.has(otherId),
      temp: tempRevealed.has(otherId),
      strategies: vmEdge ? vmEdge.strategies : strategies,
    };
  };

  const nodes: ViewModelNode[] = sortByNodeKey([...Vvis]).map((id) => {
    const n = nodesById.get(id)!;
    const m = n.head ?? n.base!;
    const change = nonExcludedChangeByNode.get(id);
    const hidden = hiddenCallersByNode.get(id) ?? [];
    const groups = visibleGroupByRoot.get(id) ?? [];
    const indeg = indegE0.get(id) ?? 0;
    const boundaryEntry = indeg === 0 && hidden.length > 0;
    const upstream: ViewRelation[] = [];
    for (const e of unionIn.get(id) ?? []) {
      const other = e.from;
      if (!nodesById.has(other)) continue;
      // 被排除的上游调用方不进入关系列表，也不提供临时展开入口
      if (Vvis.has(other)) upstream.push(makeRelation(other, e, false));
    }
    const downstream: ViewRelation[] = [];
    for (const e of unionOut.get(id) ?? []) {
      const other = e.to;
      if (!nodesById.has(other)) continue;
      if (Vvis.has(other)) downstream.push(makeRelation(other, e, false));
    }
    const relSort = (a: ViewRelation, b: ViewRelation) =>
      (a.excluded === b.excluded ? 0 : a.excluded ? 1 : -1) || cmp(a.display, b.display) || cmp(a.edgeId, b.edgeId);
    upstream.sort(relSort);
    downstream.sort(relSort);
    const cycleInfo = nodeCycleInfo(id);
    const vmNode: ViewModelNode = {
      id,
      key: n.key,
      // 只有本次实际可见的变更对象才按 added / deleted / modified 展示；其余（含被排除的变更节点）一律按上下文样式
      state: change ? n.state : 'context',
      display: n.display,
      owner: n.ownerChain.join('.'),
      name: n.name,
      ownerKind: n.ownerKind ?? deriveOwnerKind(n),
      signature: n.signature,
      path: m.path,
      fileShort: fileShort(m.path),
      line: m.startLine,
      lineRange: [m.startLine, m.endLine],
      stats: change?.stats,
      entry: groups.length > 0 && groups.some((g) => g.rootNodeId === id),
      entryIds: groups.map((g) => g.id).sort(),
      boundaryEntry,
      allUpstreamExcluded: boundaryEntry && hidden.length > 0,
      isMerge: n.state === 'context' && indeg >= 2,
      cycle: cycleInfo,
      hiddenCallerIds: hidden,
      temp: tempRevealed.has(id) && upstreamMatch(id).matched,
      changeId: change?.id,
      side: n.base && n.head ? 'both' : n.head ? 'head' : 'base',
      relations: { upstream, downstream },
    };
    return vmNode;
  });

  /* ------------------------------ 入口组最终状态 ------------------------------ */
  const finalById = new Map(finalGroups.map((g) => [g.id, g]));
  const entries: EntryGroup[] = [];
  for (const g of finalGroups) {
    entries.push({
      id: g.id,
      rootNodeId: g.rootNodeId,
      memberNodeIds: g.memberNodeIds,
      state: g.state,
      reachesChanges: g.reachesChanges,
      depth: g.depth,
      label: g.label,
      kind: g.kind,
      temp: g.temp,
      foldedInto: g.foldedInto,
      nodeIds: g.nodeIds,
    });
  }
  // 被排除的上游入口不进入入口列表（也不提供临时展开选项）
  void hiddenEntries;
  const stateRank: Record<EntryGroup['state'], number> = { expanded: 0, folded: 1, hidden: 2 };
  entries.sort((a, b) => {
    const c = finalById.get(a.id) ?? null;
    const d = finalById.get(b.id) ?? null;
    if (c && !d) return -1;
    if (!c && d) return 1;
    return stateRank[a.state] - stateRank[b.state] || a.depth - b.depth || cmp(a.label, b.label) || cmp(a.id, b.id);
  });

  /* ------------------------------ 孤立区与变更列表 ------------------------------ */
  const tempRevealedExcluded = sortByChangeOrder(
    [...revealedChangeIds].filter((id) => excludedChangeIdSet.has(id) && !tempExcludedIdSet.has(id) && changesById.has(id)),
  );
  const tempRevealedExcludedSet = new Set(tempRevealedExcluded);
  const normalIsolatedIds = sortByChangeOrder([
    ...cIso.map((nodeId) => methodChangeByNode.get(nodeId)?.id).filter((x): x is string => !!x && !hiddenChangeIdSet.has(x)),
    ...bundle.changes.filter((c) => c.kind === 'nonmethod' && !hiddenChangeIdSet.has(c.id)).map((c) => c.id),
  ]);
  // 同一文件的多个孤立变更（多个非方法片段、孤立方法等）在展示层合并为一个「孤立文件」条目，
  // 合并后的 diff 只包含这些孤立变更自身的内容，不包含已进入链路图的方法 diff。
  const isolatedAgg = aggregateIsolatedByFile(normalIsolatedIds, changesById);
  const isolatedIds = [...isolatedAgg.ids, ...tempRevealedExcluded];
  const isolated = [...isolatedAgg.objects, ...tempRevealedExcluded.map((id) => changesById.get(id)!).filter(Boolean)];

  /* ------------------------------ 统计与排除信息 ------------------------------ */
  const patterns = new Set<string>();
  for (const v of excludedChangeMap.values()) patterns.add(v.pattern);
  for (const h of allHiddenCallerIds) {
    const m = upstreamMatch(h);
    if (m.matched && m.pattern) patterns.add(m.pattern);
  }
  const displayedChangeIds = new Set<string>();
  for (const c of bundle.changes) {
    if (tempExcludedIdSet.has(c.id)) continue;
    if (!excludedChangeIdSet.has(c.id) || tempRevealedExcludedSet.has(c.id)) displayedChangeIds.add(c.id);
  }
  let add = 0;
  let del = 0;
  for (const c of bundle.changes) {
    if (!displayedChangeIds.has(c.id)) continue;
    add += c.stats.add;
    del += c.stats.del;
  }
  const graphChangeIds = sortByChangeOrder(
    [...cMain].map((nodeId) => methodChangeByNode.get(nodeId)?.id).filter((x): x is string => !!x),
  );
  const excludedNotRevealed = excludedChangeIds.filter((id) => !tempRevealedExcludedSet.has(id) && !tempExcludedIdSet.has(id));

  const diagnostics = { errors: 0, warnings: 0, infos: 0 };
  for (const d of bundle.diagnostics) {
    if (d.severity === 'error') diagnostics.errors++;
    else if (d.severity === 'warning') diagnostics.warnings++;
    else diagnostics.infos++;
  }

  const usedExpandedIds = sortByNodeKey(finalGroups.filter((g) => g.state === 'expanded' && sessionExpanded.has(g.id)).map((g) => g.id));
  void usedExpandedIds;

  return {
    effective: {
      asUpstream: config.exclude.asUpstream.enabled,
      asChanged: config.exclude.asChanged.enabled,
      upstreamDepth: depthRequested,
      expandedEntryIds: uniqueSorted(session.expandedEntryIds ?? []),
      revealedCallerIds: sortByNodeKey(tempRevealed),
      revealedChangeIds: tempRevealedExcluded,
      excludedChangeIds: tempExcludedIds,
      expandAllEntries: expandAll,
    },
    nodes,
    edges: visibleEdges,
    entries,
    foldBuckets: buckets,
    boundary,
    isolated,
    changeLists: {
      graph: graphChangeIds,
      isolated: isolatedAgg.ids,
      excluded: excludedNotRevealed,
      revealedExcluded: tempRevealedExcluded,
      tempExcluded: tempExcludedIds,
    },
    excluded: {
      changes: excludedChangeIds.length,
      callers: allHiddenCallerIds.size,
      patterns: [...patterns].sort(),
    },
    stats: {
      nodes: nodes.length,
      edges: visibleEdges.length,
      add,
      del,
      methodsInGraph: graphChangeIds.length,
      isolatedCount: isolated.length,
      excludedChanges: excludedChangeIds.length,
      excludedCallers: allHiddenCallerIds.size,
      tempExcluded: tempExcludedIds.length,
    },
    budget: {
      overBudget,
      message: budgetMessage,
      foldedEntryCount: finalGroups.filter((g) => g.state === 'folded').length,
      k: kUsed,
    },
    cyclePills,
    config,
    diagnostics,
  };
}

function hash12(text: string): string {
  // 与 canonical.sha256Hex 同风格的小型稳定哈希即可（id 只需在 bundle 内唯一）
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function aggregateIsolatedByFile(
  ids: string[],
  changesById: Map<string, ChangeObject>,
): { ids: string[]; objects: ChangeObject[] } {
  const groupOrder: string[] = [];
  const groups = new Map<string, ChangeObject[]>();
  for (const id of ids) {
    const c = changesById.get(id);
    if (!c) continue;
    let list = groups.get(c.path);
    if (!list) {
      list = [];
      groups.set(c.path, list);
      groupOrder.push(c.path);
    }
    list.push(c);
  }
  const outIds: string[] = [];
  const objects: ChangeObject[] = [];
  for (const file of groupOrder) {
    const members = groups.get(file)!;
    if (members.length === 1) {
      outIds.push(members[0].id);
      objects.push(members[0]);
      continue;
    }
    const id = `iso_${hash12(`isolated|${file}`)}`;
    outIds.push(id);
    objects.push(mergeIsolatedFile(file, id, members));
  }
  return { ids: outIds, objects };
}

function mergeIsolatedFile(file: string, id: string, members: ChangeObject[]): ChangeObject {
  const base = members[0];
  const status: ChangeObject['status'] = members.every((m) => m.status === 'added')
    ? 'added'
    : members.every((m) => m.status === 'deleted')
      ? 'deleted'
      : base.status;
  let add = 0;
  let del = 0;
  let rangeStart = Number.POSITIVE_INFINITY;
  let rangeEnd = 0;
  for (const m of members) {
    add += m.stats.add;
    del += m.stats.del;
    rangeStart = Math.min(rangeStart, m.lineRange[0]);
    rangeEnd = Math.max(rangeEnd, m.lineRange[1]);
  }
  const unified: ChangeObject['diff']['unified'] = [];
  const before: ChangeObject['diff']['before'] = [];
  const after: ChangeObject['diff']['after'] = [];
  members.forEach((m, i) => {
    if (i > 0) {
      unified.push({
        t: 'hunk',
        code: `— ${m.kind === 'method' ? m.display : m.display}`,
        spans: null,
      });
    }
    for (const l of m.diff.unified) unified.push({ ...l });
    for (const l of m.diff.before) before.push({ ...l });
    for (const l of m.diff.after) after.push({ ...l });
  });
  return {
    id,
    kind: 'nonmethod',
    status,
    label: file,
    path: file,
    oldPath: members.find((m) => m.oldPath)?.oldPath,
    lineRange: [Number.isFinite(rangeStart) ? rangeStart : 1, Math.max(rangeEnd, 1)],
    stats: { add, del },
    diff: { before, after, unified },
    ownerKind: `孤立文件 · ${members.length} 项孤立变更`,
    owner: '',
    name: path.posix.basename(file.replace(/\\/g, '/')),
    display: file,
    simpleFile: path.posix.basename(file.replace(/\\/g, '/')),
    memberIds: members.map((m) => m.id),
  };
}

function deriveOwnerKind(n: MethodNode): string {
  const ownerSimple = n.ownerChain[n.ownerChain.length - 1] ?? '';
  if (n.name === '<init>') return `${ownerSimple} 构造器`;
  if (/\bstatic\b/.test(n.signature)) return `${ownerSimple} 静态方法`;
  return `${ownerSimple} 类方法`;
}

/* ------------------------------ 配置草稿影响预估 ------------------------------ */

export function previewConfig(bundle: AnalysisBundle, draft: EffectiveConfig): PreviewResult {
  const cfg: EffectiveConfig = { ...cloneConfig(draft) };
  cfg.exclude.asUpstream.patterns = cfg.exclude.asUpstream.patterns.map(normalizePattern);
  cfg.exclude.asChanged.patterns = cfg.exclude.asChanged.patterns.map(normalizePattern);

  const nodesById = new Map(bundle.nodes.map((n) => [n.id, n]));
  const changedNodeIds = new Set<string>();
  for (const c of bundle.changes) if (c.kind === 'method' && c.nodeId && nodesById.has(c.nodeId)) changedNodeIds.add(c.nodeId);

  // 变更对象：asChanged 匹配
  const excludedChangeSamples: PreviewResult['excludedChangeSamples'] = [];
  if (cfg.exclude.asChanged.enabled) {
    for (const c of bundle.changes) {
      const hit = matchAnyPath(cfg.exclude.asChanged.patterns, [c.path, c.oldPath]);
      if (hit.matched && hit.pattern) {
        excludedChangeSamples.push({
          id: c.id,
          display: c.display,
          path: hit.path ?? c.path,
          reason: `匹配 ${hit.pattern}`,
        });
      }
    }
  }

  // 上游调用方：反向闭包内、非变更节点、有出边、匹配 asUpstream
  const hiddenCallerSamples: PreviewResult['hiddenCallerSamples'] = [];
  if (cfg.exclude.asUpstream.enabled && cfg.exclude.asUpstream.patterns.length > 0) {
    // 反向闭包从全部变更方法出发（包含孤立方法，兼容前台测试调用孤立方法的情况）
    const inMap = new Map<string, string[]>();
    for (const e of bundle.edges) {
      if (!inMap.has(e.to)) inMap.set(e.to, []);
      inMap.get(e.to)!.push(e.from);
    }
    const reach = new Set<string>();
    const queue: string[] = [];
    for (const c of changedNodeIds) {
      if (!reach.has(c)) {
        reach.add(c);
        queue.push(c);
      }
    }
    while (queue.length > 0) {
      const v = queue.shift()!;
      for (const u of inMap.get(v) ?? []) {
        if (!reach.has(u)) {
          reach.add(u);
          queue.push(u);
        }
      }
    }
    const outDeg = new Map<string, number>();
    for (const e of bundle.edges) outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + 1);
    for (const n of bundle.nodes) {
      if (!reach.has(n.id) || changedNodeIds.has(n.id)) continue;
      if ((outDeg.get(n.id) ?? 0) === 0) continue;
      const hit = matchAnyPath(cfg.exclude.asUpstream.patterns, [n.head?.path ?? n.base?.path]);
      if (hit.matched) {
        hiddenCallerSamples.push({
          nodeId: n.id,
          display: n.display,
          path: hit.path ?? (n.head ?? n.base)!.path,
          line: (n.head ?? n.base)!.startLine,
        });
      }
    }
  }

  return {
    hiddenCallers: hiddenCallerSamples.length,
    hiddenCallerIds: hiddenCallerSamples.map((s) => s.nodeId).sort(),
    hiddenCallerSamples: hiddenCallerSamples.sort((a, b) => cmp(a.display, b.display)),
    excludedChanges: excludedChangeSamples.length,
    excludedChangeIds: excludedChangeSamples.map((s) => s.id).sort(),
    excludedChangeSamples: excludedChangeSamples.sort((a, b) => cmp(a.display, b.display)),
  };
}

export function initialConfig(): EffectiveConfig {
  return defaultConfig();
}

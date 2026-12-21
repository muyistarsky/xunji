/**
 * 画布布局：确定性分层（SCC 凝聚 → 最长路径分层 → 行位分配）+ 边路由 + 覆盖物定位。
 * 不依赖 DOM / 视口尺寸，仅由 ViewModel 决定，保证同输入同输出。
 */
import type { FoldBucket, ViewModel, ViewModelEdge, ViewModelNode } from '../core/types.js';
import { textWidth, uniq } from './format.js';

export const NODE_W = 236;
export const NODE_H = 68;
export const BUCKET_W = 212;
export const COL_STEP = 288;
export const ROW_STEP = 132;
export const ORIGIN_X = 28;
export const ORIGIN_Y = 26;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedNode extends Box {
  id: string;
  layer: number;
  row: number;
}

export interface PlacedBucket extends Box {
  bucket: FoldBucket;
  layer: number;
  row: number;
}

export interface PlacedPill extends Box {
  label: string;
  kind: 'base' | 'head' | 'union';
  nodeIds: string[];
}

export interface BoundaryChip {
  key: string;
  nodeId: string;
  x: number;
  y: number;
  w: number;
  text: string;
  kind: 'hidden' | 'revealed';
  allHidden: boolean;
  hiddenCallerIds: string[];
  tempCallerIds: string[];
}

export interface CollapseChip {
  x: number;
  y: number;
  label: string;
  count: number;
}

export interface EdgeLabel {
  edgeId: string;
  x: number;
  y: number;
  text: string;
  cls: string;
}

export interface GraphLayout {
  width: number;
  height: number;
  nodes: Map<string, PlacedNode>;
  buckets: PlacedBucket[];
  bucketRoutes: Map<string, string>;
  pills: PlacedPill[];
  chips: BoundaryChip[];
  collapseChip: CollapseChip | null;
  edgeRoutes: Map<string, string>;
  edgeLabels: EdgeLabel[];
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* ------------------------------ SCC ------------------------------ */

interface SccResult {
  comps: string[][];
  compOf: Map<string, number>;
}

function tarjan(nodes: string[], out: Map<string, string[]>): SccResult {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const comps: string[][] = [];
  const compOf = new Map<string, number>();

  const strong = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of out.get(v) ?? []) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      const cid = comps.length;
      comps.push(comp);
      for (const w of comp) compOf.set(w, cid);
    }
  };

  for (const v of nodes) if (!idx.has(v)) strong(v);
  return { comps, compOf };
}

/* ------------------------------ 布局 ------------------------------ */

export function computeLayout(vm: ViewModel): GraphLayout {
  const nodeById = new Map<string, ViewModelNode>(vm.nodes.map((n) => [n.id, n]));
  const ids = vm.nodes.map((n) => n.id);
  const labelOf = (id: string): string => nodeById.get(id)?.display ?? id;

  const out = new Map<string, string[]>();
  const inc = new Map<string, string[]>();
  for (const id of ids) {
    out.set(id, []);
    inc.set(id, []);
  }
  const selfLoop = new Set<string>();
  for (const e of vm.edges) {
    if (!nodeById.has(e.from) || !nodeById.has(e.to)) continue;
    if (e.from === e.to) {
      selfLoop.add(e.from);
      continue;
    }
    const o = out.get(e.from)!;
    if (!o.includes(e.to)) o.push(e.to);
    const i = inc.get(e.to)!;
    if (!i.includes(e.from)) i.push(e.from);
  }
  for (const id of ids) {
    out.get(id)!.sort((a, b) => cmpStr(labelOf(a), labelOf(b)) || cmpStr(a, b));
    inc.get(id)!.sort((a, b) => cmpStr(labelOf(a), labelOf(b)) || cmpStr(a, b));
  }

  const { comps, compOf } = tarjan(ids, out);
  const compCount = comps.length;
  for (const c of comps) c.sort((a, b) => cmpStr(labelOf(a), labelOf(b)) || cmpStr(a, b));

  const compSucc: Set<number>[] = comps.map(() => new Set<number>());
  const compPreds: Set<number>[] = comps.map(() => new Set<number>());
  for (const e of vm.edges) {
    if (e.from === e.to) continue;
    const ca = compOf.get(e.from);
    const cb = compOf.get(e.to);
    if (ca === undefined || cb === undefined || ca === cb) continue;
    compSucc[ca].add(cb);
    compPreds[cb].add(ca);
  }

  const bucketTargets = new Set(
    vm.foldBuckets.map((b) => b.targetNodeId).filter((id) => nodeById.has(id)),
  );

  // 最长路径分层（Kahn 拓扑序）；带折叠桶的目标层至少为 1，让计数节点占它左侧一列
  const baseLayer = new Array<number>(compCount).fill(0);
  const indeg = compPreds.map((s) => s.size);
  const ready: number[] = [];
  for (let c = 0; c < compCount; c++) {
    if (comps[c].some((id) => bucketTargets.has(id))) baseLayer[c] = 1;
    if (indeg[c] === 0) ready.push(c);
  }
  const compKey = (c: number): string => labelOf(comps[c][0]);
  while (ready.length > 0) {
    ready.sort((a, b) => cmpStr(compKey(a), compKey(b)));
    const c = ready.shift()!;
    const succ = [...compSucc[c]].sort((a, b) => cmpStr(compKey(a), compKey(b)));
    for (const d of succ) {
      baseLayer[d] = Math.max(baseLayer[d], baseLayer[c] + 1);
      indeg[d]--;
      if (indeg[d] === 0) ready.push(d);
    }
  }

  const cyclic = comps.map((c, i) => c.length > 1 || c.some((id) => selfLoop.has(id)));

  // 环成员按环上行走顺序排列：主成员（有环外入边最多者）在前
  const orderCycleMembers = (comp: number, members: string[]): string[] => {
    if (members.length <= 1) return members;
    let primary = members[0];
    let best = -1;
    for (const id of members) {
      const ext = (inc.get(id) ?? []).filter((u) => compOf.get(u) !== comp).length;
      if (ext > best) {
        best = ext;
        primary = id;
      }
    }
    const ordered = [primary];
    const inComp = new Set(members);
    let cur = primary;
    while (ordered.length < members.length) {
      const cands = (out.get(cur) ?? []).filter((w) => inComp.has(w) && !ordered.includes(w));
      const next = cands[0] ?? members.find((id) => !ordered.includes(id))!;
      ordered.push(next);
      cur = next;
    }
    return ordered;
  };

  interface Unit {
    comp: number;
    members: string[];
    primaryLayer: number;
    cycles: boolean;
  }
  const units: Unit[] = comps.map((c, i) => {
    const multi = cyclic[i] && c.length > 1;
    return {
      comp: i,
      members: multi ? orderCycleMembers(i, c) : c,
      primaryLayer: baseLayer[i],
      cycles: multi,
    };
  });

  const occ = new Map<number, Set<number>>();
  const layerRows = (layer: number): Set<number> => {
    let s = occ.get(layer);
    if (!s) {
      s = new Set<number>();
      occ.set(layer, s);
    }
    return s;
  };
  const isFree = (layer: number, row: number): boolean => row >= 0 && !layerRows(layer).has(row);
  const nearestFree = (layer: number, desired: number): number => {
    const d0 = Math.max(0, Math.round(desired));
    if (isFree(layer, d0)) return d0;
    for (let d = 1; d < 240; d++) {
      if (isFree(layer, d0 + d)) return d0 + d;
      if (d0 - d >= 0 && isFree(layer, d0 - d)) return d0 - d;
    }
    return d0;
  };

  const placed = new Map<string, { layer: number; row: number }>();
  const place = (id: string, layer: number, row: number): void => {
    placed.set(id, { layer, row });
    layerRows(layer).add(row);
  };

  const maxLayer = units.reduce((m, u) => Math.max(m, u.primaryLayer), 0);
  for (let L = 0; L <= maxLayer; L++) {
    const layerUnits = units.filter((u) => u.primaryLayer === L);
    const plans = layerUnits.map((u) => {
      const predRows: number[] = [];
      for (const m of u.members) {
        for (const p of inc.get(m) ?? []) {
          if (u.members.includes(p)) continue;
          const pp = placed.get(p);
          if (pp && pp.layer <= L) predRows.push(pp.row);
        }
      }
      predRows.sort((a, b) => a - b);
      const desired = predRows.length ? predRows[Math.floor(predRows.length / 2)] : 0;
      return { u, desired };
    });
    plans.sort(
      (a, b) =>
        a.desired - b.desired ||
        cmpStr(labelOf(a.u.members[0]), labelOf(b.u.members[0])) ||
        cmpStr(a.u.members[0], b.u.members[0]),
    );
    for (const { u, desired } of plans) {
      if (!u.cycles) {
        const id = u.members[0];
        place(id, L, nearestFree(L, desired));
        continue;
      }
      const [primary, ...rest] = u.members;
      const rowP = nearestFree(L, desired);
      place(primary, L, rowP);
      rest.forEach((id, k) => {
        const i = k + 1;
        const odd = i % 2 === 1;
        const targetLayer = odd ? L : Math.max(0, L - 1);
        const targetRow = rowP + (odd ? (i + 1) / 2 : Math.floor(i / 2));
        place(id, targetLayer, nearestFree(targetLayer, targetRow));
      });
    }
  }

  /* --- 折叠计数桶：放在目标左侧一列、对齐目标行 --- */
  const buckets: PlacedBucket[] = [];
  for (const b of vm.foldBuckets) {
    const t = placed.get(b.targetNodeId);
    if (!t) continue;
    const layer = Math.max(0, t.layer - 1);
    const row = nearestFree(layer, t.row);
    layerRows(layer).add(row);
    buckets.push({
      bucket: b,
      layer,
      row,
      x: ORIGIN_X + layer * COL_STEP,
      y: ORIGIN_Y + row * ROW_STEP,
      w: BUCKET_W,
      h: NODE_H,
    });
  }

  const nodes = new Map<string, PlacedNode>();
  for (const [id, p] of placed) {
    nodes.set(id, {
      id,
      layer: p.layer,
      row: p.row,
      x: ORIGIN_X + p.layer * COL_STEP,
      y: ORIGIN_Y + p.row * ROW_STEP,
      w: NODE_W,
      h: NODE_H,
    });
  }

  /* --- 边路由 --- */
  const edgeRoutes = new Map<string, string>();
  const edgeLabels: EdgeLabel[] = [];
  let extraBottom = 0;

  /* 正交折线路由：所有连线横平竖直，拐点落在列间 / 行间通道 */
  const routeFor = (a: PlacedNode, b: PlacedNode): { d: string; lx: number; ly: number } => {
    const acy = a.y + a.h / 2;
    const bcy = b.y + b.h / 2;
    if (a.id === b.id) {
      const x = a.x + a.w;
      const d = `M ${x} ${acy - 10} H ${x + 26} V ${acy + 10} H ${x + 3}`;
      return { d, lx: x + 46, ly: acy };
    }
    if (b.layer > a.layer) {
      const x1 = a.x + a.w;
      const y1 = acy;
      const x2 = b.x - 3;
      const y2 = bcy;
      if (Math.abs(y1 - y2) < 0.5) {
        return { d: `M ${x1} ${y1} H ${x2}`, lx: (x1 + x2) / 2, ly: y1 - 11 };
      }
      const midX = Math.round(x1 + (x2 - x1) / 2);
      return {
        d: `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`,
        lx: midX,
        ly: (y1 + y2) / 2,
      };
    }
    if (b.layer === a.layer) {
      const x1 = a.x + a.w / 2;
      const x2 = b.x + b.w / 2;
      if (b.row > a.row) {
        const y1 = a.y + a.h;
        const y2 = b.y - 3;
        if (Math.abs(x1 - x2) < 0.5) {
          return { d: `M ${x1} ${y1} V ${y2}`, lx: x1 + 26, ly: (y1 + y2) / 2 };
        }
        const midY = Math.round(y1 + (y2 - y1) / 2);
        return {
          d: `M ${x1} ${y1} V ${midY} H ${x2} V ${y2}`,
          lx: (x1 + x2) / 2,
          ly: midY - 10,
        };
      }
      const y1 = a.y;
      const y2 = b.y + b.h + 3;
      if (Math.abs(x1 - x2) < 0.5) {
        return { d: `M ${x1} ${y1} V ${y2}`, lx: x1 + 26, ly: (y1 + y2) / 2 };
      }
      const midY = Math.round(y1 + (y2 - y1) / 2);
      return {
        d: `M ${x1} ${y1} V ${midY} H ${x2} V ${y2}`,
        lx: (x1 + x2) / 2,
        ly: midY - 10,
      };
    }
    // 回边：从下方通道折线绕回目标底部
    const x1 = a.x + a.w / 2;
    const y1 = a.y + a.h;
    const x2 = b.x + b.w / 2;
    const y2 = b.y + b.h + 3;
    const bulge = Math.round(Math.max(y1, b.y + b.h) + 42);
    extraBottom = Math.max(extraBottom, bulge + 14);
    return {
      d: `M ${x1} ${y1} V ${bulge} H ${x2} V ${y2}`,
      lx: (x1 + x2) / 2,
      ly: bulge - 10,
    };
  };

  const labelForEdge = (
    e: ViewModelEdge,
    r: { lx: number; ly: number },
  ): { text: string; cls: string; x: number; y: number } | null => {
    const parts: string[] = [];
    const cls: string[] = [];
    if (e.temp) {
      parts.push('临时展开');
      cls.push('temp');
    } else {
      const cyc = e.cycle.inBase || e.cycle.inHead || e.cycle.unionOnly;
      if (e.state === 'added') {
        parts.push('+ 新增');
        cls.push('add');
      } else if (e.state === 'removed') {
        parts.push('− 已删除');
        cls.push('del');
      }
      if (cyc) cls.push('cyc');
      if (e.confidence === 'INFERRED') parts.push('推断');
      else if (e.confidence === 'AMBIGUOUS') parts.push('多候选');
      if (cyc) parts.push('↻');
    }
    if (parts.length === 0) return null;
    return { text: parts.join(' · '), cls: cls.join(' '), x: r.lx, y: r.ly };
  };

  for (const e of vm.edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (!a || !b) continue;
    const r = routeFor(a, b);
    edgeRoutes.set(e.id, r.d);
    const lab = labelForEdge(e, r);
    if (lab) edgeLabels.push({ edgeId: e.id, ...lab });
  }

  const bucketRoutes = new Map<string, string>();
  for (const pb of buckets) {
    const t = nodes.get(pb.bucket.targetNodeId);
    if (!t) continue;
    const x1 = pb.x + pb.w;
    const y1 = pb.y + pb.h / 2;
    const x2 = t.x - 3;
    const y2 = t.y + t.h / 2;
    if (Math.abs(y1 - y2) < 0.5) {
      bucketRoutes.set(pb.bucket.targetNodeId, `M ${x1} ${y1} H ${x2}`);
    } else {
      const midX = Math.round(x1 + (x2 - x1) / 2);
      bucketRoutes.set(pb.bucket.targetNodeId, `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`);
    }
  }

  /* --- 调用环标注 --- */
  const pills: PlacedPill[] = [];
  for (const p of vm.cyclePills) {
    const members = p.nodeIds.map((id) => nodes.get(id)).filter((n): n is PlacedNode => !!n);
    if (!members.length) continue;
    const minX = Math.min(...members.map((n) => n.x));
    const maxY = Math.max(...members.map((n) => n.y + n.h));
    pills.push({
      x: minX,
      y: maxY + 46,
      w: Math.max(150, textWidth(p.label, 10) + 26),
      h: 26,
      label: p.label,
      kind: p.kind,
      nodeIds: p.nodeIds,
    });
  }

  /* --- 被排除调用方 chip（隐藏 / 已临时展开） --- */
  const tempByTarget = new Map<string, string[]>();
  for (const e of vm.edges) {
    if (!e.temp) continue;
    const arr = tempByTarget.get(e.to) ?? [];
    arr.push(e.from);
    tempByTarget.set(e.to, arr);
  }
  const boundaryByNode = new Map(vm.boundary.map((b) => [b.nodeId, b]));
  const chips: BoundaryChip[] = [];
  for (const n of vm.nodes) {
    const p = nodes.get(n.id);
    if (!p) continue;
    const b = boundaryByNode.get(n.id);
    const hidden = b ? b.hiddenCallerIds : n.hiddenCallerIds;
    const tempCallers = uniq(tempByTarget.get(n.id) ?? []);
    if (hidden.length === 0 && tempCallers.length === 0) continue;
    if (hidden.length > 0) {
      const allHidden = b ? b.allHidden : n.allUpstreamExcluded;
      const text = `${allHidden ? `${hidden.length} 个上游被排除` : `排除 ${hidden.length} 个上游`} · 展开`;
      chips.push({
        key: `h:${n.id}`,
        nodeId: n.id,
        x: p.x,
        y: p.y + p.h + 8,
        w: textWidth(text, 10) + 42,
        text,
        kind: 'hidden',
        allHidden,
        hiddenCallerIds: hidden,
        tempCallerIds: tempCallers,
      });
    }
    if (tempCallers.length > 0) {
      const text = '已临时展开 · 收起';
      chips.push({
        key: `t:${n.id}`,
        nodeId: n.id,
        x: p.x,
        y: p.y + p.h + 8 + (hidden.length > 0 ? 32 : 0),
        w: textWidth(text, 10) + 40,
        text,
        kind: 'revealed',
        allHidden: false,
        hiddenCallerIds: [],
        tempCallerIds: tempCallers,
      });
    }
  }

  /* --- 收起已展开入口 chip --- */
  let collapseChip: CollapseChip | null = null;
  const userExpanded =
    vm.effective.expandedEntryIds.length > 0 || vm.effective.expandAllEntries;
  if (userExpanded) {
    const col0Nodes = [...nodes.values()].filter((n) => n.layer === 0);
    const col0Buckets = buckets.filter((b) => b.layer === 0);
    const bottom = Math.max(
      ORIGIN_Y,
      ...col0Nodes.map((n) => n.y + n.h),
      ...col0Buckets.map((b) => b.y + b.h),
    );
    const count = vm.entries.filter((e) => e.state === 'expanded').length;
    collapseChip = { x: ORIGIN_X, y: bottom + 12, label: `收起 ${count} 个入口`, count };
  }

  /* --- 世界尺寸 --- */
  let maxX = 0;
  let maxY = extraBottom;
  const bump = (r: number, b: number): void => {
    maxX = Math.max(maxX, r);
    maxY = Math.max(maxY, b);
  };
  for (const n of nodes.values()) bump(n.x + n.w, n.y + n.h);
  for (const b of buckets) bump(b.x + b.w, b.y + b.h);
  for (const p of pills) bump(p.x + p.w, p.y + p.h);
  for (const c of chips) bump(c.x + c.w, c.y + 26);
  if (collapseChip) bump(collapseChip.x + textWidth(collapseChip.label, 10.5) + 46, collapseChip.y + 28);
  for (const l of edgeLabels) {
    bump(l.x + textWidth(l.text, 9.5) / 2 + 12, l.y + 12);
  }
  const width = Math.max(760, maxX + 32);
  const height = Math.max(420, maxY + 34);

  return {
    width,
    height,
    nodes,
    buckets,
    bucketRoutes,
    pills,
    chips,
    collapseChip,
    edgeRoutes,
    edgeLabels,
  };
}

/* ------------------------------ 入口高亮 ------------------------------ */

export interface Highlight {
  nodes: Set<string>;
  edges: Set<string>;
}

export function computeHighlight(vm: ViewModel, rootNodeId: string | null): Highlight | null {
  if (!rootNodeId) return null;
  const entry = vm.entries.find((e) => e.rootNodeId === rootNodeId && e.state !== 'hidden');
  if (!entry) return null;
  const visible = new Set(vm.nodes.map((n) => n.id));
  if (!visible.has(rootNodeId)) return null;
  const allowed = new Set(entry.nodeIds.filter((id) => visible.has(id)));
  allowed.add(rootNodeId);
  const outMap = new Map<string, ViewModelEdge[]>();
  for (const e of vm.edges) {
    if (!allowed.has(e.from) || !allowed.has(e.to)) continue;
    const arr = outMap.get(e.from) ?? [];
    arr.push(e);
    outMap.set(e.from, arr);
  }
  const nodes = new Set<string>([rootNodeId]);
  const edges = new Set<string>();
  const queue = [rootNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const e of outMap.get(cur) ?? []) {
      if (edges.has(e.id)) continue;
      edges.add(e.id);
      if (!nodes.has(e.to)) {
        nodes.add(e.to);
        queue.push(e.to);
      }
    }
  }
  return { nodes, edges };
}

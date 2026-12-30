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
  const inCalls = new Map<string, { from: string; line: number; col: number }[]>();
  for (const id of ids) {
    out.set(id, []);
    inc.set(id, []);
    inCalls.set(id, []);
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
    inCalls.get(e.to)!.push({
      from: e.from,
      line: e.callOrder?.line ?? Number.MAX_SAFE_INTEGER,
      col: e.callOrder?.col ?? Number.MAX_SAFE_INTEGER,
    });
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
      const preds: { row: number; line: number; col: number }[] = [];
      for (const m of u.members) {
        for (const ec of inCalls.get(m) ?? []) {
          if (u.members.includes(ec.from)) continue;
          const pp = placed.get(ec.from);
          if (pp && pp.layer <= L) preds.push({ row: pp.row, line: ec.line, col: ec.col });
        }
      }
      preds.sort((a, b) => a.row - b.row || a.line - b.line || a.col - b.col);
      const mid = preds.length ? preds[Math.floor(preds.length / 2)] : null;
      const desired = mid ? mid.row : 0;
      return {
        u,
        desired,
        callLine: mid ? mid.line : Number.MAX_SAFE_INTEGER,
        callCol: mid ? mid.col : Number.MAX_SAFE_INTEGER,
      };
    });
    // 同一层级内：先贴近调用方所在行；共享同一调用方时按调用点先后（源码行列）自上而下排列
    plans.sort(
      (a, b) =>
        a.desired - b.desired ||
        a.callLine - b.callLine ||
        a.callCol - b.callCol ||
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

  /* --- 边路由：正交折线 + 端口分散 + 重合避让 --- */
  type Pt = { x: number; y: number };
  interface RouteSeg {
    h: boolean;
    c: number;
    a: number;
    b: number;
  }

  const cleanPts = (input: Pt[]): Pt[] => {
    const pts: Pt[] = [];
    for (const raw of input) {
      const p = { x: Math.round(raw.x), y: Math.round(raw.y) };
      const last = pts[pts.length - 1];
      if (last && last.x === p.x && last.y === p.y) continue;
      pts.push(p);
    }
    const out: Pt[] = [];
    for (const p of pts) {
      while (out.length >= 2) {
        const a = out[out.length - 2];
        const b = out[out.length - 1];
        const sameX = a.x === b.x && b.x === p.x;
        const sameY = a.y === b.y && b.y === p.y;
        if (sameX || sameY) out.pop();
        else break;
      }
      out.push(p);
    }
    return out;
  };

  const toSegs = (pts: Pt[]): RouteSeg[] => {
    const out: RouteSeg[] = [];
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1];
      const q = pts[i];
      const dx = Math.abs(p.x - q.x);
      const dy = Math.abs(p.y - q.y);
      if (dx === 0 && dy === 0) continue;
      if (dx >= dy) out.push({ h: true, c: p.y, a: Math.min(p.x, q.x), b: Math.max(p.x, q.x) });
      else out.push({ h: false, c: p.x, a: Math.min(p.y, q.y), b: Math.max(p.y, q.y) });
    }
    return out;
  };

  const toD = (pts: Pt[]): string => {
    let d = `M ${pts[0].x} ${pts[0].y}`;
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const p = pts[i];
      if (p.y === prev.y) d += ` H ${p.x}`;
      else d += ` V ${p.y}`;
    }
    return d;
  };

  const occupied: RouteSeg[] = [];
  interface Obstacle {
    key: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }
  const obstacles: Obstacle[] = [...nodes.values()].map((n) => ({
    key: `n:${n.id}`,
    x: n.x,
    y: n.y,
    w: n.w,
    h: n.h,
  }));
  for (const pb of buckets) {
    obstacles.push({
      key: `b:${pb.bucket.targetNodeId}`,
      x: pb.x,
      y: pb.y,
      w: pb.w,
      h: pb.h,
    });
  }

  const overlapScore = (segs: RouteSeg[]): number => {
    let score = 0;
    for (const s of segs) {
      for (const o of occupied) {
        if (s.h !== o.h) continue;
        if (Math.abs(s.c - o.c) > 0.5) continue;
        const ov = Math.min(s.b, o.b) - Math.max(s.a, o.a);
        if (ov > 0.5) score += ov;
      }
    }
    return score;
  };

  /* 穿过其他节点 / 折叠桶的线段给极高惩罚，优先选择绕开节点的候选路线 */
  const obstaclePenalty = (segs: RouteSeg[], excludeKeys: string[]): number => {
    let penalty = 0;
    for (const s of segs) {
      for (const box of obstacles) {
        if (excludeKeys.includes(box.key)) continue;
        const bx1 = box.x + 2;
        const bx2 = box.x + box.w - 2;
        const by1 = box.y + 2;
        const by2 = box.y + box.h - 2;
        if (s.h) {
          if (s.c <= by1 || s.c >= by2) continue;
          const ov = Math.min(s.b, bx2) - Math.max(s.a, bx1);
          if (ov > 0.5) penalty += 1000 + ov * 20;
        } else {
          if (s.c <= bx1 || s.c >= bx2) continue;
          const ov = Math.min(s.b, by2) - Math.max(s.a, by1);
          if (ov > 0.5) penalty += 1000 + ov * 20;
        }
      }
    }
    return penalty;
  };

  const pickRoute = (candidates: Pt[][], excludeKeys: string[]): { pts: Pt[]; d: string } => {
    let best = candidates[0];
    let bestScore = Number.POSITIVE_INFINITY;
    for (const pts of candidates) {
      const segs = toSegs(pts);
      const score = overlapScore(segs) + obstaclePenalty(segs, excludeKeys);
      if (score === 0) {
        best = pts;
        break;
      }
      if (score < bestScore) {
        best = pts;
        bestScore = score;
      }
    }
    occupied.push(...toSegs(best));
    return { pts: best, d: toD(best) };
  };

  /** 列间通道中心 x（第 g 列与第 g+1 列之间）。 */
  const gapCenterX = (g: number): number => ORIGIN_X + g * COL_STEP + NODE_W + 26;

  const forwardCandidates = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    fromLayer: number,
    toLayer: number,
    fromRow: number,
    toRow: number,
  ): Pt[][] => {
    const cands: Pt[][] = [];
    const gaps: number[] = [];
    if (toLayer > fromLayer) {
      // 优先贴近目标列：跨层边先走到目标前一列再折，避免横穿中间列节点
      for (let g = toLayer - 1; g >= fromLayer; g--) gaps.push(g);
    } else {
      gaps.push(Math.max(0, fromLayer));
    }
    const offs = [0, -6, 6, -12, 12, -18, 18, -22, 22];
    for (const g of gaps) {
      const center = gapCenterX(g);
      for (const off of offs) {
        const cx = center + off;
        cands.push(cleanPts([{ x: x1, y: y1 }, { x: cx, y: y1 }, { x: cx, y: y2 }, { x: x2, y: y2 }]));
      }
    }
    // 行间通道绕行：源侧列间通道下/上到行间空白带，横跨中间列后再折入目标
    const laneRows: number[] = [];
    const rLo = Math.max(0, Math.min(fromRow, toRow) - 1);
    const rHi = Math.max(fromRow, toRow);
    for (let r = rLo; r <= rHi; r++) laneRows.push(r);
    const laneYs = laneRows.map((r) => ORIGIN_Y + r * ROW_STEP + NODE_H + 32);
    const laneOffs = [0, -8, 8, -16, 16];
    const c1Base = gapCenterX(Math.max(0, Math.min(fromLayer, toLayer - 1)));
    const c2Base = gapCenterX(Math.max(0, toLayer - 1));
    for (const laneY of laneYs) {
      for (const o1 of laneOffs) {
        for (const o2 of laneOffs) {
          const c1 = c1Base + o1;
          const c2 = c2Base + o2;
          if (c1 === c2) continue;
          cands.push(
            cleanPts([
              { x: x1, y: y1 },
              { x: c1, y: y1 },
              { x: c1, y: laneY },
              { x: c2, y: laneY },
              { x: c2, y: y2 },
              { x: x2, y: y2 },
            ]),
          );
        }
      }
    }
    // 同通道局部绕行：在列间通道用两条相邻竖线绕开已有水平线（同高直连冲突时必需）
    const laneDeltas = [10, -10, 18, -18, 26, -26, 34, -34];
    for (const g of gaps) {
      const center = gapCenterX(g);
      const pairs: [number, number][] = [
        [center - 8, center + 8],
        [center + 8, center - 8],
      ];
      for (const [c1, c2] of pairs) {
        for (const dy of laneDeltas) {
          const laneY = Math.round(y1 + dy);
          cands.push(
            cleanPts([
              { x: x1, y: y1 },
              { x: c1, y: y1 },
              { x: c1, y: laneY },
              { x: c2, y: laneY },
              { x: c2, y: y2 },
              { x: x2, y: y2 },
            ]),
          );
        }
      }
    }
    return cands;
  };

  const sameLayerCandidates = (x1: number, y1: number, x2: number, y2: number, downward: boolean): Pt[][] => {
    const cands: Pt[][] = [];
    const lo = Math.min(y1, y2);
    const hi = Math.max(y1, y2);
    const base = Math.round((y1 + y2) / 2);
    for (const d of [0, -6, 6, -12, 12, -18, 18, -24, 24, -30, 30]) {
      const my = base + d;
      if (my <= lo + 5 || my >= hi - 5) continue;
      cands.push(cleanPts([{ x: x1, y: y1 }, { x: x1, y: my }, { x: x2, y: my }, { x: x2, y: y2 }]));
    }
    const yStart = y1 + (downward ? 5 : -5);
    const yEnd = y2 + (downward ? -5 : 5);
    for (const dx of [12, -12, 20, -20, 28, -28]) {
      const lx = x1 + dx;
      cands.push(
        cleanPts([
          { x: x1, y: y1 },
          { x: x1, y: yStart },
          { x: lx, y: yStart },
          { x: lx, y: yEnd },
          { x: x2, y: yEnd },
          { x: x2, y: y2 },
        ]),
      );
    }
    if (cands.length === 0) cands.push(cleanPts([{ x: x1, y: y1 }, { x: x2, y: y2 }]));
    return cands;
  };

  const backCandidates = (
    a: PlacedNode,
    b: PlacedNode,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): Pt[][] => {
    const base = Math.round(Math.max(y1, b.y + b.h) + 42);
    const cands: Pt[][] = [];
    const yGapT = b.y + b.h + 24;
    const yGapS = y1 + 10;
    const srcSides = [a.x + a.w + 8, a.x - 8];
    const dstSides = [b.x + b.w + 8, b.x - 8];
    for (let k = 0; k < 24; k++) {
      const by = base + k * 8;
      if (Math.abs(x1 - x2) >= 1) {
        cands.push(cleanPts([{ x: x1, y: y1 }, { x: x1, y: by }, { x: x2, y: by }, { x: x2, y: y2 }]));
      }
      // 源侧先下到行间通道，再经列间通道绕行，避开源列下方的节点
      for (const sx of srcSides) {
        cands.push(
          cleanPts([
            { x: x1, y: y1 },
            { x: x1, y: yGapS },
            { x: sx, y: yGapS },
            { x: sx, y: by },
            { x: x2, y: by },
            { x: x2, y: y2 },
          ]),
        );
        // 目标侧同样从下方行间通道折回底部端口，避开目标列下方的节点
        for (const tx of dstSides) {
          cands.push(
            cleanPts([
              { x: x1, y: y1 },
              { x: x1, y: yGapS },
              { x: sx, y: yGapS },
              { x: sx, y: by },
              { x: tx, y: by },
              { x: tx, y: yGapT },
              { x: x2, y: yGapT },
              { x: x2, y: y2 },
            ]),
          );
        }
      }
    }
    return cands;
  };

  const selfCandidates = (x: number, py: number): Pt[][] =>
    [26, 34, 42, 50].map((out) =>
      cleanPts([
        { x, y: py - 8 },
        { x: x + out, y: py - 8 },
        { x: x + out, y: py + 8 },
        { x: x + 3, y: py + 8 },
      ]),
    );

  /* 端口分配：同一节点同一侧的多条边分散到不同锚点，避免出/入段重合 */
  type EdgeKind = 'self' | 'forward' | 'down' | 'up' | 'back';
  type PortSide = 'left' | 'right' | 'top' | 'bottom';
  const edgeKind = new Map<string, EdgeKind>();
  const portGroups = new Map<string, string[]>();
  const addPort = (nodeId: string, side: PortSide, edgeId: string): void => {
    const key = `${nodeId}:${side}`;
    const arr = portGroups.get(key);
    if (arr) arr.push(edgeId);
    else portGroups.set(key, [edgeId]);
  };
  for (const e of vm.edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (!a || !b) continue;
    if (a.id === b.id) {
      edgeKind.set(e.id, 'self');
      addPort(a.id, 'right', e.id);
    } else if (b.layer > a.layer) {
      edgeKind.set(e.id, 'forward');
      addPort(a.id, 'right', e.id);
      addPort(b.id, 'left', e.id);
    } else if (b.layer === a.layer) {
      if (b.row > a.row) {
        edgeKind.set(e.id, 'down');
        addPort(a.id, 'bottom', e.id);
        addPort(b.id, 'top', e.id);
      } else {
        edgeKind.set(e.id, 'up');
        addPort(a.id, 'top', e.id);
        addPort(b.id, 'bottom', e.id);
      }
    } else {
      edgeKind.set(e.id, 'back');
      addPort(a.id, 'bottom', e.id);
      addPort(b.id, 'bottom', e.id);
    }
  }
  for (const list of portGroups.values()) list.sort();

  const portOff = (nodeId: string, side: PortSide, edgeId: string): number => {
    const list = portGroups.get(`${nodeId}:${side}`) ?? [edgeId];
    const n = list.length;
    if (n <= 1) return 0;
    const idx = Math.max(0, list.indexOf(edgeId));
    const vertical = side === 'left' || side === 'right';
    const maxSpread = vertical ? 24 : 90;
    const cap = vertical ? 10 : 22;
    const step = Math.min(cap, Math.floor((2 * maxSpread) / (n - 1)));
    return Math.round(-((n - 1) * step) / 2 + idx * step);
  };

  let routeMaxY = 0;
  const noteMaxY = (pts: Pt[]): void => {
    for (const p of pts) routeMaxY = Math.max(routeMaxY, p.y + 14);
  };

  /* --- 折叠桶连线：先路由，让普通边避开桶线 --- */
  const bucketRoutes = new Map<string, string>();
  const usedLeftYs = new Map<string, Set<number>>();
  for (const e of vm.edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (!a || !b || a.id === b.id || b.layer <= a.layer) continue;
    const y = Math.round(b.y + b.h / 2 + portOff(b.id, 'left', e.id));
    let set = usedLeftYs.get(b.id);
    if (!set) {
      set = new Set<number>();
      usedLeftYs.set(b.id, set);
    }
    set.add(y);
  }
  for (const pb of buckets) {
    const t = nodes.get(pb.bucket.targetNodeId);
    if (!t) continue;
    const used = usedLeftYs.get(t.id) ?? new Set<number>();
    const centerY = t.y + t.h / 2;
    let off = 0;
    for (const cand of [0, 8, -8, 16, -16, 22, -22]) {
      if (!used.has(Math.round(centerY + cand))) {
        off = cand;
        break;
      }
    }
    const x1 = pb.x + pb.w;
    const y1 = pb.y + pb.h / 2;
    const x2 = t.x - 3;
    const y2 = Math.round(centerY + off);
    const r = pickRoute(forwardCandidates(x1, y1, x2, y2, pb.layer, t.layer, pb.row, t.row), [
      `b:${pb.bucket.targetNodeId}`,
      `n:${t.id}`,
    ]);
    bucketRoutes.set(pb.bucket.targetNodeId, r.d);
    noteMaxY(r.pts);
  }

  /* --- 边路由（避让已占用线段） --- */
  const edgeRoutes = new Map<string, string>();
  const edgeLabels: EdgeLabel[] = [];

  const anchorFor = (pts: Pt[]): { lx: number; ly: number } => {
    const segs = toSegs(pts);
    let best = segs[0];
    let bestLen = -1;
    for (const s of segs) {
      const len = s.b - s.a;
      if (len > bestLen) {
        best = s;
        bestLen = len;
      }
    }
    if (best.h) return { lx: Math.round((best.a + best.b) / 2), ly: best.c - 10 };
    return { lx: best.c, ly: Math.round((best.a + best.b) / 2) };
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
    const kind = edgeKind.get(e.id) ?? (a.id === b.id ? 'self' : 'forward');
    let cands: Pt[][];
    if (kind === 'self') {
      const x = a.x + a.w;
      const py = Math.round(a.y + a.h / 2 + portOff(a.id, 'right', e.id));
      cands = selfCandidates(x, py);
    } else if (kind === 'forward') {
      const y1 = Math.round(a.y + a.h / 2 + portOff(a.id, 'right', e.id));
      const y2 = Math.round(b.y + b.h / 2 + portOff(b.id, 'left', e.id));
      cands = forwardCandidates(a.x + a.w, y1, b.x - 3, y2, a.layer, b.layer, a.row, b.row);
    } else if (kind === 'down') {
      const x1 = Math.round(a.x + a.w / 2 + portOff(a.id, 'bottom', e.id));
      const x2 = Math.round(b.x + b.w / 2 + portOff(b.id, 'top', e.id));
      cands = sameLayerCandidates(x1, a.y + a.h, x2, b.y - 3, true);
    } else if (kind === 'up') {
      const x1 = Math.round(a.x + a.w / 2 + portOff(a.id, 'top', e.id));
      const x2 = Math.round(b.x + b.w / 2 + portOff(b.id, 'bottom', e.id));
      cands = sameLayerCandidates(x1, a.y, x2, b.y + b.h + 3, false);
    } else {
      const x1 = Math.round(a.x + a.w / 2 + portOff(a.id, 'bottom', e.id));
      const x2 = Math.round(b.x + b.w / 2 + portOff(b.id, 'bottom', e.id));
      cands = backCandidates(a, b, x1, a.y + a.h, x2, b.y + b.h + 3);
    }
    const r = pickRoute(cands, [`n:${a.id}`, `n:${b.id}`]);
    edgeRoutes.set(e.id, r.d);
    noteMaxY(r.pts);
    const lab = labelForEdge(e, anchorFor(r.pts));
    if (lab) edgeLabels.push({ edgeId: e.id, ...lab });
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
  let maxY = routeMaxY;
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

/** 确定性 Tarjan SCC（迭代实现，不递归爆栈；节点按 UTF-16 排序遍历）。 */

export interface SccResult {
  /** 节点 → 组件下标 */
  compOf: Map<string, number>;
  /** 组件列表（每个组件内节点按字典序排序） */
  comps: string[][];
}

export function tarjanScc(nodes: Iterable<string>, edges: { from: string; to: string }[]): SccResult {
  const nodeSet = new Set(nodes);
  const adj = new Map<string, string[]>();
  const selfLoops = new Set<string>();
  for (const n of nodeSet) adj.set(n, []);
  for (const e of edges) {
    if (!nodeSet.has(e.from) || !nodeSet.has(e.to)) continue;
    if (e.from === e.to) selfLoops.add(e.from);
    adj.get(e.from)!.push(e.to);
  }
  for (const arr of adj.values()) arr.sort();
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const compOf = new Map<string, number>();
  const comps: string[][] = [];
  let idx = 0;

  const strongConnect = (start: string) => {
    const callStack: { v: string; i: number }[] = [{ v: start, i: 0 }];
    index.set(start, idx);
    low.set(start, idx);
    idx++;
    stack.push(start);
    onStack.add(start);
    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const v = frame.v;
      const neighbors = adj.get(v)!;
      if (frame.i < neighbors.length) {
        const w = neighbors[frame.i++];
        if (!index.has(w)) {
          index.set(w, idx);
          low.set(w, idx);
          idx++;
          stack.push(w);
          onStack.add(w);
          callStack.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v)!, index.get(w)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          low.set(parent, Math.min(low.get(parent)!, low.get(v)!));
        }
        if (low.get(v) === index.get(v)) {
          const comp: string[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
            if (w === v) break;
          }
          comp.sort();
          const id = comps.length;
          comps.push(comp);
          for (const w of comp) compOf.set(w, id);
        }
      }
    }
  };

  for (const n of [...nodeSet].sort()) if (!index.has(n)) strongConnect(n);
  return { compOf, comps };
}

/**
 * 返回每个节点所属的「成环 SCC」编号（大小 > 1 的 SCC 或含自环的 SCC）；非成环节点不在 map 中。
 */
export function computeCyclicScc(nodes: Set<string>, edges: { from: string; to: string }[]): Map<string, number> {
  const selfLoops = new Set<string>();
  for (const e of edges) if (e.from === e.to) selfLoops.add(e.from);
  const { compOf, comps } = tarjanScc(nodes, edges);
  const out = new Map<string, number>();
  comps.forEach((comp, id) => {
    if (comp.length > 1 || selfLoops.has(comp[0])) {
      for (const n of comp) out.set(n, id);
    }
  });
  return out;
}

export function cyclicSccList(nodes: Iterable<string>, edges: { from: string; to: string }[]): string[][] {
  const nodeSet = new Set(nodes);
  const selfLoops = new Set<string>();
  for (const e of edges) if (e.from === e.to && nodeSet.has(e.from)) selfLoops.add(e.from);
  const { comps } = tarjanScc(nodeSet, edges);
  return comps.filter((comp) => comp.length > 1 || selfLoops.has(comp[0]));
}

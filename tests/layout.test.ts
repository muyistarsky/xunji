import { describe, expect, it } from 'vitest';
import { computeLayout } from '../src/web/layout.js';
import type { ViewModel } from '../src/core/types.js';

interface Seg {
  h: boolean;
  c: number;
  a: number;
  b: number;
}

function parseSegments(d: string): Seg[] {
  const toks = d.match(/[MHV]|-?\d+(?:\.\d+)?/g) ?? [];
  const out: Seg[] = [];
  let x = 0;
  let y = 0;
  let i = 0;
  while (i < toks.length) {
    const cmd = toks[i++];
    if (cmd === 'M') {
      x = Number(toks[i++]);
      y = Number(toks[i++]);
    } else if (cmd === 'H') {
      const nx = Number(toks[i++]);
      out.push({ h: true, c: y, a: Math.min(x, nx), b: Math.max(x, nx) });
      x = nx;
    } else if (cmd === 'V') {
      const ny = Number(toks[i++]);
      out.push({ h: false, c: x, a: Math.min(y, ny), b: Math.max(y, ny) });
      y = ny;
    }
  }
  return out;
}

function overlapPairs(routes: Map<string, string>): string[] {
  const entries = [...routes.entries()].map(([id, d]) => ({ id, segs: parseSegments(d) }));
  const out: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      for (const s of entries[i].segs) {
        for (const o of entries[j].segs) {
          if (s.h !== o.h || Math.abs(s.c - o.c) > 0.5) continue;
          const ov = Math.min(s.b, o.b) - Math.max(s.a, o.a);
          if (ov > 0.5) out.push(`${entries[i].id}×${entries[j].id}@${s.h ? 'H' : 'V'}${s.c}:${ov}`);
        }
      }
    }
  }
  return out;
}

function fakeVm(): ViewModel {
  const mkNode = (id: string, display: string) => ({
    id,
    display,
    changeId: '',
    output: [],
    input: [],
    hiddenCallerIds: [],
    allUpstreamExcluded: false,
  });
  const edges: ViewModel['edges'] = [];
  const add = (from: string, to: string, id: string): void => {
    edges.push({
      id,
      from,
      to,
      state: 'existing',
      confidence: 'EXTRACTED',
      cycle: { inBase: false, inHead: false, unionOnly: false },
      temp: false,
      siteChanged: false,
      strategies: [],
    });
  };
  const nodes = [
    mkNode('n:s1', 's1'),
    mkNode('n:s2', 's2'),
    mkNode('n:s3', 's3'),
    mkNode('n:m1', 'm1'),
    mkNode('n:m2', 'm2'),
    mkNode('n:m3', 'm3'),
    mkNode('n:t1', 't1'),
    mkNode('n:t2', 't2'),
  ];
  // 扇出 / 交叉 / 同层与回边混合
  const extraTarget: Record<string, string> = { s1: 'm2', s2: 'm3', s3: 'm1' };
  for (const s of ['s1', 's2', 's3']) {
    add(`n:${s}`, 'n:m1', `e:${s}-m1`);
    const other = extraTarget[s];
    if (other !== 'm1') add(`n:${s}`, `n:${other}`, `e:${s}-${other}`);
    add(`n:${s}`, 'n:t1', `e:${s}-t1`);
  }
  add('n:m1', 'n:m2', 'e:m1-m2');
  add('n:m2', 'n:m3', 'e:m2-m3');
  add('n:m1', 'n:m3', 'e:m1-m3');
  add('n:m1', 'n:t1', 'e:m1-t1');
  add('n:m2', 'n:t1', 'e:m2-t1');
  add('n:m2', 'n:t2', 'e:m2-t2');
  add('n:m3', 'n:t2', 'e:m3-t2');
  add('n:t2', 'n:m1', 'e:t2-m1'); // 回边
  add('n:m2', 'n:m2', 'e:m2-self'); // 自环
  return {
    nodes,
    edges,
    foldBuckets: [],
    entries: [],
    cyclePills: [],
    boundary: [],
    effective: {
      asUpstream: true,
      asChanged: true,
      upstreamDepth: 2,
      expandedEntryIds: [],
      revealedCallerIds: [],
      revealedChangeIds: [],
      excludedChangeIds: [],
      expandAllEntries: false,
    },
  } as unknown as ViewModel;
}

describe('computeLayout 同层节点按调用顺序排列', () => {
  it('同一调用方调用的同层节点按源码调用先后自上而下排列', () => {
    const mkNode = (id: string, display: string) => ({
      id,
      display,
      changeId: '',
      output: [],
      input: [],
      hiddenCallerIds: [],
      allUpstreamExcluded: false,
    });
    const mkEdge = (from: string, to: string, id: string, line: number, col = 0) => ({
      id,
      from,
      to,
      state: 'existing' as const,
      confidence: 'EXTRACTED' as const,
      cycle: { inBase: false, inHead: false, unionOnly: false },
      temp: false,
      siteChanged: false,
      strategies: [],
      callOrder: { line, col },
    });
    const vm = {
      nodes: [
        mkNode('n:r', 'entry'),
        mkNode('n:z', 'zzz'),
        mkNode('n:m', 'mmm'),
        mkNode('n:a', 'aaa'),
      ],
      // 源码调用顺序：zzz(10) → mmm(20) → aaa(30)，与名称字母顺序完全相反
      edges: [
        mkEdge('n:r', 'n:a', 'e:r-a', 30),
        mkEdge('n:r', 'n:z', 'e:r-z', 10),
        mkEdge('n:r', 'n:m', 'e:r-m', 20),
      ],
      foldBuckets: [],
      entries: [],
      cyclePills: [],
      boundary: [],
      effective: {
        asUpstream: true,
        asChanged: true,
        upstreamDepth: 2,
        expandedEntryIds: [],
        revealedCallerIds: [],
        revealedChangeIds: [],
        excludedChangeIds: [],
        expandAllEntries: false,
      },
    } as unknown as ViewModel;
    const layout = computeLayout(vm);
    const row = (id: string): number => layout.nodes.get(id)!.row;
    expect(layout.nodes.get('n:z')!.layer).toBe(layout.nodes.get('n:a')!.layer);
    expect(row('n:z')).toBeLessThan(row('n:m'));
    expect(row('n:m')).toBeLessThan(row('n:a'));
  });
});

describe('computeLayout 正交折线避让', () => {
  it('所有边路由均为正交折线且互不重合（非共用线）', () => {
    const vm = fakeVm();
    const layout = computeLayout(vm);
    expect(layout.edgeRoutes.size).toBe(vm.edges.length);
    for (const d of layout.edgeRoutes.values()) {
      expect(d).toMatch(/^M[\s\d.-]+([HV][\s\d.-]+)+$/);
    }
    const overlaps = overlapPairs(layout.edgeRoutes);
    expect(overlaps).toEqual([]);
  });

  it('同输入布局与路由结果确定可复现', () => {
    const a = computeLayout(fakeVm());
    const b = computeLayout(fakeVm());
    expect([...a.edgeRoutes.entries()]).toEqual([...b.edgeRoutes.entries()]);
    expect(a.width).toBe(b.width);
    expect(a.height).toBe(b.height);
  });

  it('存在折叠桶时桶连线也参与避让', () => {
    const vm = fakeVm();
    vm.foldBuckets = [{ targetNodeId: 'n:t1', entryIds: ['e1'], count: 2 }];
    const layout = computeLayout(vm);
    const routes = new Map(layout.edgeRoutes);
    for (const [k, v] of layout.bucketRoutes) routes.set(`bucket:${k}`, v);
    const overlaps = overlapPairs(routes);
    expect(overlaps).toEqual([]);
  });
});

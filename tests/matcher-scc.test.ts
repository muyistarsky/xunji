import { describe, expect, it } from 'vitest';
import {
  buildSnapshotGraph,
  canonicalJson,
  computeCyclicScc,
  cyclicSccList,
  hashOf,
  makeNodeId,
  matchMethods,
  parseJavaFile,
  sha256Hex,
  tarjanScc,
} from '../src/core/index.js';

const graphOf = (files: Record<string, string>) =>
  buildSnapshotGraph(
    Object.entries(files)
      .map(([p, s]) => parseJavaFile(p, s))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
    'head',
  );

describe('matchMethods 跨快照匹配', () => {
  const base = graphOf({
    'a/A.java': `package a;
public class A {
  void over(int a) { }
  void over(int a, int b) { }
  void gone() { }
  void m(int x) { }
}
`,
    'a/C.java': `package a;
public class C { void k() { } }
`,
  });
  const head = graphOf({
    'a/A.java': `package a;
public class A {
  void over(int a) { }
  void over(int a, long b) { }
  void over() { }
  void added() { }
  void m(String x) { }
}
`,
    'a/B.java': `package a;
public class B { void n() { } }
`,
    'a/D.java': `package a;
public class C { void k() { } }
`,
  });
  const renames = new Map<string, string>([['a/C.java', 'a/D.java']]);
  const res = matchMethods(base, head, renames);

  it('文件重命名内的方法沿用旧路径信息并配对', () => {
    const k = res.pairs.find((p) => p.path === 'a/D.java')!;
    expect(k.existence).toBe('both');
    expect(k.oldPath).toBe('a/C.java');
    expect(k.baseLocalId).toBeDefined();
    expect(k.headLocalId).toBeDefined();
    expect(k.key).toBe('a/D.java#C.k');
  });

  it('新增/删除方法标记 existence 并各自映射到节点', () => {
    const gone = res.pairs.find((p) => p.name === 'gone')!;
    expect(gone.existence).toBe('deleted');
    expect(gone.headLocalId).toBeUndefined();
    expect(res.baseToNode.get(gone.baseLocalId!)).toBe(gone.id);
    const added = res.pairs.find((p) => p.name === 'added')!;
    expect(added.existence).toBe('added');
    expect(added.baseLocalId).toBeUndefined();
    expect(res.headToNode.get(added.headLocalId!)).toBe(added.id);
    const b = res.pairs.find((p) => p.path === 'a/B.java')!;
    expect(b.existence).toBe('added');
    expect(b.display).toBe('B.n');
  });

  it('参数类型变化仍是同一节点', () => {
    const m = res.pairs.find((p) => p.name === 'm')!;
    expect(m.existence).toBe('both');
    expect(m.baseMethod!.params[0].type).toBe('int');
    expect(m.headMethod!.params[0].type).toBe('String');
    expect(m.key).toBe('a/A.java#A.m');
  });

  it('同名重载按 startByte 稳定编号 #overload0/1/2', () => {
    const overs = res.pairs.filter((p) => p.path === 'a/A.java' && p.name === 'over');
    expect(overs.map((p) => p.key)).toEqual([
      'a/A.java#A.over#overload0',
      'a/A.java#A.over#overload1',
      'a/A.java#A.over#overload2',
    ]);
    // overload0: over(int) 两侧都在；overload1: 参数个数相同 → 配成修改；overload2: 新增
    expect(overs[0].existence).toBe('both');
    expect(overs[1].existence).toBe('both');
    expect(overs[1].baseMethod!.params[1].type).toBe('int');
    expect(overs[1].headMethod!.params[1].type).toBe('long');
    expect(overs[2].existence).toBe('added');
  });

  it('节点 ID 由 key 哈希得到且稳定', () => {
    for (const p of res.pairs) {
      expect(p.id).toMatch(/^m_[0-9a-f]{12}$/);
      expect(p.id).toBe(makeNodeId(p.key));
      expect(res.pairByNode.get(p.id)).toBe(p);
    }
    expect(new Set(res.pairs.map((p) => p.id)).size).toBe(res.pairs.length);
    // 与调用顺序无关
    const again = matchMethods(base, head, renames);
    expect(again.pairs.map((p) => p.id)).toEqual(res.pairs.map((p) => p.id));
  });

  it('相同 owner/name 不同文件互不干扰', () => {
    const g1 = graphOf({ 'x/F.java': 'class F { void run() { } }' });
    const g2 = graphOf({ 'y/F.java': 'class F { void run() { } }' });
    const m = matchMethods(g1, g2, new Map());
    // 旧文件被删除、新文件为新增，不会误配
    expect(m.pairs.filter((p) => p.existence === 'deleted').length).toBe(1);
    expect(m.pairs.filter((p) => p.existence === 'added').length).toBe(1);
  });
});

describe('Tarjan SCC', () => {
  const nodes = ['a', 'b', 'c', 'd', 'e'];
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'c', to: 'a' },
    { from: 'c', to: 'd' },
    { from: 'd', to: 'd' },
    { from: 'e', to: 'd' },
  ];

  it('识别互相可达的分量（含自环），组件内节点按字典序排序', () => {
    const scc = tarjanScc(nodes, edges);
    const compOfA = scc.compOf.get('a')!;
    expect(scc.compOf.get('b')).toBe(compOfA);
    expect(scc.compOf.get('c')).toBe(compOfA);
    expect(scc.comps[compOfA]).toEqual(['a', 'b', 'c']);
    expect(scc.comps[scc.compOf.get('d')!]).toEqual(['d']);
    expect(scc.comps[scc.compOf.get('e')!]).toEqual(['e']);
    expect(scc.comps.length).toBe(3);
  });

  it('computeCyclicScc 只包含成环分量（大小 > 1 或自环）', () => {
    const cyc = computeCyclicScc(new Set(nodes), edges);
    expect([...cyc.keys()].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(cyc.get('a')).toBe(cyc.get('b'));
    expect(cyc.get('a')).toBe(cyc.get('c'));
    expect(cyc.has('e')).toBe(false);
  });

  it('cyclicSccList 返回全部成环组件', () => {
    const list = cyclicSccList(nodes, edges).map((c) => [...c].sort());
    expect(list).toEqual([['d'], ['a', 'b', 'c']]);
    expect(cyclicSccList(['p', 'q'], [{ from: 'p', to: 'q' }])).toEqual([]);
  });

  it('忽略端点不在节点集内的边', () => {
    const scc = tarjanScc(['a', 'b'], [{ from: 'a', to: 'zzz' }, { from: 'zzz', to: 'a' }]);
    expect(scc.comps.length).toBe(2);
    expect(cyclicSccList(['a', 'b'], [{ from: 'a', to: 'zzz' }, { from: 'zzz', to: 'a' }])).toEqual([]);
  });

  it('确定性：同样输入两次结果一致', () => {
    const a = JSON.stringify(tarjanScc(nodes, edges));
    const b = JSON.stringify(tarjanScc([...nodes].reverse(), [...edges].reverse()));
    expect(a).toBe(b);
  });
});

describe('canonicalJson / hashOf', () => {
  it('canonicalJson 深度按键排序', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 0, y: 1 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,{"y":1,"z":0}]},"b":1}',
    );
    expect(canonicalJson({ z: 1, a: 2 })).toBe(canonicalJson({ a: 2, z: 1 }));
    // 数组保持顺序
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  it('hashOf / sha256Hex 稳定且不同输入不同哈希', () => {
    const h1 = hashOf({ a: 1, b: 'x' });
    const h2 = hashOf({ b: 'x', a: 1 });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOf({ a: 2, b: 'x' })).not.toBe(h1);
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

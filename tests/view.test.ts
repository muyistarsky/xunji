import { describe, expect, it } from 'vitest';
import {
  buildViewModel,
  canonicalJson,
  defaultConfig,
  previewConfig,
  type AnalysisBundle,
  type CallEdge,
  type CallEvidence,
  type ChangeObject,
  type EffectiveConfig,
  type MethodNode,
  type SnapshotMethod,
  type ViewSession,
} from '../src/core/index.js';

/* ------------------------------ 最小 bundle 构造器 ------------------------------ */

function snap(path: string, owner: string, name: string, line = 1): SnapshotMethod {
  return {
    path,
    ownerChain: owner.split('.'),
    name,
    startByte: line * 100,
    endByte: line * 100 + 40,
    startLine: line,
    endLine: line + 4,
    signature: `void ${name}()`,
    fileHash: `h_${path}`,
  };
}

interface NodeSpec {
  path: string;
  owner: string;
  name: string;
  state?: MethodNode['state'];
  side?: 'both' | 'head' | 'base';
  line?: number;
}

function mkNode(id: string, spec: NodeSpec): MethodNode {
  const side = spec.side ?? (spec.state === 'added' ? 'head' : spec.state === 'deleted' ? 'base' : 'both');
  const state = spec.state ?? 'context';
  const line = spec.line ?? 1;
  const base = side === 'head' ? undefined : snap(spec.path, spec.owner, spec.name, line);
  const head = side === 'base' ? undefined : snap(spec.path, spec.owner, spec.name, line);
  return {
    id,
    key: `${spec.path}#${spec.owner}.${spec.name}`,
    state,
    base,
    head,
    display: `${spec.owner}.${spec.name}`,
    signature: `void ${spec.name}()`,
    ownerChain: spec.owner.split('.'),
    name: spec.name,
    ownerKind: `${spec.owner} 类方法`,
  };
}

function mkChange(
  id: string,
  opts: { nodeId?: string; path: string; kind?: 'method' | 'nonmethod'; status?: ChangeObject['status']; add?: number; del?: number; display?: string },
): ChangeObject {
  const kind = opts.kind ?? 'method';
  const status = opts.status ?? 'modified';
  const name = (opts.display ?? 'X.y').split('.').pop()!;
  return {
    id,
    kind,
    nodeId: opts.nodeId,
    status,
    label: opts.display ?? name,
    path: opts.path,
    lineRange: [1, 5],
    stats: { add: opts.add ?? 1, del: opts.del ?? 0 },
    diff: { before: [], after: [], unified: [] },
    ownerKind: '类方法',
    owner: (opts.display ?? 'X.y').split('.')[0],
    name,
    display: opts.display ?? 'X.y',
    simpleFile: opts.path.split('/').pop()!,
  };
}

function mkEdge(
  id: string,
  from: string,
  to: string,
  opts: { state?: CallEdge['state']; confidence?: CallEdge['confidence']; strategy?: string; inBase?: boolean; inHead?: boolean; unionOnly?: boolean } = {},
): CallEdge {
  const confidence = opts.confidence ?? 'EXTRACTED';
  const ev: CallEvidence = {
    snapshot: 'head',
    siteId: `site:${id}`,
    path: 'src/x.java',
    startLine: 1,
    startCol: 1,
    confidence,
    strategy: opts.strategy ?? 'same-class',
  };
  return {
    id,
    from,
    to,
    state: opts.state ?? 'existing',
    confidence,
    cycle: { inBase: !!opts.inBase, inHead: !!opts.inHead, unionOnly: !!opts.unionOnly },
    siteChanged: false,
    evidence: [ev],
  };
}

function mkBundle(parts: { nodes: MethodNode[]; changes: ChangeObject[]; edges: CallEdge[] }): AnalysisBundle {
  return {
    schemaVersion: 1,
    meta: {
      repo: 'demo',
      base: 'b'.repeat(40),
      head: 'h'.repeat(40),
      range: 'base..head',
      baseLabel: 'base',
      headLabel: 'head',
      mergeBase: 'b'.repeat(40),
      toolVersion: '0.1.0',
      grammarVersions: {},
      configHash: 'cfg',
      inputHash: 'inp',
    },
    changes: parts.changes,
    nodes: parts.nodes,
    edges: parts.edges,
    diagnostics: [],
  };
}

/**
 * 基线图：
 *   nR(根, 深度3) → nA(深度2) → nB(中间汇合点, 深度1) → nC(变更方法, 深度0)
 *   nE(test 入口, 深度2) → nB
 *   nD(孤立变更)
 *   cT(generated 非方法变更)
 */
function baseBundle(): AnalysisBundle {
  return mkBundle({
    nodes: [
      mkNode('nA', { path: 'src/A.java', owner: 'A', name: 'run' }),
      mkNode('nB', { path: 'src/B.java', owner: 'B', name: 'mid' }),
      mkNode('nC', { path: 'src/C.java', owner: 'C', name: 'leaf', state: 'modified' }),
      mkNode('nD', { path: 'src/D.java', owner: 'D', name: 'solo', state: 'modified' }),
      mkNode('nE', { path: 'src/test/ETest.java', owner: 'ETest', name: 'entry' }),
      mkNode('nR', { path: 'src/R.java', owner: 'R', name: 'root' }),
    ],
    changes: [
      mkChange('cC', { nodeId: 'nC', path: 'src/C.java', add: 3, del: 1, display: 'C.leaf' }),
      mkChange('cD', { nodeId: 'nD', path: 'src/D.java', add: 2, del: 0, display: 'D.solo' }),
      mkChange('cT', { path: 'src/generated/G.java', kind: 'nonmethod', add: 5, del: 0, display: 'G' }),
    ],
    edges: [
      mkEdge('eAB', 'nA', 'nB'),
      mkEdge('eBC', 'nB', 'nC'),
      mkEdge('eEB', 'nE', 'nB'),
      mkEdge('eRA', 'nR', 'nA'),
    ],
  });
}

function cfg(patch: (c: EffectiveConfig) => void): EffectiveConfig {
  const c = defaultConfig();
  patch(c);
  return c;
}

/** 不排除任何路径的配置：用于与默认 Java 测试排除无关的基线场景。 */
function openCfg(): EffectiveConfig {
  return cfg((c) => {
    c.exclude.asUpstream.patterns = [];
    c.exclude.asChanged.patterns = [];
  });
}

/* ------------------------------ 测试 ------------------------------ */

describe('buildViewModel：节点集、折叠与预算', () => {
  it('默认 K=2：深度 3 的根折叠为计数桶，图内节点不含孤立变更与折叠入口', () => {
    const vm = buildViewModel(baseBundle(), openCfg());
    expect(vm.effective.upstreamDepth).toBe(2);
    expect(vm.nodes.map((n) => n.id)).toEqual(['nA', 'nB', 'nC', 'nE']);
    expect(vm.stats.nodes).toBe(4);
    expect(vm.stats.edges).toBe(3);
    expect(vm.foldBuckets).toEqual([{ targetNodeId: 'nA', entryIds: ['entry:nR'], count: 1 }]);
    const folded = vm.entries.find((e) => e.id === 'entry:nR')!;
    expect(folded).toMatchObject({ state: 'folded', foldedInto: 'nA', depth: 3, kind: 'natural', rootNodeId: 'nR' });
    // nE 是唯一可见的自然根（深度 2）；nA 的上游还有 nR，不是入口
    expect(vm.entries.filter((e) => e.state === 'expanded').map((e) => e.rootNodeId)).toEqual(['nE']);
    expect(vm.budget).toEqual({ overBudget: false, message: null, foldedEntryCount: 1, k: 2 });
    // 孤立变更不进方法图
    expect(vm.nodes.some((n) => n.id === 'nD')).toBe(false);
  });

  it('节点与关系字段：汇合点、入口标记、变更统计与边状态', () => {
    const vm = buildViewModel(baseBundle(), openCfg());
    const byId = new Map(vm.nodes.map((n) => [n.id, n]));
    const a = byId.get('nA')!;
    expect(a.entry).toBe(false);
    expect(a.entryIds).toEqual([]);
    expect(a.isMerge).toBe(false);
    expect(a.state).toBe('context');
    expect(a.ownerKind).toBe('A 类方法');
    expect(a.path).toBe('src/A.java');
    expect(a.fileShort).toBe('A.java');
    expect(a.relations.upstream).toEqual([]);
    expect(a.relations.downstream.map((r) => r.nodeId)).toEqual(['nB']);
    expect(a.relations.downstream[0]).toMatchObject({ edgeId: 'eAB', entry: false, excluded: false, temp: false, strategies: ['same-class'] });

    const b = byId.get('nB')!;
    expect(b.isMerge).toBe(true);
    expect(b.entry).toBe(false);
    expect(b.relations.upstream.map((r) => r.nodeId)).toEqual(['nA', 'nE']);

    const e = byId.get('nE')!;
    expect(e.entry).toBe(true);
    expect(e.entryIds).toEqual(['entry:nE']);
    expect(e.relations.downstream.map((r) => [r.nodeId, r.entry])).toEqual([['nB', false]]);

    const c = byId.get('nC')!;
    expect(c.state).toBe('modified');
    expect(c.changeId).toBe('cC');
    expect(c.stats).toEqual({ add: 3, del: 1 });
    expect(c.side).toBe('both');
    expect(c.relations.upstream.map((r) => r.nodeId)).toEqual(['nB']);
  });

  it('expandAllEntries：全部入口展开，桶消失、节点变多', () => {
    const bundle = baseBundle();
    const focus = buildViewModel(bundle, openCfg());
    const all = buildViewModel(bundle, openCfg(), { expandAllEntries: true });
    expect(all.foldBuckets).toEqual([]);
    expect(all.nodes.map((n) => n.id)).toEqual(['nA', 'nB', 'nC', 'nR', 'nE']);
    expect(all.nodes.length).toBeGreaterThan(focus.nodes.length);
    expect(all.entries.every((e) => e.state === 'expanded')).toBe(true);
    expect(all.stats.edges).toBe(4);
    expect(all.effective.expandAllEntries).toBe(true);
    expect(all.budget.foldedEntryCount).toBe(0);
  });

  it('expandedEntryIds：按入口 ID 单桶展开，foldedInto 消失', () => {
    const vm = buildViewModel(baseBundle(), openCfg(), { expandedEntryIds: ['entry:nR'] });
    expect(vm.nodes.map((n) => n.id)).toEqual(['nA', 'nB', 'nC', 'nR', 'nE']);
    expect(vm.foldBuckets).toEqual([]);
    const g = vm.entries.find((e) => e.id === 'entry:nR')!;
    expect(g.state).toBe('expanded');
    expect(g.foldedInto).toBeUndefined();
    expect(vm.effective.expandedEntryIds).toEqual(['entry:nR']);
    // 未匹配的 ID 被忽略
    const ignored = buildViewModel(baseBundle(), openCfg(), { expandedEntryIds: ['entry:zzz'] });
    expect(ignored.nodes.length).toBe(4);
  });

  it('节点预算：超过 260 个可见节点时提示 overBudget，并把 K 降到 1', () => {
    const nodes: MethodNode[] = [];
    const changes: ChangeObject[] = [];
    const edges: CallEdge[] = [];
    for (let i = 0; i <= 260; i++) {
      nodes.push(mkNode(`n${i}`, { path: `src/T${i}.java`, owner: `T${i}`, name: 'm', state: 'modified', line: i + 1 }));
      changes.push(mkChange(`c${i}`, { nodeId: `n${i}`, path: `src/T${i}.java`, add: 1, del: 0, display: `T${i}.m` }));
      if (i < 260) edges.push(mkEdge(`e${i}`, `n${i}`, `n${i + 1}`));
    }
    const vm = buildViewModel(mkBundle({ nodes, changes, edges }), openCfg());
    expect(vm.stats.nodes).toBe(261);
    expect(vm.budget.overBudget).toBe(true);
    expect(vm.budget.k).toBe(1);
    expect(vm.budget.message).toContain('261 个节点');
    expect(vm.stats.methodsInGraph).toBe(261);
  });
});

describe('buildViewModel：排除规则与临时展开', () => {
  const upCfg = cfg((c) => {
    c.exclude.asUpstream.patterns = ['**/test/**'];
  });

  it('默认配置：Java 默认排除 **/test/**，被排除的入口不出现在入口列表', () => {
    const vm = buildViewModel(baseBundle(), defaultConfig());
    expect(vm.effective.asUpstream).toBe(true);
    expect(vm.config.exclude.asUpstream.patterns).toEqual(['**/test/**']);
    expect(vm.config.exclude.asChanged.patterns).toEqual(['**/test/**']);
    expect(vm.nodes.map((n) => n.id)).toEqual(['nA', 'nB', 'nC']);
    expect(vm.entries.some((e) => e.rootNodeId === 'nE')).toBe(false);
    expect(vm.entries.some((e) => e.state === 'hidden')).toBe(false);
    expect(vm.excluded.callers).toBe(1);
    expect(vm.boundary).toEqual([{ nodeId: 'nB', hiddenCallerIds: ['nE'], allHidden: false }]);
  });

  it('asUpstream：被排除的上游入口不进入口列表，并在下游节点形成边界', () => {
    const vm = buildViewModel(baseBundle(), upCfg);
    expect(vm.nodes.map((n) => n.id)).toEqual(['nA', 'nB', 'nC']);
    expect(vm.effective.asUpstream).toBe(true);
    // 被排除入口不再出现在入口清单，也不提供临时展开
    expect(vm.entries.some((e) => e.id === 'entry:nE' || e.rootNodeId === 'nE')).toBe(false);
    expect(vm.boundary).toEqual([{ nodeId: 'nB', hiddenCallerIds: ['nE'], allHidden: false }]);
    expect(vm.excluded).toEqual({ changes: 0, callers: 1, patterns: ['**/test/**'] });
    expect(vm.stats.excludedCallers).toBe(1);
    const b = vm.nodes.find((n) => n.id === 'nB')!;
    expect(b.hiddenCallerIds).toEqual(['nE']);
    expect(b.boundaryEntry).toBe(false);
    // 隐藏调用方不再出现在可见关系列表中
    expect(b.relations.upstream.map((r) => [r.nodeId, r.excluded])).toEqual([['nA', false]]);
  });

  it('规则关闭时即使有模式也不排除任何调用方', () => {
    const off = cfg((c) => {
      c.exclude.asUpstream = { enabled: false, patterns: ['**/test/**'] };
    });
    const vm = buildViewModel(baseBundle(), off);
    expect(vm.nodes.length).toBe(4);
    expect(vm.entries.some((e) => e.state === 'hidden')).toBe(false);
    expect(vm.effective.asUpstream).toBe(false);
    expect(vm.boundary).toEqual([]);
  });

  it('revealedCallerIds：被排除调用方以 temp 节点临时回到图中，相关边标记 temp', () => {
    const vm = buildViewModel(baseBundle(), upCfg, { revealedCallerIds: ['nE', 'not-matching'] });
    expect(vm.nodes.map((n) => n.id)).toEqual(['nA', 'nB', 'nC', 'nE']);
    const e = vm.nodes.find((n) => n.id === 'nE')!;
    expect(e.temp).toBe(true);
    const g = vm.entries.find((g2) => g2.id === 'entry:nE')!;
    expect(g).toMatchObject({ state: 'expanded', temp: true });
    expect(vm.effective.revealedCallerIds).toEqual(['nE']);
    expect(vm.boundary).toEqual([]);
    const edgeEB = vm.edges.find((ed) => ed.id === 'eEB')!;
    const edgeAB = vm.edges.find((ed) => ed.id === 'eAB')!;
    expect(edgeEB.temp).toBe(true);
    expect(edgeAB.temp).toBe(false);
    const b = vm.nodes.find((n) => n.id === 'nB')!;
    expect(b.relations.upstream.map((r) => [r.nodeId, r.temp, r.excluded])).toEqual([
      ['nA', false, false],
      ['nE', true, false],
    ]);
  });

  it('revealedCallerIds 中未命中的节点不产生临时节点', () => {
    const vm = buildViewModel(baseBundle(), upCfg, { revealedCallerIds: ['nB'] });
    expect(vm.effective.revealedCallerIds).toEqual([]);
    expect(vm.nodes.some((n) => n.temp)).toBe(false);
  });

  const chCfg = cfg((c) => {
    c.exclude.asChanged.patterns = ['**/generated/**'];
  });

  it('asChanged：匹配的变更对象进入 excluded 列表而不是孤立区', () => {
    const vm = buildViewModel(baseBundle(), chCfg);
    expect(vm.changeLists).toEqual({
      graph: ['cC'],
      isolated: ['cD'],
      excluded: ['cT'],
      revealedExcluded: [],
      tempExcluded: [],
    });
    expect(vm.isolated.map((c) => c.id)).toEqual(['cD']);
    expect(vm.excluded.changes).toBe(1);
    expect(vm.stats.excludedChanges).toBe(1);
    expect(vm.stats.isolatedCount).toBe(1);
    // 被排除的变更不进入图内统计
    expect(vm.stats.add).toBe(5);
    expect(vm.stats.del).toBe(1);
    expect(vm.stats.methodsInGraph).toBe(1);
  });

  it('revealedChangeIds：被排除变更临时显示，出现在孤立区与 revealedExcluded', () => {
    const vm = buildViewModel(baseBundle(), chCfg, { revealedChangeIds: ['cT', 'cC'] });
    expect(vm.changeLists).toEqual({
      graph: ['cC'],
      isolated: ['cD'],
      excluded: [],
      revealedExcluded: ['cT'],
      tempExcluded: [],
    });
    expect(vm.isolated.map((c) => c.id)).toEqual(['cD', 'cT']);
    expect(vm.effective.revealedChangeIds).toEqual(['cT']);
    expect(vm.stats.add).toBe(10);
    expect(vm.stats.isolatedCount).toBe(2);
    // 仍然计入 excluded 统计（提示用户它被配置排除）
    expect(vm.excluded.changes).toBe(1);
    expect(vm.excluded.patterns).toEqual(['**/generated/**', '**/test/**']);
  });

  it('asChanged 规则关闭时不排除', () => {
    const off = cfg((c) => {
      c.exclude.asChanged = { enabled: false, patterns: ['**/generated/**'] };
    });
    const vm = buildViewModel(baseBundle(), off);
    expect(vm.changeLists.excluded).toEqual([]);
    expect(vm.changeLists.isolated).toEqual(['cD', 'cT']);
    expect(vm.effective.asChanged).toBe(false);
  });

  it('excludedChangeIds：临时排除单个变更对象，不写入配置且不计入统计', () => {
    const vm = buildViewModel(baseBundle(), openCfg(), { excludedChangeIds: ['cC'] });
    expect(vm.changeLists.tempExcluded).toEqual(['cC']);
    expect(vm.changeLists.graph).toEqual([]);
    expect(vm.changeLists.isolated).toEqual(['cD', 'cT']);
    expect(vm.effective.excludedChangeIds).toEqual(['cC']);
    expect(vm.stats.tempExcluded).toBe(1);
    // 被临时排除的方法变更不进入图内节点与统计
    expect(vm.nodes.some((n) => n.id === 'nC')).toBe(false);
    expect(vm.stats.add).toBe(7);
    expect(vm.stats.del).toBe(0);
    const restored = buildViewModel(baseBundle(), openCfg(), { excludedChangeIds: [] });
    expect(restored.changeLists.graph).toEqual(['cC']);
    expect(restored.changeLists.tempExcluded).toEqual([]);
  });

  it('session.exclude 覆盖基础配置（不修改入参）', () => {
    const base = defaultConfig();
    const vm = buildViewModel(baseBundle(), base, { exclude: { asUpstream: { patterns: ['src/test/'] } } });
    expect(base.exclude.asUpstream.patterns).toEqual(['**/test/**']);
    expect(vm.entries.some((e) => e.rootNodeId === 'nE')).toBe(false);
    expect(vm.config.exclude.asUpstream.patterns).toEqual(['src/test/**']);
  });

  it('upstreamDepth 会话参数被钳制在 1..3', () => {
    const b = baseBundle();
    const open = openCfg();
    expect(buildViewModel(b, open, { upstreamDepth: 1 }).effective.upstreamDepth).toBe(1);
    expect(buildViewModel(b, open, { upstreamDepth: 9 }).effective.upstreamDepth).toBe(3);
    const d1 = buildViewModel(b, open, { upstreamDepth: 1 });
    // K=1：nE(深度 2) 与 nR(深度 3) 两个入口组都折叠并汇入 nB 的同一个计数桶
    expect(d1.nodes.map((n) => n.id)).toEqual(['nB', 'nC']);
    expect(d1.foldBuckets).toEqual([{ targetNodeId: 'nB', entryIds: ['entry:nE', 'entry:nR'], count: 2 }]);
    expect(d1.budget.foldedEntryCount).toBe(2);
  });
});

describe('buildViewModel：调用环与孤立变更', () => {
  it('跨快照叠加环：unionOnly 标记与 union 示意标签', () => {
    const bundle = mkBundle({
      nodes: [
        mkNode('x', { path: 'src/X.java', owner: 'X', name: 'a', state: 'modified' }),
        mkNode('y', { path: 'src/Y.java', owner: 'Y', name: 'b' }),
        mkNode('r', { path: 'src/R.java', owner: 'R', name: 'run' }),
      ],
      changes: [mkChange('cX', { nodeId: 'x', path: 'src/X.java', display: 'X.a' })],
      edges: [
        mkEdge('eRX', 'r', 'x', { inBase: true, inHead: true }),
        mkEdge('eXY', 'x', 'y', { state: 'added', inHead: true }),
        mkEdge('eYX', 'y', 'x', { state: 'removed', inBase: true }),
      ],
    });
    const vm = buildViewModel(bundle, defaultConfig());
    expect(vm.nodes.map((n) => n.id)).toEqual(['r', 'x', 'y']);
    expect(vm.cyclePills).toEqual([{ nodeIds: ['x', 'y'], label: '跨快照叠加环 · 2 个方法', kind: 'union' }]);
    const x = vm.nodes.find((n) => n.id === 'x')!;
    expect(x.cycle).toEqual({ inBase: false, inHead: false, unionOnly: true, size: 2 });
    expect(vm.entries.map((e) => e.rootNodeId)).toEqual(['r']);
    expect(vm.nodes.find((n) => n.id === 'r')!.cycle).toBeNull();
  });

  it('base 与 head 都存在的调用环：base 标签', () => {
    const bundle = mkBundle({
      nodes: [
        mkNode('x', { path: 'src/X.java', owner: 'X', name: 'a', state: 'modified' }),
        mkNode('y', { path: 'src/Y.java', owner: 'Y', name: 'b' }),
        mkNode('r', { path: 'src/R.java', owner: 'R', name: 'run' }),
      ],
      changes: [mkChange('cX', { nodeId: 'x', path: 'src/X.java', display: 'X.a' })],
      edges: [
        mkEdge('eRX', 'r', 'x', { inBase: true, inHead: true }),
        mkEdge('eXY', 'x', 'y', { inBase: true, inHead: true }),
        mkEdge('eYX', 'y', 'x', { inBase: true, inHead: true }),
      ],
    });
    const vm = buildViewModel(bundle, defaultConfig());
    expect(vm.cyclePills).toEqual([
      { nodeIds: ['x', 'y'], label: '↻ 调用环 · 2 个方法 · base 与 head 存在', kind: 'base' },
    ]);
    const x = vm.nodes.find((n) => n.id === 'x')!;
    expect(x.cycle).toEqual({ inBase: true, inHead: true, unionOnly: false, size: 2 });
    const xIn = x.relations.upstream.find((r) => r.nodeId === 'y')!;
    expect(xIn.cycle.inBase).toBe(true);
  });

  it('孤立方法变更与非方法变更进入孤立区，不改变图内入口', () => {
    const vm = buildViewModel(baseBundle(), defaultConfig());
    expect(vm.changeLists.graph).toEqual(['cC']);
    expect(vm.changeLists.isolated).toEqual(['cD', 'cT']);
    expect(vm.isolated.map((c) => [c.id, c.kind])).toEqual([
      ['cD', 'method'],
      ['cT', 'nonmethod'],
    ]);
    expect(vm.stats.methodsInGraph).toBe(1);
    expect(vm.stats.isolatedCount).toBe(2);
    expect(vm.stats.add).toBe(10);
    expect(vm.stats.del).toBe(1);
  });

  it('诊断计数按 severity 汇总', () => {
    const b = baseBundle();
    b.diagnostics = [
      { id: 'd1', code: 'unresolved-call-sites', severity: 'warning', message: 'w' },
      { id: 'd2', code: 'parse-error', severity: 'error', message: 'e' },
      { id: 'd3', code: 'x', severity: 'info', message: 'i' },
    ];
    const vm = buildViewModel(b, defaultConfig());
    expect(vm.diagnostics).toEqual({ errors: 1, warnings: 1, infos: 1 });
  });
});

describe('previewConfig：草稿影响预估', () => {
  it('按当前草稿统计将被隐藏的上游调用方（含规范化模式）', () => {
    const draft = cfg((c) => {
      c.exclude.asUpstream.patterns = ['src/test/'];
    });
    const p = previewConfig(baseBundle(), draft);
    expect(p.hiddenCallers).toBe(1);
    expect(p.hiddenCallerIds).toEqual(['nE']);
    expect(p.hiddenCallerSamples).toEqual([
      { nodeId: 'nE', display: 'ETest.entry', path: 'src/test/ETest.java', line: 1 },
    ]);
    expect(p.excludedChanges).toBe(0);
    expect(p.excludedChangeSamples).toEqual([]);
  });

  it('统计将被隐藏的变更对象及命中原因', () => {
    const draft = cfg((c) => {
      c.exclude.asUpstream.patterns = [];
      c.exclude.asChanged.patterns = ['**/generated/**'];
    });
    const p = previewConfig(baseBundle(), draft);
    expect(p.excludedChanges).toBe(1);
    expect(p.excludedChangeIds).toEqual(['cT']);
    expect(p.excludedChangeSamples).toEqual([
      { id: 'cT', display: 'G', path: 'src/generated/G.java', reason: '匹配 **/generated/**' },
    ]);
    expect(p.hiddenCallers).toBe(0);
  });

  it('规则关闭或无模式时预估为 0', () => {
    expect(previewConfig(baseBundle(), openCfg())).toEqual({
      hiddenCallers: 0,
      hiddenCallerIds: [],
      hiddenCallerSamples: [],
      excludedChanges: 0,
      excludedChangeIds: [],
      excludedChangeSamples: [],
    });
    const off = cfg((c) => {
      c.exclude.asUpstream = { enabled: false, patterns: ['**/test/**'] };
      c.exclude.asChanged = { enabled: false, patterns: ['**/generated/**'] };
    });
    expect(previewConfig(baseBundle(), off).hiddenCallers).toBe(0);
    expect(previewConfig(baseBundle(), off).excludedChanges).toBe(0);
    // 默认配置会按 **/test/** 隐藏测试入口
    const def = previewConfig(baseBundle(), defaultConfig());
    expect(def.hiddenCallers).toBe(1);
    expect(def.hiddenCallerIds).toEqual(['nE']);
  });
});

describe('确定性', () => {
  it('同一输入两次 buildViewModel 的 canonicalJson 完全一致，不同会话可区分', () => {
    const b = baseBundle();
    const s1: ViewSession = { revealedCallerIds: ['nE'] };
    const v1 = canonicalJson(buildViewModel(b, openCfg(), s1));
    const v2 = canonicalJson(buildViewModel(b, openCfg(), s1));
    expect(v1).toBe(v2);
    const v3 = canonicalJson(buildViewModel(b, openCfg(), { revealedCallerIds: ['nE'], expandAllEntries: true }));
    expect(v3).not.toBe(v1);
  });
});

/** 数据契约：AnalysisBundle / ViewModel / 配置 / 诊断（见设计方案第 04 章）。 */

export type Confidence = 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS';
export type NodeState = 'deleted' | 'added' | 'modified' | 'context';
export type EdgeState = 'existing' | 'added' | 'removed';

export interface GrammarVersions {
  [language: string]: string;
}

export interface BundleMeta {
  repo: string;
  base: string;
  head: string;
  range: string;
  baseLabel: string;
  headLabel: string;
  mergeBase: string;
  /** 实际解析后的比较引用（非当前分支可能解析到 origin/<branch>） */
  baseRef?: string;
  headRef?: string;
  /** 快照缓存中的 head 键：包含工作区未提交变更时与 head 提交 oid 不同 */
  headSnapshot?: string;
  /** 变更侧是否包含当前分支工作区的未提交变更 */
  worktree?: boolean;
  toolVersion: string;
  grammarVersions: GrammarVersions;
  configHash: string;
  inputHash: string;
  cliOverrides?: {
    excludeUpstreamGlobs?: string[];
    excludeChangedGlobs?: string[];
  };
  adapterOptions?: Record<string, unknown>;
  /** 分析时的生效配置（文件配置 + CLI 覆盖）；serve 仅凭 bundle 重建视图时使用 */
  effectiveConfig?: EffectiveConfig;
  configSource?: 'file' | 'default';
  configPath?: string;
}

export interface SnapshotMethod {
  path: string;
  ownerChain: string[];
  name: string;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  signature: string;
  fileHash: string;
}

export interface MethodNode {
  id: string;
  key: string;
  state: NodeState;
  base?: SnapshotMethod;
  head?: SnapshotMethod;
  display: string;
  signature: string;
  ownerChain: string[];
  name: string;
  ownerKind?: string;
}

export interface CallCycle {
  inBase: boolean;
  inHead: boolean;
  unionOnly: boolean;
}

export interface CallEvidence {
  snapshot: 'base' | 'head';
  siteId: string;
  path: string;
  startLine: number;
  startCol: number;
  confidence: Confidence;
  strategy: string;
}

export interface CallEdge {
  id: string;
  from: string;
  to: string;
  state: EdgeState;
  confidence: Confidence;
  cycle: CallCycle;
  siteChanged: boolean;
  evidence: CallEvidence[];
}

export type InlineSpan = { kind: 'eq' | 'del' | 'ins'; text: string };

export interface DiffLine {
  n: number;
  code: string;
  k: 'ctx' | 'add' | 'del';
  spans: InlineSpan[] | null;
}

export interface UnifiedLine {
  t: 'ctx' | 'add' | 'del' | 'hunk';
  oldN?: number;
  newN?: number;
  code: string;
  spans: InlineSpan[] | null;
}

export interface ChangeStats {
  add: number;
  del: number;
}

export interface ChangeObject {
  id: string;
  kind: 'method' | 'nonmethod';
  nodeId?: string;
  status: 'added' | 'modified' | 'deleted';
  label: string;
  path: string;
  oldPath?: string;
  lineRange: [number, number];
  stats: ChangeStats;
  diff: {
    before: DiffLine[];
    after: DiffLine[];
    unified: UnifiedLine[];
  };
  /** 展示用扩展字段（确定性派生，不参与缓存键）。 */
  ownerKind: string;
  owner: string;
  name: string;
  display: string;
  signature?: string;
  simpleFile: string;
  /** 视图层合并展示的孤立文件：对应的原始变更对象 id（非持久化字段） */
  memberIds?: string[];
}

export interface MethodSource {
  nodeId: string;
  side: 'base' | 'head';
  path: string;
  startLine: number;
  endLine: number;
  fileHash: string;
  text: string;
  identicalInBase: boolean;
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface DiagnosticSite {
  path: string;
  line: number;
  col?: number;
  symbol?: string;
  detail?: string;
}

export interface Diagnostic {
  id: string;
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  path?: string;
  line?: number;
  count?: number;
  sites?: DiagnosticSite[];
}

export interface AnalysisBundle {
  schemaVersion: 1;
  meta: BundleMeta;
  changes: ChangeObject[];
  nodes: MethodNode[];
  edges: CallEdge[];
  diagnostics: Diagnostic[];
}

/* ------------------------------ 配置 ------------------------------ */

export interface RuleGroup {
  enabled: boolean;
  patterns: string[];
}

export interface EffectiveConfig {
  version: 1;
  exclude: {
    asUpstream: RuleGroup;
    asChanged: RuleGroup;
  };
  view: {
    upstreamDepth: number;
  };
}

/* ------------------------------ ViewModel ------------------------------ */

export interface ViewRelation {
  nodeId: string;
  display: string;
  owner: string;
  name: string;
  edgeId: string;
  state: EdgeState;
  confidence: Confidence;
  cycle: CallCycle;
  excluded: boolean;
  entry: boolean;
  temp: boolean;
  strategies: string[];
}

export interface ViewModelNode {
  id: string;
  key: string;
  state: NodeState;
  display: string;
  owner: string;
  name: string;
  ownerKind: string;
  signature: string;
  path: string;
  fileShort: string;
  line: number;
  lineRange: [number, number];
  stats?: ChangeStats;
  entry: boolean;
  entryIds: string[];
  boundaryEntry: boolean;
  allUpstreamExcluded: boolean;
  isMerge: boolean;
  cycle: { inBase: boolean; inHead: boolean; unionOnly: boolean; size: number } | null;
  hiddenCallerIds: string[];
  temp: boolean;
  changeId?: string;
  side: 'base' | 'head' | 'both';
  relations: {
    upstream: ViewRelation[];
    downstream: ViewRelation[];
  };
}

export interface ViewModelEdge {
  id: string;
  from: string;
  to: string;
  state: EdgeState;
  confidence: Confidence;
  cycle: CallCycle;
  temp: boolean;
  siteChanged: boolean;
  strategies: string[];
  candidateCount?: number;
  /** 调用点在源码中的位置（优先 head 快照，其次 base），用于同层节点按调用顺序排列。 */
  callOrder?: { line: number; col: number };
}

export interface EntryGroup {
  id: string;
  rootNodeId: string;
  memberNodeIds: string[];
  state: 'expanded' | 'folded' | 'hidden';
  reachesChanges: number;
  depth: number;
  label: string;
  kind: 'natural' | 'cycle' | 'boundary';
  temp: boolean;
  foldedInto?: string;
  /** 该入口组在显示图上的可达节点集合（含自身），供路径高亮。 */
  nodeIds: string[];
  /** 被排除的上游入口：命中的路径与模式。 */
  excludedBy?: string[];
}

export interface FoldBucket {
  targetNodeId: string;
  entryIds: string[];
  count: number;
}

export interface Boundary {
  nodeId: string;
  hiddenCallerIds: string[];
  allHidden: boolean;
}

export interface ViewModelStats {
  nodes: number;
  edges: number;
  add: number;
  del: number;
  methodsInGraph: number;
  isolatedCount: number;
  excludedChanges: number;
  excludedCallers: number;
  tempExcluded: number;
}

export interface ViewModel {
  effective: {
    asUpstream: boolean;
    asChanged: boolean;
    upstreamDepth: number;
    expandedEntryIds: string[];
    revealedCallerIds: string[];
    revealedChangeIds: string[];
    /** 本次会话临时排除的变更对象（不写入配置） */
    excludedChangeIds: string[];
    expandAllEntries: boolean;
  };
  nodes: ViewModelNode[];
  edges: ViewModelEdge[];
  entries: EntryGroup[];
  foldBuckets: FoldBucket[];
  boundary: Boundary[];
  isolated: ChangeObject[];
  changeLists: {
    graph: string[];
    isolated: string[];
    excluded: string[];
    revealedExcluded: string[];
    /** 用户在本次会话中手动临时排除的变更对象 */
    tempExcluded: string[];
  };
  excluded: {
    changes: number;
    callers: number;
    patterns: string[];
  };
  stats: ViewModelStats;
  budget: {
    overBudget: boolean;
    message: string | null;
    foldedEntryCount: number;
    k: number;
  };
  cyclePills: { nodeIds: string[]; label: string; kind: 'base' | 'head' | 'union' }[];
  config: EffectiveConfig;
  diagnostics: {
    errors: number;
    warnings: number;
    infos: number;
  };
}

export interface ViewSession {
  exclude?: {
    asUpstream?: Partial<RuleGroup>;
    asChanged?: Partial<RuleGroup>;
  };
  upstreamDepth?: number;
  expandedEntryIds?: string[];
  revealedCallerIds?: string[];
  revealedChangeIds?: string[];
  excludedChangeIds?: string[];
  expandAllEntries?: boolean;
}

export interface PreviewResult {
  hiddenCallers: number;
  hiddenCallerIds: string[];
  hiddenCallerSamples: { nodeId: string; display: string; path: string; line: number }[];
  excludedChanges: number;
  excludedChangeIds: string[];
  excludedChangeSamples: { id: string; display: string; path: string; reason: string }[];
}

export interface BundleResponse {
  meta: BundleMeta;
  stats: {
    changes: number;
    methodChanges: number;
    nonmethodChanges: number;
    add: number;
    del: number;
    nodes: number;
    edges: number;
    diagnostics: number;
  };
  diagnostics: Diagnostic[];
  changes: ChangeObject[];
  config: EffectiveConfig;
  configSource: 'file' | 'default';
  configPath: string;
}

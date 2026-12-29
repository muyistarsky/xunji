/** Electron 主进程 / preload / 渲染进程共享的协议类型（仅类型，无运行时代码）。 */

export interface RecentRepo {
  path: string;
  name: string;
  /** 形如 base...changed 的比较范围 */
  range: string;
  lastAnalyzedAt: string;
}

export interface BranchOption {
  /** 分支名（本地 main、远程 origin/main），或游离 HEAD 时的 "HEAD" */
  name: string;
  kind: 'local' | 'remote' | 'head';
  /** 是否为仓库当前检出的分支 */
  current?: boolean;
}

export interface RepoPick {
  path: string;
  name: string;
  /** 当前分支显示名；游离 HEAD 时为「游离 HEAD」 */
  branch: string;
  /** 当前检出分支的工作区是否有未提交变更 */
  dirty?: boolean;
  /** 可选分支（本地分支、游离 HEAD、远程分支），供 base / changed 下拉选择 */
  branches: BranchOption[];
  /** 推荐默认值：base 优先 main / master / develop 等主干，changed 为当前分支 */
  defaultBase: string;
  defaultChanged: string;
  hasConfig: boolean;
  /** 项目配置（软件数据目录下）的绝对路径 */
  configPath: string;
  isGit: boolean;
  error?: string;
}

export interface AnalyzeRequest {
  repo: string;
  /** 基准分支 */
  base: string;
  /** 变更分支 */
  changed: string;
  configPath?: string;
  /** 软件数据目录（项目配置所在目录）；不传则使用环境变量 / 默认数据目录 */
  dataDir?: string;
  excludeUpstreamGlobs?: string[];
  excludeChangedGlobs?: string[];
}

export interface AnalyzeSummary {
  repo: string;
  repoName: string;
  range: string;
  baseLabel: string;
  headLabel: string;
  base: string;
  head: string;
  changes: number;
  methodChanges: number;
  nonmethodChanges: number;
  add: number;
  del: number;
  nodes: number;
  edges: number;
  diagnostics: number;
  warnings: number;
  errors: number;
  configPath: string;
  configSource: 'file' | 'default';
  outPath: string;
  elapsedMs: number;
}

export interface AnalyzeOutcome {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  summary?: AnalyzeSummary;
}

export type ElectronStatus = 'idle' | 'analyzing' | 'ready' | 'error';

export interface ElectronState {
  platform: string;
  version: string;
  status: ElectronStatus;
  repo: string | null;
  repoName: string | null;
  /** base...changed */
  range: string | null;
  base: string | null;
  changed: string | null;
  progress: string[];
  error: string | null;
  summary: AnalyzeSummary | null;
  recent: RecentRepo[];
}

export interface ProgressEvent {
  stage: string;
  at: number;
}

export type WorkerMessage =
  | { type: 'progress'; stage: string }
  | { type: 'done'; outPath: string; summary: AnalyzeSummary }
  | { type: 'error'; error: string };

export interface RgraphBridge {
  readonly isElectron: true;
  readonly platform: string;
  getState: () => Promise<ElectronState>;
  pickRepo: () => Promise<RepoPick | null>;
  inspectRepo: (repo: string) => Promise<RepoPick>;
  analyze: (req: AnalyzeRequest) => Promise<AnalyzeOutcome>;
  cancel: () => Promise<void>;
  reset: () => Promise<void>;
  onProgress: (cb: (ev: ProgressEvent) => void) => () => void;
  onState: (cb: (st: ElectronState) => void) => () => void;
}

declare global {
  interface Window {
    rgraph?: RgraphBridge;
  }
}

/**
 * Electron 主进程：
 *  1. 启动本地只读 HTTP 服务（127.0.0.1 随机端口，托管 dist/web 与 /api/*）；
 *  2. 打开窗口 → 渲染进程展示「选择仓库」启动页（启动时不指定仓库）；
 *  3. 用户选仓库后，通过 fork 出的分析工作进程运行 analyze，写完 bundle 后热载入服务，页面切换到审查视图。
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, type RunningServer } from '../server.js';
import { projectConfigFile } from '../core/config.js';
import type {
  AnalyzeOutcome,
  AnalyzeRequest,
  AnalyzeSummary,
  BranchOption,
  ElectronState,
  ProgressEvent,
  RecentRepo,
  RepoPick,
  WorkerMessage,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_TITLE = '循迹 · Callgraph Review';
const MAX_RECENT = 8;
/** 软件数据目录：项目配置、最近记录都写在这里，不写进被分析的仓库。 */
function dataDir(): string {
  return process.env.RGRAPH_DATA_DIR?.trim() || path.join(app.getPath('appData'), 'xuji-review');
}

let mainWindow: BrowserWindow | null = null;
let server: RunningServer | null = null;
let status: ElectronState['status'] = 'idle';
let repoPath: string | null = null;
let repoName: string | null = null;
let baseValue: string | null = null;
let changedValue: string | null = null;
let rangeValue: string | null = null;
let progress: string[] = [];
let lastError: string | null = null;
let summary: AnalyzeSummary | null = null;
let recent: RecentRepo[] = [];
let job: Job | null = null;

interface Job {
  child: ChildProcess;
  cancelled: boolean;
  finish: (outcome: AnalyzeOutcome) => void;
}

/* ------------------------------ 最近分析记录 ------------------------------ */

function recentFile(): string {
  return path.join(app.getPath('userData'), 'recent-repos.json');
}

function pathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function loadRecent(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(recentFile(), 'utf8'));
    if (Array.isArray(raw)) {
      recent = raw
        .filter((r) => r && typeof r.path === 'string' && typeof r.range === 'string')
        .slice(0, MAX_RECENT)
        .map((r) => ({
          path: r.path,
          name: typeof r.name === 'string' ? r.name : path.basename(r.path),
          range: r.range,
          lastAnalyzedAt: typeof r.lastAnalyzedAt === 'string' ? r.lastAnalyzedAt : '',
        }));
    }
  } catch {
    recent = [];
  }
}

function saveRecent(): void {
  try {
    fs.mkdirSync(path.dirname(recentFile()), { recursive: true });
    fs.writeFileSync(recentFile(), JSON.stringify(recent, null, 2), 'utf8');
  } catch {
    /* 最近记录只是便利功能，写入失败忽略 */
  }
}

function addRecent(entry: RecentRepo): void {
  const key = pathKey(entry.path);
  recent = [entry, ...recent.filter((r) => pathKey(r.path) !== key)].slice(0, MAX_RECENT);
  saveRecent();
}

/* ------------------------------ 仓库检查与范围建议 ------------------------------ */

function gitOut(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 8000,
    windowsHide: true,
  }).trim();
}

function inspectRepo(input: string): RepoPick {
  const raw = String(input ?? '').trim();
  const repo = path.resolve(raw || '.');
  const name = path.basename(repo);
  const base: RepoPick = {
    path: repo,
    name,
    branch: '',
    branches: [],
    defaultBase: '',
    defaultChanged: '',
    hasConfig: false,
    configPath: '',
    isGit: false,
  };
  if (!raw) return { ...base, error: '请选择或填写 Git 仓库路径' };
  let st: fs.Stats;
  try {
    st = fs.statSync(repo);
  } catch {
    return { ...base, error: '目录不存在：' + repo };
  }
  if (!st.isDirectory()) return { ...base, error: '不是文件夹：' + repo };
  if (!fs.existsSync(path.join(repo, '.git'))) {
    return { ...base, error: '不是 Git 仓库（未找到 .git 目录）' };
  }
  let branch = '';
  let dirty = false;
  const locals: string[] = [];
  const remotes: string[] = [];
  try {
    const headOk = gitOut(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (!headOk) return { ...base, isGit: true, error: '仓库还没有任何提交，无法分析' };
    branch = gitOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    try {
      dirty = gitOut(repo, ['status', '--porcelain', '--untracked-files=normal']).length > 0;
    } catch {
      dirty = false;
    }
    // 本地与远程分支：排除 origin/HEAD 之类的符号引用
    const refs = gitOut(repo, ['for-each-ref', '--format=%(refname)%09%(refname:short)%09%(symref)', 'refs/heads', 'refs/remotes']);
    for (const line of refs.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [full, short, symref] = line.split('\t');
      if (!full || !short || symref) continue;
      if (full.startsWith('refs/heads/')) locals.push(short);
      else if (full.startsWith('refs/remotes/')) remotes.push(short);
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { status?: number };
    if (err.code === 'ENOENT') return { ...base, isGit: true, error: '未找到 git 命令，请先安装 Git 并加入 PATH' };
    if (err.status === 1) return { ...base, isGit: true, error: '仓库还没有任何提交，无法分析' };
    return { ...base, isGit: true, error: `无法读取 Git 信息：${err.message}` };
  }
  const detached = branch === 'HEAD';
  const currentBranch = detached ? 'HEAD' : branch;
  const branches: BranchOption[] = [];
  for (const b of locals) branches.push({ name: b, kind: 'local', current: !detached && b === currentBranch });
  if (detached) branches.push({ name: 'HEAD', kind: 'head', current: true });
  for (const b of remotes) branches.push({ name: b, kind: 'remote' });

  // 默认：changed = 当前分支（游离时为 HEAD），base 优先主干分支，其次其它本地分支，最后远程主干
  const defaultChanged = currentBranch || '';
  const trunks = ['main', 'master', 'develop', 'dev', 'trunk'];
  const defaultBase =
    trunks.find((t) => locals.includes(t) && t !== defaultChanged) ??
    locals.find((b) => b !== defaultChanged) ??
    trunks.map((t) => `origin/${t}`).find((t) => remotes.includes(t)) ??
    remotes.find((r) => r !== `origin/${defaultChanged}`) ??
    '';
  return {
    path: repo,
    name,
    branch: detached ? '游离 HEAD' : branch,
    dirty,
    branches,
    defaultBase,
    defaultChanged,
    hasConfig: fs.existsSync(projectConfigFile(repo, dataDir())),
    configPath: projectConfigFile(repo, dataDir()),
    isGit: true,
  };
}

/** 引用是否能解析为提交（分支不存在时给出比分析阶段更直接的错误）。 */
function refExists(repo: string, ref: string): boolean {
  try {
    return gitOut(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).length > 0;
  } catch {
    return false;
  }
}

/* ------------------------------ 状态广播 ------------------------------ */

function getState(): ElectronState {
  return {
    platform: process.platform,
    version: app.getVersion(),
    status,
    repo: repoPath,
    repoName,
    range: rangeValue,
    base: baseValue,
    changed: changedValue,
    progress: [...progress],
    error: lastError,
    summary,
    recent: recent.map((r) => ({ ...r })),
  };
}

function pushState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rgraph:state', getState());
  }
}

/* ------------------------------ 分析任务 ------------------------------ */

function splitGlobs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim());
}

function cancelJob(): void {
  if (!job) return;
  job.cancelled = true;
  try {
    job.child.kill();
  } catch {
    /* ignore */
  }
}

function runAnalysis(raw: AnalyzeRequest): Promise<AnalyzeOutcome> {
  if (job) return Promise.resolve({ ok: false, error: '正在分析中，请等待当前分析完成或先取消' });
  if (!server) return Promise.resolve({ ok: false, error: '本地服务尚未就绪，请重启应用' });
  const repoInput = typeof raw?.repo === 'string' ? raw.repo.trim() : '';
  const baseRef = typeof raw?.base === 'string' ? raw.base.trim() : '';
  const changedRef = typeof raw?.changed === 'string' ? raw.changed.trim() : '';
  if (!repoInput) return Promise.resolve({ ok: false, error: '请选择或填写 Git 仓库路径' });
  const info = inspectRepo(repoInput);
  if (info.error) return Promise.resolve({ ok: false, error: info.error });
  if (!baseRef || !changedRef) return Promise.resolve({ ok: false, error: '请选择 base 与 changed 分支后再比较' });
  if (baseRef === changedRef) return Promise.resolve({ ok: false, error: 'base 与 changed 不能是同一个分支' });
  if (!refExists(info.path, baseRef)) return Promise.resolve({ ok: false, error: `base 分支不存在：${baseRef}（可能已被删除，请重新选择）` });
  if (!refExists(info.path, changedRef)) return Promise.resolve({ ok: false, error: `changed 分支不存在：${changedRef}（可能已被删除，请重新选择）` });
  const range = `${baseRef}...${changedRef}`;

  const payload = {
    repo: info.path,
    base: baseRef,
    changed: changedRef,
    configPath: typeof raw.configPath === 'string' ? raw.configPath.trim() : '',
    dataDir: dataDir(),
    excludeUpstreamGlobs: splitGlobs(raw.excludeUpstreamGlobs),
    excludeChangedGlobs: splitGlobs(raw.excludeChangedGlobs),
  };
  const workerPath = path.join(__dirname, 'analyze-worker.js');

  return new Promise<AnalyzeOutcome>((resolve) => {
    status = 'analyzing';
    repoPath = info.path;
    repoName = info.name;
    baseValue = baseRef;
    changedValue = changedRef;
    rangeValue = range;
    progress = [];
    lastError = null;
    summary = null;
    pushState();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(`循迹 · 正在分析 ${info.name}…`);

    let child: ChildProcess;
    try {
      child = fork(workerPath, [], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', RGRAPH_DATA_DIR: dataDir(), RGRAPH_JOB: JSON.stringify(payload) },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
    } catch (e) {
      const msg = `无法启动分析进程：${(e as Error).message}`;
      status = 'error';
      lastError = msg;
      pushState();
      resolve({ ok: false, error: msg });
      return;
    }

    let settled = false;
    let stderr = '';
    const entry: Job = {
      child,
      cancelled: false,
      finish: (outcome) => {
        if (settled) return;
        settled = true;
        if (job === entry) job = null;
        resolve(outcome);
      },
    };
    job = entry;

    child.stderr?.on('data', (d: Buffer | string) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });

    child.on('message', (msg: WorkerMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') {
        progress = [...progress, msg.stage];
        if (mainWindow && !mainWindow.isDestroyed()) {
          const ev: ProgressEvent = { stage: msg.stage, at: Date.now() };
          mainWindow.webContents.send('rgraph:progress', ev);
        }
        pushState();
        return;
      }
      if (msg.type === 'done') {
        try {
          server!.setBundle(msg.outPath, info.path);
        } catch (e) {
          const err = `分析结果载入失败：${(e as Error).message}`;
          status = 'error';
          lastError = err;
          pushState();
          entry.finish({ ok: false, error: err });
          return;
        }
        status = 'ready';
        summary = msg.summary;
        lastError = null;
        repoPath = info.path;
        repoName = msg.summary.repoName || info.name;
        rangeValue = msg.summary.range || range;
        addRecent({ path: info.path, name: info.name, range: msg.summary.range || range, lastAnalyzedAt: new Date().toISOString() });
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setTitle(`循迹 · ${msg.summary.repoName}（${msg.summary.baseLabel} ← ${msg.summary.headLabel}）`);
        }
        pushState();
        entry.finish({ ok: true, summary: msg.summary });
        return;
      }
      if (msg.type === 'error') {
        status = 'error';
        lastError = msg.error;
        pushState();
        entry.finish({ ok: false, error: msg.error });
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      const msg = `无法启动分析进程：${err.message}`;
      status = 'error';
      lastError = msg;
      pushState();
      entry.finish({ ok: false, error: msg });
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      if (entry.cancelled) {
        status = 'idle';
        progress = [];
        lastError = null;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(BASE_TITLE);
        pushState();
        entry.finish({ ok: false, cancelled: true, error: '已取消分析' });
        return;
      }
      const tail = stderr
        .trim()
        .split(/\r?\n/)
        .slice(-3)
        .join(' ')
        .trim();
      const msg = `分析进程意外退出（${signal ?? `退出码 ${code}`}）${tail ? `：${tail}` : ''}`;
      status = 'error';
      lastError = msg;
      pushState();
      entry.finish({ ok: false, error: msg });
    });
  });
}

/* ------------------------------ 窗口与生命周期 ------------------------------ */

function createWindow(url: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    title: BASE_TITLE,
    backgroundColor: '#F4F2EC',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, target) => {
    if (!target.startsWith(url)) e.preventDefault();
  });
  void win.loadURL(url);
  return win;
}

function registerIpc(): void {
  ipcMain.handle('rgraph:get-state', () => getState());

  ipcMain.handle('rgraph:pick-repo', async () => {
    const defaultPath = repoPath || recent[0]?.path || app.getPath('documents');
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: '选择 Git 仓库',
      buttonLabel: '选择仓库',
      defaultPath: fs.existsSync(defaultPath) ? defaultPath : app.getPath('documents'),
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return inspectRepo(res.filePaths[0]);
  });

  ipcMain.handle('rgraph:inspect-repo', (_e, repo: unknown) => inspectRepo(typeof repo === 'string' ? repo : ''));

  ipcMain.handle('rgraph:analyze', (_e, req: AnalyzeRequest) => runAnalysis(req));

  ipcMain.handle('rgraph:cancel', () => {
    cancelJob();
  });

  ipcMain.handle('rgraph:reset', () => {
    cancelJob();
    server?.clearBundle();
    status = 'idle';
    progress = [];
    lastError = null;
    summary = null;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(BASE_TITLE);
    pushState();
  });
}

async function boot(): Promise<void> {
  loadRecent();
  const webDir = path.join(app.getAppPath(), 'dist', 'web');
  try {
    server = await startServer({ webDir, host: '127.0.0.1', port: 0, dataDir: dataDir() });
  } catch (e) {
    dialog.showErrorBox('循迹启动失败', `本地服务启动失败：${(e as Error).message}`);
    app.quit();
    return;
  }
  registerIpc();
  Menu.setApplicationMenu(null);
  mainWindow = createWindow(server.url);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('com.xuji.review');
    await boot();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0 && server) {
        mainWindow = createWindow(server.url);
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    cancelJob();
    if (server) {
      void server.close();
      server = null;
    }
  });
}

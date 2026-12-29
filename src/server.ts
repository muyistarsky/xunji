/**
 * 本地只读服务：托管 Web UI 并提供 bundle / view / preview / source 四类 API。
 * 不联网、不调用 LLM、不写仓库文件；/api/source 与 /api/lines 只从软件数据目录下的快照缓存读取并校验 fileHash。
 *
 * 桌面版（Electron）可以在没有 bundle 的情况下先启动本服务，随后通过 setBundle() 载入分析结果。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashOf, sha256Hex } from './core/canonical.js';
import {
  cloneConfig,
  configHash,
  configToYaml,
  defaultConfig,
  defaultDataDir,
  parseConfigText,
  projectCacheDir,
  projectConfigFile,
  saveConfig,
} from './core/config.js';
import { readSnapshotCacheFile } from './core/git.js';
import type {
  AnalysisBundle,
  BundleResponse,
  EffectiveConfig,
  MethodSource,
  ViewModel,
  ViewSession,
} from './core/types.js';
import { buildViewModel, previewConfig } from './core/view.js';

export interface ServeOptions {
  /** 不传则在未加载状态下启动，随后用 setBundle() 载入（桌面版流程） */
  bundlePath?: string;
  /** 仓库根目录（用于定位软件数据目录下的项目快照缓存）；默认从 bundle 所在目录向上查找仓库 */
  repo?: string;
  /** 构建产物目录 dist/web；默认取模块同级的 web 目录 */
  webDir?: string;
  /** 软件数据目录（项目配置保存位置）；默认 defaultDataDir() */
  dataDir?: string;
  host?: string;
  port?: number;
}

export interface RunningServer {
  server: http.Server;
  url: string;
  port: number;
  /** 当前已载入的 bundle；未加载时为 null */
  readonly bundle: AnalysisBundle | null;
  readonly config: EffectiveConfig;
  /** 软件数据目录下的项目缓存目录（含 snapshots/）；找不到仓库时为 null */
  readonly cacheDir: string | null;
  /** 载入（或替换）分析结果；校验失败时抛出带中文提示的 Error，不改变现有状态 */
  setBundle: (bundlePath: string, repo?: string) => BundleResponse;
  /** 卸下当前分析结果，回到「未加载」状态（桌面版切换仓库时使用） */
  clearBundle: () => void;
  close: () => Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function findRepoRoot(fromDir: string): string | null {
  let cur = path.resolve(fromDir);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveGitDir(repoDir: string | null): string | null {
  if (!repoDir) return null;
  const dotGit = path.join(repoDir, '.git');
  if (!fs.existsSync(dotGit)) return null;
  const st = fs.statSync(dotGit);
  if (st.isDirectory()) return dotGit;
  // worktree / submodule：.git 文件里是 gitdir: <path>
  try {
    const text = fs.readFileSync(dotGit, 'utf8');
    const m = /gitdir:\s*(.+)/.exec(text);
    if (m) {
      const p = path.resolve(repoDir, m[1].trim());
      return fs.existsSync(p) ? p : null;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function readBundleFile(bundlePath: string): AnalysisBundle {
  const resolved = path.resolve(bundlePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`未找到 bundle：${resolved}（先运行 rgraph analyze）`);
  }
  let bundle: AnalysisBundle;
  try {
    bundle = JSON.parse(fs.readFileSync(resolved, 'utf8')) as AnalysisBundle;
  } catch (e) {
    throw new Error(`bundle 不是合法 JSON：${(e as Error).message}`);
  }
  if (bundle.schemaVersion !== 1) {
    throw new Error(`不支持的 bundle schemaVersion：${String((bundle as any).schemaVersion)}`);
  }
  return bundle;
}

function readJsonBody(req: http.IncomingMessage, limit = 2 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sanitizeSession(body: any): ViewSession {
  const s: ViewSession = {};
  if (!body || typeof body !== 'object') return s;
  if (typeof body.upstreamDepth === 'number' && Number.isFinite(body.upstreamDepth)) s.upstreamDepth = body.upstreamDepth;
  if (Array.isArray(body.expandedEntryIds)) s.expandedEntryIds = body.expandedEntryIds.filter((x: unknown) => typeof x === 'string');
  if (Array.isArray(body.revealedCallerIds)) s.revealedCallerIds = body.revealedCallerIds.filter((x: unknown) => typeof x === 'string');
  if (Array.isArray(body.revealedChangeIds)) s.revealedChangeIds = body.revealedChangeIds.filter((x: unknown) => typeof x === 'string');
  if (Array.isArray(body.excludedChangeIds)) s.excludedChangeIds = body.excludedChangeIds.filter((x: unknown) => typeof x === 'string');
  if (typeof body.expandAllEntries === 'boolean') s.expandAllEntries = body.expandAllEntries;
  if (body.exclude && typeof body.exclude === 'object') {
    const ex: NonNullable<ViewSession['exclude']> = {};
    for (const key of ['asUpstream', 'asChanged'] as const) {
      const g = body.exclude[key];
      if (g && typeof g === 'object') {
        const gg: { enabled?: boolean; patterns?: string[] } = {};
        if (typeof g.enabled === 'boolean') gg.enabled = g.enabled;
        if (Array.isArray(g.patterns)) gg.patterns = g.patterns.filter((x: unknown) => typeof x === 'string');
        ex[key] = gg;
      }
    }
    s.exclude = ex;
  }
  return s;
}

function mergeDraftConfig(base: EffectiveConfig, body: any): EffectiveConfig {
  const next = cloneConfig(base);
  const src = body && typeof body === 'object' ? (body.exclude ? body : body.config) : null;
  if (!src || typeof src !== 'object') return next;
  if (src.exclude && typeof src.exclude === 'object') {
    for (const key of ['asUpstream', 'asChanged'] as const) {
      const g = src.exclude[key];
      if (!g || typeof g !== 'object') continue;
      if (typeof g.enabled === 'boolean') next.exclude[key].enabled = g.enabled;
      if (Array.isArray(g.patterns)) next.exclude[key].patterns = g.patterns.filter((x: unknown) => typeof x === 'string');
    }
  }
  if (src.view && typeof src.view === 'object' && typeof src.view.upstreamDepth === 'number') {
    next.view.upstreamDepth = src.view.upstreamDepth;
  }
  return next;
}

function extractMethodSource(
  bundle: AnalysisBundle,
  cacheDir: string | null,
  nodeId: string,
  sideReq: 'base' | 'head' = 'head',
): { status: number; body: unknown } {
  const node = bundle.nodes.find((n) => n.id === nodeId);
  if (!node) return { status: 404, body: { error: 'not-found', message: `未知节点：${nodeId}` } };
  const target = sideReq === 'base' ? node.base : node.head;
  if (!target) {
    return {
      status: 404,
      body: {
        error: 'source-unavailable',
        message: sideReq === 'base' ? '改动前版本不存在（新增方法）' : '快照中未找到该方法 · fileHash 不匹配或快照已清理',
        diagnostic: 'source-unavailable',
      },
    };
  }
  const unavailable = (): { status: number; body: unknown } => ({
    status: 404,
    body: {
      error: 'source-unavailable',
      message: '快照中未找到该方法 · fileHash 不匹配或快照已清理',
      diagnostic: 'source-unavailable',
      hint: '重新运行 rgraph analyze 或从桌面端重新分析当前仓库',
    },
  });
  if (!cacheDir) return unavailable();
  const oid = sideReq === 'base' ? bundle.meta.base : (bundle.meta.headSnapshot ?? bundle.meta.head);
  const content = readSnapshotCacheFile(cacheDir, oid, target.path);
  if (content === null) return unavailable();
  if (sha256Hex(content) !== target.fileHash) return unavailable();
  const lines = content.split(/\r?\n/);
  const startLine = Math.max(1, target.startLine);
  const endLine = Math.min(lines.length, target.endLine);
  const text = lines.slice(startLine - 1, endLine).join('\n');
  const identicalInBase =
    sideReq === 'head' && !!node.base && !!node.head
      ? node.base.fileHash === node.head.fileHash &&
        node.base.startLine === node.head.startLine &&
        node.base.endLine === node.head.endLine
      : false;
  const source: MethodSource = {
    nodeId,
    side: sideReq,
    path: target.path,
    startLine,
    endLine,
    fileHash: target.fileHash,
    text,
    identicalInBase,
  };
  return { status: 200, body: source };
}

function bundleResponse(
  bundle: AnalysisBundle,
  baseConfig: EffectiveConfig,
  configSource: 'file' | 'default',
  configPath: string,
): BundleResponse {
  let add = 0;
  let del = 0;
  let methodChanges = 0;
  let nonmethodChanges = 0;
  for (const c of bundle.changes) {
    add += c.stats.add;
    del += c.stats.del;
    if (c.kind === 'method') methodChanges++;
    else nonmethodChanges++;
  }
  return {
    meta: bundle.meta,
    stats: {
      changes: bundle.changes.length,
      methodChanges,
      nonmethodChanges,
      add,
      del,
      nodes: bundle.nodes.length,
      edges: bundle.edges.length,
      diagnostics: bundle.diagnostics.length,
    },
    diagnostics: bundle.diagnostics,
    changes: bundle.changes,
    config: baseConfig,
    configSource,
    configPath,
  };
}

function defaultWebDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'web'), path.join(here, '..', 'dist', 'web'), path.join(here, '..', '..', 'dist', 'web')];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return candidates[0];
}

const NO_BUNDLE = {
  error: 'no-bundle',
  message: '尚未加载分析结果：请先选择仓库并开始分析',
};

export function startServer(options: ServeOptions): Promise<RunningServer> {
  const dataDir = options.dataDir ?? defaultDataDir();
  let bundle: AnalysisBundle | null = null;
  let baseConfig: EffectiveConfig = defaultConfig();
  let configSource: 'file' | 'default' = 'default';
  let configFilePath = '';
  let repoRoot: string | null = options.repo ? path.resolve(options.repo) : null;
  let cacheDir: string | null = repoRoot ? projectCacheDir(repoRoot, dataDir) : null;

  const resolveConfigFilePath = (loaded: AnalysisBundle, repo: string | null): string => {
    const metaPath = (loaded.meta.configPath ?? '').trim();
    if (metaPath) return path.isAbsolute(metaPath) ? metaPath : path.resolve(repo ?? '.', metaPath);
    if (repo) return projectConfigFile(repo, dataDir);
    return path.join(dataDir, 'projects', 'default.yml');
  };

  const loadBundle = (bundlePath: string, repo?: string): AnalysisBundle => {
    const loaded = readBundleFile(bundlePath);
    const nextRepo = repo ? path.resolve(repo) : findRepoRoot(path.dirname(path.resolve(bundlePath))) ?? repoRoot;
    const nextCacheDir = nextRepo ? projectCacheDir(nextRepo, dataDir) : null;
    // 全部校验通过后再替换状态，避免失败时破坏当前视图
    bundle = loaded;
    baseConfig = loaded.meta.effectiveConfig ? cloneConfig(loaded.meta.effectiveConfig) : defaultConfig();
    configSource = loaded.meta.configSource ?? (nextRepo ? (fs.existsSync(resolveConfigFilePath(loaded, nextRepo)) ? 'file' : 'default') : 'default');
    configFilePath = resolveConfigFilePath(loaded, nextRepo);
    repoRoot = nextRepo;
    cacheDir = nextCacheDir;
    return loaded;
  };

  const saveCurrentConfig = (draft: EffectiveConfig): { config: EffectiveConfig; path: string } => {
    if (!bundle || !repoRoot) throw new Error('尚未载入仓库分析结果，无法保存配置');
    // 通过 YAML 往返校验（模式合法性、重复、字段范围等）
    const validated = parseConfigText(configToYaml(draft));
    const abs = saveConfig(repoRoot, validated, configFilePath, { dataDir });
    baseConfig = validated;
    configSource = 'file';
    configFilePath = abs;
    bundle.meta.effectiveConfig = validated;
    bundle.meta.configSource = 'file';
    bundle.meta.configPath = abs;
    bundle.meta.configHash = configHash(validated);
    return { config: validated, path: abs };
  };

  if (options.bundlePath !== undefined) {
    try {
      loadBundle(options.bundlePath, options.repo);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  const webDir = options.webDir ?? defaultWebDir();
  const webIndex = path.join(webDir, 'index.html');

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (pathname.startsWith('/api/') && !bundle) {
        sendJson(res, 409, NO_BUNDLE);
        return;
      }

      if (pathname === '/api/bundle' && req.method === 'GET') {
        sendJson(res, 200, bundleResponse(bundle!, baseConfig, configSource, configFilePath));
        return;
      }

      if (pathname === '/api/view' && req.method === 'POST') {
        let body: any;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, 400, { error: 'bad-request', message: (e as Error).message });
          return;
        }
        const session = sanitizeSession(body);
        let vm: ViewModel;
        try {
          vm = buildViewModel(bundle!, baseConfig, session);
        } catch (e) {
          sendJson(res, 500, { error: 'view-failed', message: (e as Error).message });
          return;
        }
        sendJson(res, 200, vm);
        return;
      }

      if (pathname === '/api/preview' && req.method === 'POST') {
        let body: any;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, 400, { error: 'bad-request', message: (e as Error).message });
          return;
        }
        const draft = mergeDraftConfig(baseConfig, body);
        sendJson(res, 200, { preview: previewConfig(bundle!, draft), configHash: hashOf(draft) });
        return;
      }

      if (pathname === '/api/config' && req.method === 'POST') {
        let body: any;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, 400, { error: 'bad-request', message: (e as Error).message });
          return;
        }
        const draft = mergeDraftConfig(baseConfig, body);
        try {
          const saved = saveCurrentConfig(draft);
          sendJson(res, 200, {
            config: saved.config,
            configHash: configHash(saved.config),
            configPath: saved.path,
            configSource: 'file',
            saved: true,
          });
        } catch (e) {
          sendJson(res, 400, { error: 'config-save-failed', message: (e as Error).message });
        }
        return;
      }

      if (pathname === '/api/source' && req.method === 'GET') {
        const nodeId = url.searchParams.get('nodeId') ?? '';
        const sideReq = url.searchParams.get('side') === 'base' ? 'base' : 'head';
        const result = extractMethodSource(bundle!, cacheDir, nodeId, sideReq);
        sendJson(res, result.status, result.body);
        return;
      }

      if (pathname === '/api/lines' && req.method === 'GET') {
        const rel = url.searchParams.get('path') ?? '';
        const side = url.searchParams.get('side') === 'base' ? 'base' : 'head';
        const start = Math.max(1, Number(url.searchParams.get('start')) || 1);
        const endRaw = Number(url.searchParams.get('end')) || start;
        const end = Math.max(start, Math.min(endRaw, start + 400));
        if (!cacheDir || !rel) {
          sendJson(res, 404, { error: 'source-unavailable', message: '快照不可用' });
          return;
        }
        const oid = side === 'base' ? bundle!.meta.base : (bundle!.meta.headSnapshot ?? bundle!.meta.head);
        const content = readSnapshotCacheFile(cacheDir, oid, rel);
        if (content === null) {
          sendJson(res, 404, {
            error: 'source-unavailable',
            message: '快照中未找到该文件 · fileHash 不匹配或快照已清理',
          });
          return;
        }
        const all = content.split(/\r?\n/);
        const safeStart = Math.min(start, all.length);
        const safeEnd = Math.min(end, all.length);
        const lines: { n: number; code: string }[] = [];
        for (let n = safeStart; n <= safeEnd; n++) lines.push({ n, code: all[n - 1] ?? '' });
        sendJson(res, 200, { path: rel, side, startLine: safeStart, endLine: safeEnd, totalLines: all.length, lines });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'not-found', message: `未知接口：${pathname}` });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }

      // 静态资源（构建产物 dist/web）
      const rel = pathname === '/' ? '/index.html' : pathname;
      let filePath = path.join(webDir, ...rel.split('/').filter(Boolean));
      if (!filePath.startsWith(webDir)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        // 前端入口回退
        filePath = webIndex;
      }
      if (!fs.existsSync(filePath)) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Web UI 尚未构建：先运行 npm run build:web，或在仓库根执行 npm run build');
        return;
      }
      const data = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=60',
        'Content-Length': data.length,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(data);
    } catch (e) {
      sendJson(res, 500, { error: 'internal', message: (e as Error).message });
    }
  };

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });

  const host = options.host ?? '127.0.0.1';
  const portWanted = options.port ?? 4173;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(portWanted, host, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : portWanted;
      resolve({
        server,
        port,
        url: `http://${host}:${port}`,
        get bundle() {
          return bundle;
        },
        get config() {
          return baseConfig;
        },
        get cacheDir() {
          return cacheDir;
        },
        setBundle: (bundlePath: string, repo?: string) => {
          const loaded = loadBundle(bundlePath, repo);
          return bundleResponse(loaded, baseConfig, configSource, configFilePath);
        },
        clearBundle: () => {
          bundle = null;
          baseConfig = defaultConfig();
          configSource = 'default';
          cacheDir = null;
          repoRoot = null;
          configFilePath = '';
        },
        close: () =>
          new Promise<void>((res2) => {
            server.close(() => res2());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

/**
 * 分析工作进程（由 Electron 主进程通过 child_process.fork 启动，以 ELECTRON_RUN_AS_NODE 方式运行）：
 * 负责执行 analyze 流水线并把 bundle 写到 <repo>/.review-graph/bundle.json，通过 IPC 回报进度与结果。
 * 独立进程避免阻塞界面与本地 HTTP 服务，也避免解析失败影响主进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { analyze } from '../core/analyze.js';
import { canonicalJson } from '../core/canonical.js';
import { ConfigError } from '../core/config.js';
import type { AnalyzeRequest, AnalyzeSummary, WorkerMessage } from './types.js';

const send = (msg: WorkerMessage, cb?: (err: Error | null) => void): void => {
  if (typeof process.send === 'function') process.send(msg, cb ?? (() => {}));
  else cb?.(null);
};

function splitGlobs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
}

function fail(error: string): void {
  send({ type: 'error', error }, () => process.exit(1));
}

function main(): void {
  let req: AnalyzeRequest;
  try {
    req = JSON.parse(process.env.RGRAPH_JOB ?? '{}') as AnalyzeRequest;
  } catch {
    fail('内部错误：分析参数无法解析');
    return;
  }
  if (!req || typeof req.repo !== 'string' || !req.repo || typeof req.base !== 'string' || !req.base.trim() || typeof req.changed !== 'string' || !req.changed.trim()) {
    fail('缺少仓库路径或分支选择');
    return;
  }
  const repo = path.resolve(req.repo);
  const baseRef = req.base.trim();
  const changedRef = req.changed.trim();
  if (baseRef === changedRef) {
    fail('base 与 changed 不能是同一个分支');
    return;
  }
  const started = Date.now();
  try {
    const res = analyze({
      repo,
      range: `${baseRef}...${changedRef}`,
      configPath: (req.configPath ?? '').trim() || undefined,
      dataDir: (req.dataDir ?? '').trim() || undefined,
      cliOverrides: {
        excludeUpstreamGlobs: splitGlobs(req.excludeUpstreamGlobs),
        excludeChangedGlobs: splitGlobs(req.excludeChangedGlobs),
      },
      onProgress: (stage) => send({ type: 'progress', stage }),
    });
    const bundle = res.bundle;
    const text = canonicalJson(bundle);
    const outPath = path.join(repo, '.review-graph', 'bundle.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text + '\n', 'utf8');

    let add = 0;
    let del = 0;
    let methodChanges = 0;
    let warnings = 0;
    let errors = 0;
    for (const c of bundle.changes) {
      add += c.stats.add;
      del += c.stats.del;
      if (c.kind === 'method') methodChanges++;
    }
    for (const d of bundle.diagnostics) {
      if (d.severity === 'warning') warnings++;
      else if (d.severity === 'error') errors++;
    }
    const summary: AnalyzeSummary = {
      repo,
      repoName: bundle.meta.repo,
      range: bundle.meta.range,
      baseLabel: bundle.meta.baseLabel,
      headLabel: bundle.meta.headLabel,
      base: bundle.meta.base,
      head: bundle.meta.head,
      changes: bundle.changes.length,
      methodChanges,
      nonmethodChanges: bundle.changes.length - methodChanges,
      add,
      del,
      nodes: bundle.nodes.length,
      edges: bundle.edges.length,
      diagnostics: bundle.diagnostics.length,
      warnings,
      errors,
      configPath: res.configPath,
      configSource: res.configSource,
      outPath,
      elapsedMs: Date.now() - started,
    };
    send({ type: 'done', outPath, summary }, () => process.exit(0));
  } catch (e) {
    let message = (e as Error)?.message || String(e);
    if (e instanceof ConfigError) {
      message = `配置错误${e.line ? `（第 ${e.line} 行）` : ''}：${e.message}`;
    }
    fail(message);
  }
}

main();

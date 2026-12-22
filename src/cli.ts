#!/usr/bin/env node
/**
 * rgraph 命令行入口：
 *   rgraph analyze --repo . --range main...HEAD [--config <yml>] [--out <bundle.json>]
 *   rgraph serve   --bundle <bundle.json> [--port 4173] [--repo .]
 * 默认 bundle 与快照缓存写入软件数据目录（<dataDir>/cache/<项目标识>/），不写入被分析的仓库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { analyze, TOOL_VERSION } from './core/analyze.js';
import { canonicalJson, shortHash } from './core/canonical.js';
import { ConfigError, configToYaml } from './core/config.js';
import { startServer } from './server.js';

function fail(message: string): never {
  process.stderr.write(`错误：${message}\n`);
  process.exit(1);
}

const program = new Command();
program
  .name('rgraph')
  .description('循迹 · 调用图引导的 Git Diff 审查工具（Java / tree-sitter）')
  .version(TOOL_VERSION, '-v, --version', '显示版本号');

program
  .command('analyze')
  .description('分析 commit range，生成 canonical AnalysisBundle')
  .requiredOption('--repo <dir>', 'Git 仓库目录')
  .requiredOption('--range <range>', '提交范围：main...HEAD（三点，以 merge-base 为 base）或 A..B（两点）')
  .option('--config <path>', '显式指定配置文件（默认使用软件数据目录下的项目配置）')
  .option('--data-dir <dir>', '软件数据目录（默认 %APPDATA%/xuji-review 或 RGRAPH_DATA_DIR）')
  .option('--out <path>', 'bundle 输出路径（默认写到软件数据目录 cache/<项目>/bundle.json；- 表示写到 stdout）')
  .option('--exclude-upstream-glob <glob>', '追加到 exclude.asUpstream（可重复）', collect, [] as string[])
  .option('--exclude-changed-glob <glob>', '追加到 exclude.asChanged（可重复）', collect, [] as string[])
  .option('--no-progress', '不输出阶段进度')
  .action(async (opts) => {
    const repo = path.resolve(opts.repo);
    if (!fs.existsSync(repo)) fail(`仓库目录不存在：${repo}`);
    const showProgress = opts.progress !== false && process.stderr.isTTY;
    const started = Date.now();
    try {
      const res = analyze({
        repo,
        range: opts.range,
        configPath: opts.config,
        dataDir: opts.dataDir,
        cliOverrides: {
          excludeUpstreamGlobs: opts.excludeUpstreamGlob,
          excludeChangedGlobs: opts.excludeChangedGlob,
        },
        onProgress: showProgress ? (stage) => process.stderr.write(`· ${stage}\n`) : undefined,
      });
      const text = canonicalJson(res.bundle);
      if (opts.out === '-') {
        process.stdout.write(text + '\n');
      } else {
        const outPath = opts.out
          ? path.isAbsolute(opts.out)
            ? opts.out
            : path.resolve(process.cwd(), opts.out)
          : res.bundlePath;
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, text + '\n', 'utf8');
        const b = res.bundle;
        const methodChanges = b.changes.filter((c) => c.kind === 'method').length;
        const nonmethodChanges = b.changes.length - methodChanges;
        let add = 0;
        let del = 0;
        for (const c of b.changes) {
          add += c.stats.add;
          del += c.stats.del;
        }
        let errors = 0;
        let warnings = 0;
        for (const d of b.diagnostics) {
          if (d.severity === 'error') errors++;
          else if (d.severity === 'warning') warnings++;
        }
        const lines = [
          `仓库 ${b.meta.repo}`,
          `范围 ${b.meta.range}  base ${shortHash(b.meta.base)} → head ${shortHash(b.meta.head)}`,
          `变更 ${b.changes.length} 项（方法 ${methodChanges} · 非方法 ${nonmethodChanges}） +${add} −${del}`,
          `调用图 ${b.nodes.length} 节点 / ${b.edges.length} 边 · 诊断 ${b.diagnostics.length} 条（error ${errors} / warning ${warnings}）`,
          `配置 ${res.configPath}（${res.configSource === 'file' ? '文件' : '默认配置'}）· configHash ${b.meta.configHash.slice(0, 12)} · inputHash ${b.meta.inputHash.slice(0, 12)}`,
          `bundle 已写入 ${path.relative(process.cwd(), outPath) || outPath}（${(text.length / 1024).toFixed(1)} KB，${Date.now() - started} ms）`,
          `快照缓存位于软件数据目录 ${res.cacheDir}`,
        ];
        process.stdout.write(lines.join('\n') + '\n');
        if (res.configSource === 'file' && opts.config && process.env.RGRAPH_PRINT_CONFIG === '1') {
          process.stdout.write(configToYaml(res.config));
        }
      }
    } catch (e) {
      if (e instanceof ConfigError) {
        fail(`${res_config_label(opts.config)} 配置错误${e.line ? `（第 ${e.line} 行）` : ''}：${e.message}`);
      }
      fail((e as Error).message);
    }
  });

function res_config_label(p: string): string {
  return p || '项目配置';
}

function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

program
  .command('serve')
  .description('启动本地审查视图（读取既有 bundle，不重新解析）')
  .requiredOption('--bundle <path>', 'bundle 文件路径')
  .option('--port <port>', '端口（默认 4173）', '4173')
  .option('--host <host>', '监听地址（默认 127.0.0.1）', '127.0.0.1')
  .option('--repo <dir>', '仓库目录（用于定位软件数据目录下该项目的快照缓存；建议显式传入）')
  .option('--data-dir <dir>', '软件数据目录（保存排除配置用；默认 %APPDATA%/xuji-review）')
  .action(async (opts) => {
    const port = Number(opts.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) fail(`非法端口：${opts.port}`);
    try {
      const running = await startServer({
        bundlePath: opts.bundle,
        repo: opts.repo,
        dataDir: opts.dataDir,
        host: opts.host,
        port,
      });
      process.stdout.write(`循迹视图已启动：${running.url}\n`);
      process.stdout.write(`bundle：${path.resolve(opts.bundle)}\n`);
      process.stdout.write(`快照缓存：${running.cacheDir ? path.join(running.cacheDir, 'snapshots') : '未找到（请传入 --repo 或重新分析）'}\n`);
      process.stdout.write('按 Ctrl+C 停止\n');
      const stop = async () => {
        await running.close();
        process.exit(0);
      };
      process.on('SIGINT', () => void stop());
      process.on('SIGTERM', () => void stop());
    } catch (e) {
      fail((e as Error).message);
    }
  });

program.parseAsync(process.argv).catch((e) => fail((e as Error).message));

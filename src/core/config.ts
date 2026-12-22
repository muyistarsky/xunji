import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LineCounter, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { hashOf } from './canonical.js';
import { normalizePattern, validatePattern } from './glob.js';
import type { EffectiveConfig, RuleGroup, ViewSession } from './types.js';

export class ConfigError extends Error {
  readonly line: number | null;
  constructor(message: string, line: number | null = null) {
    super(message);
    this.name = 'ConfigError';
    this.line = line;
  }
}

/** Java 项目的默认排除规则：测试目录既不算变更对象，也不算上游调用方。 */
export const DEFAULT_EXCLUDE_PATTERNS = ['**/test/**'];

export function defaultConfig(): EffectiveConfig {
  return {
    version: 1,
    exclude: {
      asUpstream: { enabled: true, patterns: [...DEFAULT_EXCLUDE_PATTERNS] },
      asChanged: { enabled: true, patterns: [...DEFAULT_EXCLUDE_PATTERNS] },
    },
    view: { upstreamDepth: 2 },
  };
}

/**
 * 软件数据目录：项目配置、最近记录等写在软件自己的目录，而不是被分析的仓库里。
 * 可用 RGRAPH_DATA_DIR 覆盖（测试 / 演示用）；Electron 会显式传入 app.getPath('userData')。
 */
export function defaultDataDir(): string {
  const env = (process.env.RGRAPH_DATA_DIR ?? '').trim();
  if (env) return path.resolve(env);
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appdata, 'xuji-review');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'xuji-review');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'xuji-review');
}

/** 每个仓库一个稳定标识：<仓库名>-<规范化路径哈希>（大小写不敏感平台按小写路径区分）。 */
export function projectSlug(repoRoot: string): string {
  const abs = path.resolve(repoRoot);
  const key = hashOf({ repo: process.platform === 'win32' ? abs.toLowerCase() : abs }).slice(0, 12);
  const base = path.basename(abs).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'repo';
  return `${base}-${key}`;
}

/** 每个仓库一份配置：<dataDir>/projects/<仓库名>-<路径哈希>.yml。 */
export function projectConfigFile(repoRoot: string, dataDir = defaultDataDir()): string {
  return path.join(dataDir, 'projects', `${projectSlug(repoRoot)}.yml`);
}

/** 项目分析产物目录（软件数据目录下，不写入被分析的仓库）：<dataDir>/cache/<项目标识>/。 */
export function projectCacheDir(repoRoot: string, dataDir = defaultDataDir()): string {
  return path.join(path.resolve(dataDir), 'cache', projectSlug(repoRoot));
}

/** 默认 bundle 路径：<dataDir>/cache/<项目标识>/bundle.json。 */
export function projectBundleFile(repoRoot: string, dataDir = defaultDataDir()): string {
  return path.join(projectCacheDir(repoRoot, dataDir), 'bundle.json');
}

/** 快照缓存目录：<dataDir>/cache/<项目标识>/snapshots/。 */
export function projectSnapshotDir(repoRoot: string, dataDir = defaultDataDir()): string {
  return path.join(projectCacheDir(repoRoot, dataDir), 'snapshots');
}

export function resolveConfigPath(repoRoot: string, configPath?: string | null, dataDir?: string): string {
  const custom = (configPath ?? '').trim();
  if (custom) return path.isAbsolute(custom) ? custom : path.resolve(repoRoot, custom);
  return projectConfigFile(repoRoot, dataDir);
}

function lineOfLineCounter(lc: LineCounter, offset: number): number {
  return lc.linePos(offset).line;
}

/**
 * 解析 .review-graph.yml（YAML v1）。未知键、空模式、非字符串模式、非法深度都会抛出带行号的 ConfigError。
 */
export function parseConfigText(text: string): EffectiveConfig {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, strict: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    const e = doc.errors[0];
    const line = e.linePos?.[0]?.line ?? null;
    throw new ConfigError(`YAML 语法错误：${e.message.split('\n')[0]}`, line);
  }
  const root = doc.contents;
  if (root === null || root === undefined) {
    // 空文件按默认空配置处理
    return defaultConfig();
  }
  if (!isMap(root)) throw new ConfigError('配置顶层必须是映射（version / exclude / view）', 1);
  const lineAt = (offset: number | undefined) => (offset === undefined ? null : lineOfLineCounter(lc, offset));

  validateKeys(root, ['version', 'exclude', 'view'], '顶层');

  const versionNode = root.get('version', true);
  if (!versionNode) throw new ConfigError('缺少 version: 1', 1);
  if (!isScalar(versionNode) || (versionNode as any).value !== 1) {
    throw new ConfigError('仅支持 version: 1', lineAt((versionNode as any)?.range?.[0]));
  }

  const cfg = defaultConfig();

  const excludeNode = root.get('exclude', true);
  if (excludeNode !== undefined) {
    if (!isMap(excludeNode)) throw new ConfigError('exclude 必须是映射（asUpstream / asChanged）', lineAt((excludeNode as any)?.range?.[0]));
    validateKeys(excludeNode, ['asUpstream', 'asChanged'], 'exclude');
    for (const groupName of ['asUpstream', 'asChanged'] as const) {
      const gNode = excludeNode.get(groupName, true);
      if (gNode === undefined) continue;
      cfg.exclude[groupName] = parseRuleGroup(gNode, groupName, lineAt);
    }
  }

  const viewNode = root.get('view', true);
  if (viewNode !== undefined) {
    if (!isMap(viewNode)) throw new ConfigError('view 必须是映射（upstreamDepth）', lineAt((viewNode as any)?.range?.[0]));
    validateKeys(viewNode, ['upstreamDepth'], 'view');
    const dNode = viewNode.get('upstreamDepth', true);
    if (dNode !== undefined) {
      if (!isScalar(dNode) || !Number.isInteger(dNode.value) || (dNode.value as number) < 1 || (dNode.value as number) > 3) {
        throw new ConfigError('view.upstreamDepth 必须是 1–3 的整数', lineAt((dNode as any)?.range?.[0]));
      }
      cfg.view.upstreamDepth = dNode.value as number;
    }
  }

  return cfg;
}

function validateKeys(map: any, allowed: string[], where: string): void {
  for (const item of map.items) {
    const k = isScalar(item.key) ? String(item.key.value) : String(item.key);
    if (!allowed.includes(k)) {
      throw new ConfigError(`${where} 存在未知键 "${k}"（允许：${allowed.join(' / ')}）`, item.key?.range?.[0] !== undefined ? item.key.range[0] + 1 : null);
    }
  }
}

function parseRuleGroup(node: any, groupName: string, lineAt: (offset: number | undefined) => number | null): RuleGroup {
  if (!isMap(node)) {
    throw new ConfigError(`exclude.${groupName} 必须是映射（enabled / patterns）`, lineAt(node?.range?.[0]));
  }
  validateKeys(node, ['enabled', 'patterns'], `exclude.${groupName}`);
  const group: RuleGroup = { enabled: true, patterns: [] };
  const enabledNode = node.get('enabled', true);
  if (enabledNode !== undefined) {
    if (!isScalar(enabledNode) || typeof enabledNode.value !== 'boolean') {
      throw new ConfigError(`exclude.${groupName}.enabled 必须是 true 或 false`, lineAt(enabledNode?.range?.[0]));
    }
    group.enabled = enabledNode.value;
  }
  const patternsNode = node.get('patterns', true);
  if (patternsNode !== undefined) {
    if (!isSeq(patternsNode)) {
      throw new ConfigError(`exclude.${groupName}.patterns 必须是字符串列表`, lineAt(patternsNode?.range?.[0]));
    }
    const seen = new Set<string>();
    for (const item of patternsNode.items) {
      const line = lineAt((item as any)?.range?.[0]);
      if (!isScalar(item) || typeof item.value !== 'string') {
        throw new ConfigError(`exclude.${groupName}.patterns 中存在非字符串模式`, line);
      }
      const raw = item.value;
      const check = validatePattern(raw);
      if (!check.ok) throw new ConfigError(`exclude.${groupName}.patterns 中的模式 "${raw}" 非法：${check.error}`, line);
      const norm = normalizePattern(raw);
      if (seen.has(norm)) throw new ConfigError(`exclude.${groupName}.patterns 中模式 "${raw}" 重复`, line);
      seen.add(norm);
      group.patterns.push(norm);
    }
  }
  return group;
}

export interface LoadedConfig {
  config: EffectiveConfig;
  source: 'file' | 'default';
  /** 实际配置文件的绝对路径（软件数据目录下，或显式指定的路径） */
  configPath: string;
  filePath: string;
}

export function loadConfig(repoRoot: string, configPath?: string | null, opts: { dataDir?: string } = {}): LoadedConfig {
  const abs = resolveConfigPath(repoRoot, configPath, opts.dataDir);
  if (!fs.existsSync(abs)) {
    return { config: defaultConfig(), source: 'default', configPath: abs, filePath: abs };
  }
  const text = fs.readFileSync(abs, 'utf8');
  const config = parseConfigText(text);
  return { config, source: 'file', configPath: abs, filePath: abs };
}

/** 把配置写回软件数据目录（或显式指定的路径）。返回写入的绝对路径。 */
export function saveConfig(
  repoRoot: string,
  config: EffectiveConfig,
  configPath?: string | null,
  opts: { dataDir?: string } = {},
): string {
  const abs = resolveConfigPath(repoRoot, configPath, opts.dataDir);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, configToYaml(config), 'utf8');
  return abs;
}

/** 把 CLI 追加的 glob 合并进配置（追加，不替换文件配置）。 */
export function appendCliOverrides(
  config: EffectiveConfig,
  overrides: { excludeUpstreamGlobs?: string[]; excludeChangedGlobs?: string[] },
): EffectiveConfig {
  const next: EffectiveConfig = JSON.parse(JSON.stringify(config));
  for (const raw of overrides.excludeUpstreamGlobs ?? []) {
    const check = validatePattern(raw);
    if (!check.ok) throw new ConfigError(`--exclude-upstream-glob "${raw}" 非法：${check.error}`, null);
    const norm = normalizePattern(raw);
    if (!next.exclude.asUpstream.patterns.includes(norm)) next.exclude.asUpstream.patterns.push(norm);
  }
  for (const raw of overrides.excludeChangedGlobs ?? []) {
    const check = validatePattern(raw);
    if (!check.ok) throw new ConfigError(`--exclude-changed-glob "${raw}" 非法：${check.error}`, null);
    const norm = normalizePattern(raw);
    if (!next.exclude.asChanged.patterns.includes(norm)) next.exclude.asChanged.patterns.push(norm);
  }
  return next;
}

export function configHash(config: EffectiveConfig): string {
  return hashOf(config);
}

/** 把会话里的 exclude 草稿合并到当前生效配置（只影响当前会话）。 */
export function applySessionExclude(base: EffectiveConfig, exclude: ViewSession['exclude']): EffectiveConfig {
  if (!exclude) return cloneConfig(base);
  const next = cloneConfig(base);
  if (exclude.asUpstream) {
    if (typeof exclude.asUpstream.enabled === 'boolean') next.exclude.asUpstream.enabled = exclude.asUpstream.enabled;
    if (Array.isArray(exclude.asUpstream.patterns)) next.exclude.asUpstream.patterns = exclude.asUpstream.patterns.map(normalizePattern);
  }
  if (exclude.asChanged) {
    if (typeof exclude.asChanged.enabled === 'boolean') next.exclude.asChanged.enabled = exclude.asChanged.enabled;
    if (Array.isArray(exclude.asChanged.patterns)) next.exclude.asChanged.patterns = exclude.asChanged.patterns.map(normalizePattern);
  }
  return next;
}

export function cloneConfig(config: EffectiveConfig): EffectiveConfig {
  return JSON.parse(JSON.stringify(config)) as EffectiveConfig;
}

export function configToYaml(config: EffectiveConfig): string {
  const q = (p: string) => JSON.stringify(p);
  const lines: string[] = [];
  lines.push('version: 1');
  lines.push('exclude:');
  lines.push('  asUpstream:              # 开关一：谁不算上游调用方');
  lines.push(`    enabled: ${config.exclude.asUpstream.enabled}`);
  lines.push('    patterns:');
  for (const p of config.exclude.asUpstream.patterns) lines.push(`      - ${q(p)}`);
  lines.push('  asChanged:               # 开关二：谁不算变更对象（种子）');
  lines.push(`    enabled: ${config.exclude.asChanged.enabled}`);
  lines.push('    patterns:');
  for (const p of config.exclude.asChanged.patterns) lines.push(`      - ${q(p)}`);
  lines.push('# 可选：默认折叠深度（1–3），不写时取 2');
  lines.push('view:');
  lines.push(`  upstreamDepth: ${config.view.upstreamDepth}`);
  return lines.join('\n') + '\n';
}

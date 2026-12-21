import { describe, expect, it } from 'vitest';
import {
  normalizePattern,
  validatePattern,
  compilePattern,
  matchAnyPath,
} from '../src/core/glob.js';
import {
  ConfigError,
  applySessionExclude,
  configHash,
  configToYaml,
  defaultConfig,
  loadConfig,
  parseConfigText,
  projectConfigFile,
  saveConfig,
} from '../src/core/config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('glob 模式', () => {
  it('规范化 ./、反斜杠与目录模式', () => {
    expect(normalizePattern('./src/test/')).toBe('src/test/**');
    expect(normalizePattern('a\\b\\*.java')).toBe('a/b/*.java');
    expect(normalizePattern('  src/**  ')).toBe('src/**');
  });

  it('校验非法模式并给出原因', () => {
    expect(validatePattern('').ok).toBe(false);
    expect(validatePattern(' src/**').ok).toBe(false);
    expect(validatePattern('!foo/**').ok).toBe(false);
    expect(validatePattern('src/[abc').ok).toBe(false);
    expect(validatePattern('src/{a,b').ok).toBe(false);
    expect(validatePattern('src/**\\').ok).toBe(false);
    expect(validatePattern('src/**').ok).toBe(true);
    expect(validatePattern('**/*Test.java').ok).toBe(true);
    expect(validatePattern('src/{main,test}/**/*.java').ok).toBe(true);
  });

  it('匹配仓库相对 POSIX 路径，大小写敏感', () => {
    expect(compilePattern('src/test/**')('src/test/java/A.java')).toBe(true);
    expect(compilePattern('src/test/**')('src/main/java/A.java')).toBe(false);
    expect(compilePattern('**/*Test.java')('FooTest.java')).toBe(true);
    expect(compilePattern('**/*Test.java')('a/b/FooTest.java')).toBe(true);
    expect(compilePattern('**/*Test.java')('a/b/Footest.java')).toBe(false);
    const hit = matchAnyPath(['src/test/**', '**/*Test.java'], ['src/main/java/A.java', 'src/test/java/A.java']);
    expect(hit).toMatchObject({ matched: true, pattern: 'src/test/**', path: 'src/test/java/A.java' });
    expect(matchAnyPath(['**/generated/**'], ['src/main/java/com/acme/generated/G.java']).matched).toBe(true);
    expect(matchAnyPath(['**/generated/**'], ['src/main/java/com/acme/G.java']).matched).toBe(false);
    expect(matchAnyPath([], ['src/a.java']).matched).toBe(false);
  });
});

describe('配置 v1', () => {
  const yml = [
    'version: 1',
    'exclude:',
    '  asUpstream:',
    '    enabled: true',
    '    patterns:',
    '      - "src/test/**"',
    '      - "**/*Test.java"',
    '  asChanged:',
    '    enabled: false',
    '    patterns:',
    '      - "**/generated/**"',
    'view:',
    '    upstreamDepth: 3',
    '',
  ].join('\n');

  it('解析有效配置', () => {
    const c = parseConfigText(yml);
    expect(c.exclude.asUpstream).toEqual({ enabled: true, patterns: ['src/test/**', '**/*Test.java'] });
    expect(c.exclude.asChanged).toEqual({ enabled: false, patterns: ['**/generated/**'] });
    expect(c.view.upstreamDepth).toBe(3);
  });

  it('缺省值：规则开启、Java 默认排除 **/test/**、upstreamDepth=2', () => {
    const c = parseConfigText('version: 1\n');
    expect(c).toEqual(defaultConfig());
    expect(c.exclude.asUpstream).toEqual({ enabled: true, patterns: ['**/test/**'] });
    expect(c.exclude.asChanged).toEqual({ enabled: true, patterns: ['**/test/**'] });
    expect(c.view.upstreamDepth).toBe(2);
    // 显式文件配置不写 exclude 时也取默认排除（Java 测试目录）
    const partial = parseConfigText('version: 1\nview:\n  upstreamDepth: 1\n');
    expect(partial.exclude.asUpstream.patterns).toEqual(['**/test/**']);
  });

  it('抛出带行号的 ConfigError', () => {
    const bad = ['version: 1', 'exclude:', '  asUpstream:', '    enabled: true', '    patterns:', '      - "!bad/**"', ''].join('\n');
    try {
      parseConfigText(bad);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).line).toBe(6);
      expect((e as ConfigError).message).toContain('非法');
    }
    try {
      parseConfigText('version: 1\nview:\n  upstreamDepth: 9\n');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).line).toBe(3);
      expect((e as ConfigError).message).toContain('upstreamDepth');
    }
    expect(() => parseConfigText('version: 2\n')).toThrow(ConfigError);
    expect(() => parseConfigText('version: 1\nunknownKey: 1\n')).toThrow(ConfigError);
    expect(() => parseConfigText('version: 1\nexclude:\n  asUpstream:\n    enabled: "yes"\n')).toThrow(ConfigError);
  });

  it('YAML 往返与哈希稳定', () => {
    const c = parseConfigText(yml);
    const round = parseConfigText(configToYaml(c));
    expect(round).toEqual(c);
    expect(configHash(c)).toBe(configHash(parseConfigText(yml)));
    expect(configHash(c)).not.toBe(configHash(defaultConfig()));
  });

  it('applySessionExclude 不修改基础配置，并规范化模式', () => {
    const base = parseConfigText(yml);
    const next = applySessionExclude(base, {
      asUpstream: { enabled: false, patterns: ['./src/it/'] },
      asChanged: { patterns: ['gen/**'] },
    });
    expect(next.exclude.asUpstream).toEqual({ enabled: false, patterns: ['src/it/**'] });
    expect(next.exclude.asChanged).toEqual({ enabled: false, patterns: ['gen/**'] });
    expect(base.exclude.asUpstream.enabled).toBe(true);
    expect(base.exclude.asChanged.patterns).toEqual(['**/generated/**']);
  });

  it('loadConfig 缺文件回退默认配置，存在时读文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-cfg-'));
    try {
      const miss = loadConfig(dir, '.review-graph.yml');
      expect(miss.source).toBe('default');
      expect(miss.config).toEqual(defaultConfig());
      fs.writeFileSync(path.join(dir, '.review-graph.yml'), yml, 'utf8');
      const hit = loadConfig(dir, '.review-graph.yml');
      expect(hit.source).toBe('file');
      expect(hit.config.view.upstreamDepth).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('项目配置默认放在软件数据目录，不写进被分析的仓库', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-repo-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-data-'));
    try {
      const miss = loadConfig(repo, undefined, { dataDir });
      expect(miss.source).toBe('default');
      expect(miss.configPath.startsWith(dataDir)).toBe(true);
      expect(miss.configPath.startsWith(repo)).toBe(false);
      expect(miss.configPath).toBe(projectConfigFile(repo, dataDir));
      expect(miss.configPath).toContain('projects');

      const abs = saveConfig(repo, parseConfigText(yml), undefined, { dataDir });
      expect(abs.startsWith(dataDir)).toBe(true);
      expect(fs.existsSync(abs)).toBe(true);
      // 仓库目录下不会出现配置文件
      expect(fs.existsSync(path.join(repo, '.review-graph.yml'))).toBe(false);

      const hit = loadConfig(repo, undefined, { dataDir });
      expect(hit.source).toBe('file');
      expect(hit.config.view.upstreamDepth).toBe(3);
      expect(hit.filePath).toBe(abs);

      // 显式覆盖路径仍按绝对 / 相对仓库解析
      const explicit = path.join(repo, 'custom.yml');
      const saved2 = saveConfig(repo, defaultConfig(), 'custom.yml', { dataDir });
      expect(saved2).toBe(path.resolve(repo, 'custom.yml'));
      expect(explicit).toBe(saved2);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

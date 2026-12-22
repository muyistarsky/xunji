import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze } from '../src/core/analyze.js';
import { defaultConfig } from '../src/core/config.js';
import type { AnalysisBundle } from '../src/core/types.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

let repoDir: string;
let dataDir: string;
let bundle: AnalysisBundle;
let configSource: 'file' | 'default';
let configPath: string;
let cacheDir: string;
let bundlePath: string;

beforeAll(() => {
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-analyze-repo-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-analyze-data-'));
  git(repoDir, ['init', '-q', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'probe@example.com']);
  git(repoDir, ['config', 'user.name', 'probe']);

  writeFile(
    repoDir,
    'src/main/java/demo/User.java',
    ['package demo;', '', 'public class User {', '  private String name;', '  private int age;', '  public String getName() { return name; }', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/main/java/demo/Config.java',
    ['package demo;', '', 'import java.util.List;', '', 'public class Config {', '  public static final String VERSION = "1";', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/main/java/demo/OnlyImport.java',
    ['package demo;', '', 'import java.util.List;', '', 'public class OnlyImport {', '  List<String> items;', '}', ''].join('\n'),
  );
  writeFile(repoDir, 'config/app.yml', 'app://n  name: demo\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'base']);
  git(repoDir, ['checkout', '-qb', 'feat']);

  // 实体类：新增字段 + 新增 import（import 差异不应显示，字段变更应识别为字段）
  writeFile(
    repoDir,
    'src/main/java/demo/User.java',
    [
      'package demo;',
      '',
      'import java.util.Objects;',
      '',
      'public class User {',
      '  private String name;',
      '  private int age;',
      '  private String email;',
      '  public String getName() { return name; }',
      '}',
      '',
    ].join('\n'),
  );
  // 新增空类：应识别为类型定义（class），而不是 package/import
  writeFile(
    repoDir,
    'src/main/java/demo/Empty.java',
    ['package demo;', '', 'import java.util.List;', '', '/** 新增空类。 */', 'public class Empty {', '}', ''].join('\n'),
  );
  // 仅 import 变更：不应产生任何变更对象
  writeFile(
    repoDir,
    'src/main/java/demo/OnlyImport.java',
    ['package demo;', '', 'import java.util.List;', 'import java.util.Map;', '', 'public class OnlyImport {', '  List<String> items;', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/main/java/demo/Config.java',
    ['package demo;', '', 'import java.util.List;', 'import java.util.Map;', '', 'public class Config {', '  public static final String VERSION = "2";', '}', ''].join('\n'),
  );
  writeFile(repoDir, 'config/app.yml', 'app://n  name: demo-v2\n  port: 8080\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'feat']);

  const res = analyze({ repo: repoDir, range: 'main...feat', dataDir });
  bundle = res.bundle;
  configSource = res.configSource;
  configPath = res.configPath;
  cacheDir = res.cacheDir;
  bundlePath = res.bundlePath;
});

afterAll(() => {
  fs.rmSync(repoDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('analyze：片段分类、package/import 过滤与非 Java 变更', () => {
  it('默认配置来自软件数据目录，不写入仓库，且默认排除 **/test/**', () => {
    expect(configSource).toBe('default');
    expect(configPath.startsWith(dataDir)).toBe(true);
    expect(configPath.startsWith(repoDir)).toBe(false);
    expect(bundle.meta.effectiveConfig).toEqual(defaultConfig());
    expect(bundle.meta.effectiveConfig?.exclude.asChanged.patterns).toEqual(['**/test/**']);
    expect(bundle.meta.effectiveConfig?.exclude.asUpstream.patterns).toEqual(['**/test/**']);
    expect(fs.existsSync(path.join(repoDir, '.review-graph.yml'))).toBe(false);
  });

  it('只改了 package/import 的文件不产生变更对象；任何对象都不会被识别成 package/import', () => {
    expect(bundle.changes.some((c) => c.ownerKind.includes('package') || c.ownerKind.includes('import'))).toBe(false);
    expect(bundle.changes.some((c) => c.path.endsWith('OnlyImport.java'))).toBe(false);
  });

  it('实体类字段、静态常量、新增空类分别识别为字段 / 静态常量 / 类型定义', () => {
    const field = bundle.changes.find((c) => c.path.endsWith('User.java'))!;
    expect(field).toMatchObject({ kind: 'nonmethod', name: 'email', display: 'User.email' });
    expect(field.ownerKind).toContain('字段');
    expect(field.diff.unified.length).toBeGreaterThan(0);

    const constChange = bundle.changes.find((c) => c.path.endsWith('Config.java'))!;
    expect(constChange.ownerKind).toContain('静态常量');
    expect(constChange.display).toBe('Config.VERSION');

    const empty = bundle.changes.find((c) => c.path.endsWith('Empty.java'))!;
    expect(empty.kind).toBe('nonmethod');
    expect(empty.ownerKind).toContain('类型定义');
    expect(empty.display).toBe('Empty');
    expect(empty.status).toBe('added');
  });

  it('非 Java 文件作为未解析文件保留完整 diff（before/after/unified）', () => {
    const yml = bundle.changes.find((c) => c.path === 'config/app.yml')!;
    expect(yml).toBeTruthy();
    expect(yml.kind).toBe('nonmethod');
    expect(yml.ownerKind).toContain('未解析文件');
    expect(yml.status).toBe('modified');
    expect(yml.stats).toEqual({ add: 2, del: 1 });
    expect(yml.diff.before.length).toBeGreaterThan(0);
    expect(yml.diff.after.length).toBeGreaterThan(0);
    expect(yml.diff.unified.length).toBeGreaterThan(0);
  });

  it('快照缓存同时写入非 Java 文件，供 /api/lines 读取完整代码', () => {
    expect(cacheDir.startsWith(dataDir)).toBe(true);
    expect(bundlePath.startsWith(dataDir)).toBe(true);
    expect(fs.existsSync(path.join(repoDir, '.review-graph'))).toBe(false);
    const headCache = path.join(cacheDir, 'snapshots', bundle.meta.head, 'config', 'app.yml');
    expect(fs.existsSync(headCache)).toBe(true);
    expect(fs.readFileSync(headCache, 'utf8')).toContain('port: 8080');
  });
});

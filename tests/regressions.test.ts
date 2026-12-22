import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze, buildViewModel } from '../src/core/index.js';
import type { AnalysisBundle, ChangeObject } from '../src/core/types.js';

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
let cacheDir: string;
let bundlePath: string;

const mdBase = Array.from({ length: 20 }, (_, i) => `line ${String(i + 1).padStart(2, '0')}`).join('\n') + '\n';
const mdHead =
  Array.from({ length: 20 }, (_, i) => {
    if (i === 4) return 'line 05 CHANGED';
    if (i === 19) return 'line 20 CHANGED';
    return `line ${String(i + 1).padStart(2, '0')}`;
  }).join('\n') + '\nline 21 added\n';

beforeAll(() => {
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-reg-repo-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-reg-data-'));
  git(repoDir, ['init', '-q', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'probe@example.com']);
  git(repoDir, ['config', 'user.name', 'probe']);

  writeFile(
    repoDir,
    'src/demo/Entry.java',
    ['package demo;', 'public class Entry {', '  public void root() { new Service().run(); new Service().helper(); new Other().work(); }', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/demo/Service.java',
    [
      'package demo;',
      '',
      'import java.util.List;',
      'import java.util.Map;',
      '',
      'public class Service {',
      '  public int run() {',
      '    return 1;',
      '  }',
      '  public int helper() {',
      '    return 2;',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  writeFile(
    repoDir,
    'src/demo/Other.java',
    ['package demo;', 'public class Other {', '  public int work() {', '    return 10;', '  }', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/demo/Entity.java',
    ['package demo;', 'public class Entity {', '  private long id;', '  private String name;', '  private int age;', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/demo/PkgOnly.java',
    ['package demo;', 'public class PkgOnly {', '  private int a;', '}', ''].join('\n'),
  );
  writeFile(
    repoDir,
    'src/demo/PkgMethod.java',
    ['package demo;', 'public class PkgMethod {', '  public int v() {', '    return 1;', '  }', '}', ''].join('\n'),
  );
  writeFile(repoDir, 'README.md', mdBase);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'base']);
  git(repoDir, ['checkout', '-qb', 'feat']);

  // Service：新增 import + run 方法体修改（同文件另有未变更的 helper）
  writeFile(
    repoDir,
    'src/demo/Service.java',
    [
      'package demo;',
      '',
      'import java.util.List;',
      'import java.util.Map;',
      'import java.util.Set;',
      '',
      'public class Service {',
      '  public int run() {',
      '    return 3;',
      '  }',
      '  public int helper() {',
      '    return 2;',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  // Other：正常方法变更
  writeFile(
    repoDir,
    'src/demo/Other.java',
    ['package demo;', 'public class Other {', '  public int work() {', '    return 20;', '  }', '}', ''].join('\n'),
  );
  // Entity：仅删除字段（类名未变）
  writeFile(
    repoDir,
    'src/demo/Entity.java',
    ['package demo;', 'public class Entity {', '  private long id;', '}', ''].join('\n'),
  );
  // PkgOnly：只改 package，不产生变更对象
  writeFile(
    repoDir,
    'src/demo/PkgOnly.java',
    ['package demo.v2;', 'public class PkgOnly {', '  private int a;', '}', ''].join('\n'),
  );
  // PkgMethod：改 package + 改方法体 → 只保留方法变更，不额外出现“类型定义”孤立条目
  writeFile(
    repoDir,
    'src/demo/PkgMethod.java',
    ['package demo.v2;', 'public class PkgMethod {', '  public int v() {', '    return 2;', '  }', '}', ''].join('\n'),
  );
  // NewThing：新增类（含方法 + import/package + 单独 } 噪声）
  writeFile(
    repoDir,
    'src/demo/NewThing.java',
    ['package demo;', '', 'import java.util.List;', '', 'public class NewThing {', '  public void hello() {', '    System.out.println("hi");', '  }', '}', ''].join('\n'),
  );
  // README：一处修改 + 末尾一处修改（同一文件两处 diff）
  writeFile(repoDir, 'README.md', mdHead);

  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'feat']);

  const res = analyze({ repo: repoDir, range: 'main...feat', dataDir });
  bundle = res.bundle;
  cacheDir = res.cacheDir;
  bundlePath = res.bundlePath;
});

afterAll(() => {
  fs.rmSync(repoDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function changesOf(p: string): ChangeObject[] {
  return bundle.changes.filter((c) => c.path === p);
}

describe('回归：孤立列表不重复、噪声过滤、实体类字段删除与非代码文件 diff', () => {
  it('分析产物（bundle 与快照）只写入软件数据目录，不写入仓库', () => {
    expect(cacheDir.startsWith(dataDir)).toBe(true);
    expect(bundlePath.startsWith(dataDir)).toBe(true);
    expect(fs.existsSync(bundlePath)).toBe(false); // bundle 由 CLI / worker 写出，analyze 只返回路径
    expect(fs.existsSync(path.join(repoDir, '.review-graph'))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, '.git', 'rgraph-cache'))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'snapshots', bundle.meta.head, 'README.md'))).toBe(true);
  });

  it('package/import 变更不产生变更对象；同文件方法变更不会额外冒出“类型定义”孤立条目', () => {
    expect(changesOf('src/demo/PkgOnly.java')).toHaveLength(0);
    const service = changesOf('src/demo/Service.java');
    expect(service).toHaveLength(1);
    expect(service[0]).toMatchObject({ kind: 'method', name: 'run', status: 'modified' });
    const pkgMethod = changesOf('src/demo/PkgMethod.java');
    expect(pkgMethod).toHaveLength(1);
    expect(pkgMethod[0]).toMatchObject({ kind: 'method', name: 'v', status: 'modified' });
  });

  it('新增带方法的类只产生方法变更，不产生“类型定义”或单独的 "}" 初始化块', () => {
    const list = changesOf('src/demo/NewThing.java');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'method', name: 'hello', status: 'added' });
    expect(bundle.changes.some((c) => /初始化块/.test(c.ownerKind))).toBe(false);
    expect(bundle.changes.some((c) => c.kind === 'nonmethod' && /^[}\s]+$/.test(c.name))).toBe(false);
  });

  it('实体类仅删除字段时识别为“字段 · 修改”，而不是整个文件删除', () => {
    const list = changesOf('src/demo/Entity.java');
    expect(list).toHaveLength(1);
    const c = list[0];
    expect(c.kind).toBe('nonmethod');
    expect(c.status).toBe('modified');
    expect(c.ownerKind).toContain('字段');
    expect(c.stats).toEqual({ add: 0, del: 2 });
    // 上下文来自完整类体：包含类声明与保留字段
    const lines = c.diff.unified;
    expect(lines.some((l) => l.t === 'hunk')).toBe(true);
    expect(lines.some((l) => l.t === 'ctx' && l.code.includes('public class Entity'))).toBe(true);
    expect(lines.some((l) => l.t === 'ctx' && l.code.includes('private long id'))).toBe(true);
    expect(lines.some((l) => l.t === 'del' && l.code.includes('private String name'))).toBe(true);
  });

  it('非代码文件（md）以文件为组织单位：多处 diff 合并为一个条目，且 before/after/unified 覆盖整份文件', () => {
    const list = changesOf('README.md');
    expect(list).toHaveLength(1);
    const c = list[0];
    expect(c.kind).toBe('nonmethod');
    expect(c.ownerKind).toContain('未解析文件');
    expect(c.status).toBe('modified');
    expect(c.stats).toEqual({ add: 3, del: 2 });
    expect(c.lineRange).toEqual([5, 21]);
    expect(c.diff.before).toHaveLength(20);
    expect(c.diff.after).toHaveLength(21);
    const adds = c.diff.unified.filter((l) => l.t === 'add');
    const dels = c.diff.unified.filter((l) => l.t === 'del');
    expect(adds.map((l) => (l as any).newN)).toEqual([5, 20, 21]);
    expect(dels.map((l) => (l as any).oldN)).toEqual([5, 20]);
    expect(c.diff.unified.filter((l) => l.t === 'ctx').length).toBeGreaterThan(10);
  });
});

describe('回归：上游调用方状态与临时排除后的调用图', () => {
  it('未变更的上游调用方是 context 节点，不显示变更标记', () => {
    const vm = buildViewModel(bundle, bundle.meta.effectiveConfig!);
    const entry = vm.nodes.find((n) => n.display === 'Entry.root')!;
    expect(entry).toBeTruthy();
    expect(entry.state).toBe('context');
    expect(entry.changeId).toBeUndefined();
    const run = vm.nodes.find((n) => n.display === 'Service.run')!;
    expect(run).toBeTruthy();
    expect(run.state).toBe('modified');
    expect(run.changeId).toBeTruthy();
  });

  it('临时排除的变更节点从调用图节点、边与入口边界中消失，但其它变更仍在图中', () => {
    const runChange = bundle.changes.find((c) => c.display === 'Service.run')!;
    const vm = buildViewModel(bundle, bundle.meta.effectiveConfig!, { excludedChangeIds: [runChange.id] });
    expect(vm.changeLists.tempExcluded).toContain(runChange.id);
    const runNode = bundle.nodes.find((n) => n.display === 'Service.run')!;
    expect(vm.nodes.some((n) => n.id === runNode.id)).toBe(false);
    expect(vm.nodes.some((n) => n.display === 'Other.work')).toBe(true);
    expect(vm.nodes.some((n) => n.display === 'Entry.root')).toBe(true);
    expect(vm.edges.some((e) => e.from === runNode.id || e.to === runNode.id)).toBe(false);
    expect(vm.boundary.some((b) => b.hiddenCallerIds.includes(runNode.id))).toBe(false);
    const other = bundle.changes.find((c) => c.display === 'Other.work')!;
    expect(vm.changeLists.graph).toContain(other.id);
  });
});

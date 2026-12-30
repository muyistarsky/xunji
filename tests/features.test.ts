import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze, buildViewModel } from '../src/core/index.js';
import type { AnalysisBundle, ChangeObject } from '../src/core/types.js';
import { fuzzyFilter, fuzzyScore } from '../src/web/fuzzy.js';
import { computeLayout } from '../src/web/layout.js';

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

function initRepo(): { root: string; data: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-feat-repo-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-feat-data-'));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'probe@example.com']);
  git(root, ['config', 'user.name', 'probe']);
  return { root, data };
}

describe('Git 分支解析：非当前分支优先使用远程跟踪分支', () => {
  it('本地分支过期时，base 自动使用 origin/<branch> 进行比较', () => {
    const { root, data } = initRepo();
    try {
      writeFile(root, 'src/demo/A.java', 'package demo;\npublic class A {\n  public int run() { return 1; }\n}\n');
      writeFile(root, 'src/demo/B.java', 'package demo;\npublic class B {\n  public int one() { return 1; }\n}\n');
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'C0']);
      const c0 = git(root, ['rev-parse', 'HEAD']);
      git(root, ['checkout', '-qb', 'feat']);
      writeFile(root, 'src/demo/A.java', 'package demo;\npublic class A {\n  public int run() { return 3; }\n}\n');
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'feat']);
      // 远程 main 前进了（改了 B），本地 main 仍停在 C0
      git(root, ['checkout', '-q', 'main']);
      writeFile(root, 'src/demo/B.java', 'package demo;\npublic class B {\n  public int one() { return 2; }\n}\n');
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'C2']);
      const c2 = git(root, ['rev-parse', 'HEAD']);
      git(root, ['update-ref', 'refs/remotes/origin/main', c2]);
      git(root, ['reset', '--hard', '-q', c0]);
      git(root, ['checkout', '-q', 'feat']);

      const { bundle } = analyze({ repo: root, range: 'main...feat', dataDir: data });
      expect(bundle.meta.baseRef).toBe('origin/main');
      expect(bundle.meta.baseLabel).toBe('origin/main');
      expect(bundle.meta.headLabel).toBe('feat');
      // base 使用 origin/main 的 merge-base（C0），不会把远程 main 上 B 的变更算进本次比较
      expect(bundle.changes.map((c) => c.path)).toEqual(['src/demo/A.java']);
      expect(bundle.meta.worktree).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('当前分支工作区的未提交变更纳入分析', () => {
  it('包含未暂存、已暂存与未跟踪文件，并写入独立的 head 快照缓存', () => {
    const { root, data } = initRepo();
    try {
      writeFile(root, 'src/demo/A.java', 'package demo;\npublic class A {\n  public int run() {\n    return 1;\n  }\n}\n');
      writeFile(root, 'docs/a.md', 'line1\nline2\n');
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'base']);
      git(root, ['checkout', '-qb', 'feat']);
      writeFile(root, 'src/demo/A.java', 'package demo;\npublic class A {\n  public int run() {\n    return 2;\n  }\n}\n');
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'feat1']);

      // 未暂存修改 + 未跟踪 Java/Markdown + 已暂存新文件
      writeFile(root, 'src/demo/A.java', 'package demo;\npublic class A {\n  public int run() {\n    return 3;\n  }\n}\n');
      writeFile(root, 'docs/a.md', 'line1\nline2 changed\n');
      writeFile(root, 'src/demo/New.java', 'package demo;\npublic class New {\n  public void hi() {}\n}\n');
      writeFile(root, 'docs/staged.md', '# staged\n');
      git(root, ['add', 'docs/staged.md']);

      const res = analyze({ repo: root, range: 'main...feat', dataDir: data });
      const b = res.bundle;
      expect(b.meta.worktree).toBe(true);
      expect(b.meta.headLabel).toContain('含未提交');
      expect(b.meta.headSnapshot).toBeTruthy();
      expect(b.meta.headSnapshot).not.toBe(b.meta.head);
      const paths = b.changes.map((c) => c.path);
      expect(paths).toContain('src/demo/A.java');
      expect(paths).toContain('src/demo/New.java');
      expect(paths).toContain('docs/a.md');
      expect(paths).toContain('docs/staged.md');
      // 方法变更反映的是工作区内容（return 3），而不仅是已提交的 return 2
      const a = b.changes.find((c) => c.path === 'src/demo/A.java')!;
      const added = a.diff.unified.filter((l) => l.t === 'add').map((l) => l.code).join('\n');
      expect(added).toContain('return 3;');

      const headDir = path.join(res.cacheDir, 'snapshots', b.meta.headSnapshot!);
      expect(fs.readFileSync(path.join(headDir, 'src/demo/A.java'), 'utf8')).toContain('return 3;');
      expect(fs.readFileSync(path.join(headDir, 'docs/a.md'), 'utf8')).toContain('line2 changed');
      expect(fs.existsSync(path.join(headDir, 'docs/staged.md'))).toBe(true);
      // base 快照不受工作区影响
      const baseSnap = fs.readFileSync(path.join(res.cacheDir, 'snapshots', b.meta.base, 'src/demo/A.java'), 'utf8');
      expect(baseSnap).toContain('return 1;');

      const vm = buildViewModel(b, b.meta.effectiveConfig!);
      // 没有调用方的 A.run 属于孤立方法变更；New.hi 为新增孤立方法
      expect(vm.isolated.some((c) => c.path === 'src/demo/A.java')).toBe(true);
      expect(vm.isolated.some((c) => c.path === 'src/demo/New.java')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('孤立文件聚合：同一文件多个孤立变更只展示一个，且不含链路图中的方法 diff', () => {
  it('图内方法变更不进入同文件孤立条目的 diff，孤立文件自身变更合并展示', () => {
    const { root, data } = initRepo();
    try {
      writeFile(
        root,
        'src/demo/Entry.java',
        ['package demo;', 'public class Entry {', '  public void root() { new Service().run(); }', '}', ''].join('\n'),
      );
      writeFile(
        root,
        'src/demo/Service.java',
        [
          'package demo;',
          'public class Service {',
          '  private int a = 1;',
          '  private int b = 2;',
          '',
          '  public int run() {',
          '    return 1;',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      writeFile(
        root,
        'src/demo/Other.java',
        ['package demo;', 'public class Other {', '  private int x = 1;', '  private int y = 2;', '', '  public int solo() { return 5; }', '}', ''].join('\n'),
      );
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'base']);
      git(root, ['checkout', '-qb', 'feat']);
      // Service：图内方法 run 变更 + 两处字段修改/新增（分属两个非方法变更对象，均为孤立）
      writeFile(
        root,
        'src/demo/Service.java',
        [
          'package demo;',
          'public class Service {',
          '  private int a = 10;',
          '  private int b = 2;',
          '',
          '  public int run() {',
          '    return 99;',
          '  }',
          '',
          '  private int c = 9;',
          '}',
          '',
        ].join('\n'),
      );
      // Other：孤立方法 + 两个字段修改
      writeFile(
        root,
        'src/demo/Other.java',
        ['package demo;', 'public class Other {', '  private int x = 11;', '  private int y = 22;', '', '  public int solo() { return 6; }', '}', ''].join('\n'),
      );
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'feat']);

      const res = analyze({ repo: root, range: 'main...feat', dataDir: data });
      const b = res.bundle;
      const vm = buildViewModel(b, b.meta.effectiveConfig!);
      expect(vm.changeLists.graph).toContain(b.changes.find((c) => c.kind === 'method' && c.path === 'src/demo/Service.java')!.id);

      // Service 只有一个孤立文件条目（多个非方法片段合并）
      const svcIsolated = vm.isolated.filter((c) => c.path === 'src/demo/Service.java');
      expect(svcIsolated).toHaveLength(1);
      expect(svcIsolated[0].memberIds?.length).toBeGreaterThan(1);
      const svcText = svcIsolated[0].diff.unified.map((l) => `${l.t}:${l.code}`).join('\n');
      expect(svcText).toContain('private int a = 10;');
      expect(svcText).toContain('private int c = 9;');
      // 已进入链路图的 run 方法 diff 内容不出现在孤立条目中
      expect(svcText).not.toContain('return 99;');
      expect(svcText).not.toContain('return 1;');

      // Other 的孤立方法 + 两个非方法字段变化也只展示一个文件级条目
      const otherIsolated = vm.isolated.filter((c) => c.path === 'src/demo/Other.java');
      expect(otherIsolated).toHaveLength(1);
      expect(otherIsolated[0].memberIds?.length).toBeGreaterThan(1);
      const otherText = otherIsolated[0].diff.unified.map((l) => `${l.t}:${l.code}`).join('\n');
      expect(otherText).toContain('private int x = 11;');
      expect(otherText).toContain('return 6;');

      // 每个文件在孤立列表只对应一个变更对象
      const isolatedByFile = new Map<string, ChangeObject[]>();
      for (const c of vm.isolated) {
        const arr = isolatedByFile.get(c.path) ?? [];
        arr.push(c);
        isolatedByFile.set(c.path, arr);
      }
      for (const arr of isolatedByFile.values()) expect(arr).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('链路图同层节点按调用顺序排列', () => {
  it('同一调用方调用的同层节点按源码调用先后自上而下排列', () => {
    const { root, data } = initRepo();
    try {
      const base = [
        'package demo;',
        'public class Service {',
        '  public int entry(int x) { return x; }',
        '  public int zeta(int x) { return x; }',
        '  public int mid(int x) { return x; }',
        '  public int alpha(int x) { return x; }',
        '}',
        '',
      ].join('\n');
      writeFile(root, 'src/demo/Service.java', base);
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'base']);
      git(root, ['checkout', '-qb', 'feat']);
      // 调用顺序 zeta → mid → alpha（与方法名字母顺序相反）
      const head = [
        'package demo;',
        'public class Service {',
        '  public int entry(int x) {',
        '    int a = zeta(x);',
        '    int b = mid(a);',
        '    int c = alpha(b);',
        '    return c;',
        '  }',
        '  public int zeta(int x) { return x + 1; }',
        '  public int mid(int x) { return x + 2; }',
        '  public int alpha(int x) { return x + 3; }',
        '}',
        '',
      ].join('\n');
      writeFile(root, 'src/demo/Service.java', head);
      git(root, ['add', '-A']);
      git(root, ['commit', '-qm', 'feat']);

      const { bundle } = analyze({ repo: root, range: 'main...feat', dataDir: data });
      const vm = buildViewModel(bundle, bundle.meta.effectiveConfig!);
      const findNode = (name: string) => vm.nodes.find((n) => n.display === name || n.display.endsWith('.' + name))!;
      const entry = findNode('entry');
      const orderOf = (name: string) => vm.edges.find((e) => e.from === entry.id && e.to === findNode(name).id)?.callOrder;
      expect(orderOf('zeta')!.line).toBeLessThan(orderOf('mid')!.line);
      expect(orderOf('mid')!.line).toBeLessThan(orderOf('alpha')!.line);

      const layout = computeLayout(vm);
      const rowOf = (name: string) => layout.nodes.get(findNode(name).id)!.row;
      expect(layout.nodes.get(findNode('zeta').id)!.layer).toBe(layout.nodes.get(findNode('alpha').id)!.layer);
      expect(rowOf('zeta')).toBeLessThan(rowOf('mid'));
      expect(rowOf('mid')).toBeLessThan(rowOf('alpha'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('分支模糊搜索', () => {
  it('支持连续子串与按顺序子序列匹配，并按匹配度排序', () => {
    const branches = [
      { name: 'main' },
      { name: 'feat/coupon-stack' },
      { name: 'feat/checkout' },
      { name: 'origin/main' },
      { name: 'release/2026-01' },
    ];
    expect(fuzzyScore('coupon', 'feat/coupon-stack')).toBeGreaterThan(0);
    expect(fuzzyScore('fcs', 'feat/coupon-stack')).toBeGreaterThan(0);
    expect(fuzzyScore('zzz', 'feat/coupon-stack')).toBe(0);
    expect(fuzzyFilter(branches, 'coupon').map((b) => b.name)).toEqual(['feat/coupon-stack']);
    expect(fuzzyFilter(branches, 'fcs').map((b) => b.name)).toEqual(['feat/coupon-stack']);
    const mainMatches = fuzzyFilter(branches, 'main').map((b) => b.name);
    expect(mainMatches[0]).toBe('main');
    expect(mainMatches).toContain('origin/main');
    expect(fuzzyFilter(branches, '').map((b) => b.name)).toEqual(branches.map((b) => b.name));
    expect(fuzzyFilter(branches, 'no-such')).toEqual([]);
  });
});

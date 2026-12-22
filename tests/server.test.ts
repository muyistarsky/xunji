import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectCacheDir, sha256Hex, type AnalysisBundle, type CallEdge, type ChangeObject, type MethodNode, type SnapshotMethod } from '../src/core/index.js';
import { startServer, type RunningServer } from '../src/server.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workRoot = fs.mkdtempSync(path.join(projectRoot, '.tmp', 'srv-test-'));
const dataDir = path.join(workRoot, 'data');

const HEAD_OID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const BASE_OID = '0f1e2d3c4b5a69788796a5b4c3d2e1f001234567';

const SOURCE_A = ['public class A {', '  void run() {', '  }', '}'].join('\n') + '\n';
const FILE_HASH_A = sha256Hex(SOURCE_A);

function snapshot(pathName: string, owner: string, name: string): SnapshotMethod {
  return {
    path: pathName,
    ownerChain: [owner],
    name,
    startByte: 0,
    endByte: 40,
    startLine: 1,
    endLine: 3,
    signature: `void ${name}()`,
    fileHash: FILE_HASH_A,
  };
}

function testBundle(): AnalysisBundle {
  const m0: MethodNode = {
    id: 'm0',
    key: 'src/R.java#R.run',
    state: 'context',
    base: snapshot('src/R.java', 'R', 'run'),
    head: snapshot('src/R.java', 'R', 'run'),
    display: 'R.run',
    signature: 'void run()',
    ownerChain: ['R'],
    name: 'run',
    ownerKind: 'R 类方法',
  };
  const m1: MethodNode = {
    id: 'm1',
    key: 'src/A.java#A.run',
    state: 'modified',
    base: snapshot('src/A.java', 'A', 'run'),
    head: snapshot('src/A.java', 'A', 'run'),
    display: 'A.run',
    signature: 'void run()',
    ownerChain: ['A'],
    name: 'run',
    ownerKind: 'A 类方法',
  };
  const c1: ChangeObject = {
    id: 'c1',
    kind: 'method',
    nodeId: 'm1',
    status: 'modified',
    label: 'A.run',
    path: 'src/A.java',
    lineRange: [1, 3],
    stats: { add: 1, del: 1 },
    diff: { before: [], after: [], unified: [] },
    ownerKind: 'A 类方法',
    owner: 'A',
    name: 'run',
    display: 'A.run',
    simpleFile: 'A.java',
  };
  const c2: ChangeObject = {
    id: 'c2',
    kind: 'nonmethod',
    status: 'modified',
    label: 'generated',
    path: 'src/generated/G.java',
    lineRange: [1, 2],
    stats: { add: 2, del: 0 },
    diff: { before: [], after: [], unified: [] },
    ownerKind: '文件',
    owner: 'G',
    name: 'G',
    display: 'G',
    simpleFile: 'G.java',
  };
  const e1: CallEdge = {
    id: 'e_m0_m1',
    from: 'm0',
    to: 'm1',
    state: 'existing',
    confidence: 'EXTRACTED',
    cycle: { inBase: false, inHead: false, unionOnly: false },
    siteChanged: false,
    evidence: [
      { snapshot: 'head', siteId: 's1', path: 'src/R.java', startLine: 2, startCol: 3, confidence: 'EXTRACTED', strategy: 'same-class' },
    ],
  };
  return {
    schemaVersion: 1,
    meta: {
      repo: 'demo/repo',
      base: BASE_OID,
      head: HEAD_OID,
      range: 'base...head',
      baseLabel: 'main',
      headLabel: 'feature/x',
      mergeBase: BASE_OID,
      toolVersion: '0.1.0',
      grammarVersions: { java: '0.23.5' },
      configHash: 'cfg123',
      inputHash: 'inp456',
      effectiveConfig: {
        version: 1,
        exclude: {
          asUpstream: { enabled: true, patterns: [] },
          asChanged: { enabled: true, patterns: ['**/generated/**'] },
        },
        view: { upstreamDepth: 2 },
      },
      configSource: 'file',
      configPath: path.join(workRoot, 'data', 'projects', 'repo.yml'),
    },
    changes: [c1, c2],
    nodes: [m0, m1],
    edges: [e1],
    diagnostics: [{ id: 'diag1', code: 'unresolved-call-sites', severity: 'warning', message: '有 1 处调用无法解析' }],
  };
}

let repoDir: string;
let bundlePath: string;
let webDir: string;
let running: RunningServer;

beforeAll(async () => {
  repoDir = path.join(workRoot, 'repo');
  bundlePath = path.join(workRoot, 'bundle.json');
  webDir = path.join(workRoot, 'web');
  fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(bundlePath, JSON.stringify(testBundle()), 'utf8');
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>web</title><div id="root"></div>', 'utf8');

  // 快照缓存：<dataDir>/cache/<项目标识>/snapshots/<head oid>/src/A.java
  const snapDir = path.join(projectCacheDir(repoDir, dataDir), 'snapshots', HEAD_OID, 'src');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'A.java'), SOURCE_A, 'utf8');

  running = await startServer({ bundlePath, repo: repoDir, webDir, port: 0, dataDir });
});

afterAll(async () => {
  await running?.close();
  fs.rmSync(workRoot, { recursive: true, force: true });
});

const post = (pathname: string, body: unknown, raw = false) =>
  fetch(`${running.url}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ? (body as string) : JSON.stringify(body),
  });

describe('本地只读服务 /api/bundle', () => {
  it('返回 bundle 摘要、配置与变更列表', async () => {
    const res = await fetch(`${running.url}/api/bundle`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.meta).toMatchObject({ repo: 'demo/repo', headLabel: 'feature/x', head: HEAD_OID });
    expect(body.stats).toEqual({
      changes: 2,
      methodChanges: 1,
      nonmethodChanges: 1,
      add: 3,
      del: 1,
      nodes: 2,
      edges: 1,
      diagnostics: 1,
    });
    expect(body.changes.map((c: any) => c.id)).toEqual(['c1', 'c2']);
    expect(body.diagnostics).toHaveLength(1);
    expect(body.config.exclude.asChanged.patterns).toEqual(['**/generated/**']);
    expect(body.configSource).toBe('file');
    expect(body.configPath).toBe(path.join(workRoot, 'data', 'projects', 'repo.yml'));
  });
});

describe('本地只读服务 /api/view', () => {
  it('默认视图应用 bundle 内的生效配置（排除 generated 非方法变更）', async () => {
    const res = await post('/api/view', {});
    expect(res.status).toBe(200);
    const vm = await res.json();
    // 节点按 key（path#Owner.name）排序：src/A.java 在 src/R.java 之前
    expect(vm.nodes.map((n: any) => n.id)).toEqual(['m1', 'm0']);
    expect(vm.stats).toMatchObject({ nodes: 2, edges: 1, add: 1, del: 1, methodsInGraph: 1, isolatedCount: 0 });
    expect(vm.changeLists).toEqual({ graph: ['c1'], isolated: [], excluded: ['c2'], revealedExcluded: [], tempExcluded: [] });
    expect(vm.effective.asChanged).toBe(true);
  });

  it('会话参数：revealedChangeIds 临时显示被排除变更、upstreamDepth 透传', async () => {
    const res = await post('/api/view', { revealedChangeIds: ['c2'], upstreamDepth: 1 });
    expect(res.status).toBe(200);
    const vm = await res.json();
    expect(vm.effective.revealedChangeIds).toEqual(['c2']);
    expect(vm.effective.upstreamDepth).toBe(1);
    expect(vm.changeLists).toEqual({ graph: ['c1'], isolated: [], excluded: [], revealedExcluded: ['c2'], tempExcluded: [] });
    expect(vm.isolated.map((c: any) => c.id)).toEqual(['c2']);
  });

  it('会话 exclude 覆盖：非字符串模式被过滤、规则可临时关闭', async () => {
    const res = await post('/api/view', {
      exclude: { asChanged: { enabled: false, patterns: ['**/generated/**', 42, null] } },
    });
    expect(res.status).toBe(200);
    const vm = await res.json();
    expect(vm.config.exclude.asChanged).toEqual({ enabled: false, patterns: ['**/generated/**'] });
    expect(vm.changeLists.excluded).toEqual([]);
    expect(vm.changeLists.graph).toEqual(['c1']);
    expect(vm.changeLists.isolated).toEqual(['c2']);
  });

  it('无法解析的 JSON 返回 400 bad-request', async () => {
    const res = await post('/api/view', '{not json', true);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'bad-request' });
  });

  it('空 body 视为空会话', async () => {
    const res = await post('/api/view', '', true);
    expect(res.status).toBe(200);
    const vm = await res.json();
    expect(vm.nodes.length).toBe(2);
  });
});

describe('本地只读服务 /api/preview', () => {
  it('按草稿计算将被隐藏的上游调用方与变更对象', async () => {
    const res = await post('/api/preview', {
      exclude: {
        asUpstream: { enabled: true, patterns: ['src/R.java'] },
        asChanged: { enabled: true, patterns: ['**/generated/**'] },
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.preview.hiddenCallers).toBe(1);
    expect(body.preview.hiddenCallerIds).toEqual(['m0']);
    expect(body.preview.hiddenCallerSamples[0]).toMatchObject({ nodeId: 'm0', display: 'R.run', path: 'src/R.java', line: 1 });
    expect(body.preview.excludedChanges).toBe(1);
    expect(body.preview.excludedChangeIds).toEqual(['c2']);
    expect(body.preview.excludedChangeSamples[0]).toMatchObject({ id: 'c2', path: 'src/generated/G.java' });
  });

  it('也接受 { config: ... } 包装形式', async () => {
    const res = await post('/api/preview', {
      config: { exclude: { asUpstream: { patterns: ['src/R.java'] }, asChanged: { patterns: [] } } },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.preview.hiddenCallers).toBe(1);
    expect(body.preview.excludedChanges).toBe(0);
  });

  it('非法 JSON 返回 400', async () => {
    const res = await post('/api/preview', '[[', true);
    expect(res.status).toBe(400);
  });
});

describe('本地只读服务 /api/source', () => {
  it('从快照缓存读取节点源码并校验 fileHash', async () => {
    const res = await fetch(`${running.url}/api/source?nodeId=m1&side=head`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      nodeId: 'm1',
      side: 'head',
      path: 'src/A.java',
      startLine: 1,
      endLine: 3,
      fileHash: FILE_HASH_A,
      text: ['public class A {', '  void run() {', '  }'].join('\n'),
      identicalInBase: true,
    });
  });

  it('未知节点返回 404 not-found', async () => {
    const res = await fetch(`${running.url}/api/source?nodeId=zzz`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not-found' });
  });

  it('缺少 nodeId 时按未知节点处理', async () => {
    const res = await fetch(`${running.url}/api/source`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not-found');
  });

  it('快照文件内容与 fileHash 不匹配时返回 404 source-unavailable', async () => {
    const cacheFile = path.join(projectCacheDir(repoDir, dataDir), 'snapshots', HEAD_OID, 'src', 'A.java');
    const original = fs.readFileSync(cacheFile, 'utf8');
    try {
      fs.writeFileSync(cacheFile, original + '// tampered\n', 'utf8');
      const res = await fetch(`${running.url}/api/source?nodeId=m1`);
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('source-unavailable');
      expect(body.hint).toContain('rgraph analyze');
    } finally {
      fs.writeFileSync(cacheFile, original, 'utf8');
    }
  });
});

describe('本地只读服务 /api/lines', () => {
  it('从快照缓存按行读取指定区间', async () => {
    const res = await fetch(`${running.url}/api/lines?path=src/A.java&side=head&start=1&end=2`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ path: 'src/A.java', side: 'head', startLine: 1, endLine: 2, totalLines: 5 });
    expect(body.lines).toEqual([
      { n: 1, code: 'public class A {' },
      { n: 2, code: '  void run() {' },
    ]);
  });

  it('未知文件返回 404 source-unavailable', async () => {
    const res = await fetch(`${running.url}/api/lines?path=src/Nope.java&side=head&start=1&end=2`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('source-unavailable');
  });

  it('路径穿越被拒绝', async () => {
    const res = await fetch(`${running.url}/api/lines?path=../../secret.txt&side=head&start=1&end=2`);
    expect(res.status).toBe(404);
  });
});

describe('本地只读服务 /api/config', () => {
  it('把配置草稿保存到软件数据目录下的项目配置并返回绝对路径', async () => {
    const res = await post('/api/config', {
      exclude: {
        asUpstream: { enabled: true, patterns: ['**/test/**'] },
        asChanged: { enabled: true, patterns: ['**/generated/**', '**/test/**'] },
      },
      view: { upstreamDepth: 3 },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.saved).toBe(true);
    expect(body.configSource).toBe('file');
    expect(body.configPath).toContain(path.join('data', 'projects'));
    expect(fs.existsSync(body.configPath)).toBe(true);
    expect(body.config.exclude.asChanged.patterns).toEqual(['**/generated/**', '**/test/**']);
    expect(body.config.view.upstreamDepth).toBe(3);
    expect(fs.readFileSync(body.configPath, 'utf8')).toContain('upstreamDepth: 3');
    // 保存后 /api/bundle 立即反映新配置
    const b = await (await fetch(`${running.url}/api/bundle`)).json();
    expect(b.configSource).toBe('file');
    expect(b.configPath).toBe(body.configPath);
    expect(b.config.exclude.asChanged.patterns).toEqual(['**/generated/**', '**/test/**']);
  });

  it('非法草稿返回 400 config-save-failed', async () => {
    const res = await post('/api/config', { exclude: { asChanged: { enabled: true, patterns: [''] } } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('config-save-failed');
  });
});

describe('静态资源与未知路由', () => {
  it('GET / 返回构建产物 index.html', async () => {
    const res = await fetch(`${running.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('<div id="root">');
  });

  it('未知前端路径回退到 index.html（SPA 回退）', async () => {
    const res = await fetch(`${running.url}/some/spa/path`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="root">');
  });

  it('未知 /api/ 路由返回 404 JSON', async () => {
    const res = await fetch(`${running.url}/api/unknown`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not-found', message: '未知接口：/api/unknown' });
  });

  it('API 只接受约定的方法', async () => {
    const res = await fetch(`${running.url}/api/bundle`, { method: 'POST', body: '{}' });
    // POST /api/bundle 不匹配 GET 分支，落入 /api/ 前缀 → 404
    expect(res.status).toBe(404);
  });

  it('路径穿越被拒绝或回退，不泄露工作区外文件', async () => {
    const res = await fetch(`${running.url}/..%2F..%2Fetc%2Fpasswd`);
    expect([200, 403, 404]).toContain(res.status);
    const text = await res.text();
    expect(text).not.toContain('root:');
  });
});

describe('startServer 启动校验', () => {
  it('bundle 不存在时 reject 并给出提示', async () => {
    await expect(startServer({ bundlePath: path.join(workRoot, 'nope.json'), port: 0 })).rejects.toThrow('未找到 bundle');
  });

  it('schemaVersion 不合法时 reject', async () => {
    const bad = path.join(workRoot, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ schemaVersion: 2 }), 'utf8');
    await expect(startServer({ bundlePath: bad, port: 0 })).rejects.toThrow('schemaVersion');
  });

  it('bundle 不是合法 JSON 时 reject', async () => {
    const bad = path.join(workRoot, 'bad2.json');
    fs.writeFileSync(bad, '{oops', 'utf8');
    await expect(startServer({ bundlePath: bad, port: 0 })).rejects.toThrow('不是合法 JSON');
  });
});

// 保持 os 引用，避免未使用告警（不同平台 tmpdir 仅用于说明工作目录可迁移）
void os.tmpdir;

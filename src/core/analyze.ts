import fs from 'node:fs';
import path from 'node:path';
import { hashOf, sha256Hex } from './canonical.js';
import { appendCliOverrides, configHash, ConfigError, defaultDataDir, loadConfig, projectBundleFile, projectCacheDir } from './config.js';
import { buildDiffArtifacts } from './diff.js';
import {
  findRepoRoot,
  getDiffHunks,
  getRepoDisplayName,
  getWorktreeDiffHunks,
  listChangedFiles,
  listWorktreeChangedFiles,
  readFileAtRevision,
  readJavaSnapshot,
  readJavaWorktreeSnapshot,
  readWorktreeFile,
  resolveRange,
  shortSha,
  writeSnapshotCache,
  type ChangedFile,
  type DiffHunk,
  type SnapshotFile,
} from './git.js';
import { buildSnapshotGraph, maxConfidence, type SnapshotGraph } from './java/adapter.js';
import { JAVA_GRAMMAR_VERSION, parseJavaFile } from './java/parse.js';
import type { ParsedJavaFile, ParsedMethod, ParsedType } from './java/model.js';
import { matchMethods, type MatchResult, type MethodPair } from './matcher.js';
import { computeCyclicScc } from './scc.js';
import type {
  AnalysisBundle,
  CallEdge,
  CallEvidence,
  ChangeObject,
  Confidence,
  Diagnostic,
  DiffLine,
  EffectiveConfig,
  MethodNode,
  SnapshotMethod,
  UnifiedLine,
} from './types.js';

export const TOOL_VERSION = '0.2.0';

export interface AnalyzeOptions {
  repo: string;
  range: string;
  /** 显式指定的配置文件；不传时读取软件数据目录下该仓库对应的配置 */
  configPath?: string;
  /** 软件数据目录（项目配置存放处）；默认 defaultDataDir() */
  dataDir?: string;
  cliOverrides?: { excludeUpstreamGlobs?: string[]; excludeChangedGlobs?: string[] };
  onProgress?: (stage: string) => void;
}

export interface AnalyzeResult {
  bundle: AnalysisBundle;
  config: EffectiveConfig;
  configSource: 'file' | 'default';
  configPath: string;
  repoRoot: string;
  /** 软件数据目录（项目配置、bundle 与快照缓存所在处） */
  dataDir: string;
  /** 项目分析产物目录：<dataDir>/cache/<项目标识>/ */
  cacheDir: string;
  /** 默认 bundle 路径：<cacheDir>/bundle.json */
  bundlePath: string;
}

interface LineLookupEntry {
  nodeId: string;
  localId: string;
  startLine: number;
  endLine: number;
}

interface FragmentDraft {
  path: string;
  oldPath?: string;
  oldStart: number;
  oldCodes: string[];
  newStart: number;
  newCodes: string[];
  hunkIndex: number;
}

interface Stats {
  add: number;
  del: number;
}

export function analyze(options: AnalyzeOptions): AnalyzeResult {
  const progress = options.onProgress ?? (() => {});
  const repoRoot = path.resolve(options.repo);
  const dataDir = path.resolve(options.dataDir ?? defaultDataDir());
  const cacheDir = projectCacheDir(repoRoot, dataDir);
  const bundlePath = projectBundleFile(repoRoot, dataDir);
  const loaded = loadConfig(repoRoot, options.configPath, { dataDir });
  const configPath = loaded.configPath;
  let config = loaded.config;
  const configSource: 'file' | 'default' = loaded.source;
  if (options.cliOverrides) config = appendCliOverrides(config, options.cliOverrides);
  const configHashValue = configHash(config);

  progress('解析 commit range');
  const range = resolveRange(repoRoot, options.range);
  const worktree = !!range.worktree;
  progress('读取变更文件与 diff');
  const changedFiles = worktree
    ? listWorktreeChangedFiles(repoRoot, range.base)
    : listChangedFiles(repoRoot, range.base, range.head);
  const renames = new Map<string, string>();
  for (const cf of changedFiles) {
    if ((cf.status === 'R' || cf.status === 'C') && cf.oldPath) renames.set(cf.oldPath, cf.newPath);
  }
  const hunksByFile = worktree
    ? getWorktreeDiffHunks(repoRoot, range.base)
    : getDiffHunks(repoRoot, range.base, range.head);
  const repoName = getRepoDisplayName(repoRoot);

  progress('读取快照并解析 Java 文件');
  const baseRaw = readJavaSnapshot(repoRoot, range.base);
  const headCommittedRaw = worktree ? null : readJavaSnapshot(repoRoot, range.head);
  const headRaw = worktree ? readJavaWorktreeSnapshot(repoRoot) : headCommittedRaw!;
  // 非 Java 变更文件也写入快照缓存，并在分析阶段直接用于构造完整文件 diff
  const extraBase: SnapshotFile[] = [];
  const extraHead: SnapshotFile[] = [];
  const nonJavaBase = new Map<string, string>();
  const nonJavaHead = new Map<string, string>();
  for (const cf of changedFiles) {
    const oldRel = cf.status === 'D' ? cf.newPath : cf.oldPath ?? cf.newPath;
    const newRel = cf.newPath;
    if ((cf.status === 'D' ? oldRel : newRel).endsWith('.java')) continue;
    if (cf.status !== 'A') {
      const c = readFileAtRevision(repoRoot, range.base, oldRel);
      if (c !== null) {
        extraBase.push({ path: oldRel, blobOid: '', content: c });
        nonJavaBase.set(oldRel, c);
      }
    }
    if (cf.status !== 'D') {
      const c = worktree ? readWorktreeFile(repoRoot, newRel) : readFileAtRevision(repoRoot, range.head, newRel);
      if (c !== null) {
        extraHead.push({ path: newRel, blobOid: '', content: c });
        nonJavaHead.set(newRel, c);
      }
    }
  }
  // 工作区快照使用独立缓存键（随未提交内容变化），避免覆盖同提交的已提交快照
  let headSnapshot = range.head;
  if (worktree) {
    const changedPaths = new Set<string>();
    for (const cf of changedFiles) changedPaths.add(cf.newPath);
    const fp = sha256Hex(
      JSON.stringify({
        base: range.base,
        files: changedFiles.map((f) => [f.status, f.oldPath ?? '', f.newPath, f.add, f.del, f.binary]),
        head: headRaw.filter((f) => changedPaths.has(f.path)).map((f) => [f.path, f.content]),
        nonJava: [...nonJavaHead.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      }),
    );
    headSnapshot = `${range.head}-worktree-${fp.slice(0, 12)}`;
  }
  writeSnapshotCache(cacheDir, range.base, [...baseRaw, ...extraBase]);
  writeSnapshotCache(cacheDir, headSnapshot, [...headRaw, ...extraHead]);

  const parseCache = new Map<string, ParsedJavaFile>();
  const parseAll = (files: SnapshotFile[]): ParsedJavaFile[] =>
    files.map((f) => {
      const key = `${f.path}\u0000${f.blobOid}`;
      const cached = parseCache.get(key);
      if (cached) return cached;
      const parsed = parseJavaFile(f.path, f.content);
      parseCache.set(key, parsed);
      return parsed;
    });
  const baseFiles = parseAll(baseRaw);
  const headFiles = parseAll(headRaw);

  progress('构建双快照调用图');
  const baseGraph = buildSnapshotGraph(baseFiles, 'base');
  const headGraph = buildSnapshotGraph(headFiles, 'head');

  progress('匹配方法身份');
  const match = matchMethods(baseGraph, headGraph, renames);

  progress('映射 diff 与生成变更对象');
  const filePairByOldPath = new Map<string, { oldPath: string; newPath: string }>();
  const filePairByNewPath = new Map<string, { oldPath: string; newPath: string }>();
  for (const cf of changedFiles) {
    if (cf.status === 'R' || cf.status === 'C') {
      if (cf.oldPath) {
        filePairByOldPath.set(cf.oldPath, { oldPath: cf.oldPath, newPath: cf.newPath });
        filePairByNewPath.set(cf.newPath, { oldPath: cf.oldPath, newPath: cf.newPath });
      }
    } else {
      const p = cf.newPath;
      const pair = { oldPath: p, newPath: p };
      filePairByOldPath.set(p, pair);
      filePairByNewPath.set(p, pair);
    }
  }

  const baseLineLookup = buildLineLookup(baseGraph, match.baseToNode);
  const headLineLookup = buildLineLookup(headGraph, match.headToNode);
  const pairByBaseLocal = new Map<string, MethodPair>();
  const pairByHeadLocal = new Map<string, MethodPair>();
  for (const p of match.pairs) {
    if (p.baseLocalId) pairByBaseLocal.set(p.baseLocalId, p);
    if (p.headLocalId) pairByHeadLocal.set(p.headLocalId, p);
  }
  const nodeStats = new Map<string, Stats>();
  const modifiedHits = new Set<string>();
  const fragments: FragmentDraft[] = [];
  const methodChanges: ChangeObject[] = [];
  const unsupportedChanges: ChangeObject[] = [];
  const extraDiagnostics: Diagnostic[] = [];

  const ensureStats = (nodeId: string): Stats => {
    let s = nodeStats.get(nodeId);
    if (!s) {
      s = { add: 0, del: 0 };
      nodeStats.set(nodeId, s);
    }
    return s;
  };

  const baseParsedByPath = new Map(baseFiles.map((f) => [f.path, f]));
  const headParsedByPath = new Map(headFiles.map((f) => [f.path, f]));

  for (const cf of changedFiles) {
    const oldPath = cf.status === 'D' ? cf.newPath : cf.oldPath ?? cf.newPath;
    const newPath = cf.newPath;
    const isJava = (cf.status === 'D' ? oldPath : newPath).endsWith('.java');
    const hunks = (hunksByFile.get(newPath) ?? (oldPath !== newPath ? hunksByFile.get(oldPath) : undefined))?.hunks ?? [];

    if (!isJava) {
      extraDiagnostics.push({
        id: `unsupported-language:${newPath}`,
        code: 'unsupported-language',
        severity: 'info',
        message: `未解析的非 Java 文件变更：${newPath}（作为未解析文件列入孤立区）`,
        path: newPath,
        sites: [{ path: newPath, line: 1 }],
      });
      const nonJavaMeta: FragmentMeta = {
        ownerKind: '非方法变更 · 未解析文件',
        owner: '',
        name: path.basename(newPath),
        display: newPath,
        label: newPath,
        signature: undefined,
      };
      const fileStatus: ChangeObject['status'] = cf.status === 'A' ? 'added' : cf.status === 'D' ? 'deleted' : 'modified';
      const baseText = nonJavaBase.get(oldPath);
      const headText = nonJavaHead.get(newPath);
      if (baseText === undefined && headText === undefined) {
        // 二进制 / 无文本内容：保留一个文件级条目，不伪造文本 diff
        unsupportedChanges.push(
          buildNonMethodChange({
            path: newPath,
            oldPath: cf.status === 'R' ? oldPath : undefined,
            status: fileStatus,
            oldStart: 1,
            oldCodes: [],
            newStart: 1,
            newCodes: [],
            stats: { add: cf.add, del: cf.del },
            meta: nonJavaMeta,
          }),
        );
      } else {
        const baseLines = baseText !== undefined ? splitFileLines(baseText) : [];
        const headLines = headText !== undefined ? splitFileLines(headText) : [];
        const artifacts = buildDiffArtifacts(baseLines, 1, headLines, 1);
        let firstNew: number | undefined;
        let lastNew: number | undefined;
        let firstOld: number | undefined;
        let lastOld: number | undefined;
        let addCount = 0;
        let delCount = 0;
        for (const l of artifacts.unified) {
          if (l.t === 'add') {
            addCount++;
            if (l.newN !== undefined) {
              if (firstNew === undefined) firstNew = l.newN;
              lastNew = l.newN;
            }
          } else if (l.t === 'del') {
            delCount++;
            if (l.oldN !== undefined) {
              if (firstOld === undefined) firstOld = l.oldN;
              lastOld = l.oldN;
            }
          }
        }
        const rangeStart = firstNew ?? firstOld ?? 1;
        const rangeEnd = lastNew ?? lastOld ?? rangeStart;
        unsupportedChanges.push(
          buildNonMethodChange({
            path: newPath,
            oldPath: cf.status === 'R' ? oldPath : undefined,
            status: fileStatus,
            oldStart: 1,
            oldCodes: baseLines,
            newStart: 1,
            newCodes: headLines,
            stats: { add: addCount, del: delCount },
            meta: nonJavaMeta,
            artifacts,
            lineRange: [rangeStart, Math.max(rangeStart, rangeEnd)],
          }),
        );
      }
      continue;
    }

    const baseLookup = baseLineLookup.get(oldPath) ?? [];
    const headLookup = headLineLookup.get(newPath) ?? [];

    hunks.forEach((hunk, hi) => {
      const oldNon: { n: number; code: string }[] = [];
      const newNon: { n: number; code: string }[] = [];
      const oldCodes = hunk.del;
      const newCodes = hunk.add;

      for (let i = 0; i < hunk.oldCount; i++) {
        const lineNo = hunk.oldStart + i;
        const code = oldCodes[i] ?? '';
        const hit = findMethodAtLine(baseLookup, lineNo);
        if (!hit) {
          oldNon.push({ n: lineNo, code });
          continue;
        }
        const pair = pairByBaseLocal.get(hit.localId);
        if (pair) {
          ensureStats(pair.id).del++;
          if (pair.headMethod) modifiedHits.add(pair.id);
        }
      }
      for (let j = 0; j < hunk.newCount; j++) {
        const lineNo = hunk.newStart + j;
        const code = newCodes[j] ?? '';
        const hit = findMethodAtLine(headLookup, lineNo);
        if (!hit) {
          newNon.push({ n: lineNo, code });
          continue;
        }
        const pair = pairByHeadLocal.get(hit.localId);
        if (pair) {
          ensureStats(pair.id).add++;
          if (pair.baseMethod) modifiedHits.add(pair.id);
        }
      }

      // 非方法片段：按连续区间分组，并把 package / import 语句拆成独立段（这类差异不展示）
      const oldRuns = toSemanticRuns(oldNon);
      const newRuns = toSemanticRuns(newNon);
      const count = Math.max(oldRuns.length, newRuns.length);
      for (let r = 0; r < count; r++) {
        const or = oldRuns[r];
        const nr = newRuns[r];
        if (!or && !nr) continue;
        const oldStart = or ? or[0].n : nr ? nr[0].n : hunk.oldStart + 1;
        const newStart = nr ? nr[0].n : or ? or[0].n : hunk.newStart + 1;
        fragments.push({
          path: newPath,
          oldPath: oldPath !== newPath ? oldPath : undefined,
          oldStart,
          oldCodes: or ? or.map((x) => x.code) : [],
          newStart,
          newCodes: nr ? nr.map((x) => x.code) : [],
          hunkIndex: hi,
        });
      }
    });
  }

  // 方法变更对象
  for (const pair of match.pairs) {
    let state: MethodNode['state'];
    if (!pair.baseMethod && pair.headMethod) state = 'added';
    else if (pair.baseMethod && !pair.headMethod) state = 'deleted';
    else if (modifiedHits.has(pair.id)) state = 'modified';
    else state = 'context';

    const ownerKind = methodOwnerKind(pair, baseGraph, headGraph);
    if (state === 'added' || state === 'deleted' || state === 'modified') {
      const baseLines = pair.baseMethod && pair.baseFile ? methodLines(pair.baseFile, pair.baseMethod) : [];
      const headLines = pair.headMethod && pair.headFile ? methodLines(pair.headFile, pair.headMethod) : [];
      const oldStart = pair.baseMethod?.startLine ?? pair.headMethod?.startLine ?? 1;
      const newStart = pair.headMethod?.startLine ?? pair.baseMethod?.startLine ?? 1;
      const trail = typeTrail(pair.headFile ?? pair.baseFile, pair.headMethod ?? pair.baseMethod);
      const artifacts = buildDiffArtifacts(baseLines, oldStart, headLines, newStart, trail);
      const stats = nodeStats.get(pair.id) ?? { add: state === 'added' ? headLines.length : 0, del: state === 'deleted' ? baseLines.length : 0 };
      const start = pair.headMethod?.startLine ?? pair.baseMethod!.startLine;
      const end = pair.headMethod?.endLine ?? pair.baseMethod!.endLine;
      methodChanges.push({
        id: changeIdForMethod(pair.id),
        kind: 'method',
        nodeId: pair.id,
        status: state === 'added' ? 'added' : state === 'deleted' ? 'deleted' : 'modified',
        label: pair.display,
        path: pair.path,
        oldPath: pair.oldPath,
        lineRange: [start, end],
        stats: { add: stats.add, del: stats.del },
        diff: artifacts,
        ownerKind,
        owner: pair.ownerChain.join('.'),
        name: pair.name,
        display: pair.display,
        signature: pair.signature,
        simpleFile: path.basename(pair.path),
      });
    }
  }

  // 非方法片段 → ChangeObject
  const javaFragments = fragments.sort(
    (a, b) =>
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      (a.oldStart - b.oldStart) ||
      (a.newStart - b.newStart) ||
      a.hunkIndex - b.hunkIndex,
  );
  const changedFileByNewPath = new Map(changedFiles.map((cf) => [cf.newPath, cf]));
  for (const frag of javaFragments) {
    // 纯结构噪声（例如单独一行的 "}" 或空行）不作为 diff 节点
    if (isStructuralNoise(frag.oldCodes, frag.newCodes)) continue;
    // 纯删除片段按 base 快照分类（head 里对应声明可能已不存在）；其余按 head 快照
    const fileModel =
      frag.newCodes.length > 0
        ? (headParsedByPath.get(frag.path) ?? baseParsedByPath.get(frag.oldPath ?? frag.path) ?? null)
        : (baseParsedByPath.get(frag.oldPath ?? frag.path) ?? headParsedByPath.get(frag.path) ?? null);
    const meta = classifyFragment(frag.path, fileModel, frag.oldStart, frag.oldCodes, frag.newStart, frag.newCodes);
    if (!meta) continue; // package / import 差异不展示

    const fileChange = changedFileByNewPath.get(frag.path);
    const isTypeDef = meta.ownerKind.includes('类型定义');
    // 新增文件已有方法变更时，类声明头部不再单独列一个孤立“类型定义”条目
    if (isTypeDef && fileChange?.status === 'A' && methodChanges.some((m) => m.path === frag.path)) continue;

    // 非方法片段的状态按文件状态判断：已存在文件中删除字段/成员属于对类的修改，而不是整个文件删除
    let status: ChangeObject['status'];
    if (fileChange?.status === 'A') status = 'added';
    else if (fileChange?.status === 'D') status = 'deleted';
    else if (frag.oldCodes.length > 0 && frag.newCodes.length === 0) status = 'modified';
    else if (frag.oldCodes.length > 0 && frag.newCodes.length > 0) status = 'modified';
    else status = 'added';

    const oldPathForFrag = frag.oldPath ?? frag.path;
    const baseModel = baseParsedByPath.get(oldPathForFrag) ?? null;
    const headModel = headParsedByPath.get(frag.path) ?? null;
    const baseType = enclosingTypeForFragment(baseModel, frag.oldStart, frag.oldCodes.length, null);
    const headType = enclosingTypeForFragment(headModel, frag.newStart, frag.newCodes.length, baseType);
    const baseRefType = baseType ?? enclosingTypeForFragment(baseModel, frag.oldStart, frag.oldCodes.length, headType);
    const headRefType = headType ?? enclosingTypeForFragment(headModel, frag.newStart, frag.newCodes.length, baseType);
    const trail = headRefType
      ? headRefType.headerSignature.replace(/\s+/g, ' ').trim().slice(0, 90)
      : undefined;
    // 非方法片段只带「自身变更行 + 紧邻的未变更上下文」，不会把同文件其它方法的变更裹进 diff，
    // 避免孤立列表里出现与某个方法变更“看起来一样”的重复条目。
    const artifacts = buildFragmentDiffArtifacts({
      baseModel,
      headModel,
      baseType: baseRefType,
      headType: headRefType,
      oldStart: frag.oldStart,
      oldCodes: frag.oldCodes,
      newStart: frag.newStart,
      newCodes: frag.newCodes,
      trail: trail || undefined,
    });

    unsupportedChanges.push(
      buildNonMethodChange({
        path: frag.path,
        oldPath: frag.oldPath,
        status,
        oldStart: frag.oldStart,
        oldCodes: frag.oldCodes,
        newStart: frag.newStart,
        newCodes: frag.newCodes,
        stats: { add: frag.newCodes.length, del: frag.oldCodes.length },
        meta,
        hunkIndex: frag.hunkIndex,
        artifacts,
      }),
    );
  }

  // 层次变化诊断（extends / implements）
  for (const [newPath, headFile] of headParsedByPath) {
    const pair = filePairByNewPath.get(newPath);
    const oldPath = pair?.oldPath ?? newPath;
    const baseFile = baseParsedByPath.get(oldPath);
    if (!baseFile) continue;
    for (const ht of headFile.types) {
      const chain = ht.ownerChain.join('.');
      const bt = baseFile.types.find((t) => t.ownerChain.join('.') === chain);
      if (!bt) continue;
      const bSup = bt.superClass ?? '';
      const hSup = ht.superClass ?? '';
      const bIf = [...bt.interfaces].sort().join(',');
      const hIf = [...ht.interfaces].sort().join(',');
      if (bSup !== hSup || bIf !== hIf) {
        extraDiagnostics.push({
          id: `hierarchy-changed:${newPath}:${chain}`,
          code: 'hierarchy-changed',
          severity: 'warning',
          message: `类型 ${chain} 的继承/实现声明变化（${describeHierarchy(bt)} → ${describeHierarchy(ht)}），可能影响调用解析结果`,
          path: newPath,
          line: ht.startLine,
          sites: [{ path: newPath, line: ht.startLine, symbol: chain }],
        });
      }
    }
  }

  /* ------------------------------ 并集图 ------------------------------ */

  progress('构建并集图与状态');
  const unionEdges = buildUnionEdges(baseGraph, headGraph, match);

  const pairSortForNodes = [...match.pairs].sort((a, b) => {
    const ma = (a.headMethod ?? a.baseMethod)!;
    const mb = (b.headMethod ?? b.baseMethod)!;
    return (
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      ma.startByte - mb.startByte ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  });

  const nodes: MethodNode[] = pairSortForNodes.map((pair) => {
    const state = pair.existence === 'added' ? 'added' : pair.existence === 'deleted' ? 'deleted' : modifiedHits.has(pair.id) ? 'modified' : 'context';
    const node: MethodNode = {
      id: pair.id,
      key: pair.key,
      state,
      display: pair.display,
      signature: pair.signature,
      ownerChain: pair.ownerChain,
      name: pair.name,
      ownerKind: methodOwnerKind(pair, baseGraph, headGraph),
    };
    if (pair.baseMethod && pair.baseFile) node.base = toSnapshotMethod(pair.baseFile, pair.baseMethod);
    if (pair.headMethod && pair.headFile) node.head = toSnapshotMethod(pair.headFile, pair.headMethod);
    return node;
  });

  // 变更对象排序
  const methodChangesSorted = methodChanges.sort(changeOrder);
  const nonMethodSorted = unsupportedChanges.sort(changeOrder);
  const changes = [...methodChangesSorted, ...nonMethodSorted];
  changes.sort(changeOrder);

  // 诊断：合并 base/head（同一 code+path 以 head 为准，deleted 文件保留 base）
  const diagMap = new Map<string, Diagnostic>();
  const putDiag = (d: Diagnostic) => {
    const key = `${d.code}|${d.path ?? d.id}`;
    diagMap.set(key, d);
  };
  for (const d of baseGraph.diagnostics) putDiag(d);
  for (const d of headGraph.diagnostics) putDiag(d);
  for (const d of extraDiagnostics) putDiag(d);
  if (configSource === 'default') {
    diagMap.set('config-not-found|', {
      id: 'config-not-found',
      code: 'config-not-found',
      severity: 'info',
      message: `未找到项目配置 ${configPath}，按默认配置运行（Java 默认排除 **/test/**）`,
      sites: [],
    });
  }
  const diagnostics = [...diagMap.values()].sort(
    (a, b) =>
      (a.path ?? '').localeCompare(b.path ?? '', 'en') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );

  const grammarVersions = { java: JAVA_GRAMMAR_VERSION };
  const adapterOptions: Record<string, unknown> = {};
  const inputHash = hashOf({
    toolVersion: TOOL_VERSION,
    grammarVersions,
    base: range.base,
    head: range.head,
    headSnapshot,
    worktree,
    configHash: configHashValue,
    adapterOptions,
  });
  const meta = {
    repo: repoName,
    base: range.base,
    head: range.head,
    range: range.range,
    baseLabel: range.baseLabel,
    headLabel: range.headLabel,
    mergeBase: range.mergeBase,
    baseRef: range.baseRef,
    headRef: range.headRef,
    headSnapshot,
    worktree,
    toolVersion: TOOL_VERSION,
    grammarVersions,
    configHash: configHashValue,
    inputHash,
    ...(options.cliOverrides
      ? {
          cliOverrides: {
            ...(options.cliOverrides.excludeUpstreamGlobs?.length ? { excludeUpstreamGlobs: options.cliOverrides.excludeUpstreamGlobs } : {}),
            ...(options.cliOverrides.excludeChangedGlobs?.length ? { excludeChangedGlobs: options.cliOverrides.excludeChangedGlobs } : {}),
          },
        }
      : {}),
    adapterOptions,
    effectiveConfig: config,
    configSource,
    configPath,
  };

  const bundle: AnalysisBundle = {
    schemaVersion: 1,
    meta,
    changes,
    nodes,
    edges: unionEdges,
    diagnostics,
  };

  return {
    bundle,
    config,
    configSource,
    configPath,
    repoRoot,
    dataDir,
    cacheDir,
    bundlePath,
  };
}

/* ------------------------------ 辅助 ------------------------------ */

function buildLineLookup(graph: SnapshotGraph, toNode: Map<string, string>): Map<string, LineLookupEntry[]> {
  const map = new Map<string, LineLookupEntry[]>();
  for (const file of graph.files) {
    const list: LineLookupEntry[] = [];
    for (const m of file.methods) {
      const nodeId = toNode.get(m.localId);
      if (!nodeId) continue;
      list.push({ nodeId, localId: m.localId, startLine: m.startLine, endLine: m.endLine });
    }
    list.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || (a.nodeId < b.nodeId ? -1 : 1));
    map.set(file.path, list);
  }
  return map;
}

function findMethodAtLine(list: LineLookupEntry[], line: number): LineLookupEntry | null {
  let best: LineLookupEntry | null = null;
  for (const e of list) {
    if (line < e.startLine || line > e.endLine) continue;
    if (!best) {
      best = e;
      continue;
    }
    // 取最内层方法（起始行最大；同起始取范围更小）
    if (e.startLine > best.startLine || (e.startLine === best.startLine && e.endLine - e.startLine < best.endLine - best.startLine)) {
      best = e;
    }
  }
  return best;
}

/** 裁掉片段首尾的纯空白行；整段全是空白时返回空数组（不生成变更对象）。 */
function trimBlankRun(run: { n: number; code: string }[]): { n: number; code: string }[] {
  let start = 0;
  let end = run.length;
  while (start < end && run[start].code.trim() === '') start++;
  while (end > start && run[end - 1].code.trim() === '') end--;
  return run.slice(start, end);
}

function isPackageImportLine(code: string): boolean {
  return /^\s*(package|import)\b/.test(code);
}

/**
 * 把非方法行切成连续段：行号必须连续，且 package/import 语句与其他代码分开；
 * 纯空白段与纯 package/import 段被丢弃（package / import 差异不进入变更列表）。
 */
function toSemanticRuns(lines: { n: number; code: string }[]): { n: number; code: string }[][] {
  const runs: { n: number; code: string }[][] = [];
  let cur: { n: number; code: string }[] | null = null;
  let curPkg: boolean | null = null;
  for (const l of lines) {
    const pkg = isPackageImportLine(l.code);
    if (cur && curPkg === pkg && cur[cur.length - 1].n + 1 === l.n) {
      cur.push(l);
    } else {
      cur = [l];
      curPkg = pkg;
      runs.push(cur);
    }
  }
  return runs
    .map((r) => trimBlankRun(r))
    .filter((r) => r.length > 0)
    .filter((r) => !r.every((l) => isPackageImportLine(l.code)));
}

function methodLines(file: ParsedJavaFile, method: ParsedMethod): string[] {
  const start = Math.max(1, method.startLine);
  return file.lines.slice(start - 1, method.endLine);
}

function toSnapshotMethod(file: ParsedJavaFile, m: ParsedMethod): SnapshotMethod {
  return {
    path: file.path,
    ownerChain: [...m.ownerChain],
    name: m.name,
    startByte: m.startByte,
    endByte: m.endByte,
    startLine: m.startLine,
    endLine: m.endLine,
    signature: m.signature,
    fileHash: file.fileHash,
  };
}

function changeIdForMethod(nodeId: string): string {
  return `c_${sha256Hex(`method|${nodeId}`).slice(0, 12)}`;
}

function typeTrail(file: ParsedJavaFile | undefined, method: ParsedMethod | undefined): string | undefined {
  if (!file || !method) return undefined;
  const chain = method.ownerChain.join('.');
  const t = file.types.find((x) => x.ownerChain.join('.') === chain);
  if (!t) return undefined;
  const sig = t.headerSignature.replace(/\s+/g, ' ').trim();
  return sig.length > 90 ? sig.slice(0, 89) + '…' : sig;
}

function methodOwnerKind(pair: MethodPair, baseGraph: SnapshotGraph, headGraph: SnapshotGraph): string {
  const m = pair.headMethod ?? pair.baseMethod!;
  const file = pair.headFile ?? pair.baseFile!;
  const graph = pair.headMethod ? headGraph : baseGraph;
  const t = graph.index.getTypeInFile(file, m.ownerChain);
  const ownerSimple = m.ownerChain[m.ownerChain.length - 1];
  const kind = t?.kind ?? 'class';
  if (m.kind === 'compact-constructor') return 'record 紧凑构造器';
  if (m.kind === 'constructor') return `${ownerSimple} 构造器`;
  if (m.isStatic) {
    if (kind === 'interface') return '接口 static 方法';
    return `${ownerSimple} 静态方法`;
  }
  if (kind === 'interface') {
    if (m.signature.startsWith('default ')) return '接口 default 方法';
    return '接口方法';
  }
  if (kind === 'record') return `${ownerSimple} record 方法`;
  if (kind === 'enum') return `${ownerSimple} 枚举方法`;
  if (kind === 'anonymous') return `${ownerSimple} 匿名类方法`;
  if (kind === 'local') return `${ownerSimple} 局部类方法`;
  return `${ownerSimple} 类方法`;
}

function splitFileLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** 片段是否只有空行 / 括号 / 分号等结构符号（单独一行 "}" 之类的噪声）。 */
function isStructuralNoise(oldCodes: string[], newCodes: string[]): boolean {
  const codes = [...oldCodes, ...newCodes].map((l) => l.trim()).filter((l) => l !== '');
  if (codes.length === 0) return true;
  return codes.every((l) => /^[{}()\[\];,]+$/.test(l));
}

function enclosingTypeForFragment(
  model: ParsedJavaFile | null,
  start: number,
  count: number,
  fallback: ParsedType | null,
): ParsedType | null {
  if (!model) return null;
  if (count > 0 && start >= 1) {
    const end = start + count - 1;
    let best: ParsedType | null = null;
    for (const t of model.types) {
      if (end >= t.startLine && start <= t.endLine) {
        if (!best || t.endLine - t.startLine < best.endLine - best.startLine) best = t;
      }
    }
    if (best) return best;
  }
  if (fallback) {
    const chain = fallback.ownerChain.join('.');
    const hit = model.types.find((t) => t.ownerChain.join('.') === chain);
    if (hit) return hit;
  }
  if (count > 0 && start >= 1) {
    // 插入行靠近类尾部时，start 可能落在类型边界上
    const hit = model.types.find((t) => start >= t.startLine && start <= t.endLine);
    if (hit) return hit;
  }
  if (model.types.length === 1) return model.types[0];
  return null;
}

/** 非方法片段 diff 默认带入的未变更上下文行数。 */
const FRAGMENT_CONTEXT_LINES = 6;

/** 类型/文件行范围（1-based，闭区间）；片段不在类型范围内时退回整份文件。 */
function fragmentBounds(model: ParsedJavaFile, type: ParsedType | null, start: number, count: number): [number, number] {
  if (type && start >= type.startLine && start <= type.endLine) return [type.startLine, type.endLine];
  void count;
  return [1, Math.max(1, model.lines.length)];
}

/**
 * 为非方法片段构造 diff：只包含片段自身的增删行，以及上下各最多 FRAGMENT_CONTEXT_LINES 行
 * 「两侧完全一致」的未变更上下文。遇到另一个变更点立即停止，保证不会把同文件其它变更
 * 裹进本片段的 diff（此前整类切片会让孤立条目与方法条目显示几乎相同的 diff）。
 */
function buildFragmentDiffArtifacts(input: {
  baseModel: ParsedJavaFile | null;
  headModel: ParsedJavaFile | null;
  baseType: ParsedType | null;
  headType: ParsedType | null;
  oldStart: number;
  oldCodes: string[];
  newStart: number;
  newCodes: string[];
  trail?: string;
}): { before: DiffLine[]; after: DiffLine[]; unified: UnifiedLine[] } {
  const { baseModel, headModel, oldCodes, newCodes } = input;
  const oldStart = oldCodes.length > 0 ? input.oldStart : input.newStart || 1;
  const newStart = newCodes.length > 0 ? input.newStart : input.oldStart || 1;

  if (!baseModel || !headModel) {
    const model = headModel ?? baseModel;
    if (!model) return buildDiffArtifacts(oldCodes, oldStart, newCodes, newStart, input.trail);
    const isHead = !!headModel;
    const start = isHead ? newStart : oldStart;
    const codes = isHead ? newCodes : oldCodes;
    const type = isHead ? input.headType : input.baseType;
    const [low, high] = fragmentBounds(model, type, start, codes.length);
    const beforeCount = Math.min(FRAGMENT_CONTEXT_LINES, Math.max(0, start - low));
    const afterStart = start + codes.length;
    const afterCount = Math.min(FRAGMENT_CONTEXT_LINES, Math.max(0, high - afterStart + 1));
    const lines = [
      ...model.lines.slice(start - 1 - beforeCount, start - 1),
      ...codes,
      ...model.lines.slice(afterStart - 1, afterStart - 1 + afterCount),
    ];
    const startLine = start - beforeCount;
    return isHead
      ? buildDiffArtifacts([], startLine, lines, startLine, input.trail)
      : buildDiffArtifacts(lines, startLine, [], startLine, input.trail);
  }

  const [baseLow, baseHigh] = fragmentBounds(baseModel, input.baseType, oldStart, oldCodes.length);
  const [headLow, headHigh] = fragmentBounds(headModel, input.headType, newStart, newCodes.length);
  const inBase = (idx: number) => idx >= baseLow - 1 && idx <= baseHigh - 1 && idx >= 0 && idx < baseModel.lines.length;
  const inHead = (idx: number) => idx >= headLow - 1 && idx <= headHigh - 1 && idx >= 0 && idx < headModel.lines.length;

  let beforeCount = 0;
  for (let k = 1; k <= FRAGMENT_CONTEXT_LINES; k++) {
    const bi = oldStart - 1 - k;
    const hi = newStart - 1 - k;
    if (!inBase(bi) || !inHead(hi)) break;
    if (baseModel.lines[bi] !== headModel.lines[hi]) break; // 碰到另一个变更点
    beforeCount++;
  }
  let afterCount = 0;
  for (let k = 0; k < FRAGMENT_CONTEXT_LINES; k++) {
    const bi = oldStart - 1 + oldCodes.length + k;
    const hi = newStart - 1 + newCodes.length + k;
    if (!inBase(bi) || !inHead(hi)) break;
    if (baseModel.lines[bi] !== headModel.lines[hi]) break; // 碰到另一个变更点
    afterCount++;
  }

  const baseLines = [
    ...baseModel.lines.slice(oldStart - 1 - beforeCount, oldStart - 1),
    ...oldCodes,
    ...baseModel.lines.slice(oldStart - 1 + oldCodes.length, oldStart - 1 + oldCodes.length + afterCount),
  ];
  const headLines = [
    ...headModel.lines.slice(newStart - 1 - beforeCount, newStart - 1),
    ...newCodes,
    ...headModel.lines.slice(newStart - 1 + newCodes.length, newStart - 1 + newCodes.length + afterCount),
  ];
  return buildDiffArtifacts(baseLines, oldStart - beforeCount, headLines, newStart - beforeCount, input.trail);
}

interface FragmentMeta {
  ownerKind: string;
  owner: string;
  name: string;
  display: string;
  label: string;
  signature?: string;
}

function classifyFragment(
  filePath: string,
  file: ParsedJavaFile | null,
  oldStart: number,
  oldCodes: string[],
  newStart: number,
  newCodes: string[],
): FragmentMeta | null {
  const base = path.basename(filePath);
  if (filePath.endsWith('module-info.java')) {
    return { ownerKind: '非方法变更 · 模块描述', owner: '', name: 'module-info', display: 'module-info.java', label: 'module-info.java' };
  }
  if (filePath.endsWith('package-info.java')) {
    const pkg = file?.packageName ?? '';
    return { ownerKind: '非方法变更 · 包描述', owner: pkg, name: 'package-info', display: pkg ? `${pkg}.package-info` : 'package-info.java', label: pkg ? `${pkg}.package-info` : 'package-info.java' };
  }
  const codes = [...oldCodes, ...newCodes];
  const nonEmpty = codes.filter((c) => c.trim() !== '');
  if (nonEmpty.length > 0 && nonEmpty.every(isPackageImportLine)) return null;
  if (!file) {
    return { ownerKind: '非方法变更 · 文件级', owner: '', name: base, display: base, label: base };
  }

  const hasNew = newCodes.length > 0;
  const start = hasNew ? newStart : oldStart;
  const end = start + Math.max(0, (hasNew ? newCodes.length : oldCodes.length) - 1);

  // 最内层字段（片段区间与字段区间相交）
  let fieldHit: { ownerChain: string[]; name: string; isStatic: boolean; isFinal: boolean; hasInitializer: boolean; span: number } | null = null;
  for (const f of file.fields) {
    if (end >= f.startLine && start <= f.endLine) {
      const span = f.endLine - f.startLine;
      if (!fieldHit || span < fieldHit.span) {
        fieldHit = { ownerChain: f.ownerChain, name: f.name, isStatic: f.isStatic, isFinal: f.isFinal, hasInitializer: f.hasInitializer, span };
      }
    }
  }

  // 最内层类型（片段区间与类型区间相交）
  let typeHit: ParsedType | null = null;
  for (const t of file.types) {
    if (end >= t.startLine && start <= t.endLine) {
      if (!typeHit || t.endLine - t.startLine < typeHit.endLine - typeHit.startLine) typeHit = t;
    }
  }

  // 类型声明上方（类型节点行范围之外）的注释 / 注解：归为类级注释 / 类级注解，
  // 不再退化成「文件级」条目（否则会与方法变更一起在孤立列表里看起来像重复识别）。
  if (!typeHit && file.types.length > 0) {
    const nonEmpty = codes.map((c) => c.trim()).filter((c) => c !== '');
    if (nonEmpty.length > 0) {
      const commentOnly = nonEmpty.every((c) => c.startsWith('//') || c.startsWith('/*') || c.startsWith('*'));
      const annotationOnly = nonEmpty.every((c) => c.startsWith('@'));
      if (commentOnly || annotationOnly) {
        const after = file.types
          .filter((t) => t.startLine > end)
          .sort((a, b) => a.startLine - b.startLine)[0];
        const before = file.types
          .filter((t) => t.endLine < start)
          .sort((a, b) => b.endLine - a.endLine)[0];
        const hit = after ?? before ?? file.types[0];
        const owner = hit.ownerChain.join('.');
        return {
          ownerKind: annotationOnly ? '非方法变更 · 类级注解' : '非方法变更 · 类级注释',
          owner,
          name: hit.simpleName,
          display: owner,
          label: owner,
          signature: hit.headerSignature,
        };
      }
    }
  }

  if (typeHit && start <= typeHit.headerEndLine) {
    const owner = typeHit.ownerChain.join('.');
    const kwLineIdx = file.lines.findIndex((l, i) => i + 1 >= typeHit!.startLine && i + 1 <= typeHit!.bodyStartLine && /\b(class|interface|enum|record)\b/.test(l));
    const declLine = kwLineIdx >= 0 ? kwLineIdx + 1 : typeHit.startLine;
    if (end < declLine && typeHit.annotations.length > 0) {
      return {
        ownerKind: '非方法变更 · 类级注解',
        owner,
        name: typeHit.simpleName,
        display: owner,
        label: owner,
        signature: typeHit.headerSignature,
      };
    }
    const kindLabel =
      typeHit.kind === 'record'
        ? '类型定义（record）'
        : typeHit.kind === 'interface'
          ? '类型定义（interface）'
          : typeHit.kind === 'enum'
            ? '类型定义（enum）'
            : typeHit.kind === 'annotation'
              ? '类型定义（@interface）'
              : '类型定义（class）';
    return {
      ownerKind: `非方法变更 · ${kindLabel}`,
      owner,
      name: typeHit.simpleName,
      display: owner,
      label: owner,
      signature: typeHit.headerSignature,
    };
  }

  if (fieldHit) {
    const owner = fieldHit.ownerChain.join('.');
    const ownerKind = fieldHit.isStatic && fieldHit.isFinal ? '非方法变更 · 静态常量' : fieldHit.hasInitializer ? '非方法变更 · 字段初始化' : '非方法变更 · 字段';
    return { ownerKind, owner, name: fieldHit.name, display: `${owner}.${fieldHit.name}`, label: `${owner}.${fieldHit.name}` };
  }

  if (typeHit) {
    const owner = typeHit.ownerChain.join('.');
    // 类型体内非方法、非字段、非类头 → 初始化块等
    return {
      ownerKind: '非方法变更 · 初始化块',
      owner,
      name: '初始化块',
      display: `${owner} 初始化块`,
      label: `${owner} 初始化块`,
    };
  }

  return { ownerKind: '非方法变更 · 文件级', owner: '', name: base, display: base, label: base };
}

function buildNonMethodChange(input: {
  path: string;
  oldPath?: string;
  status: ChangeObject['status'];
  oldStart: number;
  oldCodes: string[];
  newStart: number;
  newCodes: string[];
  stats: Stats;
  meta: FragmentMeta;
  hunkIndex?: number;
  /** 完整上下文 diff（方法片段 / 完整类型 / 完整文件）；不传时只用变更行构造 */
  artifacts?: { before: DiffLine[]; after: DiffLine[]; unified: UnifiedLine[] };
  /** 显式行号范围；不传时按 old/new 片段推导 */
  lineRange?: [number, number];
}): ChangeObject {
  const { oldCodes, newCodes } = input;
  const oldStart = oldCodes.length > 0 ? input.oldStart : input.newStart || 1;
  const newStart = newCodes.length > 0 ? input.newStart : input.oldStart || 1;
  const buildArtifacts = input.artifacts ?? buildDiffArtifacts(oldCodes, oldStart, newCodes, newStart);
  const lineRange: [number, number] =
    input.lineRange ??
    (newCodes.length > 0 ? [newStart, newStart + newCodes.length - 1] : oldCodes.length > 0 ? [oldStart, oldStart + oldCodes.length - 1] : [1, 1]);
  const idSeed = `nonmethod|${input.path}|${input.meta.ownerKind}|${input.meta.display}|${oldStart}|${newStart}|${oldCodes.join('\n')}|${newCodes.join('\n')}`;
  const id = `c_${sha256Hex(idSeed).slice(0, 12)}`;
  return {
    id,
    kind: 'nonmethod',
    status: input.status,
    label: input.meta.label,
    path: input.path,
    oldPath: input.oldPath,
    lineRange,
    stats: { add: input.stats.add, del: input.stats.del },
    diff: {
      before: buildArtifacts.before.map((l): DiffLine => ({ ...l })),
      after: buildArtifacts.after.map((l): DiffLine => ({ ...l })),
      unified: buildArtifacts.unified.map((l): UnifiedLine => ({ ...l })),
    },
    ownerKind: input.meta.ownerKind,
    owner: input.meta.owner,
    name: input.meta.name,
    display: input.meta.display,
    signature: input.meta.signature,
    simpleFile: path.basename(input.path),
  };
}

function describeHierarchy(t: ParsedType): string {
  const parts: string[] = [];
  if (t.superClass) parts.push(`extends ${t.superClass}`);
  if (t.interfaces.length > 0) parts.push(`${t.kind === 'interface' ? 'extends' : 'implements'} ${t.interfaces.join(', ')}`);
  return parts.length > 0 ? parts.join(' ') : '无显式父类型';
}

function changeOrder(a: ChangeObject, b: ChangeObject): number {
  return (
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    a.lineRange[0] - b.lineRange[0] ||
    (a.kind === b.kind ? 0 : a.kind === 'method' ? -1 : 1) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/* ------------------------------ 并集边 + 环标记 ------------------------------ */

function buildUnionEdges(baseGraph: SnapshotGraph, headGraph: SnapshotGraph, match: MatchResult): CallEdge[] {
  interface Acc {
    from: string;
    to: string;
    baseSites: CallEvidence[];
    headSites: CallEvidence[];
  }
  const map = new Map<string, Acc>();
  const get = (from: string, to: string): Acc => {
    const k = `${from}\u0000${to}`;
    let a = map.get(k);
    if (!a) {
      a = { from, to, baseSites: [], headSites: [] };
      map.set(k, a);
    }
    return a;
  };

  const collect = (graph: SnapshotGraph, toNode: Map<string, string>, snapshot: 'base' | 'head') => {
    for (const e of graph.edges) {
      const from = toNode.get(e.from);
      const to = toNode.get(e.to);
      if (!from || !to) continue;
      const acc = get(from, to);
      for (const s of e.sites) {
        const ev: CallEvidence = {
          snapshot,
          siteId: s.siteId,
          path: s.path,
          startLine: s.startLine,
          startCol: s.startCol,
          confidence: s.confidence,
          strategy: s.strategy,
        };
        const arr = snapshot === 'base' ? acc.baseSites : acc.headSites;
        const key = `${ev.siteId}\u0000${ev.confidence}\u0000${ev.strategy}`;
        if (!arr.some((x) => `${x.siteId}\u0000${x.confidence}\u0000${x.strategy}` === key)) arr.push(ev);
      }
    }
  };
  collect(baseGraph, match.baseToNode, 'base');
  collect(headGraph, match.headToNode, 'head');

  // 节点集合与各快照图（用于 SCC 环标记）
  const allNodeIds = new Set<string>();
  for (const p of match.pairs) allNodeIds.add(p.id);
  const baseNodeIds = new Set<string>();
  const headNodeIds = new Set<string>();
  for (const p of match.pairs) {
    if (p.baseLocalId) baseNodeIds.add(p.id);
    if (p.headLocalId) headNodeIds.add(p.id);
  }

  const accList = [...map.values()];
  interface TempEdge {
    from: string;
    to: string;
    state: CallEdge['state'];
    confidence: Confidence;
    baseSites: CallEvidence[];
    headSites: CallEvidence[];
    siteChanged: boolean;
  }
  const temp: TempEdge[] = accList.map((a) => {
    const baseSites = a.baseSites.sort(evidenceOrder);
    const headSites = a.headSites.sort(evidenceOrder);
    const state: CallEdge['state'] = baseSites.length > 0 && headSites.length > 0 ? 'existing' : headSites.length > 0 ? 'added' : 'removed';
    let conf: Confidence = 'AMBIGUOUS';
    const all = [...baseSites, ...headSites];
    for (const s of all) conf = maxConfidence(conf, s.confidence);
    if (all.length > 0 && all.every((s) => s.confidence === 'AMBIGUOUS')) conf = 'AMBIGUOUS';
    // 位置/站点集合是否变化（仅存档）
    const sigOf = (sites: CallEvidence[]) =>
      sites
        .map((s) => `${s.path}:${s.startLine}:${s.startCol}:${s.siteId}:${s.strategy}`)
        .sort()
        .join('|');
    const siteChanged = state === 'existing' && sigOf(baseSites) !== sigOf(headSites);
    return { from: a.from, to: a.to, state, confidence: conf, baseSites, headSites, siteChanged };
  });

  // 各快照 SCC（仅使用对应快照存在的节点和边）
  const baseEdgePairs = temp.filter((e) => e.state !== 'added').map((e) => ({ from: e.from, to: e.to }));
  const headEdgePairs = temp.filter((e) => e.state !== 'removed').map((e) => ({ from: e.from, to: e.to }));
  const unionEdgePairs = temp.map((e) => ({ from: e.from, to: e.to }));
  const baseScc = computeCyclicScc(baseNodeIds, baseEdgePairs);
  const headScc = computeCyclicScc(headNodeIds, headEdgePairs);
  const unionScc = computeCyclicScc(allNodeIds, unionEdgePairs);

  const inCyclicScc = (scc: Map<string, number>, a: string, b: string, self: boolean): boolean => {
    if (self) return (scc.get(a) ?? -1) >= 0;
    const sa = scc.get(a);
    const sb = scc.get(b);
    return sa !== undefined && sb !== undefined && sa === sb && sa >= 0;
  };

  const edges: CallEdge[] = temp
    .map((e) => {
      const self = e.from === e.to;
      const inBase = inCyclicScc(baseScc, e.from, e.to, self) && e.baseSites.length > 0;
      const inHead = inCyclicScc(headScc, e.from, e.to, self) && e.headSites.length > 0;
      const inUnion = inCyclicScc(unionScc, e.from, e.to, self);
      const evidence = [...e.baseSites, ...e.headSites].sort(evidenceOrder);
      return {
        id: `e_${sha256Hex(`${e.from}|${e.to}`).slice(0, 12)}`,
        from: e.from,
        to: e.to,
        state: e.state,
        confidence: e.confidence,
        cycle: { inBase, inHead, unionOnly: inUnion && !inBase && !inHead },
        siteChanged: e.siteChanged,
        evidence,
      } satisfies CallEdge;
    })
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : a.id < b.id ? -1 : 1));

  return edges;
}

function evidenceOrder(a: CallEvidence, b: CallEvidence): number {
  if (a.snapshot !== b.snapshot) return a.snapshot === 'base' ? -1 : 1;
  return (
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    a.startLine - b.startLine ||
    a.startCol - b.startCol ||
    (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0) ||
    (a.confidence < b.confidence ? -1 : a.confidence > b.confidence ? 1 : 0)
  );
}

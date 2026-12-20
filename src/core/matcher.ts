import { sha256Hex } from './canonical.js';
import type { SnapshotGraph } from './java/adapter.js';
import type { IndexedType, JavaIndex } from './java/index.js';
import type { ParsedJavaFile, ParsedMethod } from './java/model.js';

export interface MethodPair {
  key: string;
  id: string;
  baseLocalId?: string;
  headLocalId?: string;
  baseMethod?: ParsedMethod;
  headMethod?: ParsedMethod;
  baseFile?: ParsedJavaFile;
  headFile?: ParsedJavaFile;
  path: string; // canonical path（重命名取 head 路径）
  oldPath?: string;
  ownerChain: string[];
  name: string;
  display: string;
  signature: string;
  /** added / deleted / matched（是否 modified 由 diff 命中决定） */
  existence: 'added' | 'deleted' | 'both';
}

export interface MatchResult {
  pairs: MethodPair[];
  baseToNode: Map<string, string>;
  headToNode: Map<string, string>;
  pairByNode: Map<string, MethodPair>;
}

export function makeNodeId(key: string): string {
  return `m_${sha256Hex(key).slice(0, 12)}`;
}

function canonicalParams(method: ParsedMethod, file: ParsedJavaFile, index: JavaIndex, owner?: IndexedType): string[] {
  return method.params.map((p) => index.canonicalTypeText(p.type, file, owner));
}

function groupKey(m: ParsedMethod): string {
  return `${m.ownerChain.join('.')}\u0000${m.name}`;
}

interface MethodEntry {
  method: ParsedMethod;
  file: ParsedJavaFile;
}

/**
 * 跨快照匹配（方案 5.1）：
 * - 逻辑身份 (path, ownerChain, name)，重命名文件内优先配对；
 * - 单侧唯一 / 两侧各一个 → 修改（参数变化仍是修改）；
 * - 同名重载：参数个数 → 规范化参数类型序列 → 未配对按 startByte 稳定排序标新增 / 删除。
 */
export function matchMethods(
  base: SnapshotGraph,
  head: SnapshotGraph,
  renames: Map<string, string>,
): MatchResult {
  // 收集每个快照中带方法体的方法，按文件分组
  const baseByFile = new Map<string, MethodEntry[]>();
  const headByFile = new Map<string, MethodEntry[]>();
  for (const f of base.files) {
    for (const m of f.methods) {
      const arr = baseByFile.get(f.path) ?? [];
      arr.push({ method: m, file: f });
      baseByFile.set(f.path, arr);
    }
  }
  for (const f of head.files) {
    for (const m of f.methods) {
      const arr = headByFile.get(f.path) ?? [];
      arr.push({ method: m, file: f });
      headByFile.set(f.path, arr);
    }
  }

  const rawPairs: {
    base?: MethodEntry;
    head?: MethodEntry;
    path: string;
    oldPath?: string;
  }[] = [];

  const renamedNewPaths = new Set<string>();
  const basePaths = [...baseByFile.keys()].sort();
  for (const oldPath of basePaths) {
    const newPath = renames.get(oldPath) ?? (headByFile.has(oldPath) ? oldPath : undefined);
    if (!newPath) {
      // 文件被删除
      for (const be of baseByFile.get(oldPath)!) {
        rawPairs.push({ base: be, path: oldPath });
      }
      continue;
    }
    if (newPath !== oldPath) renamedNewPaths.add(newPath);
    const baseEntries = baseByFile.get(oldPath)!;
    const headEntries = headByFile.get(newPath) ?? [];
    pairFileMethods(baseEntries, headEntries, newPath, newPath !== oldPath ? oldPath : undefined, base.index, head.index, rawPairs);
  }

  // 新增文件
  for (const newPath of [...headByFile.keys()].sort()) {
    if (renamedNewPaths.has(newPath)) continue;
    const oldPath = [...renames.entries()].find(([, v]) => v === newPath)?.[0];
    if (oldPath && baseByFile.has(oldPath)) continue;
    if (baseByFile.has(newPath)) continue;
    for (const he of headByFile.get(newPath)!) {
      rawPairs.push({ head: he, path: newPath });
    }
  }

  // 生成稳定的 overload 后缀
  const groupCount = new Map<string, number>();
  for (const rp of rawPairs) {
    const m = rp.head?.method ?? rp.base!.method;
    const gk = `${rp.path}\u0000${m.ownerChain.join('.')}\u0000${m.name}`;
    groupCount.set(gk, (groupCount.get(gk) ?? 0) + 1);
  }
  const groupIndex = new Map<string, number>();
  const sortedRaw = [...rawPairs].sort((a, b) => {
    const ma = (a.head ?? a.base)!.method;
    const mb = (b.head ?? b.base)!.method;
    return (
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      (ma.ownerChain.join('.') < mb.ownerChain.join('.') ? -1 : ma.ownerChain.join('.') > mb.ownerChain.join('.') ? 1 : 0) ||
      (ma.name < mb.name ? -1 : ma.name > mb.name ? 1 : 0) ||
      ma.startByte - mb.startByte
    );
  });

  const pairs: MethodPair[] = [];
  const baseToNode = new Map<string, string>();
  const headToNode = new Map<string, string>();
  const pairByNode = new Map<string, MethodPair>();

  for (const rp of sortedRaw) {
    const exists = !!(rp.base && rp.head);
    const bm = rp.base?.method;
    const hm = rp.head?.method;
    const m = hm ?? bm!;
    const gk = `${rp.path}\u0000${m.ownerChain.join('.')}\u0000${m.name}`;
    let key = `${rp.path}#${m.ownerChain.join('.')}.${m.name}`;
    if ((groupCount.get(gk) ?? 1) > 1) {
      const idx = groupIndex.get(gk) ?? 0;
      groupIndex.set(gk, idx + 1);
      key += `#overload${idx}`;
    }
    const id = makeNodeId(key);
    const primary = hm ?? bm!;
    const ownerChain = [...primary.ownerChain];
    const name = primary.name;
    const display = `${ownerChain.join('.')}.${name}`;
    const pair: MethodPair = {
      key,
      id,
      baseLocalId: bm?.localId,
      headLocalId: hm?.localId,
      baseMethod: bm,
      headMethod: hm,
      baseFile: rp.base?.file,
      headFile: rp.head?.file,
      path: rp.path,
      oldPath: rp.oldPath,
      ownerChain,
      name,
      display,
      signature: primary.signature,
      existence: exists ? 'both' : hm ? 'added' : 'deleted',
    };
    pairs.push(pair);
    if (bm) baseToNode.set(bm.localId, id);
    if (hm) headToNode.set(hm.localId, id);
    pairByNode.set(id, pair);
  }

  pairs.sort(
    (a, b) =>
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      ((a.headMethod ?? a.baseMethod)!.startByte - (b.headMethod ?? b.baseMethod)!.startByte) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  return { pairs, baseToNode, headToNode, pairByNode };
}

function pairFileMethods(
  baseEntries: MethodEntry[],
  headEntries: MethodEntry[],
  path: string,
  oldPath: string | undefined,
  baseIndex: JavaIndex,
  headIndex: JavaIndex,
  out: { base?: MethodEntry; head?: MethodEntry; path: string; oldPath?: string }[],
): void {
  const baseGroups = new Map<string, MethodEntry[]>();
  const headGroups = new Map<string, MethodEntry[]>();
  for (const be of baseEntries) {
    const k = groupKey(be.method);
    const arr = baseGroups.get(k) ?? [];
    arr.push(be);
    baseGroups.set(k, arr);
  }
  for (const he of headEntries) {
    const k = groupKey(he.method);
    const arr = headGroups.get(k) ?? [];
    arr.push(he);
    headGroups.set(k, arr);
  }
  for (const list of baseGroups.values()) list.sort((a, b) => a.method.startByte - b.method.startByte);
  for (const list of headGroups.values()) list.sort((a, b) => a.method.startByte - b.method.startByte);

  for (const [gk, baseList] of [...baseGroups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const headList = headGroups.get(gk);
    if (!headList || headList.length === 0) {
      for (const be of baseList) out.push({ base: be, path, oldPath });
      continue;
    }
    if (baseList.length === 1 && headList.length === 1) {
      out.push({ base: baseList[0], head: headList[0], path, oldPath });
      continue;
    }
    const bOwner = (() => {
      const be = baseList[0];
      const t = baseIndex.getTypeInFile(be.file, be.method.ownerChain);
      return t ?? undefined;
    })();
    const hOwner = (() => {
      const he = headList[0];
      const t = headIndex.getTypeInFile(he.file, he.method.ownerChain);
      return t ?? undefined;
    })();
    const bParams = new Map<string, string[]>();
    const hParams = new Map<string, string[]>();
    for (const be of baseList) bParams.set(be.method.localId, canonicalParams(be.method, be.file, baseIndex, bOwner));
    for (const he of headList) hParams.set(he.method.localId, canonicalParams(he.method, he.file, headIndex, hOwner));

    const baseRemaining = [...baseList];
    const headRemaining = [...headList];
    const pairs: { base: MethodEntry; head: MethodEntry }[] = [];

    // 第一轮：参数个数 + 规范化参数类型序列唯一匹配
    for (const be of [...baseRemaining]) {
      const sig = bParams.get(be.method.localId)!;
      const byArity = headRemaining.filter((he) => he.method.params.length === be.method.params.length);
      let candidates = byArity.filter((he) => sameSeq(hParams.get(he.method.localId)!, sig));
      if (candidates.length === 0 && byArity.length === 1) candidates = byArity; // 类型变了但参数个数唯一：按规则先按个数一一配对
      if (candidates.length === 1) {
        const he = candidates[0];
        pairs.push({ base: be, head: he });
        removeOne(baseRemaining, be);
        removeOne(headRemaining, he);
      }
    }
    // 第二轮：剩余中仍可按参数个数唯一匹配的（例如另一侧重载已配走）
    for (const be of [...baseRemaining]) {
      const byArity = headRemaining.filter((he) => he.method.params.length === be.method.params.length);
      if (byArity.length === 1) {
        const he = byArity[0];
        pairs.push({ base: be, head: he });
        removeOne(baseRemaining, be);
        removeOne(headRemaining, he);
      }
    }
    for (const p of pairs) out.push({ base: p.base, head: p.head, path, oldPath });
    for (const be of baseRemaining) out.push({ base: be, path, oldPath });
    for (const he of headRemaining) out.push({ head: he, path, oldPath });
  }

  for (const [gk, headList] of [...headGroups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (baseGroups.has(gk)) continue;
    for (const he of headList) out.push({ head: he, path, oldPath });
  }
}

function sameSeq(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function removeOne<T>(arr: T[], item: T): void {
  const i = arr.indexOf(item);
  if (i >= 0) arr.splice(i, 1);
}

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

function git(repo: string, args: string[], encoding: 'utf8' | 'buffer' = 'utf8'): string | Buffer {
  const res = spawnSync('git', args, {
    cwd: repo,
    encoding: 'buffer',
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) throw new GitError(`无法执行 git：${res.error.message}`);
  if (res.status !== 0) {
    const err = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
    throw new GitError(err.trim() || `git ${args.join(' ')} 失败（退出码 ${res.status}）`);
  }
  const out = res.stdout as Buffer;
  return encoding === 'buffer' ? out : out.toString('utf8');
}

export interface ResolvedRange {
  base: string;
  head: string;
  mergeBase: string;
  baseLabel: string;
  headLabel: string;
  range: string;
  mode: 'three-dot' | 'two-dot';
}

function revParseCommit(repo: string, ref: string): string | null {
  const res = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) return null;
  return res.stdout.trim() || null;
}

/** 解析 commit range：main...HEAD 用三点语义（merge-base 为 base），A..B 用两点语义。 */
export function resolveRange(repo: string, range: string): ResolvedRange {
  const raw = range.trim();
  let mode: 'three-dot' | 'two-dot';
  let left: string;
  let right: string;
  if (raw.includes('...')) {
    const parts = raw.split('...');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new GitError(`无法解析 range "${range}"：期望 A...B 或 A..B`);
    [left, right] = parts;
    mode = 'three-dot';
  } else if (raw.includes('..')) {
    const parts = raw.split('..');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new GitError(`无法解析 range "${range}"：期望 A...B 或 A..B`);
    [left, right] = parts;
    mode = 'two-dot';
  } else {
    throw new GitError(`无法解析 range "${range}"：期望 A...B（merge-base 为 base，适合 PR 审查）或 A..B（直接比较）`);
  }
  const baseCommit = revParseCommit(repo, left);
  const headCommit = revParseCommit(repo, right);
  if (!baseCommit) throw new GitError(`无法解析 base 引用 "${left}"：请确认分支/commit 存在`);
  if (!headCommit) throw new GitError(`无法解析 head 引用 "${right}"：请确认分支/commit 存在`);

  let headLabel = right;
  if (right === 'HEAD') {
    try {
      const br = (git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], 'utf8') as string).trim();
      if (br && br !== 'HEAD') headLabel = br;
    } catch {
      // 保持 HEAD
    }
  }
  const baseLabel = left;

  if (mode === 'two-dot') {
    return { base: baseCommit, head: headCommit, mergeBase: baseCommit, baseLabel, headLabel, range: raw, mode };
  }

  const mb = spawnSync('git', ['merge-base', baseCommit, headCommit], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (mb.status !== 0 || !mb.stdout.trim()) {
    throw new GitError(
      `无法计算 ${left} 与 ${right} 的 merge-base（可能是浅克隆或历史不相关）。请先执行 git fetch --unshallow，或改用两点 range（如 ${baseCommit.slice(0, 7)}..${headCommit.slice(0, 7)}）。`,
    );
  }
  return { base: mb.stdout.trim(), head: headCommit, mergeBase: mb.stdout.trim(), baseLabel, headLabel, range: raw, mode };
}

export function shortSha(oid: string): string {
  return oid.slice(0, 7);
}

export interface ChangedFile {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | 'X';
  oldPath?: string;
  newPath: string;
  score?: number;
  add: number;
  del: number;
  binary: boolean;
}

export function listChangedFiles(repo: string, base: string, head: string): ChangedFile[] {
  const out = git(repo, ['diff', '--name-status', '-z', '-M', '--find-renames', base, head, '--'], 'utf8') as string;
  const tokens = out.split('\u0000');
  const files: ChangedFile[] = [];
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i++];
    if (!statusToken) continue;
    const code = statusToken[0] as ChangedFile['status'];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      const score = Number(statusToken.slice(1)) || undefined;
      files.push({ status: code, oldPath, newPath, score, add: 0, del: 0, binary: false });
    } else {
      const p = tokens[i++];
      if (!p) continue;
      files.push({ status: code, newPath: p, oldPath: code === 'D' ? p : undefined, add: 0, del: 0, binary: false });
    }
  }

  // numstat：行级口径
  const numOut = git(repo, ['diff', '--numstat', '-z', '-M', '--find-renames', base, head, '--'], 'utf8') as string;
  const nt = numOut.split('\u0000');
  let j = 0;
  while (j < nt.length) {
    const entry = nt[j++];
    if (!entry) continue;
    const parts = entry.split('\t');
    if (parts.length < 3) continue;
    const addStr = parts[0];
    const delStr = parts[1];
    const binary = addStr === '-' || delStr === '-';
    const add = binary ? 0 : Number(addStr) || 0;
    const del = binary ? 0 : Number(delStr) || 0;
    let p1 = parts[2];
    let p2: string | undefined;
    if (p1 === '') {
      // rename：后续两个 token 是 old / new
      p1 = nt[j++];
      p2 = nt[j++];
    }
    const target = p2 ?? p1;
    const f = files.find((x) => x.newPath === target || (p1 && x.oldPath === p1 && x.newPath === target));
    if (f) {
      f.add = add;
      f.del = del;
      f.binary = binary;
    }
  }

  files.sort((a, b) => (a.newPath < b.newPath ? -1 : a.newPath > b.newPath ? 1 : 0));
  return files;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  del: string[];
  add: string[];
}

export interface FileDiff {
  oldPath?: string;
  newPath: string;
  hunks: DiffHunk[];
}

/** 解析 git diff -U0（含重命名与新增/删除文件）。 */
export function getDiffHunks(repo: string, base: string, head: string): Map<string, FileDiff> {
  const out = git(
    repo,
    ['diff', '-U0', '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base, head, '--'],
    'utf8',
  ) as string;
  const lines = out.split('\n');
  const result = new Map<string, FileDiff>();
  let cur: FileDiff | null = null;
  let curOld: string | undefined;
  let curNew: string | undefined;
  let hunk: DiffHunk | null = null;

  const flushHunk = () => {
    if (hunk && cur) cur.hunks.push(hunk);
    hunk = null;
  };
  const flushFile = () => {
    flushHunk();
    if (cur && cur.newPath) result.set(cur.newPath, cur);
    cur = null;
    curOld = undefined;
    curNew = undefined;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith('diff --git ')) {
      flushFile();
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = line.slice(4).split('\t')[0];
      curOld = p === '/dev/null' ? undefined : p.replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).split('\t')[0];
      curNew = p === '/dev/null' ? undefined : p.replace(/^b\//, '');
      // 以 +++ 行作为文件块开始（后续可能有 @@，或二进制提示）
      cur = { oldPath: curOld, newPath: curNew ?? curOld ?? '', hunks: [] };
      continue;
    }
    if (line.startsWith('@@ ')) {
      if (!cur) {
        cur = { oldPath: curOld, newPath: curNew ?? curOld ?? '', hunks: [] };
      }
      flushHunk();
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      hunk = {
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        del: [],
        add: [],
      };
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('-') && !line.startsWith('---')) {
      hunk.del.push(line.slice(1));
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      hunk.add.push(line.slice(1));
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    }
  }
  flushFile();
  // 删除文件没有 +++ 行：从 --- 记录补入
  if (curOld && !curOld.startsWith('a/')) {
    // no-op：路径已在 --- 时处理
  }
  return result;
}

export interface SnapshotFile {
  path: string;
  blobOid: string;
  content: string;
}

/** 读取某个 commit 快照下的全部 .java 文件（ls-tree + cat-file --batch，不写工作区）。 */
export function readJavaSnapshot(repo: string, oid: string): SnapshotFile[] {
  const treeOut = git(repo, ['ls-tree', '-r', '-z', oid, '--'], 'utf8') as string;
  const entries: { path: string; blobOid: string; size: number }[] = [];
  for (const rec of treeOut.split('\u0000')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (meta[1] !== 'blob') continue;
    if (!p.endsWith('.java')) continue;
    entries.push({ path: p, blobOid: meta[2], size: 0 });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (entries.length === 0) return [];
  const input = entries.map((e) => e.blobOid).join('\n') + '\n';
  const res = spawnSync('git', ['cat-file', '--batch'], {
    cwd: repo,
    input,
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) {
    const err = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
    throw new GitError(`读取快照对象失败：${err.trim()}`);
  }
  const buf = res.stdout as Buffer;
  let pos = 0;
  const out: SnapshotFile[] = [];
  for (const e of entries) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.slice(pos, nl).toString('utf8');
    pos = nl + 1;
    const parts = header.split(' ');
    if (parts[1] === 'missing') continue;
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) continue;
    const content = buf.slice(pos, pos + size).toString('utf8');
    pos += size + 1; // 尾部换行
    out.push({ path: e.path, blobOid: parts[0], content });
  }
  return out;
}

/** 读取某个 commit 下指定路径的文件文本；不存在或为二进制时返回 null。 */
export function readFileAtRevision(repo: string, oid: string, relPath: string): string | null {
  const res = spawnSync('git', ['cat-file', '-p', `${oid}:${relPath}`], {
    cwd: repo,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  const buf = res.stdout as Buffer;
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}

export function getGitDir(repo: string): string {
  return (git(repo, ['rev-parse', '--absolute-git-dir'], 'utf8') as string).trim();
}

export function getRepoDisplayName(repo: string): string {
  const res = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  const url = res.status === 0 ? res.stdout.trim() : '';
  if (url) {
    const cleaned = url.replace(/\.git$/, '').replace(/\/+$/, '');
    const parts = cleaned.split(/[/:]/).filter(Boolean);
    if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    if (parts.length === 1) return parts[0];
  }
  return path.basename(path.resolve(repo));
}

/** 把快照 .java 文件写入 .git/rgraph-cache/snapshots/<oid>/，供 /api/source 只读校验。 */
export function writeSnapshotCache(repo: string, oid: string, files: SnapshotFile[]): string {
  const gitDir = getGitDir(repo);
  const root = path.join(gitDir, 'rgraph-cache', 'snapshots', oid);
  fs.mkdirSync(root, { recursive: true });
  for (const f of files) {
    const dest = path.join(root, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, f.content, 'utf8');
  }
  return root;
}

export function readSnapshotCacheFile(gitDir: string, oid: string, relPath: string): string | null {
  const root = path.join(gitDir, 'rgraph-cache', 'snapshots', oid);
  const safeRel = relPath.replace(/\\/g, '/');
  if (safeRel.startsWith('/') || safeRel.split('/').includes('..')) return null;
  const abs = path.join(root, ...safeRel.split('/'));
  if (!abs.startsWith(root)) return null;
  if (!fs.existsSync(abs)) return null;
  return fs.readFileSync(abs, 'utf8');
}

/** 从 bundle 所在目录向上寻找仓库根（含 .git 的目录）。 */
export function findRepoRoot(fromDir: string): string | null {
  let cur = path.resolve(fromDir);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function gitVersion(): string {
  try {
    return (execFileSync('git', ['--version'], { encoding: 'utf8' }) as string).trim();
  } catch {
    return 'unknown';
  }
}

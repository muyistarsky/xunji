import { tokenizeLine, type Token } from './tokens.js';
import type { DiffLine, InlineSpan, UnifiedLine } from './types.js';

export interface LineOp {
  t: 'eq' | 'del' | 'ins';
  a?: number;
  b?: number;
  text: string;
}

/** Myers 行级 diff（先裁掉公共前后缀，再在中间段运行 O((N+M)D) Myers 回溯）。 */
export function diffLines(a: string[], b: string[]): LineOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: LineOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ t: 'eq', a: i, b: i, text: a[i] });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const mid = myers(midA, midB);
  for (const op of mid) {
    if (op.t === 'eq') ops.push({ t: 'eq', a: start + op.a!, b: start + op.b!, text: op.text });
    else if (op.t === 'del') ops.push({ t: 'del', a: start + op.a!, text: op.text });
    else ops.push({ t: 'ins', b: start + op.b!, text: op.text });
  }
  const tail = a.length - endA;
  for (let i = 0; i < tail; i++) ops.push({ t: 'eq', a: endA + i, b: endB + i, text: a[endA + i] });
  return ops;
}

function myers(a: string[], b: string[]): LineOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text, i) => ({ t: 'ins' as const, b: i, text }));
  if (m === 0) return a.map((text, i) => ({ t: 'del' as const, a: i, text }));
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3).fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];
  let foundD = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const ki = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) x = v[ki + 1];
      else x = v[ki - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[ki] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }
  const rev: LineOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const k = x - y;
    const ki = offset + k;
    let prevK: number;
    if (k === -d || (k !== d && prevV[ki - 1] < prevV[ki + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ t: 'eq', a: x - 1, b: y - 1, text: a[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) {
      rev.push({ t: 'ins', b: y - 1, text: b[y - 1] });
      y--;
    } else {
      rev.push({ t: 'del', a: x - 1, text: a[x - 1] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ t: 'eq', a: x - 1, b: y - 1, text: a[x - 1] });
    x--;
    y--;
  }
  rev.reverse();
  return rev;
}

const INLINE_TOKEN_LIMIT = 400;

export function tokenKey(t: Token): string {
  return t.kind === 'ws' ? '\u0000ws' : t.text;
}

/** 仅用于相似度计算的 token LCS 长度（精确文本相等）。 */
function lcsExactLength(a: Token[], b: Token[]): number {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return 0;
  const prev = new Int32Array(m + 1);
  const cur = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    const ai = a[i - 1].text;
    for (let j = 1; j <= m; j++) {
      cur[j] = ai === b[j - 1].text ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev.set(cur);
    cur.fill(0);
  }
  return prev[m];
}

/** 行相似度，放大为 0–2000 的整数分；≥1000（即 0.5）才允许配对。 */
export function lineSimilarityScore(oldLine: string, newLine: string): number {
  const a = tokenizeLine(oldLine);
  const b = tokenizeLine(newLine);
  if (a.length === 0 || b.length === 0) return 0;
  if (a.length > INLINE_TOKEN_LIMIT || b.length > INLINE_TOKEN_LIMIT) return 0;
  const lcs = lcsExactLength(a, b);
  return Math.round((2000 * 2 * lcs) / (a.length + b.length));
}

export interface InlinePairResult {
  oldSpans: InlineSpan[] | null;
  newSpans: InlineSpan[] | null;
}

function pushSpan(arr: InlineSpan[], kind: InlineSpan['kind'], text: string): void {
  if (!text) return;
  const last = arr[arr.length - 1];
  if (last && last.kind === kind) last.text += text;
  else arr.push({ kind, text });
}

/** 对配好对的两行做 token 级 LCS，产出 old/new 两侧的 InlineSpan；无实际变化返回 null。 */
export function computeInlinePair(oldLine: string, newLine: string): InlinePairResult {
  const a = tokenizeLine(oldLine);
  const b = tokenizeLine(newLine);
  if (a.length === 0 || b.length === 0) return { oldSpans: null, newSpans: null };
  if (a.length > INLINE_TOKEN_LIMIT || b.length > INLINE_TOKEN_LIMIT) return { oldSpans: null, newSpans: null };
  const n = a.length;
  const m = b.length;
  const dp: Int32Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
  for (let i = 1; i <= n; i++) {
    const ka = tokenKey(a[i - 1]);
    const row = dp[i];
    const prev = dp[i - 1];
    for (let j = 1; j <= m; j++) {
      if (ka === tokenKey(b[j - 1])) row[j] = prev[j - 1] + 1;
      else row[j] = Math.max(prev[j], row[j - 1]);
    }
  }
  type Step = { k: 'match' | 'del' | 'ins'; ia?: number; ib?: number };
  const steps: Step[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (tokenKey(a[i - 1]) === tokenKey(b[j - 1]) && dp[i][j] === dp[i - 1][j - 1] + 1) {
      steps.push({ k: 'match', ia: i - 1, ib: j - 1 });
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      steps.push({ k: 'del', ia: i - 1 });
      i--;
    } else {
      steps.push({ k: 'ins', ib: j - 1 });
      j--;
    }
  }
  while (i > 0) {
    steps.push({ k: 'del', ia: --i });
  }
  while (j > 0) {
    steps.push({ k: 'ins', ib: --j });
  }
  steps.reverse();

  const oldArr: InlineSpan[] = [];
  const newArr: InlineSpan[] = [];
  let changed = false;
  for (const s of steps) {
    if (s.k === 'match') {
      const ta = a[s.ia!];
      const tb = b[s.ib!];
      pushSpan(oldArr, 'eq', ta.text);
      pushSpan(newArr, 'eq', tb.text);
    } else if (s.k === 'del') {
      const ta = a[s.ia!];
      if (ta.kind === 'ws') pushSpan(oldArr, 'eq', ta.text);
      else {
        changed = true;
        pushSpan(oldArr, 'del', ta.text);
      }
    } else {
      const tb = b[s.ib!];
      if (tb.kind === 'ws') pushSpan(newArr, 'eq', tb.text);
      else {
        changed = true;
        pushSpan(newArr, 'ins', tb.text);
      }
    }
  }
  if (!changed) return { oldSpans: null, newSpans: null };
  return {
    oldSpans: oldArr.some((s) => s.kind === 'del') ? oldArr : null,
    newSpans: newArr.some((s) => s.kind === 'ins') ? newArr : null,
  };
}

/**
 * 在一个 hunk 内，把连续的 del 块与紧随其后的 add 块按加权 LCS 单调配对（相似度 ≥ 0.5）。
 * 返回每条旧行/新行对应的配对下标。
 */
export function pairBlockOps(ops: LineOp[], oldLines: string[], newLines: string[]): {
  oldSpans: (InlineSpan[] | null)[];
  newSpans: (InlineSpan[] | null)[];
} {
  const oldSpans: (InlineSpan[] | null)[] = new Array(oldLines.length).fill(null);
  const newSpans: (InlineSpan[] | null)[] = new Array(newLines.length).fill(null);

  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].t !== 'del') {
      idx++;
      continue;
    }
    const dels: number[] = [];
    while (idx < ops.length && ops[idx].t === 'del') {
      dels.push(ops[idx].a!);
      idx++;
    }
    if (idx >= ops.length || ops[idx].t !== 'ins') continue; // 纯删除块不配对
    const adds: number[] = [];
    while (idx < ops.length && ops[idx].t === 'ins') {
      adds.push(ops[idx].b!);
      idx++;
    }
    if (dels.length === 0 || adds.length === 0) continue;
    const pairs = alignLineBlocks(dels, adds, oldLines, newLines);
    for (const [di, aj] of pairs) {
      const res = computeInlinePair(oldLines[di], newLines[aj]);
      oldSpans[di] = res.oldSpans;
      newSpans[aj] = res.newSpans;
    }
  }
  return { oldSpans, newSpans };
}

function alignLineBlocks(
  dels: number[],
  adds: number[],
  oldLines: string[],
  newLines: string[],
): [number, number][] {
  const n = dels.length;
  const m = adds.length;
  if (n * m > 40000) return []; // 极端块退化：不配对，整行高亮
  const scores: number[][] = [];
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    for (let j = 0; j < m; j++) {
      const s = lineSimilarityScore(oldLines[dels[i]], newLines[adds[j]]);
      row.push(s >= 1000 ? s : 0);
    }
    scores.push(row);
  }
  const dp: Int32Array[] = [];
  const choice: Uint8Array[] = [];
  for (let i = 0; i <= n; i++) {
    dp.push(new Int32Array(m + 1));
    choice.push(new Uint8Array(m + 1));
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best = dp[i - 1][j];
      let c = 0;
      if (dp[i][j - 1] > best) {
        best = dp[i][j - 1];
        c = 0;
      }
      const w = scores[i - 1][j - 1];
      if (w > 0) {
        const cand = dp[i - 1][j - 1] + w;
        if (cand >= best) {
          best = cand;
          c = 1;
        }
      }
      dp[i][j] = best;
      choice[i][j] = c;
    }
  }
  const pairs: [number, number][] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (choice[i][j] === 1) {
      pairs.push([dels[i - 1], adds[j - 1]]);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  pairs.reverse();
  return pairs;
}

export interface DiffArtifacts {
  before: DiffLine[];
  after: DiffLine[];
  unified: UnifiedLine[];
}

/**
 * 由两侧完整行生成 Before / After / Unified（整段单 hunk）。
 * oldStart/newStart 是 1-based 的起始行号；headerTrail 是 hunk 头尾部的上下文（如 class 声明）。
 */
export function buildDiffArtifacts(
  oldLines: string[],
  oldStart: number,
  newLines: string[],
  newStart: number,
  headerTrail?: string,
): DiffArtifacts {
  const ops = diffLines(oldLines, newLines);
  const { oldSpans, newSpans } = pairBlockOps(ops, oldLines, newLines);
  const oldChanged = new Set<number>();
  const newChanged = new Set<number>();
  for (const op of ops) {
    if (op.t === 'del') oldChanged.add(op.a!);
    if (op.t === 'ins') newChanged.add(op.b!);
  }
  const before: DiffLine[] = oldLines.map((code, i) => ({
    n: oldStart + i,
    code,
    k: oldChanged.has(i) ? 'del' : 'ctx',
    spans: oldSpans[i] ?? null,
  }));
  const after: DiffLine[] = newLines.map((code, i) => ({
    n: newStart + i,
    code,
    k: newChanged.has(i) ? 'add' : 'ctx',
    spans: newSpans[i] ?? null,
  }));
  const unified: UnifiedLine[] = [];
  const trail = headerTrail ? ` ${headerTrail}` : '';
  unified.push({
    t: 'hunk',
    code: `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@${trail}`,
    spans: null,
  });
  for (const op of ops) {
    if (op.t === 'eq') {
      unified.push({
        t: 'ctx',
        oldN: oldStart + op.a!,
        newN: newStart + op.b!,
        code: op.text,
        spans: null,
      });
    } else if (op.t === 'del') {
      unified.push({
        t: 'del',
        oldN: oldStart + op.a!,
        code: op.text,
        spans: oldSpans[op.a!] ?? null,
      });
    } else {
      unified.push({
        t: 'add',
        newN: newStart + op.b!,
        code: op.text,
        spans: newSpans[op.b!] ?? null,
      });
    }
  }
  return { before, after, unified };
}

import { describe, expect, it } from 'vitest';
import {
  buildDiffArtifacts,
  computeInlinePair,
  diffLines,
  lineSimilarityScore,
  pairBlockOps,
  syntaxClassOf,
  tokenizeLine,
} from '../src/core/index.js';

describe('tokenizeLine 与语法着色', () => {
  it('拼接所有 token 必须严格还原原文本', () => {
    const lines = [
      'public static String var(int... xs) throws IOException { return "" + xs.length; }',
      '  // 注释 // 里面',
      '  String s = "a \\"b\\" c"; char c = \'\\n\';',
      '  long n = 0xFF_FFL + 1_000 + 3.14e-2 + .5f;',
      '  int $x = a >>> 2; // 尾注释',
    ];
    for (const line of lines) {
      expect(tokenizeLine(line).map((t) => t.text).join('')).toBe(line);
    }
  });

  it('识别字符串、字符、注释、数字、文本块与标识符', () => {
    const toks = tokenizeLine('String s = "a\\"b"; // hi');
    expect(toks.find((t) => t.text.startsWith('"'))?.kind).toBe('string');
    expect(toks.find((t) => t.kind === 'comment')?.text).toBe('// hi');
    const lit = tokenizeLine("char c = '\\n'; long n = 0xFFL;");
    expect(lit.find((t) => t.text.startsWith("'"))?.kind).toBe('char');
    expect(lit.find((t) => t.text === '0xFFL')?.kind).toBe('number');
    expect(lit.find((t) => t.text === '0xFFL')?.kind).not.toBe('ident');
    const tb = tokenizeLine('String b = """abc""";');
    expect(tb.find((t) => t.kind === 'textblock')?.text).toBe('"""abc"""');
    expect(tokenizeLine('').length).toBe(0);
  });

  it('语法着色：关键字 / 类型 / 字符串 / 数字 / 注释', () => {
    const klass = (text: string) => syntaxClassOf({ text, kind: tokenizeLine(text)[0].kind });
    expect(klass('public')).toBe('tok-kw');
    expect(klass('String')).toBe('tok-typ');
    expect(klass('ArrayList')).toBe('tok-typ');
    expect(klass('"hi"')).toBe('tok-str');
    expect(klass('42')).toBe('tok-num');
    expect(klass('// x')).toBe('tok-com');
    expect(klass('helper')).toBeNull();
  });
});

describe('diffLines（Myers 行级 diff）', () => {
  const rebuild = (ops: ReturnType<typeof diffLines>, a: string[], b: string[]) => {
    const ra: string[] = [];
    const rb: string[] = [];
    for (const op of ops) {
      if (op.t !== 'ins') ra.push(op.text);
      if (op.t !== 'del') rb.push(op.text);
    }
    expect(ra).toEqual(a);
    expect(rb).toEqual(b);
  };

  it('替换中间一行：eq / del / ins / eq', () => {
    const a = ['a', 'b', 'c'];
    const b = ['a', 'x', 'c'];
    const ops = diffLines(a, b);
    expect(ops.map((o) => o.t)).toEqual(['eq', 'del', 'ins', 'eq']);
    rebuild(ops, a, b);
    // 行号是 0-based，且 del 只带 a、ins 只带 b
    expect(ops[1]).toMatchObject({ a: 1, text: 'b' });
    expect(ops[2]).toMatchObject({ b: 1, text: 'x' });
    expect(ops[1].b).toBeUndefined();
    expect(ops[2].a).toBeUndefined();
  });

  it('纯新增、纯删除与完全相同', () => {
    expect(diffLines(['a', 'b'], ['a', 'b', 'c']).map((o) => o.t)).toEqual(['eq', 'eq', 'ins']);
    expect(diffLines(['a', 'b'], ['a']).map((o) => o.t)).toEqual(['eq', 'del']);
    expect(diffLines([], ['n']).map((o) => o.t)).toEqual(['ins']);
    expect(diffLines(['x'], []).map((o) => o.t)).toEqual(['del']);
    expect(diffLines([], [])).toEqual([]);
    expect(diffLines(['a', 'b'], ['a', 'b']).every((o) => o.t === 'eq')).toBe(true);
    rebuild(diffLines(['p', 'q', 'r', 's'], ['p', 'S', 'r']), ['p', 'q', 'r', 's'], ['p', 'S', 'r']);
  });

  it('公共前后缀被裁剪，输出顺序正确', () => {
    const a = ['h1', 'h2', 'a', 'b', 't1', 't2'];
    const b = ['h1', 'h2', 'a', 'x', 'y', 't1', 't2'];
    const ops = diffLines(a, b);
    rebuild(ops, a, b);
    expect(ops[0]).toMatchObject({ t: 'eq', a: 0, b: 0, text: 'h1' });
    expect(ops[ops.length - 1]).toMatchObject({ t: 'eq', a: 5, b: 6, text: 't2' });
    expect(ops.filter((o) => o.t === 'del').map((o) => o.text)).toEqual(['b']);
    expect(ops.filter((o) => o.t === 'ins').map((o) => o.text)).toEqual(['x', 'y']);
  });
});

describe('行内 token diff 与相似度配对', () => {
  it('lineSimilarityScore：相同行 2000，无关行低于阈值 1000', () => {
    expect(lineSimilarityScore('int x = a + b;', 'int x = a + b;')).toBe(2000);
    expect(lineSimilarityScore('int x = a + b;', 'System.out.println("hello");')).toBeLessThan(1000);
    expect(lineSimilarityScore('', 'int x;')).toBe(0);
    // 阈值判定：仅一个运算符不同 → 仍可配对
    expect(lineSimilarityScore('int x = a + b;', 'int x = a - b;')).toBeGreaterThanOrEqual(1000);
  });

  it('computeInlinePair：只标出变化片段，其余 token 为 eq', () => {
    const res = computeInlinePair('  return price * count;', '  return price * qty;');
    expect(res.oldSpans).not.toBeNull();
    expect(res.newSpans).not.toBeNull();
    const oldDel = res.oldSpans!.filter((s) => s.kind === 'del').map((s) => s.text).join('');
    const newIns = res.newSpans!.filter((s) => s.kind === 'ins').map((s) => s.text).join('');
    expect(oldDel).toBe('count');
    expect(newIns).toBe('qty');
    // 拼接必须还原整行
    expect(res.oldSpans!.map((s) => s.text).join('')).toBe('  return price * count;');
    expect(res.newSpans!.map((s) => s.text).join('')).toBe('  return price * qty;');
    // 相邻同 kind 片段已合并
    for (let i = 1; i < res.oldSpans!.length; i++) {
      expect(res.oldSpans![i].kind).not.toBe(res.oldSpans![i - 1].kind);
    }
  });

  it('computeInlinePair：仅空白变化不算变化，返回 null', () => {
    const res = computeInlinePair('a+b;', 'a  +  b;');
    expect(res.oldSpans).toBeNull();
    expect(res.newSpans).toBeNull();
  });

  it('computeInlinePair：两侧都为空返回 null', () => {
    expect(computeInlinePair('', 'x')).toEqual({ oldSpans: null, newSpans: null });
    expect(computeInlinePair('x', '')).toEqual({ oldSpans: null, newSpans: null });
  });

  it('pairBlockOps：相似行配对并给出 spans，不相似行整行高亮（spans 为 null）', () => {
    const oldLines = ['int x = a + b;', 'System.out.println("完全不同的旧行内容");'];
    const newLines = ['int x = a - b;', 'throw new IllegalStateException("另一个完全不同的新行");'];
    const ops = diffLines(oldLines, newLines);
    const { oldSpans, newSpans } = pairBlockOps(ops, oldLines, newLines);
    // 第 0 行配对：只有 + 变 -
    expect(oldSpans[0]?.some((s) => s.kind === 'del' && s.text === '+')).toBe(true);
    expect(newSpans[0]?.some((s) => s.kind === 'ins' && s.text === '-')).toBe(true);
    // 第 1 行不相似：不配对，整行高亮
    expect(oldSpans[1]).toBeNull();
    expect(newSpans[1]).toBeNull();
  });

  it('pairBlockOps：单 token 重命名配对（count → qty）', () => {
    const oldLines = ['  return price * count;'];
    const newLines = ['  return price * qty;'];
    const ops = diffLines(oldLines, newLines);
    const { oldSpans, newSpans } = pairBlockOps(ops, oldLines, newLines);
    expect(oldSpans[0]!.filter((s) => s.kind === 'del').map((s) => s.text).join('')).toBe('count');
    expect(newSpans[0]!.filter((s) => s.kind === 'ins').map((s) => s.text).join('')).toBe('qty');
  });

  it('pairBlockOps：纯删除块不产生 spans', () => {
    const oldLines = ['a();', 'b();', 'c();'];
    const newLines = ['a();', 'c();'];
    const ops = diffLines(oldLines, newLines);
    const { oldSpans, newSpans } = pairBlockOps(ops, oldLines, newLines);
    expect(oldSpans.every((s) => s === null)).toBe(true);
    expect(newSpans.every((s) => s === null)).toBe(true);
  });
});

describe('buildDiffArtifacts（Before / After / Unified）', () => {
  const oldLines = ['public int total(int a) {', '  int t = a + 1;', '  return t;', '}'];
  const newLines = ['public int total(int a) {', '  int t = a + 2;', '  return t;', '}'];

  it('unified：一个 hunk 头 + ctx/del/add 行，行号与 spans 正确', () => {
    const art = buildDiffArtifacts(oldLines, 10, newLines, 10, 'class Demo');
    expect(art.unified[0]).toEqual({
      t: 'hunk',
      code: '@@ -10,4 +10,4 @@ class Demo',
      spans: null,
    });
    const del = art.unified.find((l) => l.t === 'del')!;
    expect(del).toMatchObject({ oldN: 11, code: '  int t = a + 1;' });
    expect(del.newN).toBeUndefined();
    expect(del.spans?.some((s) => s.kind === 'del' && s.text === '1')).toBe(true);
    const add = art.unified.find((l) => l.t === 'add')!;
    expect(add).toMatchObject({ newN: 11, code: '  int t = a + 2;' });
    expect(add.oldN).toBeUndefined();
    expect(add.spans?.some((s) => s.kind === 'ins' && s.text === '2')).toBe(true);
    const ctx = art.unified.filter((l) => l.t === 'ctx');
    expect(ctx.length).toBe(3);
    expect(ctx[0]).toMatchObject({ oldN: 10, newN: 10, spans: null });
    expect(ctx[1]).toMatchObject({ oldN: 12, newN: 12 });
    expect(ctx[2]).toMatchObject({ oldN: 13, newN: 13 });
  });

  it('before / after：完整两侧行，仅变化行带 k 与 spans', () => {
    const art = buildDiffArtifacts(oldLines, 10, newLines, 10);
    expect(art.unified[0].code).toBe('@@ -10,4 +10,4 @@');
    expect(art.before.map((l) => l.k)).toEqual(['ctx', 'del', 'ctx', 'ctx']);
    expect(art.after.map((l) => l.k)).toEqual(['ctx', 'add', 'ctx', 'ctx']);
    expect(art.before.map((l) => l.n)).toEqual([10, 11, 12, 13]);
    expect(art.before[0].spans).toBeNull();
    expect(art.before[1].spans?.map((s) => s.text).join('')).toBe('  int t = a + 1;');
    expect(art.after[1].spans?.map((s) => s.text).join('')).toBe('  int t = a + 2;');
  });

  it('纯新增方法与纯删除方法', () => {
    const added = buildDiffArtifacts([], 3, ['void n() {', '}'], 3);
    expect(added.unified[0].code).toBe('@@ -3,0 +3,2 @@');
    expect(added.after.map((l) => l.k)).toEqual(['add', 'add']);
    expect(added.before).toEqual([]);
    expect(added.unified.filter((l) => l.t === 'add').map((l) => l.newN)).toEqual([3, 4]);

    const deleted = buildDiffArtifacts(['void d() {', '}'], 7, [], 7);
    expect(deleted.unified[0].code).toBe('@@ -7,2 +7,0 @@');
    expect(deleted.before.map((l) => l.k)).toEqual(['del', 'del']);
    expect(deleted.after).toEqual([]);
    expect(deleted.unified.filter((l) => l.t === 'del').map((l) => l.oldN)).toEqual([7, 8]);
  });
});

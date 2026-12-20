/** Java 行内 token 切分（方案 5.7）。只依赖文本，不做语法推断；core 与 Web 共用。 */

export type TokenKind = 'ws' | 'comment' | 'string' | 'char' | 'textblock' | 'number' | 'ident' | 'punct';

export interface Token {
  text: string;
  kind: TokenKind;
}

const MASTER = new RegExp(
  [
    '"""[\\s\\S]*?"""', // 文本块（同行的三引号文本块）
    '"(?:\\\\.|[^"\\\\])*"', // 双引号字符串
    "'(?:\\\\.|[^'\\\\])*'", // 字符字面量
    '//.*', // 行注释
    '\\s+', // 空白串
    '[A-Za-z_$][A-Za-z0-9_$]*', // 标识符（含 $）
    '(?:0[xX][0-9a-fA-F_]+[lL]?|0[bB][01_]+[lL]?|\\d[\\d_]*(?:\\.[\\d_]+)?(?:[eE][+-]?\\d+)?[fFdDlL]?|\\.\\d[\\d_]*(?:[eE][+-]?\\d+)?[fFdDlL]?)', // 数字
    '.', // 单个标点（:: -> >>> 等按相邻单标点切开）
  ].join('|'),
  'y',
);

function kindOf(text: string): TokenKind {
  if (text.startsWith('//')) return 'comment';
  if (text.startsWith('"""')) return 'textblock';
  if (text.startsWith('"')) return 'string';
  if (text.startsWith("'")) return 'char';
  if (/^\s/.test(text)) return 'ws';
  if (/^[A-Za-z_$]/.test(text)) return 'ident';
  if (/^[0-9.]/.test(text)) return 'number';
  return 'punct';
}

/** 将一行 Java 代码切成 token；所有 token 拼接后必须严格等于原文本。 */
export function tokenizeLine(line: string): Token[] {
  const out: Token[] = [];
  if (line === '') return out;
  MASTER.lastIndex = 0;
  let guard = 0;
  while (MASTER.lastIndex < line.length && guard++ < line.length * 2 + 10) {
    const start = MASTER.lastIndex;
    const m = MASTER.exec(line);
    if (!m || m.index !== start || m[0].length === 0) {
      // 兜底：逐字符前进，保证覆盖
      const ch = line[start];
      out.push({ text: ch, kind: 'punct' });
      MASTER.lastIndex = start + 1;
      continue;
    }
    out.push({ text: m[0], kind: kindOf(m[0]) });
  }
  return out;
}

export const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const', 'continue',
  'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float', 'for', 'goto', 'if',
  'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new', 'package', 'private',
  'protected', 'public', 'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
  'throw', 'throws', 'transient', 'try', 'void', 'volatile', 'while', 'true', 'false', 'null', 'var', 'record',
  'sealed', 'permits', 'yield', 'non-sealed',
]);

export const JAVA_TYPE_WORDS = new Set([
  'String', 'Object', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Character', 'Byte', 'Short', 'Number',
  'BigDecimal', 'BigInteger', 'List', 'ArrayList', 'LinkedList', 'Map', 'HashMap', 'LinkedHashMap', 'Set',
  'HashSet', 'TreeSet', 'Collection', 'Collections', 'Arrays', 'Objects', 'Optional', 'Stream', 'Collectors',
  'Function', 'Supplier', 'Consumer', 'BiFunction', 'Predicate', 'Runnable', 'Callable', 'Iterable', 'Iterator',
  'Exception', 'RuntimeException', 'IllegalArgumentException', 'IllegalStateException', 'IOException',
  'StringBuilder', 'StringBuffer', 'Math', 'System', 'Thread', 'Class', 'Void', 'Enum', 'Override',
]);

export type SyntaxTokenClass = 'tok-kw' | 'tok-str' | 'tok-num' | 'tok-com' | 'tok-typ' | null;

/** 低饱和语法着色：前缀 '-' 视为删除标记时的 token 序列由调用方处理。 */
export function syntaxClassOf(tok: Token, prev?: Token): SyntaxTokenClass {
  switch (tok.kind) {
    case 'comment':
      return 'tok-com';
    case 'string':
    case 'char':
    case 'textblock':
      return 'tok-str';
    case 'number':
      return 'tok-num';
    case 'ident':
      if (JAVA_KEYWORDS.has(tok.text)) return 'tok-kw';
      if (JAVA_TYPE_WORDS.has(tok.text)) return 'tok-typ';
      if (/^[A-Z][A-Za-z0-9_$]*$/.test(tok.text) && tok.text.length > 1) return prev && prev.text === 'new' ? 'tok-typ' : 'tok-typ';
      return null;
    default:
      return null;
  }
}

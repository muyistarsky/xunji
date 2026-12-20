import type { ImportDecl, ParsedField, ParsedJavaFile, ParsedMethod, ParsedType } from './model.js';

export type ResolveTypeResult =
  | { kind: 'repo'; type: IndexedType }
  | { kind: 'external' }
  | { kind: 'unknown'; reason: string };

export interface IndexedMethod {
  info: ParsedMethod;
  owner: IndexedType;
  hasBody: boolean;
}

export interface IndexedField {
  field: ParsedField;
  owner: IndexedType;
}

export interface IndexedType {
  fqn: string;
  file: ParsedJavaFile;
  info: ParsedType;
  kind: ParsedType['kind'];
  name: string;
  chainKey: string;
  enclosing?: IndexedType;
  superClassType?: IndexedType;
  interfaceTypes: IndexedType[];
  directSupers: IndexedType[];
  subtypes: IndexedType[];
  superExternal: boolean;
  superUnknown: boolean;
  methods: IndexedMethod[];
  ctors: IndexedMethod[];
  fields: Map<string, IndexedField>;
}

const PRIMITIVES = new Set([
  'void', 'boolean', 'byte', 'short', 'int', 'long', 'char', 'float', 'double', 'var',
]);

const KNOWN_JDK = new Set([
  'String', 'Object', 'Integer', 'Long', 'Short', 'Byte', 'Double', 'Float', 'Boolean', 'Character', 'Number',
  'BigDecimal', 'BigInteger', 'Math', 'System', 'Thread', 'Class', 'Void', 'Enum', 'Record', 'Iterable',
  'Runnable', 'Comparable', 'Cloneable', 'AutoCloseable', 'CharSequence', 'StringBuilder', 'StringBuffer',
  'Exception', 'RuntimeException', 'Error', 'Throwable', 'IllegalArgumentException', 'IllegalStateException',
  'UnsupportedOperationException', 'NullPointerException', 'IOException', 'InterruptedException',
  'Override', 'Deprecated', 'SuppressWarnings', 'FunctionalInterface', 'SafeVarargs',
  'List', 'ArrayList', 'LinkedList', 'Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'Set', 'HashSet',
  'LinkedHashSet', 'TreeSet', 'Collection', 'Collections', 'Arrays', 'Objects', 'Optional', 'Stream',
  'Collectors', 'Comparator', 'Iterator', 'Function', 'BiFunction', 'Supplier', 'Consumer', 'Predicate',
  'UnaryOperator', 'BinaryOperator', 'LocalDate', 'LocalDateTime', 'Instant', 'Duration', 'OptionalInt',
  'Pattern', 'Matcher', 'UUID', 'Locale', 'TimeZone', 'Date', 'Calendar', 'Random',
  'AssertionError', 'IllegalAccessException', 'NoSuchMethodException', 'InvocationTargetException',
  'ClassNotFoundException', 'InstantiationException', 'SecurityException', 'IndexOutOfBoundsException',
  'ArithmeticException', 'ClassCastException', 'NumberFormatException', 'UnsupportedOperationException',
  'AssertionError', 'IllegalAccessException', 'NoSuchMethodException', 'InvocationTargetException',
  'ClassNotFoundException', 'InstantiationException', 'SecurityException', 'IndexOutOfBoundsException',
  'ArithmeticException', 'ClassCastException', 'NumberFormatException', 'UnsupportedOperationException',
]);

const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const', 'continue',
  'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float', 'for', 'goto', 'if',
  'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new', 'package', 'private',
  'protected', 'public', 'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
  'throw', 'throws', 'transient', 'try', 'void', 'volatile', 'while', 'true', 'false', 'null', 'var',
  'extends', 'super', 'record', 'sealed', 'permits', 'yield',
]);

/** 去掉泛型参数、数组后缀，保留原始类型名（例如 List<Coupon>[] → List）。 */
export function rawBaseType(typeText: string): string {
  let s = typeText.trim();
  s = s.replace(/\.\.\.\s*$/, '');
  // 去除顶层泛型
  let out = '';
  let depth = 0;
  for (const ch of s) {
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  out = out.replace(/\[\s*\]/g, '').trim();
  return out;
}

export class JavaIndex {
  readonly files: ParsedJavaFile[];
  readonly types: IndexedType[] = [];
  readonly byFqn = new Map<string, IndexedType>();
  readonly byFileChain = new Map<string, IndexedType>();
  readonly typeByOwnerChain = new Map<string, IndexedType>();
  readonly methodsByLocalId = new Map<string, IndexedMethod>();
  readonly repoPackageRoots = new Set<string>();
  private readonly fileImports = new Map<string, { explicit: Map<string, string>; wildcards: string[]; staticExplicit: Map<string, string>; staticWildcards: string[] }>();

  constructor(files: ParsedJavaFile[]) {
    this.files = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    for (const f of this.files) {
      if (f.packageName) this.repoPackageRoots.add(packageRoot(f.packageName));
    }

    // 第一遍：注册所有类型
    for (const file of this.files) {
      for (const t of file.types) {
        const chainKey = t.ownerChain.join('.');
        const fqn = t.fqnHint || chainKey;
        const it: IndexedType = {
          fqn,
          file,
          info: t,
          kind: t.kind,
          name: t.simpleName,
          chainKey,
          interfaceTypes: [],
          directSupers: [],
          subtypes: [],
          superExternal: false,
          superUnknown: false,
          methods: [],
          ctors: [],
          fields: new Map(),
        };
        this.types.push(it);
        if (!this.byFqn.has(fqn)) this.byFqn.set(fqn, it);
        this.byFileChain.set(`${file.path}#${chainKey}`, it);
        this.typeByOwnerChain.set(`${file.path}#${chainKey}`, it);
      }
    }

    // 关联外层类型
    for (const t of this.types) {
      const encChain = t.info.enclosingOwnerChain;
      if (encChain && encChain.length > 0) {
        t.enclosing = this.byFileChain.get(`${t.file.path}#${encChain.join('.')}`);
      }
    }

    // 收集方法与字段
    for (const t of this.types) {
      for (const f of t.file.fields) {
        if (f.ownerChain.join('.') !== t.chainKey) continue;
        t.fields.set(f.name, { field: f, owner: t });
      }
    }
    for (const file of this.files) {
      for (const m of file.methods) {
        const owner = this.byFileChain.get(`${file.path}#${m.ownerChain.join('.')}`);
        if (!owner) continue;
        const im: IndexedMethod = { info: m, owner, hasBody: true };
        if (m.name === '<init>') owner.ctors.push(im);
        else owner.methods.push(im);
        this.methodsByLocalId.set(m.localId, im);
      }
      for (const m of file.signatureOnlyMethods) {
        const owner = this.byFileChain.get(`${file.path}#${m.ownerChain.join('.')}`);
        if (!owner) continue;
        const im: IndexedMethod = { info: m, owner, hasBody: false };
        if (m.name === '<init>') owner.ctors.push(im);
        else owner.methods.push(im);
      }
    }
    for (const t of this.types) {
      t.methods.sort((a, b) => a.info.startByte - b.info.startByte);
      t.ctors.sort((a, b) => a.info.startByte - b.info.startByte);
    }

    // 解析类型名需要 import 表 + 继承链；resolveType 只读取已注册类型与 enclosing
    for (const file of this.files) this.getImports(file);

    // 第二遍：解析父类型与接口
    for (const t of this.types) {
      const rawSup = t.info.superClass;
      if (rawSup) {
        const res = this.resolveType(rawSup, t.file, t);
        if (res.kind === 'repo') {
          if (res.type !== t) {
            if (res.type.kind === 'interface' || res.type.kind === 'annotation') {
              t.interfaceTypes.push(res.type);
            } else {
              t.superClassType = res.type;
              t.directSupers.push(res.type);
            }
          }
        } else if (res.kind === 'external') t.superExternal = true;
        else t.superUnknown = true;
      } else if (t.kind === 'class' || t.kind === 'record' || t.kind === 'enum') {
        t.superExternal = true; // 隐式 Object / Record / Enum
      }
      if (t.kind === 'interface') {
        // 接口默认 superExternal 表示可能存在未知父接口
        if (t.info.interfaces.length === 0) t.superExternal = true;
      }
      for (const rawIface of t.info.interfaces) {
        const res = this.resolveType(rawIface, t.file, t);
        if (res.kind === 'repo') {
          if (res.type !== t) {
            t.interfaceTypes.push(res.type);
            t.directSupers.push(res.type);
          }
        } else if (res.kind === 'external') t.superExternal = true;
        else t.superUnknown = true;
      }
    }

    for (const t of this.types) {
      for (const s of t.directSupers) s.subtypes.push(t);
    }
    for (const t of this.types) {
      t.subtypes.sort((a, b) => (a.fqn < b.fqn ? -1 : a.fqn > b.fqn ? 1 : 0));
    }
  }

  private getImports(file: ParsedJavaFile): { explicit: Map<string, string>; wildcards: string[]; staticExplicit: Map<string, string>; staticWildcards: string[] } {
    const cached = this.fileImports.get(file.path);
    if (cached) return cached;
    const explicit = new Map<string, string>();
    const wildcards: string[] = [];
    const staticExplicit = new Map<string, string>();
    const staticWildcards: string[] = [];
    for (const imp of file.imports) {
      if (!imp.name) continue;
      if (imp.static) {
        if (imp.wildcard) staticWildcards.push(imp.name.slice(0, -2));
        else {
          const idx = imp.name.lastIndexOf('.');
          if (idx > 0) staticExplicit.set(imp.name.slice(idx + 1), imp.name.slice(0, idx));
        }
      } else if (imp.wildcard) {
        wildcards.push(imp.name.slice(0, -2));
      } else {
        const idx = imp.name.lastIndexOf('.');
        explicit.set(imp.name.slice(idx + 1), imp.name);
      }
    }
    const res = { explicit, wildcards, staticExplicit, staticWildcards };
    this.fileImports.set(file.path, res);
    return res;
  }

  getStaticImports(file: ParsedJavaFile) {
    const imp = this.getImports(file);
    return { explicit: imp.staticExplicit, wildcards: imp.staticWildcards };
  }

  isRepoPackageOf(fqn: string): boolean {
    const pkg = fqn.includes('.') ? fqn.slice(0, fqn.lastIndexOf('.')) : '';
    if (!pkg) return false;
    for (const root of this.repoPackageRoots) {
      if (pkg === root || pkg.startsWith(root + '.')) return true;
    }
    return false;
  }

  findType(raw: string): IndexedType | null {
    return this.byFqn.get(raw) ?? null;
  }

  getTypeInFile(file: ParsedJavaFile, ownerChain: string[]): IndexedType | null {
    return this.byFileChain.get(`${file.path}#${ownerChain.join('.')}`) ?? null;
  }

  /** 按 Java 名字解析顺序解析类型：外层嵌套 → 显式 import → 同包 → 通配 import → 已知 JDK → 未知。 */
  resolveType(rawType: string, file: ParsedJavaFile, currentType?: IndexedType): ResolveTypeResult {
    let raw = rawType.trim();
    if (!raw) return { kind: 'unknown', reason: 'empty-type' };
    // 数组类型：按元素类型处理（方法调用在数组上几乎只有 clone/length；按 external 处理更安全）
    if (/\[\s*\]\s*$/.test(raw)) return { kind: 'external' };
    raw = rawBaseType(raw).replace(/^\?(\s*(extends|super)\s+)?/, '');
    if (!raw || PRIMITIVES.has(raw)) return { kind: 'external' };
    if (raw.includes('&')) {
      const first = raw.split('&')[0].trim();
      if (!first) return { kind: 'unknown', reason: 'intersection-type' };
      raw = first;
    }

    // 直接全限定名
    const exact = this.byFqn.get(raw);
    if (exact) return { kind: 'repo', type: exact };

    if (raw.includes('.')) {
      const parts = raw.split('.');
      const first = parts[0];
      const headRes = this.resolveSimpleType(first, file, currentType);
      if (headRes.kind === 'repo') {
        let cur: IndexedType | undefined = headRes.type;
        for (let i = 1; i < parts.length && cur; i++) {
          const next = this.nestedType(cur, parts[i]);
          if (!next) {
            cur = undefined;
            break;
          }
          cur = next;
        }
        if (cur) return { kind: 'repo', type: cur };
      }
      if (headRes.kind === 'unknown' && this.isRepoPackageOf(raw)) return { kind: 'unknown', reason: 'missing-type' };
      return { kind: 'external' };
    }
    return this.resolveSimpleType(raw, file, currentType);
  }

  private nestedType(owner: IndexedType, name: string): IndexedType | undefined {
    const direct = this.byFileChain.get(`${owner.file.path}#${owner.chainKey}.${name}`);
    if (direct) return direct;
    const byFqn = this.byFqn.get(`${owner.fqn}.${name}`);
    if (byFqn) return byFqn;
    // 同文件同外层链下任意嵌套（含匿名内部等通常不可见）
    return undefined;
  }

  private resolveSimpleType(raw: string, file: ParsedJavaFile, currentType?: IndexedType): ResolveTypeResult {
    const imports = this.getImports(file);

    // 1. 当前类型自身与包围类型中的嵌套类型 / 同文件类型
    let cur = currentType;
    while (cur) {
      if (cur.name === raw) return { kind: 'repo', type: cur };
      const nested = this.nestedType(cur, raw);
      if (nested) return { kind: 'repo', type: nested };
      cur = cur.enclosing;
    }
    // 当前文件内链前缀匹配（顶层或同外层）
    if (currentType) {
      const chain = currentType.info.ownerChain;
      for (let len = chain.length - 1; len >= 0; len--) {
        const cand = this.byFileChain.get(`${file.path}#${[...chain.slice(0, len), raw].join('.')}`);
        if (cand) return { kind: 'repo', type: cand };
      }
    }
    const directTop = this.byFileChain.get(`${file.path}#${raw}`);
    if (directTop) return { kind: 'repo', type: directTop };

    // 2. 显式 import
    const imp = imports.explicit.get(raw);
    if (imp) {
      const r = this.byFqn.get(imp);
      if (r) return { kind: 'repo', type: r };
      if (this.isRepoPackageOf(imp)) return { kind: 'unknown', reason: 'missing-type' };
      return { kind: 'external' };
    }

    // 3. 同包
    if (file.packageName) {
      const same = this.byFqn.get(`${file.packageName}.${raw}`);
      if (same) return { kind: 'repo', type: same };
    }

    // 4. 通配 import（仓库内包）
    let externalWildcard = false;
    for (const w of imports.wildcards) {
      const cand = this.byFqn.get(`${w}.${raw}`);
      if (cand) return { kind: 'repo', type: cand };
      if (!this.isRepoPackageOf(`${w}.${raw}`)) externalWildcard = true;
    }

    // 5. 已知 JDK / 通配外部包
    if (KNOWN_JDK.has(raw)) return { kind: 'external' };
    if (externalWildcard) return { kind: 'external' };
    if (raw === 'var') return { kind: 'unknown', reason: 'var-type' };
    return { kind: 'unknown', reason: 'missing-type' };
  }

  lookupField(type: IndexedType | undefined, name: string, currentType?: IndexedType): IndexedField | null {
    const seen = new Set<string>();
    let t = type;
    while (t && !seen.has(t.fqn + '#' + t.file.path)) {
      seen.add(t.fqn + '#' + t.file.path);
      const f = t.fields.get(name);
      if (f) return f;
      t = t.superClassType;
    }
    // 包围类型字段（内部类访问外部字段）
    let enc = (type ?? currentType)?.enclosing;
    const seenEnc = new Set<string>();
    while (enc && !seenEnc.has(enc.fqn + '#' + enc.file.path)) {
      seenEnc.add(enc.fqn + '#' + enc.file.path);
      const f = enc.fields.get(name);
      if (f) return f;
      enc = enc.enclosing;
    }
    return null;
  }

  /** 全部具体（非接口、非抽象）仓库子类型，确定性 BFS 顺序。 */
  concreteSubtypes(type: IndexedType): IndexedType[] {
    const out: IndexedType[] = [];
    const seen = new Set<string>();
    const queue: IndexedType[] = [...type.subtypes];
    while (queue.length > 0) {
      const t = queue.shift()!;
      const k = `${t.file.path}#${t.chainKey}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (t.kind !== 'interface' && t.kind !== 'annotation' && !t.info.isAbstract) out.push(t);
      for (const s of t.subtypes) queue.push(s);
    }
    return out;
  }

  allSubtypes(type: IndexedType): IndexedType[] {
    const out: IndexedType[] = [];
    const seen = new Set<string>();
    const queue: IndexedType[] = [...type.subtypes];
    while (queue.length > 0) {
      const t = queue.shift()!;
      const k = `${t.file.path}#${t.chainKey}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      for (const s of t.subtypes) queue.push(s);
    }
    return out;
  }

  /** 把一个类型文本里的仓库内简单类型名展开为全限定名（用于重载参数序列比较）。 */
  canonicalTypeText(typeText: string, file: ParsedJavaFile, currentType?: IndexedType): string {
    let out = '';
    let i = 0;
    const s = typeText;
    while (i < s.length) {
      const ch = s[i];
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < s.length && /[A-Za-z0-9_$.]/.test(s[j])) j++;
        const word = s.slice(i, j);
        if (JAVA_KEYWORDS.has(word) || /^[A-Z]$/.test(word)) {
          out += word;
        } else if (word.includes('.')) {
          const res = this.resolveType(word, file, currentType);
          out += res.kind === 'repo' ? res.type.fqn : word;
        } else if (/^[A-Z]/.test(word)) {
          const res = this.resolveType(word, file, currentType);
          if (res.kind === 'repo') out += res.type.fqn;
          else {
            const explicit = this.getImports(file).explicit.get(word);
            out += explicit ?? word;
          }
        } else {
          out += word;
        }
        i = j;
      } else {
        out += ch;
        i++;
      }
    }
    return out;
  }
}

export function packageRoot(pkg: string): string {
  const parts = pkg.split('.');
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : pkg;
}

export function isKnownJdkType(name: string): boolean {
  return KNOWN_JDK.has(name);
}

export type { ImportDecl };

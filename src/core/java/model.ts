/** Java LanguageAdapter 的内部解析模型（语言相关，不进入 bundle 契约）。 */

export interface ParsedParam {
  type: string; // 规范化的源码类型文本（去注解/空白，可变参数归一为 T[]）
  rawType: string; // 源码类型名（可变参数为 T[]）
  name: string;
  isVarargs: boolean;
}

export interface ImportDecl {
  static: boolean;
  name: string; // a.b.C 或 a.b.*
  wildcard: boolean;
  line: number;
}

export type ParsedReceiver =
  | { kind: 'none' }
  | { kind: 'this' }
  | { kind: 'super' }
  | { kind: 'local'; name: string; typeText: string; isVar: boolean; initCall?: ParsedCall }
  | { kind: 'ident'; name: string }
  | { kind: 'this-field'; name: string }
  | { kind: 'static-field'; typeText: string; name: string }
  | { kind: 'new'; typeText: string }
  | { kind: 'call'; call: ParsedCall }
  | { kind: 'cast'; typeText: string }
  | { kind: 'member'; base: ParsedReceiver; field: string }
  | { kind: 'unknown'; text: string };

export interface ParsedCall {
  kind: 'method' | 'constructor' | 'method-ref' | 'super-ctor' | 'this-ctor';
  name: string;
  receiver: ParsedReceiver;
  argCount: number;
  argHints: string[];
  startByte: number;
  startLine: number;
  startCol: number;
  siteId: string;
  inLambda: boolean;
  ownerChain: string[];
  refNew?: boolean;
  constructedType?: string;
}

export interface ParsedMethod {
  localId: string;
  ownerChain: string[];
  name: string; // 构造器统一为 <init>
  sourceName: string; // 源码里的名字（构造器为类名）
  kind: 'method' | 'constructor' | 'compact-constructor';
  params: ParsedParam[];
  paramTypeSeq: string[];
  arity: number;
  varargs: boolean;
  returnType: string;
  modifiers: string[];
  annotations: string[];
  isStatic: boolean;
  isAbstract: boolean;
  hasBody: boolean;
  typeParams: string[];
  throwsList: string[];
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  signature: string;
  ownerTypeKind: ParsedType['kind'];
  calls: ParsedCall[];
  constructedTypes: string[];
}

export interface ParsedField {
  ownerChain: string[];
  name: string;
  typeText: string;
  modifiers: string[];
  isStatic: boolean;
  isFinal: boolean;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  hasInitializer: boolean;
  initializerTypes: string[];
  hasBody?: false;
}

export type TypeKind = 'class' | 'interface' | 'enum' | 'record' | 'annotation' | 'anonymous' | 'local';

export interface ParsedType {
  ownerChain: string[];
  simpleName: string;
  fqnHint: string; // pkg + ownerChain（匿名类含 $N）
  kind: TypeKind;
  superClass?: string;
  interfaces: string[];
  modifiers: string[];
  annotations: string[];
  recordComponents: ParsedParam[];
  enumConstants: string[];
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  /** 类头区（含类级注解、extends/implements、record 组件、枚举常量）的结束行。 */
  headerEndLine: number;
  bodyStartLine: number;
  headerSignature: string;
  isAbstract: boolean;
  enclosingOwnerChain: string[];
}

export interface ParsedDiagnostic {
  code: string;
  message: string;
  line?: number;
  col?: number;
  symbol?: string;
}

export interface ParsedJavaFile {
  path: string;
  source: string;
  lines: string[];
  packageName: string;
  imports: ImportDecl[];
  types: ParsedType[];
  methods: ParsedMethod[];
  signatureOnlyMethods: ParsedMethod[];
  fields: ParsedField[];
  outsideCalls: ParsedCall[];
  diagnostics: ParsedDiagnostic[];
  parseError?: { line: number; column: number; message: string };
  fileHash: string;
}

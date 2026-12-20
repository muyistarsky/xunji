import { createHash } from 'node:crypto';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import type {
  ImportDecl,
  ParsedCall,
  ParsedField,
  ParsedJavaFile,
  ParsedMethod,
  ParsedParam,
  ParsedReceiver,
  ParsedType,
  TypeKind,
} from './model.js';

const PARSER = new Parser();
PARSER.setLanguage(Java);

export const JAVA_GRAMMAR_VERSION = 'tree-sitter-java@0.23.5';

export function hashSource(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

function normalizeTypeText(raw: string): string {
  return raw.replace(/\s+/g, '').trim();
}

function collapseWs(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function stripLeadingAnnotations(text: string): string {
  let s = text.trim();
  while (s.startsWith('@')) {
    // 跳过 @Name / @pkg.Name 以及可选的平衡括号参数
    let i = 1;
    while (i < s.length && /[A-Za-z0-9_$.]/.test(s[i])) i++;
    let j = i;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (s[j] === '(') {
      let depth = 0;
      let inStr = false;
      for (; j < s.length; j++) {
        const ch = s[j];
        if (inStr) {
          if (ch === '\\') j++;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
      }
      i = j;
    }
    s = s.slice(i).trim();
  }
  return s;
}

function baseTypeName(typeText: string): string {
  const noGenerics = typeText.replace(/<[\s\S]*>/g, '');
  return noGenerics.replace(/\[\]/g, '').trim();
}

interface Scope {
  vars: Map<string, { typeText: string; isVar: boolean; initCall?: ParsedCall }>;
}

interface OwnerCtx {
  ownerChain: string[];
  ownerFqn: string;
  typeKind: TypeKind;
}

interface WalkCtx {
  host: ParsedMethod | null;
  owner: OwnerCtx;
  scopes: Scope[];
  inLambda: boolean;
}

class JavaFileParser {
  readonly file: ParsedJavaFile;
  private lineStarts: number[] = [];
  private bytePrefix: number[] = [];
  private readonly anonCounters = new Map<string, number>();
  private readonly packageName: string;

  constructor(path: string, source: string) {
    this.file = {
      path,
      source,
      lines: source.split(/\r\n|\n|\r/),
      packageName: '',
      imports: [],
      types: [],
      methods: [],
      signatureOnlyMethods: [],
      fields: [],
      outsideCalls: [],
      diagnostics: [],
      fileHash: hashSource(source),
    };
    this.computeOffsets();
    this.packageName = this.readPackage();
    this.file.packageName = this.packageName;
  }

  private computeOffsets(): void {
    const src = this.file.source;
    this.lineStarts = [0];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '\n') this.lineStarts.push(i + 1);
    }
    // UTF-16 下标 → UTF-8 字节偏移前缀和
    const prefix = new Array<number>(src.length + 1);
    let acc = 0;
    let i = 0;
    while (i < src.length) {
      prefix[i] = acc;
      const code = src.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < src.length) {
        const next = src.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          prefix[i + 1] = acc;
          acc += 4;
          i += 2;
          continue;
        }
      }
      acc += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
      i++;
    }
    prefix[src.length] = acc;
    this.bytePrefix = prefix;
  }

  private byteOf(utf16Index: number): number {
    const idx = Math.max(0, Math.min(utf16Index, this.bytePrefix.length - 1));
    return this.bytePrefix[idx];
  }

  private lineOf(utf16Index: number): number {
    const i = Math.max(0, Math.min(utf16Index, this.file.source.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= i) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  private colOf(utf16Index: number): number {
    const line = this.lineOf(utf16Index);
    return utf16Index - this.lineStarts[line - 1] + 1;
  }

  private readPackage(): string {
    const root = PARSER.parse(this.file.source).rootNode;
    for (const child of root.namedChildren) {
      if (child.type === 'package_declaration') {
        const id = child.namedChildren.find((c: any) => c.type === 'scoped_identifier' || c.type === 'identifier');
        return id ? id.text : '';
      }
    }
    return '';
  }

  parse(): ParsedJavaFile {
    const tree = PARSER.parse(this.file.source);
    const root = tree.rootNode;

    if (root.hasError) {
      const err = this.findFirstError(root);
      this.file.parseError = {
        line: err ? err.startPosition.row + 1 : 1,
        column: err ? err.startPosition.column + 1 : 1,
        message: err ? `语法错误：意外的 "${String(err.text).slice(0, 24)}"` : '语法错误',
      };
      this.file.diagnostics.push({
        code: 'parse-error',
        message: this.file.parseError.message,
        line: this.file.parseError.line,
        col: this.file.parseError.column,
      });
    }

    for (const child of root.namedChildren) {
      if (child.type === 'import_declaration') {
        this.file.imports.push(this.parseImport(child));
      }
    }

    for (const child of root.namedChildren) {
      if (
        child.type === 'class_declaration' ||
        child.type === 'interface_declaration' ||
        child.type === 'enum_declaration' ||
        child.type === 'record_declaration' ||
        child.type === 'annotation_type_declaration'
      ) {
        this.parseTypeDeclaration(child, [], undefined, false);
      }
    }

    return this.file;
  }

  private findFirstError(node: any): any {
    if (node.type === 'ERROR' || node.isMissing) return node;
    for (const child of node.children ?? []) {
      if (child.type === 'ERROR' || child.isMissing) return child;
      if (child.hasError) {
        const e = this.findFirstError(child);
        if (e) return e;
      }
    }
    return null;
  }

  private parseImport(node: any): ImportDecl {
    const text = node.text as string;
    const isStatic = /^\s*import\s+static\b/.test(text);
    const m = text.match(/import\s+(?:static\s+)?([\w$.]+(?:\.\*)?)\s*;/);
    const name = m ? m[1] : '';
    return {
      static: isStatic,
      name,
      wildcard: name.endsWith('.*'),
      line: this.lineOf(node.startIndex),
    };
  }

  /* --------------------------- 修饰符 / 注解 / 参数 --------------------------- */

  private modifiersNode(node: any): any | null {
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c.type === 'modifiers') return c;
    }
    return null;
  }

  private readModifiers(node: any): { modifiers: string[]; annotations: string[] } {
    const modifiers: string[] = [];
    const annotations: string[] = [];
    const mods = this.modifiersNode(node);
    if (!mods) return { modifiers, annotations };
    for (let i = 0; i < mods.childCount; i++) {
      const c = mods.child(i);
      if (c.type === 'annotation' || c.type === 'marker_annotation') {
        annotations.push(collapseWs(c.text));
      } else {
        const t = String(c.text ?? '').trim();
        if (t && !t.startsWith('@')) modifiers.push(t);
      }
    }
    return { modifiers, annotations };
  }

  private parseParams(paramsNode: any): ParsedParam[] {
    const out: ParsedParam[] = [];
    if (!paramsNode) return out;
    for (const p of paramsNode.namedChildren) {
      if (p.type === 'formal_parameter') {
        const typeNode = p.childForFieldName('type');
        const nameNode = p.childForFieldName('name');
        if (!typeNode || !nameNode) continue;
        let type = normalizeTypeText(typeNode.text);
        const dims = p.childForFieldName('dimensions');
        if (dims) type += normalizeTypeText(dims.text);
        out.push({ type, rawType: type, name: nameNode.text, isVarargs: false });
      } else if (p.type === 'spread_parameter') {
        const children = p.namedChildren;
        const typeNode = children.find((c: any) => c.type !== 'variable_declarator' && c.type !== 'modifiers');
        const decl = children.find((c: any) => c.type === 'variable_declarator');
        const type = typeNode ? normalizeTypeText(typeNode.text) : '';
        const name = decl?.childForFieldName('name')?.text ?? 'args';
        out.push({ type: `${type}[]`, rawType: `${type}[]`, name, isVarargs: true });
      }
      // receiver_parameter（Foo this）不进入参数列表
    }
    return out;
  }

  private buildSignature(declNode: any, bodyNode: any | null): string {
    const end = bodyNode ? bodyNode.startIndex : declNode.endIndex;
    let text = collapseWs(this.file.source.slice(declNode.startIndex, end));
    if (text.endsWith(';')) text = text.slice(0, -1).trim();
    return stripLeadingAnnotations(text);
  }

  private leadingStart(declNode: any): number {
    let start = declNode.startIndex;
    let sib = declNode.previousSibling;
    while (sib && (sib.type === 'block_comment' || sib.type === 'line_comment')) {
      const between = this.file.source.slice(sib.endIndex, start);
      // 只收编紧邻的注释（中间没有空行）
      if (!/^[ \t]*(\r?\n[ \t]*)?$/.test(between)) break;
      start = sib.startIndex;
      sib = sib.previousSibling;
    }
    return start;
  }

  /* ------------------------------ 类型声明 ------------------------------ */

  private typeKindOf(node: any): TypeKind {
    switch (node.type) {
      case 'class_declaration':
        return 'class';
      case 'interface_declaration':
        return 'interface';
      case 'enum_declaration':
        return 'enum';
      case 'record_declaration':
        return 'record';
      case 'annotation_type_declaration':
        return 'annotation';
      default:
        return 'class';
    }
  }

  private collectTypeRefs(container: any): string[] {
    if (!container) return [];
    const list: string[] = [];
    const visit = (n: any) => {
      if (
        n.type === 'type_identifier' ||
        n.type === 'scoped_type_identifier' ||
        n.type === 'generic_type' ||
        n.type === 'array_type'
      ) {
        if (n.type === 'generic_type') {
          const base = n.namedChildren.find((c: any) => c.type !== 'type_arguments');
          list.push(normalizeTypeText(base ? base.text : n.text));
        } else {
          list.push(normalizeTypeText(n.text));
        }
        return;
      }
      for (const c of n.namedChildren ?? []) visit(c);
    };
    const tl = container.namedChildren.find((c: any) => c.type === 'type_list');
    if (tl) for (const c of tl.namedChildren) visit(c);
    else for (const c of container.namedChildren ?? []) visit(c);
    return list;
  }

  private parseTypeDeclaration(
    node: any,
    parentChain: string[],
    overrideKind: TypeKind | undefined,
    _insideMethod: boolean,
    anon?: { simpleName: string; ownerChain: string[]; superType?: string; bodyNode: any },
  ): void {
    const isAnon = !!anon;
    let kind: TypeKind;
    let simpleName: string;
    let ownerChain: string[];
    let bodyNode: any;
    let superClass: string | undefined;
    let interfaces: string[] = [];
    let recordComponents: ParsedParam[] = [];
    let enumConstants: string[] = [];
    let modifiers: string[] = [];
    let annotations: string[] = [];
    let typeHeaderNode: any = node;

    if (isAnon) {
      kind = 'anonymous';
      simpleName = anon!.simpleName;
      ownerChain = anon!.ownerChain;
      bodyNode = anon!.bodyNode;
      superClass = anon!.superType;
      typeHeaderNode = node;
    } else {
      kind = overrideKind ?? this.typeKindOf(node);
      const nameNode = node.childForFieldName('name');
      if (!nameNode) return;
      simpleName = nameNode.text;
      ownerChain = [...parentChain, simpleName];
      bodyNode = node.childForFieldName('body');
      const mods = this.readModifiers(node);
      modifiers = mods.modifiers;
      annotations = mods.annotations;
      if (kind === 'class' || kind === 'record') {
        const sc = node.childForFieldName('superclass');
        if (sc) {
          const t = sc.namedChildren.find((c: any) => c.type !== 'type_parameters');
          if (t) superClass = normalizeTypeText(t.text);
        }
      }
      if (kind === 'class' || kind === 'record' || kind === 'enum') {
        interfaces = this.collectTypeRefs(node.childForFieldName('interfaces'));
      } else if (kind === 'interface') {
        const ext = node.namedChildren.find((c: any) => c.type === 'extends_interfaces');
        interfaces = this.collectTypeRefs(ext);
      }
      if (kind === 'record') {
        const paramsNode = node.childForFieldName('parameters');
        recordComponents = this.parseParams(paramsNode);
        // record 隐式实现 java.lang.Record；不加入仓库内解析目标
      }
      if (kind === 'enum' && bodyNode) {
        enumConstants = bodyNode.namedChildren
          .filter((c: any) => c.type === 'enum_constant')
          .map((c: any) => c.childForFieldName('name')?.text)
          .filter(Boolean);
      }
      // 接口/枚举/record 隐含的修饰
      if (kind === 'interface' && !modifiers.includes('abstract')) {
        // 接口本身是抽象的，但不强制放入 modifiers
      }
      if (kind === 'annotation') {
        modifiers = [...modifiers];
      }
    }

    const startByte = this.byteOf(isAnon ? node.startIndex : this.leadingStart(node));
    const endByte = this.byteOf(node.endIndex);
    const startLine = this.lineOf(node.startIndex);
    const endLine = this.lineOf(Math.max(node.startIndex, node.endIndex - 1));
    const bodyStartLine = bodyNode ? this.lineOf(bodyNode.startIndex) : endLine;
    let headerEndLine = bodyStartLine;
    if (kind === 'enum' && bodyNode) {
      for (const c of bodyNode.namedChildren) {
        if (c.type === 'enum_constant') headerEndLine = Math.max(headerEndLine, this.lineOf(Math.max(c.startIndex, c.endIndex - 1)));
      }
    }
    const headerEndIdx = bodyNode ? bodyNode.startIndex : node.endIndex;
    const headerSignature = collapseWs(this.file.source.slice(node.startIndex, headerEndIdx));

    const fqnHint = this.packageName ? `${this.packageName}.${ownerChain.join('.')}` : ownerChain.join('.');

    const parsedType: ParsedType = {
      ownerChain,
      simpleName,
      fqnHint,
      kind,
      superClass,
      interfaces,
      modifiers,
      annotations,
      recordComponents,
      enumConstants,
      startByte,
      endByte,
      startLine,
      endLine,
      headerEndLine,
      bodyStartLine,
      headerSignature,
      isAbstract: modifiers.includes('abstract') || kind === 'interface',
      enclosingOwnerChain: [...parentChain],
    };
    this.file.types.push(parsedType);

    if (!bodyNode) return;

    const ownerCtx: OwnerCtx = { ownerChain, ownerFqn: fqnHint, typeKind: kind };

    const parseMembers = (container: any): void => {
      for (const member of container.namedChildren) {
        switch (member.type) {
          case 'method_declaration': {
            const body = member.childForFieldName('body');
            const method = this.buildMethod(member, ownerCtx, 'method', body);
            if (body) {
              this.file.methods.push(method);
              this.walkMethodBody(body, method, ownerCtx);
            } else {
              this.file.signatureOnlyMethods.push(method);
            }
            break;
          }
          case 'constructor_declaration': {
            const body = member.childForFieldName('body');
            const method = this.buildMethod(member, ownerCtx, 'constructor', body);
            this.file.methods.push(method);
            if (body) this.walkMethodBody(body, method, ownerCtx);
            break;
          }
          case 'compact_constructor_declaration': {
            const body = member.childForFieldName('body');
            const method = this.buildMethod(member, ownerCtx, 'compact-constructor', body);
            // 紧凑构造器参数即 record 组件
            method.params = parsedType.recordComponents.map((p) => ({ ...p }));
            method.arity = method.params.length;
            method.varargs = method.params.some((p) => p.isVarargs);
            method.paramTypeSeq = method.params.map((p) => p.type);
            this.file.methods.push(method);
            if (body) this.walkMethodBody(body, method, ownerCtx);
            break;
          }
          case 'field_declaration': {
            this.parseField(member, ownerCtx);
            break;
          }
          case 'static_initializer': {
            const block = member.namedChildren.find((c: any) => c.type === 'block') ?? member;
            this.walk(block, { host: null, owner: ownerCtx, scopes: [], inLambda: false });
            this.collectAnonInInitializer(block, ownerCtx);
            break;
          }
          case 'block': {
            this.walk(member, { host: null, owner: ownerCtx, scopes: [], inLambda: false });
            this.collectAnonInInitializer(member, ownerCtx);
            break;
          }
          case 'class_declaration':
          case 'interface_declaration':
          case 'enum_declaration':
          case 'record_declaration':
          case 'annotation_type_declaration':
            this.parseTypeDeclaration(member, ownerChain, undefined, false);
            break;
          case 'enum_body_declarations':
            parseMembers(member);
            break;
          default:
            break;
        }
      }
    };

    if (kind === 'enum') {
      // 先处理枚举常量（含常量类体），再处理 enum_body_declarations
      for (const member of bodyNode.namedChildren) {
        if (member.type === 'enum_constant') {
          const constName = member.childForFieldName('name')?.text;
          const constBody = member.namedChildren.find((c: any) => c.type === 'class_body');
          if (constName && constBody) {
            const chain = [...ownerChain, constName];
            const simple = constName;
            const syntheticNode = member;
            this.parseTypeDeclaration(syntheticNode, ownerChain, undefined, false, {
              simpleName: simple,
              ownerChain: chain,
              superType: ownerChain.join('.'),
              bodyNode: constBody,
            });
          }
        }
      }
      const decls = bodyNode.namedChildren.find((c: any) => c.type === 'enum_body_declarations');
      if (decls) parseMembers(decls);
    } else {
      parseMembers(bodyNode);
    }
  }

  private parseField(member: any, ownerCtx: OwnerCtx): void {
    const typeNode = member.childForFieldName('type');
    const typeText = typeNode ? normalizeTypeText(typeNode.text) : '';
    const mods = this.readModifiers(member);
    const isStatic = mods.modifiers.includes('static') || ownerCtx.typeKind === 'interface';
    const isFinal = mods.modifiers.includes('final') || ownerCtx.typeKind === 'interface';
    const startLine = this.lineOf(member.startIndex);
    const endLine = this.lineOf(Math.max(member.startIndex, member.endIndex - 1));
    const startByte = this.byteOf(member.startIndex);
    const endByte = this.byteOf(member.endIndex);
    for (const child of member.namedChildren) {
      if (child.type !== 'variable_declarator') continue;
      const nameNode = child.childForFieldName('name');
      if (!nameNode) continue;
      const valueNode = child.childForFieldName('value');
      const field: ParsedField = {
        ownerChain: ownerCtx.ownerChain,
        name: nameNode.text,
        typeText,
        modifiers: mods.modifiers,
        isStatic,
        isFinal,
        startLine,
        endLine,
        startByte,
        endByte,
        hasInitializer: !!valueNode,
        initializerTypes: valueNode ? this.collectConstructedTypes(valueNode) : [],
      };
      this.file.fields.push(field);
      if (valueNode) {
        this.walk(valueNode, { host: null, owner: ownerCtx, scopes: [], inLambda: false });
        this.collectAnonInInitializer(valueNode, ownerCtx);
      }
    }
  }

  private collectConstructedTypes(node: any): string[] {
    const out: string[] = [];
    const visit = (n: any) => {
      if (n.type === 'object_creation_expression') {
        const t = n.childForFieldName('type');
        if (t) out.push(normalizeTypeText(t.text));
      }
      // 不进入匿名类方法体
      if (n.type === 'class_body' && n !== node) return;
      for (const c of n.namedChildren ?? []) {
        if (c.type === 'class_body') continue;
        visit(c);
      }
    };
    visit(node);
    return Array.from(new Set(out));
  }

  /** 初始化器中的匿名类方法需要按类型解析；遍历时遇到 class_body 会单独解析。 */
  private collectAnonInInitializer(_node: any, _ownerCtx: OwnerCtx): void {
    // 匿名类在 walk() 中处理（见 walk 的 object_creation_expression 分支）
  }

  /* ------------------------------ 方法解析 ------------------------------ */

  private buildMethod(node: any, ownerCtx: OwnerCtx, kind: ParsedMethod['kind'], bodyNode: any | null): ParsedMethod {
    const sourceName =
      kind === 'compact-constructor'
        ? ownerCtx.ownerChain[ownerCtx.ownerChain.length - 1].split('$')[0]
        : node.childForFieldName('name')?.text ?? '<init>';
    const name = kind === 'method' ? sourceName : '<init>';
    const mods = this.readModifiers(node);
    const params = kind === 'method' || kind === 'constructor' ? this.parseParams(node.childForFieldName('parameters')) : [];
    const returnTypeNode = kind === 'method' ? node.childForFieldName('type') : null;
    const returnType = returnTypeNode ? normalizeTypeText(returnTypeNode.text) : '';
    const typeParamsNode = node.childForFieldName('type_parameters');
    const typeParams: string[] = [];
    if (typeParamsNode) {
      for (const tp of typeParamsNode.namedChildren) {
        if (tp.type === 'type_parameter') {
          const id = tp.namedChildren.find((c: any) => c.type === 'type_identifier');
          if (id) typeParams.push(id.text);
        }
      }
    }
    const throwsNode = node.namedChildren.find((c: any) => c.type === 'throws');
    const throwsList: string[] = [];
    if (throwsNode) {
      for (const c of throwsNode.namedChildren) throwsList.push(normalizeTypeText(c.text));
    }
    const startIdx = this.leadingStart(node);
    const startLine = this.lineOf(startIdx);
    const endLine = this.lineOf(Math.max(node.startIndex, node.endIndex - 1));
    const startByte = this.byteOf(startIdx);
    const endByte = this.byteOf(node.endIndex);
    const hasBody = !!bodyNode;
    const localId = `${this.file.path}#${ownerCtx.ownerChain.join('.')}.${name}#${startByte}`;
    const method: ParsedMethod = {
      localId,
      ownerChain: [...ownerCtx.ownerChain],
      name,
      sourceName,
      kind,
      params,
      paramTypeSeq: params.map((p) => p.type),
      arity: params.length,
      varargs: params.some((p) => p.isVarargs),
      returnType,
      modifiers: mods.modifiers,
      annotations: mods.annotations,
      isStatic: mods.modifiers.includes('static'),
      isAbstract: !hasBody || mods.modifiers.includes('abstract'),
      hasBody,
      typeParams,
      throwsList,
      startByte,
      endByte,
      startLine,
      endLine,
      signature: this.buildSignature(node, bodyNode),
      ownerTypeKind: ownerCtx.typeKind,
      calls: [],
      constructedTypes: [],
    };
    return method;
  }

  private walkMethodBody(bodyNode: any, method: ParsedMethod, ownerCtx: OwnerCtx): void {
    const scope: Scope = { vars: new Map() };
    for (const p of method.params) {
      scope.vars.set(p.name, { typeText: p.type, isVar: false });
    }
    this.walk(bodyNode, { host: method, owner: ownerCtx, scopes: [scope], inLambda: false });
  }

  /* ------------------------------ 调用点抽取 ------------------------------ */

  private walk(node: any, ctx: WalkCtx): void {
    if (!node) return;
    switch (node.type) {
      case 'method_invocation': {
        const call = this.buildMethodCall(node, ctx);
        this.recordCall(call, ctx);
        const obj = node.childForFieldName('object');
        if (obj) this.walk(obj, ctx);
        const args = node.childForFieldName('arguments');
        if (args) this.walk(args, ctx);
        const typeArgs = node.childForFieldName('type_arguments');
        if (typeArgs) this.walk(typeArgs, ctx);
        return;
      }
      case 'object_creation_expression': {
        const args = node.childForFieldName('arguments');
        const created = node.childForFieldName('type');
        const createdType = created ? normalizeTypeText(created.text) : '';
        const call: ParsedCall = {
          kind: 'constructor',
          name: '<init>',
          receiver: { kind: 'new', typeText: createdType },
          argCount: args ? args.namedChildren.length : 0,
          argHints: args ? args.namedChildren.map((a: any) => this.argHint(a, ctx)) : [],
          startByte: this.byteOf(node.startIndex),
          startLine: this.lineOf(node.startIndex),
          startCol: this.colOf(node.startIndex),
          siteId: '',
          inLambda: ctx.inLambda,
          ownerChain: [...ctx.owner.ownerChain],
          constructedType: createdType,
        };
        call.siteId = this.makeSiteId(call);
        this.recordCall(call, ctx);
        const classBody = node.namedChildren.find((c: any) => c.type === 'class_body');
        if (created) this.walk(created, ctx);
        if (args) this.walk(args, ctx);
        const qualifier = node.childForFieldName('object');
        if (qualifier) this.walk(qualifier, ctx);
        if (classBody) {
          const key = ctx.owner.ownerChain.join('.');
          const n = (this.anonCounters.get(key) ?? 0) + 1;
          this.anonCounters.set(key, n);
          const last = ctx.owner.ownerChain[ctx.owner.ownerChain.length - 1];
          const simpleName = `${last}$${n}`;
          const chain = [...ctx.owner.ownerChain.slice(0, -1), simpleName];
          this.parseTypeDeclaration(node, ctx.owner.ownerChain, undefined, true, {
            simpleName,
            ownerChain: chain,
            superType: createdType,
            bodyNode: classBody,
          });
        }
        return;
      }
      case 'explicit_constructor_invocation': {
        const text = node.text.trim();
        const isSuper = /^super\b/.test(text);
        const args = node.childForFieldName('arguments') ?? node.namedChildren.find((c: any) => c.type === 'argument_list');
        const call: ParsedCall = {
          kind: isSuper ? 'super-ctor' : 'this-ctor',
          name: '<init>',
          receiver: isSuper ? { kind: 'super' } : { kind: 'this' },
          argCount: args ? args.namedChildren.length : 0,
          argHints: args ? args.namedChildren.map((a: any) => this.argHint(a, ctx)) : [],
          startByte: this.byteOf(node.startIndex),
          startLine: this.lineOf(node.startIndex),
          startCol: this.colOf(node.startIndex),
          siteId: '',
          inLambda: ctx.inLambda,
          ownerChain: [...ctx.owner.ownerChain],
        };
        call.siteId = this.makeSiteId(call);
        this.recordCall(call, ctx);
        if (args) this.walk(args, ctx);
        return;
      }
      case 'method_reference': {
        const call = this.buildMethodRef(node, ctx);
        this.recordCall(call, ctx);
        // 左侧表达式里可能有调用
        const left = node.child(0);
        if (left && left.type !== 'identifier' && left.type !== 'this' && left.type !== 'super') this.walk(left, ctx);
        return;
      }
      case 'lambda_expression': {
        const scope: Scope = { vars: new Map() };
        const params = node.childForFieldName('parameters');
        if (params) {
          if (params.type === 'identifier') scope.vars.set(params.text, { typeText: 'var', isVar: true });
          else if (params.type === 'formal_parameters') {
            for (const p of this.parseParams(params)) scope.vars.set(p.name, { typeText: p.type, isVar: false });
          } else {
            for (const c of params.namedChildren ?? []) {
              if (c.type === 'identifier') scope.vars.set(c.text, { typeText: 'var', isVar: true });
            }
          }
        }
        const body = node.childForFieldName('body');
        if (body) {
          this.walk(body, { ...ctx, scopes: [...ctx.scopes, scope], inLambda: true });
        }
        return;
      }
      case 'block': {
        const scope: Scope = { vars: new Map() };
        this.walkChildren(node, { ...ctx, scopes: [...ctx.scopes, scope] });
        return;
      }
      case 'for_statement': {
        const scope: Scope = { vars: new Map() };
        this.walkChildren(node, { ...ctx, scopes: [...ctx.scopes, scope] });
        return;
      }
      case 'enhanced_for_statement': {
        const typeNode = node.childForFieldName('type');
        const nameNode = node.childForFieldName('name');
        const value = node.childForFieldName('value');
        const body = node.childForFieldName('body');
        if (value) this.walk(value, ctx);
        const scope: Scope = { vars: new Map() };
        if (typeNode && nameNode) {
          const typeText = normalizeTypeText(typeNode.text);
          scope.vars.set(nameNode.text, { typeText, isVar: typeText === 'var' });
        }
        if (body) this.walk(body, { ...ctx, scopes: [...ctx.scopes, scope] });
        return;
      }
      case 'try_with_resources_statement': {
        const scope: Scope = { vars: new Map() };
        this.walkChildren(node, { ...ctx, scopes: [...ctx.scopes, scope] });
        return;
      }
      case 'resource': {
        const typeNode = node.childForFieldName('type');
        const nameNode = node.childForFieldName('name');
        const value = node.childForFieldName('value');
        if (value) this.walk(value, ctx);
        if (typeNode && nameNode) {
          const typeText = normalizeTypeText(typeNode.text);
          const top = ctx.scopes[ctx.scopes.length - 1];
          if (top) top.vars.set(nameNode.text, { typeText, isVar: typeText === 'var' });
        }
        return;
      }
      case 'catch_clause': {
        const scope: Scope = { vars: new Map() };
        const param = node.namedChildren.find((c: any) => c.type === 'catch_formal_parameter');
        if (param) {
          const typeNode = param.namedChildren.find((c: any) => c.type === 'catch_type') ?? param.childForFieldName('type');
          const nameNode = param.childForFieldName('name');
          if (typeNode && nameNode) scope.vars.set(nameNode.text, { typeText: normalizeTypeText(typeNode.text), isVar: false });
        }
        const body = node.childForFieldName('body');
        if (body) this.walk(body, { ...ctx, scopes: [...ctx.scopes, scope] });
        return;
      }
      case 'local_variable_declaration': {
        const typeNode = node.childForFieldName('type');
        const typeText = typeNode ? normalizeTypeText(typeNode.text) : '';
        const isVar = typeText === 'var';
        const top = ctx.scopes[ctx.scopes.length - 1];
        for (const decl of node.namedChildren) {
          if (decl.type !== 'variable_declarator') continue;
          const nameNode = decl.childForFieldName('name');
          const value = decl.childForFieldName('value');
          let initCall: ParsedCall | undefined;
          if (value && value.type === 'method_invocation') {
            initCall = this.buildMethodCall(value, ctx);
          } else if (value && value.type === 'object_creation_expression') {
            const created = value.childForFieldName('type');
            if (created) {
              const args = value.childForFieldName('arguments');
              const c: ParsedCall = {
                kind: 'constructor',
                name: '<init>',
                receiver: { kind: 'new', typeText: normalizeTypeText(created.text) },
                argCount: args ? args.namedChildren.length : 0,
                argHints: args ? args.namedChildren.map((a: any) => this.argHint(a, ctx)) : [],
                startByte: this.byteOf(value.startIndex),
                startLine: this.lineOf(value.startIndex),
                startCol: this.colOf(value.startIndex),
                siteId: '',
                inLambda: ctx.inLambda,
                ownerChain: [...ctx.owner.ownerChain],
                constructedType: normalizeTypeText(created.text),
              };
              c.siteId = this.makeSiteId(c);
              initCall = c;
            }
          }
          if (value) this.walk(value, ctx);
          if (nameNode && top) {
            const dims = decl.childForFieldName('dimensions');
            const fullType = dims ? `${typeText}${normalizeTypeText(dims.text)}` : typeText;
            top.vars.set(nameNode.text, { typeText: fullType, isVar, initCall });
          }
        }
        return;
      }
      case 'class_declaration':
      case 'interface_declaration':
      case 'enum_declaration':
      case 'record_declaration': {
        // 局部类：声明在方法体内，方法节点 ownerChain 接在宿主类型之后
        this.parseTypeDeclaration(node, ctx.owner.ownerChain, node.type === 'class_declaration' ? 'local' : undefined, true);
        return;
      }
      default:
        this.walkChildren(node, ctx);
    }
  }

  private walkChildren(node: any, ctx: WalkCtx): void {
    for (const c of node.namedChildren ?? []) this.walk(c, ctx);
  }

  private lookupVar(scopes: Scope[], name: string): { typeText: string; isVar: boolean; initCall?: ParsedCall } | undefined {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const v = scopes[i].vars.get(name);
      if (v) return v;
    }
    return undefined;
  }

  private makeSiteId(call: ParsedCall): string {
    return `${this.file.path}:${call.startByte}:${call.kind}:${call.name}`;
  }

  private argHint(expr: any, ctx: WalkCtx): string {
    switch (expr.type) {
      case 'string_literal':
      case 'text_block':
        return 'String';
      case 'character_literal':
        return 'char';
      case 'true':
      case 'false':
        return 'boolean';
      case 'null_literal':
        return 'null';
      case 'decimal_integer_literal':
        return /[lL]$/.test(expr.text) ? 'long' : 'int';
      case 'hex_integer_literal':
      case 'octal_integer_literal':
      case 'binary_integer_literal':
        return /[lL]$/.test(expr.text) ? 'long' : 'int';
      case 'decimal_floating_point_literal':
        return /[fF]$/.test(expr.text) ? 'float' : 'double';
      case 'object_creation_expression': {
        const t = expr.childForFieldName('type');
        return t ? baseTypeName(normalizeTypeText(t.text)) : '';
      }
      case 'identifier': {
        const v = this.lookupVar(ctx.scopes, expr.text);
        return v ? baseTypeName(v.typeText) : '';
      }
      case 'cast_expression': {
        const t = expr.childForFieldName('type');
        return t ? baseTypeName(normalizeTypeText(t.text)) : '';
      }
      default:
        return '';
    }
  }

  private buildReceiver(node: any, ctx: WalkCtx): ParsedReceiver {
    if (!node) return { kind: 'none' };
    switch (node.type) {
      case 'this':
        return { kind: 'this' };
      case 'super':
        return { kind: 'super' };
      case 'identifier': {
        const v = this.lookupVar(ctx.scopes, node.text);
        if (v) return { kind: 'local', name: node.text, typeText: v.typeText, isVar: v.isVar, initCall: v.initCall };
        return { kind: 'ident', name: node.text };
      }
      case 'field_access': {
        const obj = node.childForFieldName('object');
        const field = node.childForFieldName('field');
        if (!field) return { kind: 'unknown', text: node.text };
        if (obj && obj.type === 'this') return { kind: 'this-field', name: field.text };
        if (obj) {
          return { kind: 'member', base: this.buildReceiver(obj, ctx), field: field.text };
        }
        return { kind: 'unknown', text: node.text };
      }
      case 'object_creation_expression': {
        const t = node.childForFieldName('type');
        return { kind: 'new', typeText: t ? normalizeTypeText(t.text) : '' };
      }
      case 'method_invocation':
        return { kind: 'call', call: this.buildMethodCall(node, ctx) };
      case 'parenthesized_expression': {
        const inner = node.namedChildren[0];
        return inner ? this.buildReceiver(inner, ctx) : { kind: 'unknown', text: node.text };
      }
      case 'cast_expression': {
        const t = node.childForFieldName('type');
        return { kind: 'cast', typeText: t ? normalizeTypeText(t.text) : '' };
      }
      case 'scoped_identifier':
        return { kind: 'ident', name: node.text };
      // 字面量接收者（"x".equals(...)、1 + ...）：JDK 外部类型
      case 'string_literal':
        return { kind: 'cast', typeText: 'String' };
      case 'character_literal':
        return { kind: 'cast', typeText: 'Character' };
      case 'decimal_integer_literal':
      case 'hex_integer_literal':
      case 'octal_integer_literal':
      case 'binary_integer_literal':
        return { kind: 'cast', typeText: 'int' };
      case 'decimal_floating_point_literal':
      case 'hex_floating_point_literal':
        return { kind: 'cast', typeText: 'double' };
      case 'true':
      case 'false':
        return { kind: 'cast', typeText: 'Boolean' };
      case 'null_literal':
        return { kind: 'cast', typeText: 'Object' };
      case 'array_access':
        return { kind: 'unknown', text: node.text };
      default:
        return { kind: 'unknown', text: node.text };
    }
  }

  private buildMethodCall(node: any, ctx: WalkCtx): ParsedCall {
    const nameNode = node.childForFieldName('name');
    const name = nameNode ? nameNode.text : '';
    const obj = node.childForFieldName('object');
    const args = node.childForFieldName('arguments');
    const receiver: ParsedReceiver = obj ? this.buildReceiver(obj, ctx) : { kind: 'none' };
    const call: ParsedCall = {
      kind: 'method',
      name,
      receiver,
      argCount: args ? args.namedChildren.length : 0,
      argHints: args ? args.namedChildren.map((a: any) => this.argHint(a, ctx)) : [],
      startByte: this.byteOf(node.startIndex),
      startLine: this.lineOf(node.startIndex),
      startCol: this.colOf(node.startIndex),
      siteId: '',
      inLambda: ctx.inLambda,
      ownerChain: [...ctx.owner.ownerChain],
    };
    call.siteId = this.makeSiteId(call);
    return call;
  }

  private buildMethodRef(node: any, ctx: WalkCtx): ParsedCall {
    const left = node.child(0);
    // 找到 :: 之后的 token
    let rightType: 'new' | 'ident' = 'ident';
    let rightName = '';
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c.type === 'new') {
        rightType = 'new';
        rightName = '<init>';
      }
    }
    if (rightType !== 'new') {
      const named = node.namedChildren;
      const last = named[named.length - 1];
      rightName = last ? last.text : '';
    }
    let receiver: ParsedReceiver;
    if (!left) receiver = { kind: 'none' };
    else if (left.type === 'this') receiver = { kind: 'this' };
    else if (left.type === 'super') receiver = { kind: 'super' };
    else if (left.type === 'identifier') {
      const v = this.lookupVar(ctx.scopes, left.text);
      receiver = v ? { kind: 'local', name: left.text, typeText: v.typeText, isVar: v.isVar, initCall: v.initCall } : { kind: 'ident', name: left.text };
    } else if (left.type === 'type_identifier') {
      receiver = { kind: 'ident', name: left.text };
    } else {
      receiver = this.buildReceiver(left, ctx);
    }
    const call: ParsedCall = {
      kind: 'method-ref',
      name: rightType === 'new' ? '<init>' : rightName,
      receiver,
      argCount: -1,
      argHints: [],
      startByte: this.byteOf(node.startIndex),
      startLine: this.lineOf(node.startIndex),
      startCol: this.colOf(node.startIndex),
      siteId: '',
      inLambda: ctx.inLambda,
      ownerChain: [...ctx.owner.ownerChain],
      refNew: rightType === 'new',
    };
    call.siteId = this.makeSiteId(call);
    return call;
  }

  private recordCall(call: ParsedCall, ctx: WalkCtx): void {
    if (call.kind === 'constructor' && call.constructedType && ctx.host) {
      if (!ctx.host.constructedTypes.includes(call.constructedType)) ctx.host.constructedTypes.push(call.constructedType);
    }
    if (ctx.host) {
      ctx.host.calls.push(call);
    } else {
      this.file.outsideCalls.push(call);
    }
  }
}

export function parseJavaFile(path: string, source: string): ParsedJavaFile {
  return new JavaFileParser(path, source).parse();
}

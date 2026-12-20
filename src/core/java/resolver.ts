import type { Confidence } from '../types.js';
import { JavaIndex, rawBaseType, type IndexedMethod, type IndexedType, type ResolveTypeResult } from './index.js';
import type { ParsedCall, ParsedJavaFile, ParsedReceiver } from './model.js';

export interface ResolvedTarget {
  method: IndexedMethod;
  confidence: Confidence;
  strategy: string;
}

export type UnresolvedReason =
  | 'var-type'
  | 'reflection'
  | 'service-loader'
  | 'missing-type'
  | 'no-implementation'
  | 'unknown-receiver'
  | 'no-target';

export interface ResolvedCall {
  outcome: 'edges' | 'external' | 'skip' | 'unresolved';
  targets: ResolvedTarget[];
  reason?: UnresolvedReason;
  detail?: string;
  /** 仅当本调用不产生节点但能确定返回类型时（如 record 组件访问器）。 */
  chainType?: string;
}

export const UNRESOLVED_LABEL: Record<UnresolvedReason, string> = {
  'var-type': 'var 无法推出类型',
  reflection: '反射 / 动态代理调用',
  'service-loader': 'ServiceLoader 动态加载',
  'missing-type': '接收者类型缺少源码',
  'no-implementation': '接口方法在仓库内没有实现',
  'unknown-receiver': '无法确定接收者类型',
  'no-target': '仓库内未找到匹配的方法实现',
};

const OBJECT_METHODS = new Set(['toString', 'equals', 'hashCode', 'getClass', 'notify', 'notifyAll', 'wait', 'clone', 'finalize']);
const NUMERIC = new Set(['byte', 'short', 'int', 'long', 'char', 'float', 'double', 'Integer', 'Long', 'Double', 'Float', 'Short', 'Byte', 'Character', 'Number', 'BigDecimal', 'BigInteger']);

function matchArity(m: IndexedMethod, argCount: number): 'exact' | 'varargs' | null {
  if (argCount < 0) return 'exact';
  const params = m.info.params;
  if (!m.info.varargs) return params.length === argCount ? 'exact' : null;
  const fixed = params.length - 1;
  if (argCount === params.length) return 'exact';
  if (argCount >= fixed) return 'varargs';
  return null;
}

function simpleTypeName(t: string): string {
  const base = rawBaseType(t);
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx + 1) : base;
}

function hintCompatible(hint: string, paramType: string, paramFqnAware: string): boolean {
  const h = simpleTypeName(hint);
  const p = simpleTypeName(paramType);
  if (!h) return true;
  if (h === 'null') return true;
  if (p === h) return true;
  if (paramFqnAware === hint || paramFqnAware.endsWith('.' + h)) return true;
  if (NUMERIC.has(h) && NUMERIC.has(p)) return true;
  if (/^[A-Z]$/.test(p)) return true; // 泛型类型变量参数，交由源码字面量比较
  if (p === 'Object') return true;
  return false;
}

export class CallResolver {
  constructor(private readonly index: JavaIndex) {}

  resolve(call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    // 反射 / ServiceLoader 明确记录为诊断，不静默连边
    const dyn = this.detectDynamic(call, file, currentType);
    if (dyn) return { outcome: 'unresolved', targets: [], reason: dyn.reason, detail: dyn.detail };

    switch (call.kind) {
      case 'constructor':
        return this.resolveConstructorCall(call, file, currentType);
      case 'this-ctor':
        return this.resolveThisCtor(call, currentType);
      case 'super-ctor':
        return this.resolveSuperCtor(call, currentType);
      case 'method-ref':
        return this.resolveMethodRef(call, file, currentType);
      default:
        return this.resolveMethodCall(call, file, currentType);
    }
  }

  /* ------------------------------ 构造器 ------------------------------ */

  private ctorTargets(type: IndexedType, call: ParsedCall, strategy: string): ResolvedCall {
    const cands = type.ctors.filter((c) => c.hasBody && matchArity(c, call.argCount) !== null);
    if (cands.length === 0) {
      // 默认构造器不虚构节点：无显式构造器时按「无仓库内目标」处理
      if (type.kind === 'interface' || type.kind === 'annotation') return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: `new ${type.name}` };
      return { outcome: 'skip', targets: [] };
    }
    const chosen = this.pickCandidates(cands, call.argCount, call.argHints);
    if (chosen.length === 1) return { outcome: 'edges', targets: [{ method: chosen[0], confidence: 'EXTRACTED', strategy }] };
    return { outcome: 'edges', targets: chosen.map((m) => ({ method: m, confidence: 'AMBIGUOUS' as const, strategy: 'overload' })) };
  }

  private resolveConstructorCall(call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    const res = this.index.resolveType(call.constructedType ?? '', file, currentType);
    if (res.kind === 'external') return { outcome: 'external', targets: [] };
    if (res.kind === 'unknown') return { outcome: 'unresolved', targets: [], reason: res.reason === 'missing-type' ? 'missing-type' : 'unknown-receiver', detail: call.constructedType };
    return this.ctorTargets(res.type, call, 'new');
  }

  private resolveThisCtor(call: ParsedCall, currentType: IndexedType): ResolvedCall {
    return this.ctorTargets(currentType, call, 'this-ctor');
  }

  private resolveSuperCtor(call: ParsedCall, currentType: IndexedType): ResolvedCall {
    const sup = currentType.superClassType;
    if (!sup) return { outcome: 'external', targets: [] };
    return this.ctorTargets(sup, call, 'super-ctor');
  }

  /* ------------------------------ 方法引用 ------------------------------ */

  private resolveMethodRef(call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    const infer = this.inferReceiver(call.receiver, file, currentType, 0);
    if (infer.kind === 'external') return { outcome: 'external', targets: [] };
    if (infer.kind === 'unknown') {
      return { outcome: 'unresolved', targets: [], reason: infer.reason, detail: call.name };
    }
    if (infer.kind !== 'repo') return { outcome: 'unresolved', targets: [], reason: 'unknown-receiver', detail: call.name };
    const type = infer.type;
    if (call.refNew) {
      return this.ctorTargets(type, { ...call, argCount: -1 }, 'method-ref');
    }
    if (type.kind === 'interface' || type.info.isAbstract) {
      return this.dispatchOnType(type, call.name, call.argCount, call.argHints, 'method-ref');
    }
    const targets = this.resolveConcrete(type, call.name, call.argCount, call.argHints, 'method-ref', false);
    if (targets.length === 0) {
      if (OBJECT_METHODS.has(call.name) || type.superExternal) return { outcome: 'external', targets: [] };
      return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: `${type.name}::${call.name}` };
    }
    if (targets.length === 1) return { outcome: 'edges', targets: [{ method: targets[0].method, confidence: 'EXTRACTED', strategy: 'method-ref' }] };
    return { outcome: 'edges', targets: targets.map((t) => ({ method: t.method, confidence: 'AMBIGUOUS' as const, strategy: 'method-ref' })) };
  }

  /* ------------------------------ 方法调用 ------------------------------ */

  private resolveMethodCall(call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    const receiver = call.receiver;

    if (receiver.kind === 'none') return this.resolveImplicit(call, file, currentType);

    if (receiver.kind === 'this') {
      return this.resolveInstanceOnType(currentType, call, file, currentType, 'this-member');
    }
    if (receiver.kind === 'super') {
      const sup = currentType.superClassType;
      if (!sup) return { outcome: 'external', targets: [] };
      return this.resolveInstanceOnType(sup, call, file, currentType, 'super');
    }

    // 标识符：先字段、后类型（静态调用）
    if (receiver.kind === 'ident') {
      const field = this.index.lookupField(currentType, receiver.name, currentType);
      if (field) {
        const res = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
        return this.resolveReceiverTypeForCall(res, call, file, currentType);
      }
      const typeRes = this.index.resolveType(receiver.name, file, currentType);
      if (typeRes.kind === 'repo') {
        return this.resolveStaticOnType(typeRes.type, call, file, currentType);
      }
      if (typeRes.kind === 'external') return { outcome: 'external', targets: [] };
      return { outcome: 'unresolved', targets: [], reason: 'missing-type', detail: receiver.name };
    }

    if (receiver.kind === 'this-field') {
      const field = this.index.lookupField(currentType, receiver.name, currentType);
      if (!field) return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: receiver.name };
      const res = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
      return this.resolveReceiverTypeForCall(res, call, file, currentType);
    }

    if (receiver.kind === 'static-field') {
      const typeRes = this.index.resolveType(receiver.typeText, file, currentType);
      if (typeRes.kind === 'external') return { outcome: 'external', targets: [] };
      if (typeRes.kind === 'unknown') return { outcome: 'unresolved', targets: [], reason: 'missing-type', detail: receiver.typeText };
      const field = this.index.lookupField(typeRes.type, receiver.name, typeRes.type);
      if (!field) return { outcome: 'skip', targets: [] };
      const res = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
      return this.resolveReceiverTypeForCall(res, call, file, currentType);
    }

    if (receiver.kind === 'local') {
      if (receiver.isVar || receiver.typeText === 'var') {
        return { outcome: 'unresolved', targets: [], reason: 'var-type', detail: receiver.name };
      }
      const res = this.index.resolveType(receiver.typeText, file, currentType);
      if (res.kind === 'repo' && (res.type.kind === 'interface' || res.type.info.isAbstract)) {
        // 声明类型为接口/抽象类，且局部变量由注册表/工厂调用初始化：能穷举唯一实现时 INFERRED
        if (receiver.initCall) {
          const innerRes = this.resolve(receiver.initCall, file, currentType);
          if (innerRes.outcome === 'edges' && innerRes.targets.length > 0) {
            const reg = this.registryInference(innerRes.targets, res.type, call.name, call.argCount, call.argHints);
            if (reg.length > 0) {
              return { outcome: 'edges', targets: reg.map((m) => ({ method: m, confidence: 'INFERRED' as const, strategy: 'registry' })) };
            }
          }
        }
        return this.dispatchOnType(res.type, call.name, call.argCount, call.argHints, 'interface-dispatch');
      }
      return this.resolveReceiverTypeForCall(res, call, file, currentType);
    }

    if (receiver.kind === 'new' || receiver.kind === 'cast') {
      const res = this.index.resolveType(receiver.typeText, file, currentType);
      return this.resolveReceiverTypeForCall(res, call, file, currentType);
    }

    if (receiver.kind === 'call') {
      return this.resolveChainedCall(receiver.call, call, file, currentType);
    }

    if (receiver.kind === 'member') {
      const base = this.inferReceiver(receiver.base, file, currentType, 0);
      if (base.kind === 'external') return { outcome: 'external', targets: [] };
      if (base.kind === 'unknown') return { outcome: 'unresolved', targets: [], reason: base.reason, detail: receiver.field };
      if (base.kind !== 'repo') return { outcome: 'unresolved', targets: [], reason: 'unknown-receiver', detail: receiver.field };
      const field = this.index.lookupField(base.type, receiver.field, currentType);
      if (!field) {
        if (base.type.superExternal) return { outcome: 'external', targets: [] };
        return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: receiver.field };
      }
      const res = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
      return this.resolveReceiverTypeForCall(res, call, file, currentType);
    }

    return { outcome: 'unresolved', targets: [], reason: 'unknown-receiver', detail: call.name };
  }

  private resolveReceiverTypeForCall(res: ResolveTypeResult, call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    if (res.kind === 'external') return { outcome: 'external', targets: [] };
    if (res.kind === 'unknown') {
      return { outcome: 'unresolved', targets: [], reason: res.reason === 'var-type' ? 'var-type' : 'missing-type', detail: call.name };
    }
    return this.resolveInstanceOnType(res.type, call, file, currentType, 'local-type');
  }

  private resolveInstanceOnType(type: IndexedType, call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType, strategy: string): ResolvedCall {
    if (type.kind === 'interface' || type.info.isAbstract) {
      return this.dispatchOnType(type, call.name, call.argCount, call.argHints, 'interface-dispatch');
    }
    const targets = this.resolveConcrete(type, call.name, call.argCount, call.argHints, strategy, false);
    if (targets.length === 0) return this.handleNoTarget(type, call, currentType);
    if (targets.length === 1) return { outcome: 'edges', targets: [{ method: targets[0].method, confidence: 'EXTRACTED', strategy: strategy === 'interface-dispatch' ? strategy : targets[0].strategy }] };
    return { outcome: 'edges', targets: targets.map((t) => ({ method: t.method, confidence: 'AMBIGUOUS' as const, strategy: 'overload' })) };
  }

  private handleNoTarget(type: IndexedType, call: ParsedCall, _currentType: IndexedType): ResolvedCall {
    // record 组件访问器（编译器生成，不建节点）仅用于链路类型推断
    if (type.kind === 'record' && call.argCount === 0) {
      const comp = type.info.recordComponents.find((c) => c.name === call.name);
      if (comp) return { outcome: 'skip', targets: [], chainType: comp.type };
    }
    if (type.kind === 'enum' && (call.name === 'values' || call.name === 'valueOf')) return { outcome: 'skip', targets: [] };
    if (OBJECT_METHODS.has(call.name)) return { outcome: 'external', targets: [] };
    if (type.superExternal) return { outcome: 'external', targets: [] };
    // record 访问器带参数或不存在：无仓库内目标
    if (type.kind === 'record') return { outcome: 'skip', targets: [] };
    return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: `${type.name}.${call.name}` };
  }

  private resolveImplicit(call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    // 1. 当前类型与继承链
    let targets = this.resolveConcrete(currentType, call.name, call.argCount, call.argHints, 'same-class', false);
    if (targets.length > 0) {
      if (targets.length === 1) return { outcome: 'edges', targets: [{ method: targets[0].method, confidence: 'EXTRACTED', strategy: targets[0].strategy }] };
      return { outcome: 'edges', targets: targets.map((t) => ({ method: t.method, confidence: 'AMBIGUOUS' as const, strategy: 'overload' })) };
    }
    // 2. 包围类型（内部类访问外部方法）
    let enc = currentType.enclosing;
    while (enc) {
      targets = this.resolveConcrete(enc, call.name, call.argCount, call.argHints, 'inheritance', false);
      if (targets.length > 0) {
        return targets.length === 1
          ? { outcome: 'edges', targets: [{ method: targets[0].method, confidence: 'EXTRACTED', strategy: 'inheritance' }] }
          : { outcome: 'edges', targets: targets.map((t) => ({ method: t.method, confidence: 'AMBIGUOUS' as const, strategy: 'overload' })) };
      }
      enc = enc.enclosing;
    }
    // 3. import static（显式成员 + 通配类型）
    const stat = this.index.getStaticImports(file);
    const staticTypes: string[] = [];
    const explicitOwner = stat.explicit.get(call.name);
    if (explicitOwner) staticTypes.push(explicitOwner);
    for (const w of stat.wildcards) staticTypes.push(w);
    for (const ownerFqn of staticTypes) {
      const owner = this.index.findType(ownerFqn);
      if (!owner) continue;
      const ms = owner.methods.filter((m) => m.hasBody && m.info.name === call.name && m.info.isStatic && matchArity(m, call.argCount) !== null);
      const chosen = this.pickCandidates(ms, call.argCount, call.argHints);
      if (chosen.length > 0) {
        if (chosen.length === 1) return { outcome: 'edges', targets: [{ method: chosen[0], confidence: 'EXTRACTED', strategy: 'static-import' }] };
        return { outcome: 'edges', targets: chosen.map((m) => ({ method: m, confidence: 'AMBIGUOUS' as const, strategy: 'overload' })) };
      }
    }
    // 4. 同包静态方法（唯一命中）
    const pkg = file.packageName;
    const samePkg: IndexedMethod[] = [];
    for (const t of this.index.types) {
      if (t.file.packageName !== pkg || t.kind === 'anonymous' || t.kind === 'local') continue;
      for (const m of t.methods) {
        if (m.hasBody && m.info.isStatic && m.info.name === call.name && matchArity(m, call.argCount) !== null) samePkg.push(m);
      }
    }
    const chosenPkg = this.pickCandidates(samePkg, call.argCount, call.argHints);
    if (chosenPkg.length === 1) return { outcome: 'edges', targets: [{ method: chosenPkg[0], confidence: 'EXTRACTED', strategy: 'same-package-static' }] };
    // 5. 无仓库内目标
    if (OBJECT_METHODS.has(call.name) || currentType.superExternal) return { outcome: 'external', targets: [] };
    return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: `${currentType.name}.${call.name}` };
  }

  /** 以类型名（静态成员访问）为接收者的调用。 */
  private resolveStaticOnType(type: IndexedType, call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    const statics: IndexedMethod[] = [];
    const seen = new Set<string>();
    let t: IndexedType | undefined = type;
    while (t && !seen.has(t.fqn + '#' + t.file.path)) {
      seen.add(t.fqn + '#' + t.file.path);
      for (const m of t.methods) {
        if (m.hasBody && m.info.name === call.name && m.info.isStatic && matchArity(m, call.argCount) !== null) statics.push(m);
      }
      if (type.kind === 'interface') break;
      t = t.superClassType;
    }
    if (type.kind === 'interface') {
      for (const m of type.methods) {
        if (m.hasBody && m.info.name === call.name && m.info.isStatic && matchArity(m, call.argCount) !== null && !statics.includes(m)) statics.push(m);
      }
    }
    const chosen = this.pickCandidates(statics, call.argCount, call.argHints);
    if (chosen.length === 1) return { outcome: 'edges', targets: [{ method: chosen[0], confidence: 'EXTRACTED', strategy: 'static-member' }] };
    if (chosen.length > 1) return { outcome: 'edges', targets: chosen.map((m) => ({ method: m, confidence: 'AMBIGUOUS' as const, strategy: 'overload' })) };
    // 可能通过类型名调用实例方法（如 record::accessor 形式在 method-ref 已处理）；此处无目标
    if (type.superExternal) return { outcome: 'external', targets: [] };
    return { outcome: 'unresolved', targets: [], reason: 'no-target', detail: `${type.name}.${call.name}` };
  }

  private resolveChainedCall(inner: ParsedCall, outer: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): ResolvedCall {
    const innerRes = this.resolve(inner, file, currentType);
    const returnType = this.inferReturnOfResolved(innerRes, inner, file, currentType);
    if (returnType.kind === 'external') return { outcome: 'external', targets: [] };
    if (returnType.kind === 'unknown') {
      return { outcome: 'unresolved', targets: [], reason: returnType.reason, detail: `${inner.name}(...).${outer.name}` };
    }
    if (returnType.kind !== 'repo') return { outcome: 'unresolved', targets: [], reason: 'unknown-receiver', detail: outer.name };
    const type = returnType.type;
    if (type.kind === 'interface' || type.info.isAbstract) {
      // 注册表 / 工厂映射 / 枚举 switch：能穷举出唯一实现时 INFERRED
      if (innerRes.outcome === 'edges' && innerRes.targets.length > 0) {
        const reg = this.registryInference(innerRes.targets, type, outer.name, outer.argCount, outer.argHints);
        if (reg.length > 0) {
          return { outcome: 'edges', targets: reg.map((m) => ({ method: m, confidence: 'INFERRED' as const, strategy: 'registry' })) };
        }
      }
      return this.dispatchOnType(type, outer.name, outer.argCount, outer.argHints, 'interface-dispatch');
    }
    return this.resolveInstanceOnType(type, outer, file, currentType, 'inheritance');
  }

  private inferReturnOfResolved(
    res: ResolvedCall,
    call: ParsedCall,
    file: ParsedJavaFile,
    currentType: IndexedType,
  ): { kind: 'repo'; type: IndexedType } | { kind: 'external' } | { kind: 'unknown'; reason: UnresolvedReason } {
    if (res.outcome === 'skip' && res.chainType) {
      const r = this.index.resolveType(res.chainType, file, currentType);
      if (r.kind === 'repo') return { kind: 'repo', type: r.type };
      if (r.kind === 'external') return { kind: 'external' };
      return { kind: 'unknown', reason: r.reason === 'var-type' ? 'var-type' : 'missing-type' };
    }
    if (res.outcome === 'external') return { kind: 'external' };
    if (res.outcome === 'unresolved') return { kind: 'unknown', reason: res.reason ?? 'unknown-receiver' };
    if (res.outcome === 'skip') return { kind: 'unknown', reason: 'no-target' };
    if (res.targets.length === 0) return { kind: 'unknown', reason: 'no-target' };
    const target = res.targets[0].method;
    if (call.kind === 'constructor') {
      const r = this.index.resolveType(call.constructedType ?? '', file, currentType);
      if (r.kind === 'repo') return { kind: 'repo', type: r.type };
      if (r.kind === 'external') return { kind: 'external' };
      return { kind: 'unknown', reason: 'missing-type' };
    }
    const rt = target.info.returnType;
    if (!rt || rt === 'void') return { kind: 'unknown', reason: 'no-target' };
    const r = this.index.resolveType(rt, target.owner.file, target.owner);
    if (r.kind === 'repo') return { kind: 'repo', type: r.type };
    if (r.kind === 'external') return { kind: 'external' };
    return { kind: 'unknown', reason: r.reason === 'var-type' ? 'var-type' : 'missing-type' };
  }

  private registryInference(innerTargets: ResolvedTarget[], iface: IndexedType, methodName: string, argCount: number, argHints: string[]): IndexedMethod[] {
    const impls = new Map<string, IndexedType>();
    const consider = (rawType: string, ctxFile: ParsedJavaFile, ctxType: IndexedType) => {
      const r = this.index.resolveType(rawType, ctxFile, ctxType);
      if (r.kind !== 'repo') return;
      const t = r.type;
      if (t === iface) return;
      if (t.kind === 'interface' || t.info.isAbstract) return;
      if (this.isSubtypeOf(t, iface)) impls.set(`${t.file.path}#${t.chainKey}`, t);
    };
    for (const t of innerTargets) {
      const m = t.method.info;
      for (const raw of m.constructedTypes) consider(raw, t.method.owner.file, t.method.owner);
      for (const f of t.method.owner.fields.values()) {
        for (const raw of f.field.initializerTypes) consider(raw, f.owner.file, f.owner);
      }
    }
    if (impls.size !== 1) return [];
    const impl = [...impls.values()][0];
    const resolved = this.resolveConcrete(impl, methodName, argCount, argHints, 'registry', false);
    if (resolved.length !== 1) return [];
    return [resolved[0].method];
  }

  private isSubtypeOf(candidate: IndexedType, base: IndexedType): boolean {
    const seen = new Set<string>();
    const queue: IndexedType[] = [...candidate.directSupers];
    while (queue.length > 0) {
      const t = queue.shift()!;
      const k = `${t.file.path}#${t.chainKey}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (t === base) return true;
      for (const s of t.directSupers) queue.push(s);
    }
    return false;
  }

  /**
   * 声明类型为接口 / 抽象类时的候选规则：
   * 声明类型上的 default / 具体实现（若有）+ 仓库内具体子类型解析出的覆盖 / 继承实现；全部保留，不选「最可能」。
   */
  private dispatchOnType(type: IndexedType, name: string, argCount: number, argHints: string[], strategy: string): ResolvedCall {
    const map = new Map<string, IndexedMethod>();
    const add = (m: IndexedMethod) => {
      if (!m.hasBody) return;
      if (!map.has(m.info.localId)) map.set(m.info.localId, m);
    };
    // 声明类型自身的 default / 具体方法（static 不参与实例派发）
    for (const m of type.methods) {
      if (!m.info.isStatic && m.info.name === name && matchArity(m, argCount) !== null) {
        const chosen = this.pickCandidates([m], argCount, argHints);
        for (const c of chosen) add(c);
      }
    }
    for (const sub of this.index.concreteSubtypes(type)) {
      const resolved = this.resolveConcrete(sub, name, argCount, argHints, strategy, false, true);
      for (const r of resolved) add(r.method);
    }
    const list = [...map.values()].sort((a, b) => this.methodOrder(a, b));
    if (list.length === 0) {
      if (type.superExternal && OBJECT_METHODS.has(name)) return { outcome: 'external', targets: [] };
      return { outcome: 'unresolved', targets: [], reason: 'no-implementation', detail: `${type.name}.${name}` };
    }
    if (list.length === 1) return { outcome: 'edges', targets: [{ method: list[0], confidence: 'EXTRACTED', strategy }] };
    return { outcome: 'edges', targets: list.map((m) => ({ method: m, confidence: 'AMBIGUOUS' as const, strategy })) };
  }

  private methodOrder(a: IndexedMethod, b: IndexedMethod): number {
    const pa = `${a.owner.file.path}#${a.owner.chainKey}`;
    const pb = `${b.owner.file.path}#${b.owner.chainKey}`;
    if (pa !== pb) return pa < pb ? -1 : 1;
    return a.info.startByte - b.info.startByte;
  }

  /**
   * 在具体类型上解析方法实现：先沿 superclass 链找最近实现的匹配方法；找不到再找接口 default 方法。
   * includeAbstractDecl 为 true 时也使用声明类型自身的（若有）具体方法（由调用方处理）。
   */
  private resolveConcrete(
    type: IndexedType,
    name: string,
    argCount: number,
    argHints: string[],
    baseStrategy: string,
    _allowSuper = true,
    onlyClassChain = false,
  ): { method: IndexedMethod; strategy: string }[] {
    const chain: IndexedType[] = [];
    const seen = new Set<string>();
    let t: IndexedType | undefined = type;
    while (t && !seen.has(t.fqn + '#' + t.file.path)) {
      seen.add(t.fqn + '#' + t.file.path);
      chain.push(t);
      t = t.superClassType;
    }
    for (const level of chain) {
      const matches = level.methods.filter((m) => m.info.name === name && matchArity(m, argCount) !== null);
      if (matches.length === 0) continue;
      // 子类声明的抽象方法会覆盖父类实现；只有具体（hasBody）方法可作为目标
      const withBody = matches.filter((m) => m.hasBody);
      if (withBody.length === 0) break; // 被抽象声明覆盖，继续找子类实现已无意义（子类是具体类时不应出现）
      const chosen = this.pickCandidates(withBody, argCount, argHints);
      if (chosen.length > 0) {
        const strat = level === type ? baseStrategy : 'inheritance';
        return chosen.map((m) => ({ method: m, strategy: strat }));
      }
    }
    if (onlyClassChain) return [];
    // 接口 default 方法：沿继承链上每个类型实现的接口广度优先搜索
    const ifaceSeen = new Set<string>();
    const ifaceQueue: IndexedType[] = [];
    for (const level of chain) for (const i of level.interfaceTypes) ifaceQueue.push(i);
    const found: IndexedMethod[] = [];
    while (ifaceQueue.length > 0) {
      const iface = ifaceQueue.shift()!;
      const key = `${iface.file.path}#${iface.chainKey}`;
      if (ifaceSeen.has(key)) continue;
      ifaceSeen.add(key);
      for (const m of iface.methods) {
        if (!m.hasBody || m.info.isStatic || m.info.name !== name || matchArity(m, argCount) === null) continue;
        const chosen = this.pickCandidates([m], argCount, argHints);
        for (const c of chosen) if (!found.some((f) => f.info.localId === c.info.localId)) found.push(c);
      }
      for (const s of iface.interfaceTypes) ifaceQueue.push(s);
    }
    if (found.length === 0) return [];
    return found.map((m) => ({ method: m, strategy: 'inheritance' }));
  }

  private pickCandidates(methods: IndexedMethod[], argCount: number, argHints: string[]): IndexedMethod[] {
    if (methods.length <= 1) return methods;
    const exact = methods.filter((m) => matchArity(m, argCount) === 'exact');
    let pool = exact.length > 0 ? exact : methods.filter((m) => matchArity(m, argCount) === 'varargs');
    if (pool.length <= 1) return pool;
    if (argCount >= 0 && argHints.some((h) => h)) {
      const score = (m: IndexedMethod) => {
        const params = m.info.params;
        let unmatched = 0;
        let matched = 0;
        for (let i = 0; i < argHints.length; i++) {
          const hint = argHints[i];
          if (!hint) continue;
          const p = params[Math.min(i, params.length - 1)];
          if (!p) continue;
          if (hintCompatible(hint, p.type, p.rawType)) matched++;
          else unmatched++;
        }
        return { unmatched, matched };
      };
      let best: IndexedMethod[] = [];
      let bestScore: { unmatched: number; matched: number } | null = null;
      for (const m of pool) {
        const s = score(m);
        if (
          !bestScore ||
          s.unmatched < bestScore.unmatched ||
          (s.unmatched === bestScore.unmatched && s.matched > bestScore.matched)
        ) {
          best = [m];
          bestScore = s;
        } else if (s.unmatched === bestScore.unmatched && s.matched === bestScore.matched) {
          best.push(m);
        }
      }
      if (best.length > 0) pool = best;
    }
    return pool;
  }

  /* ------------------------------ 接收者类型推断 ------------------------------ */

  private detectDynamic(call: ParsedCall, file: ParsedJavaFile, currentType: IndexedType): { reason: UnresolvedReason; detail: string } | null {
    if (call.kind !== 'method') return null;
    const r = call.receiver;
    const recvTypeName = (() => {
      if (r.kind === 'ident') return r.name;
      if (r.kind === 'local') return simpleTypeName(r.typeText);
      if (r.kind === 'static-field') return simpleTypeName(r.typeText);
      if (r.kind === 'unknown') return r.text;
      return '';
    })();
    if (call.name === 'forName' && recvTypeName === 'Class') return { reason: 'reflection', detail: 'Class.forName(...)' };
    if (call.name === 'invoke' && (recvTypeName === 'Method' || recvTypeName === 'Constructor')) return { reason: 'reflection', detail: `${recvTypeName}.invoke(...)` };
    if (call.name === 'newInstance' && recvTypeName === 'Constructor') return { reason: 'reflection', detail: 'Constructor.newInstance(...)' };
    if (call.name === 'newProxyInstance' && recvTypeName === 'Proxy') return { reason: 'reflection', detail: 'Proxy.newProxyInstance(...)' };
    if ((call.name === 'load' || call.name === 'loadInstalled') && (recvTypeName === 'ServiceLoader' || (r.kind === 'ident' && r.name === 'ServiceLoader'))) {
      return { reason: 'service-loader', detail: 'ServiceLoader.load(...)' };
    }
    if (call.name === 'getDeclaredMethod' || call.name === 'getMethod' || call.name === 'getDeclaredMethods') {
      if (recvTypeName === 'Class') return { reason: 'reflection', detail: `Class.${call.name}(...)` };
    }
    void file;
    void currentType;
    return null;
  }

  private inferReceiver(
    receiver: ParsedReceiver,
    file: ParsedJavaFile,
    currentType: IndexedType,
    depth: number,
  ): { kind: 'repo'; type: IndexedType } | { kind: 'external' } | { kind: 'unknown'; reason: UnresolvedReason } {
    if (depth > 8) return { kind: 'unknown', reason: 'unknown-receiver' };
    switch (receiver.kind) {
      case 'none':
      case 'this':
        return { kind: 'repo', type: currentType };
      case 'super': {
        if (currentType.superClassType) return { kind: 'repo', type: currentType.superClassType };
        return currentType.superExternal ? { kind: 'external' } : { kind: 'unknown', reason: 'no-target' };
      }
      case 'local': {
        if (receiver.isVar || receiver.typeText === 'var') return { kind: 'unknown', reason: 'var-type' };
        const r = this.index.resolveType(receiver.typeText, file, currentType);
        if (r.kind === 'repo') return { kind: 'repo', type: r.type };
        if (r.kind === 'external') return { kind: 'external' };
        return { kind: 'unknown', reason: r.reason === 'var-type' ? 'var-type' : 'missing-type' };
      }
      case 'ident': {
        const field = this.index.lookupField(currentType, receiver.name, currentType);
        if (field) {
          const r = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
          if (r.kind === 'repo') return { kind: 'repo', type: r.type };
          if (r.kind === 'external') return { kind: 'external' };
          return { kind: 'unknown', reason: r.reason === 'var-type' ? 'var-type' : 'missing-type' };
        }
        const t = this.index.resolveType(receiver.name, file, currentType);
        if (t.kind === 'repo') return { kind: 'repo', type: t.type };
        if (t.kind === 'external') return { kind: 'external' };
        return { kind: 'unknown', reason: 'missing-type' };
      }
      case 'this-field': {
        const field = this.index.lookupField(currentType, receiver.name, currentType);
        if (!field) return { kind: 'unknown', reason: 'no-target' };
        const r = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
        if (r.kind === 'repo') return { kind: 'repo', type: r.type };
        if (r.kind === 'external') return { kind: 'external' };
        return { kind: 'unknown', reason: r.reason === 'var-type' ? 'var-type' : 'missing-type' };
      }
      case 'static-field': {
        const t = this.index.resolveType(receiver.typeText, file, currentType);
        if (t.kind === 'external') return { kind: 'external' };
        if (t.kind === 'unknown') return { kind: 'unknown', reason: 'missing-type' };
        const field = this.index.lookupField(t.type, receiver.name, t.type);
        if (!field) return { kind: 'unknown', reason: 'no-target' };
        const r = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
        if (r.kind === 'repo') return { kind: 'repo', type: r.type };
        if (r.kind === 'external') return { kind: 'external' };
        return { kind: 'unknown', reason: 'missing-type' };
      }
      case 'member': {
        const base = this.inferReceiver(receiver.base, file, currentType, depth + 1);
        if (base.kind === 'external') return { kind: 'external' };
        if (base.kind === 'unknown') return base;
        if (base.kind !== 'repo') return { kind: 'unknown', reason: 'unknown-receiver' };
        const field = this.index.lookupField(base.type, receiver.field, currentType);
        if (!field) return base.type.superExternal ? { kind: 'external' } : { kind: 'unknown', reason: 'no-target' };
        const r = this.index.resolveType(field.field.typeText, field.owner.file, field.owner);
        if (r.kind === 'repo') return { kind: 'repo', type: r.type };
        if (r.kind === 'external') return { kind: 'external' };
        return { kind: 'unknown', reason: 'missing-type' };
      }
      case 'new':
      case 'cast': {
        const r = this.index.resolveType(receiver.typeText, file, currentType);
        if (r.kind === 'repo') return { kind: 'repo', type: r.type };
        if (r.kind === 'external') return { kind: 'external' };
        return { kind: 'unknown', reason: r.reason === 'var-type' ? 'var-type' : 'missing-type' };
      }
      case 'call': {
        const res = this.resolve(receiver.call, file, currentType);
        return this.inferReturnOfResolved(res, receiver.call, file, currentType);
      }
      default:
        return { kind: 'unknown', reason: 'unknown-receiver' };
    }
  }
}

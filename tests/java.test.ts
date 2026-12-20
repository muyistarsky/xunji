import { describe, expect, it } from 'vitest';
import { parseJavaFile, buildSnapshotGraph, UNRESOLVED_LABEL } from '../src/core/index.js';

function graphOf(files: Record<string, string>) {
  const parsed = Object.entries(files)
    .map(([p, s]) => parseJavaFile(p, s))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const g = buildSnapshotGraph(parsed, 'head');
  const label = (localId: string): string => {
    const m = g.methods.get(localId);
    return m ? `${m.ownerChain.join('.')}.${m.name}(${m.arity})` : localId;
  };
  const edges = g.edges.map((e) => ({
    from: label(e.from),
    to: label(e.to),
    confidence: e.confidence,
    strategies: [...new Set(e.sites.map((s) => s.strategy))].sort(),
    siteIds: [...new Set(e.sites.map((s) => s.siteId))].sort(),
  }));
  return { parsed, g, edges };
}

describe('Java 解析：方法抽取', () => {
  it('抽取重载、可变参数、注解、throws 与签名', () => {
    const src = `package a;
import java.io.IOException;
public class Demo {
  public int over(int a) { return a; }
  public int over(int a, int b) { return a + b; }
  @Deprecated
  public static String var(int... xs) throws IOException { return "" + xs.length; }
  protected Demo() { }
}
`;
    const f = parseJavaFile('a/Demo.java', src);
    expect(f.diagnostics).toEqual([]);
    expect(f.packageName).toBe('a');
    const methods = f.methods.map((m) => `${m.name}/${m.arity}`);
    expect(methods).toContain('over/1');
    expect(methods).toContain('over/2');
    expect(methods).toContain('var/1');
    expect(methods).toContain('<init>/0');
    const v = f.methods.find((m) => m.name === 'var')!;
    expect(v.varargs).toBe(true);
    expect(v.params[0].type).toBe('int[]');
    expect(v.isStatic).toBe(true);
    expect(v.annotations).toContain('@Deprecated');
    expect(v.throwsList).toContain('IOException');
    expect(v.signature).toContain('public static String var(int... xs) throws IOException');
    // 局部 ID 稳定且互不相同
    expect(new Set(f.methods.map((m) => m.localId)).size).toBe(f.methods.length);
  });

  it('识别 record 的紧凑构造器与嵌套类型', () => {
    const src = `package a;
public record Pt(int x, int y) {
  public Pt {
    if (x < 0) throw new IllegalArgumentException();
  }
  public int sum() { return x + y; }
  public record Inner(int z) {
    public Inner { if (z < 0) throw new IllegalArgumentException(); }
  }
}
`;
    const f = parseJavaFile('a/Pt.java', src);
    expect(f.diagnostics).toEqual([]);
    const ctor = f.methods.find((m) => m.name === '<init>');
    expect(ctor).toBeDefined();
    expect(ctor!.kind).toBe('compact-constructor');
    expect(ctor!.arity).toBe(2);
    expect(f.methods.some((m) => m.ownerChain.join('.') === 'Pt.Inner' && m.name === '<init>' && m.kind === 'compact-constructor')).toBe(true);
    expect(f.types.some((t) => t.simpleName === 'Inner' && t.kind === 'record')).toBe(true);
  });

  it('语法错误写入文件级诊断', () => {
    const f = parseJavaFile('a/Broken.java', 'package a;\npublic class Broken {\n  public void oops( {\n}\n');
    expect(f.diagnostics.some((d) => d.code === 'parse-error')).toBe(true);
    expect(f.diagnostics[0].line).toBeGreaterThan(0);
  });
});

describe('Java 解析：调用解析与置信度', () => {
  it('同类调用 / 重载按参数个数解析 / super 调用为 EXTRACTED', () => {
    const files = {
      'p/Direct.java': `package p;
public class Direct {
  public int run(int a) { return helper(a); }
  public int run(int a, int b) { return helper(a); }
  public int run() { return helper(1) + helper(1, 2); }
  private int helper(int a) { return a; }
  private int helper(int a, int b) { return a + b; }
}
`,
      'q/Base.java': `package q;\npublic class Base {\n  public void hello() {}\n}\n`,
      'q/Child.java': `package q;\npublic class Child extends Base {\n  public Child() { super(); }\n  public void call() { super.hello(); }\n}\n`,
    };
    const { edges } = graphOf(files);
    const e = edges.map((x) => `${x.from}->${x.to}:${x.confidence}:${x.strategies.join(',')}`);
    expect(e).toContain('Direct.run(1)->Direct.helper(1):EXTRACTED:same-class');
    expect(e).toContain('Direct.run(2)->Direct.helper(1):EXTRACTED:same-class');
    expect(e).toContain('Direct.run(0)->Direct.helper(1):EXTRACTED:same-class');
    expect(e).toContain('Direct.run(0)->Direct.helper(2):EXTRACTED:same-class');
    expect(e).toContain('Child.call(0)->Base.hello(0):EXTRACTED:super');
    // 显式 super() 指向有方法体的父构造器时不建「虚构」边（Base 无显式构造器）
    expect(edges.some((x) => x.from === 'Child.<init>(0)')).toBe(false);
  });

  it('接口多实现 → AMBIGUOUS 多目标共享同一 siteId；单实现 → 唯一接口分派 EXTRACTED', () => {
    const multi = {
      'p/Strategy.java': 'package p;\npublic interface Strategy {\n  int apply(int n);\n}\n',
      'p/ImplA.java': 'package p;\npublic class ImplA implements Strategy {\n  public int apply(int n) { return n + 1; }\n}\n',
      'p/ImplB.java': 'package p;\npublic class ImplB implements Strategy {\n  public int apply(int n) { return n * 2; }\n}\n',
      'p/Client.java': `package p;
public class Client {
  private final Strategy strategy = new ImplA();
  public int run(int n) { return strategy.apply(n); }
}
`,
    };
    const g1 = graphOf(multi);
    const amb = g1.edges.filter((e) => e.from === 'Client.run(1)' && e.to.endsWith('.apply(1)'));
    expect(amb.map((e) => e.to).sort()).toEqual(['ImplA.apply(1)', 'ImplB.apply(1)']);
    expect(amb.every((e) => e.confidence === 'AMBIGUOUS')).toBe(true);
    expect(new Set(amb.flatMap((e) => e.siteIds)).size).toBe(1);

    const single = {
      'q/Solo.java': 'package q;\npublic interface Solo {\n  int go(int... xs);\n}\n',
      'q/SoloImpl.java': 'package q;\npublic class SoloImpl implements Solo {\n  public int go(int... xs) { return xs.length; }\n}\n',
      'q/User.java': 'package q;\npublic class User {\n  public int run() {\n    Solo s = new SoloImpl();\n    return s.go(1, 2);\n  }\n}\n',
    };
    const g2 = graphOf(single);
    const e = g2.edges.find((x) => x.from === 'User.run(0)');
    expect(e).toBeDefined();
    expect(e!.to).toBe('SoloImpl.go(1)');
    expect(e!.confidence).toBe('EXTRACTED');
    expect(e!.strategies).toEqual(['interface-dispatch']);
  });

  it('局部变量由注册表工厂初始化且可穷举唯一实现 → INFERRED · registry', () => {
    const files = {
      'r/Strategy.java': 'package r;\npublic interface Strategy {\n  int apply(int n);\n}\n',
      'r/ImplA.java': 'package r;\npublic class ImplA implements Strategy {\n  public int apply(int n) { return n + 1; }\n}\n',
      'r/ImplB.java': 'package r;\npublic class ImplB implements Strategy {\n  public int apply(int n) { return n * 2; }\n}\n',
      'r/Registry.java': `package r;
import java.util.Map;
public class Registry {
  private final Map<String, Strategy> map = Map.of("a", new ImplA());
  public Strategy lookup(String k) { return map.get(k); }
}
`,
      'r/Client.java': `package r;
public class Client {
  public int run() {
    Registry reg = new Registry();
    Strategy s = reg.lookup("a");
    return s.apply(1);
  }
}
`,
    };
    const { edges, g } = graphOf(files);
    const reg = edges.find((e) => e.from === 'Client.run(0)' && e.to.endsWith('apply(1)'));
    expect(reg).toBeDefined();
    expect(reg!.to).toBe('ImplA.apply(1)');
    expect(reg!.confidence).toBe('INFERRED');
    expect(reg!.strategies).toEqual(['registry']);
    // 字段初始化器内的调用没有宿主方法节点：记诊断、不建边
    const diag = g.diagnostics.find((d) => d.code === 'call-site-outside-method');
    expect(diag).toBeDefined();
    expect(diag!.severity).toBe('warning');
    expect(diag!.sites!.some((s) => s.line === 4)).toBe(true);
    expect(edges.some((e) => e.from === 'Registry.lookup(1)' && e.to.endsWith('apply(1)'))).toBe(false);
  });

  it('JDK 调用不建边也不产生未解析诊断；外部缺失类型与 var / ServiceLoader 写入诊断', () => {
    const files = {
      's/Solo.java': 'package s;\npublic interface Solo { int go(int... xs); }\n',
      's/SoloImpl.java': 'package s;\npublic class SoloImpl implements Solo { public int go(int... xs) { return xs.length; } }\n',
      's/Direct.java': `package s;
import java.util.ServiceLoader;
public class Direct {
  public void jdk(String s) {
    int z = s.length();
    String t = String.valueOf(z);
    Missing.call();
  }
  public int varCall() {
    var y = new SoloImpl();
    return y.go(1);
  }
  public void loader() {
    ServiceLoader<Solo> l = ServiceLoader.load(Solo.class);
  }
}
`,
    };
    const { edges, g } = graphOf(files);
    expect(edges.some((e) => e.from.startsWith('Direct.jdk'))).toBe(false);
    expect(edges.some((e) => e.from.startsWith('Direct.varCall'))).toBe(false);
    const unresolved = g.diagnostics.filter((d) => d.code === 'unresolved-call-sites');
    expect(unresolved.length).toBeGreaterThan(0);
    const detail = unresolved.flatMap((d) => d.sites ?? []).map((s) => `${s.symbol}:${s.detail ?? ''}`);
    expect(detail.some((d) => d.startsWith('call:') && d.includes('缺少源码'))).toBe(true);
    expect(detail.some((d) => d.startsWith('go:') && d.includes(UNRESOLVED_LABEL['var-type']))).toBe(true);
    expect(detail.some((d) => d.startsWith('load:') && d.includes('ServiceLoader'))).toBe(true);
    expect(unresolved.some((d) => d.severity === 'warning')).toBe(true);
  });
});

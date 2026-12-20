import type { Confidence, Diagnostic, DiagnosticSite } from '../types.js';
import { JavaIndex } from './index.js';
import type { ParsedJavaFile, ParsedMethod } from './model.js';
import { CallResolver, UNRESOLVED_LABEL, type UnresolvedReason } from './resolver.js';

export interface SiteEvidence {
  snapshot: 'base' | 'head';
  siteId: string;
  path: string;
  startLine: number;
  startCol: number;
  confidence: Confidence;
  strategy: string;
}

export interface SnapshotEdge {
  from: string; // localId
  to: string; // localId
  confidence: Confidence;
  sites: SiteEvidence[];
}

export interface SnapshotGraph {
  files: ParsedJavaFile[];
  index: JavaIndex;
  edges: SnapshotEdge[];
  diagnostics: Diagnostic[];
  methods: Map<string, ParsedMethod>;
}

const CONF_RANK: Record<Confidence, number> = { EXTRACTED: 3, INFERRED: 2, AMBIGUOUS: 1 };

export function maxConfidence(a: Confidence, b: Confidence): Confidence {
  return CONF_RANK[a] >= CONF_RANK[b] ? a : b;
}

/** 对单个快照构建方法调用图、证据与诊断。 */
export function buildSnapshotGraph(files: ParsedJavaFile[], snapshot: 'base' | 'head'): SnapshotGraph {
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const index = new JavaIndex(sortedFiles);
  const resolver = new CallResolver(index);
  const methods = new Map<string, ParsedMethod>();
  for (const im of index.methodsByLocalId.values()) {
    if (im.hasBody) methods.set(im.info.localId, im.info);
  }

  const edgeMap = new Map<string, { from: string; to: string; sites: Map<string, SiteEvidence> }>();
  const diagnostics: Diagnostic[] = [];

  const addSite = (from: string, to: string, site: SiteEvidence) => {
    const key = `${from}\u0000${to}`;
    let e = edgeMap.get(key);
    if (!e) {
      e = { from, to, sites: new Map() };
      edgeMap.set(key, e);
    }
    const siteKey = `${site.siteId}\u0000${site.confidence}\u0000${site.strategy}`;
    if (!e.sites.has(siteKey)) e.sites.set(siteKey, site);
  };

  for (const file of sortedFiles) {
    const unresolved: { site: DiagnosticSite; reason: UnresolvedReason }[] = [];

    for (const method of file.methods) {
      const currentType = index.getTypeInFile(file, method.ownerChain);
      if (!currentType) continue;
      for (const call of method.calls) {
        const res = resolver.resolve(call, file, currentType);
        if (res.outcome === 'edges') {
          for (const t of res.targets) {
            if (!methods.has(t.method.info.localId)) continue;
            addSite(method.localId, t.method.info.localId, {
              snapshot,
              siteId: call.siteId,
              path: file.path,
              startLine: call.startLine,
              startCol: call.startCol,
              confidence: t.confidence,
              strategy: t.strategy,
            });
          }
        } else if (res.outcome === 'unresolved') {
          const reason = res.reason ?? 'no-target';
          unresolved.push({
            site: {
              path: file.path,
              line: call.startLine,
              col: call.startCol,
              symbol: call.kind === 'constructor' ? `new ${call.constructedType ?? ''}`.trim() : call.name,
              detail: `${UNRESOLVED_LABEL[reason]}${res.detail ? `：${res.detail}` : ''}`,
            },
            reason,
          });
        }
      }
    }

    // 解析诊断（parse-error 等文件级）
    for (const d of file.diagnostics) {
      diagnostics.push({
        id: `${snapshot}:${d.code}:${file.path}`,
        code: d.code,
        severity: d.code === 'parse-error' ? 'error' : 'warning',
        message: d.message,
        path: file.path,
        line: d.line,
        sites: d.line
          ? [{ path: file.path, line: d.line, col: d.col }]
          : undefined,
      });
    }

    // 未解析调用点：按文件聚合
    if (unresolved.length > 0) {
      unresolved.sort((a, b) => a.site.line - b.site.line || (a.site.col ?? 0) - (b.site.col ?? 0) || String(a.site.symbol).localeCompare(String(b.site.symbol), 'en'));
      const reasonCounts = new Map<string, number>();
      for (const u of unresolved) reasonCounts.set(u.reason, (reasonCounts.get(u.reason) ?? 0) + 1);
      const summary = [...reasonCounts.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([r, c]) => `${UNRESOLVED_LABEL[r as UnresolvedReason]} ${c}`)
        .join(' / ');
      const sites = unresolved.slice(0, 40).map((u) => u.site);
      diagnostics.push({
        id: `${snapshot}:unresolved-call-sites:${file.path}`,
        code: 'unresolved-call-sites',
        severity: 'warning',
        message: `${unresolved.length} 处调用无法在仓库内解析（${summary}）`,
        path: file.path,
        count: unresolved.length,
        sites,
      });
    }

    // 字段初始化器 / 初始化块中的调用
    if (file.outsideCalls.length > 0) {
      const outside = file.outsideCalls
        .slice()
        .sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol || (a.siteId < b.siteId ? -1 : 1));
      diagnostics.push({
        id: `${snapshot}:call-site-outside-method:${file.path}`,
        code: 'call-site-outside-method',
        severity: 'warning',
        message: `${outside.length} 处调用位于字段初始化器或初始化块中（无宿主方法节点，不建边）`,
        path: file.path,
        count: outside.length,
        sites: outside.slice(0, 40).map((c) => ({
          path: file.path,
          line: c.startLine,
          col: c.startCol,
          symbol: c.kind === 'constructor' ? `new ${c.constructedType ?? ''}`.trim() : c.name,
        })),
      });
    }
  }

  const edges: SnapshotEdge[] = [...edgeMap.values()]
    .map((e) => {
      const sites = [...e.sites.values()].sort(
        (a, b) =>
          (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
          a.startLine - b.startLine ||
          a.startCol - b.startCol ||
          (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0) ||
          (a.confidence < b.confidence ? -1 : 1),
      );
      let conf: Confidence = 'AMBIGUOUS';
      for (const s of sites) conf = maxConfidence(conf, s.confidence);
      if (sites.every((s) => s.confidence === 'AMBIGUOUS')) conf = 'AMBIGUOUS';
      return { from: e.from, to: e.to, confidence: conf, sites };
    })
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));

  diagnostics.sort(
    (a, b) =>
      (a.path ?? '').localeCompare(b.path ?? '', 'en') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );

  return { files: sortedFiles, index, edges, diagnostics, methods };
}

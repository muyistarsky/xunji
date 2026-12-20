/** 前端展示辅助：状态映射、边标题、文本宽度等确定性工具。 */
import type { ChangeObject, Confidence, EdgeState, RuleGroup } from '../core/types.js';

export type ChangeStatus = 'modified' | 'added' | 'deleted';

export const STATUS_META: Record<ChangeStatus, { label: string; glyph: string; cls: 'mod' | 'add' | 'del' }> = {
  modified: { label: '修改', glyph: '~', cls: 'mod' },
  added: { label: '新增', glyph: '+', cls: 'add' },
  deleted: { label: '删除', glyph: '−', cls: 'del' },
};

export function statusMeta(status: ChangeStatus): { label: string; glyph: string; cls: 'mod' | 'add' | 'del' } {
  return STATUS_META[status] ?? STATUS_META.modified;
}

export function shortSha(sha: string): string {
  return String(sha ?? '').slice(0, 7);
}

export function fileBadge(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path ?? '');
  return m ? m[1].toUpperCase() : 'FILE';
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function uniq<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}

export function confLabel(c: Confidence): string {
  if (c === 'EXTRACTED') return 'EXTRACTED：语法可解析的唯一目标';
  if (c === 'INFERRED') return 'INFERRED：按注册表 / 类型线索推断，存在 1 个候选';
  return 'AMBIGUOUS：多个候选目标';
}

export function edgeStateLabel(s: EdgeState): string {
  return s === 'added' ? '新增调用' : s === 'removed' ? '已删除调用' : '原有调用';
}

export function edgeTitle(e: { state: EdgeState; confidence: Confidence; strategies?: string[] }): string {
  const base = `${edgeStateLabel(e.state)} · ${confLabel(e.confidence)}`;
  const st = (e.strategies ?? []).filter((s) => s && s !== 'syntax');
  return st.length ? `${base}（${st.join('、')}）` : base;
}

/** 估算单行文本像素宽度（中文按 10.4px、其余按 6px / 9.5px 字号缩放）。 */
export function textWidth(text: string, fontSize = 10): number {
  let w = 0;
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0) ?? 0;
    w += code > 0x2e7f ? fontSize * 1.04 : ch === ' ' ? fontSize * 0.32 : fontSize * 0.6;
  }
  return w;
}

export function cloneConfig<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export function groupRule(rule: RuleGroup | undefined): RuleGroup {
  return { enabled: rule?.enabled !== false, patterns: [...(rule?.patterns ?? [])] };
}

export function isModifiedChange(c: ChangeObject): boolean {
  return c.status === 'modified' || c.status === 'added' || c.status === 'deleted';
}

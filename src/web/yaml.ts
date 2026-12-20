import type { EffectiveConfig } from '../core/types.js';

/** 草稿 → .review-graph.yml 文本（界面不展示 YAML，仅用于「复制 YAML」）。 */
export function yamlFromConfig(c: EffectiveConfig): string {
  const q = (p: string) => '"' + String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const block = (name: string, obj: { enabled: boolean; patterns: string[] }) => {
    const items = obj.patterns.length ? obj.patterns.map((p) => `      - ${q(p)}`).join('\n') : '      []';
    return `  ${name}:\n    enabled: ${obj.enabled ? 'true' : 'false'}\n    patterns:\n${items}`;
  };
  return `version: 1\nexclude:\n${block('asUpstream', c.exclude.asUpstream)}\n${block('asChanged', c.exclude.asChanged)}\nview:\n  upstreamDepth: ${c.view.upstreamDepth}\n`;
}

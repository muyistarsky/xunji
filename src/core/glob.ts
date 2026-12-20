import picomatch from 'picomatch';

/** 仓库相对 POSIX 路径归一：反斜杠转 /，去掉前导 ./ 。 */
export function normalizeRepoPath(p: string): string {
  let s = p.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

/** 配置模式归一：反斜杠转 /，去掉前导 ./，以 / 结尾的目录模式等价改写为 dir/**。 */
export function normalizePattern(pattern: string): string {
  let s = pattern.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  if (s.endsWith('/')) s = `${s}**`;
  return s;
}

export interface PatternValidation {
  ok: boolean;
  error?: string;
}

/** 配置抽屉与 YAML 校验共用的模式检查（空、否定、未闭合括号、结尾反斜杠）。 */
export function validatePattern(pattern: string): PatternValidation {
  const raw = pattern;
  if (raw.trim() === '') return { ok: false, error: '模式不能为空' };
  if (/^\s+|\s+$/.test(raw)) return { ok: false, error: '模式首尾不能有空白' };
  if (raw.trim().startsWith('!')) return { ok: false, error: '不支持前导 ! 否定，请写更具体的正向模式' };
  if (/(^|[^\\])\\$/.test(raw.trim())) return { ok: false, error: '模式不能以反斜杠结尾' };
  // 括号平衡（忽略反斜杠转义）
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') bracket++;
    else if (ch === ']') {
      bracket--;
      if (bracket < 0) return { ok: false, error: '方括号 ] 没有匹配的 [' };
    } else if (ch === '{') brace++;
    else if (ch === '}') {
      brace--;
      if (brace < 0) return { ok: false, error: '花括号 } 没有匹配的 {' };
    }
  }
  if (bracket > 0) return { ok: false, error: '方括号 [ 未闭合' };
  if (brace > 0) return { ok: false, error: '花括号 { 未闭合' };
  return { ok: true };
}

export function compilePattern(pattern: string): (path: string) => boolean {
  const norm = normalizePattern(pattern);
  const matcher = picomatch(norm, { dot: true, nocase: false, nonegate: true });
  return (path: string) => matcher(normalizeRepoPath(path));
}

export function matchAnyPath(patterns: string[], repoPaths: (string | undefined)[]): { matched: boolean; pattern?: string; path?: string } {
  for (const raw of patterns) {
    const norm = normalizePattern(raw);
    const matcher = picomatch(norm, { dot: true, nocase: false, nonegate: true });
    for (const p of repoPaths) {
      if (!p) continue;
      const np = normalizeRepoPath(p);
      if (matcher(np)) return { matched: true, pattern: norm, path: np };
    }
  }
  return { matched: false };
}

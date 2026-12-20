/** 与核心 glob 规则一致的轻量客户端实现：仅用于 UI 展示命中模式与行内校验提示。 */
export function globToRegExp(glob: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:[^/]+/)*';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if (ch === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
        i += 1;
      } else {
        let cls = glob.slice(i + 1, end);
        if (cls[0] === '!') cls = '^' + cls.slice(1);
        out += '[' + cls.replace(/\\/g, '\\\\') + ']';
        i = end + 1;
      }
    } else if (ch === '{') {
      const end = glob.indexOf('}', i + 1);
      if (end === -1) {
        out += '\\{';
        i += 1;
      } else {
        const alts = glob
          .slice(i + 1, end)
          .split(',')
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        out += '(?:' + alts.join('|') + ')';
        i = end + 1;
      }
    } else if (ch === '\\' && i + 1 < glob.length) {
      out += '\\' + glob[i + 1];
      i += 2;
    } else {
      out += ch.replace(/[.+^$()|\\[\]{}]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(out + '$');
}

export function validateGlob(raw: string): string {
  const p = String(raw ?? '').trim();
  if (!p) return '模式不能为空';
  if (p !== String(raw ?? '')) return '模式首尾不能有空白';
  if (p.startsWith('!')) return '不支持否定模式（前导 !）；请用两条规则分别描述';
  if (p.endsWith('\\')) return '不能以反斜杠结尾';
  let sq = 0;
  let cu = 0;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') sq += 1;
    else if (ch === ']' && sq > 0) sq -= 1;
    else if (ch === '{') cu += 1;
    else if (ch === '}' && cu > 0) cu -= 1;
  }
  if (sq > 0) return '方括号未配对：[ 缺少 ]';
  if (cu > 0) return '花括号未配对：{ 缺少 }';
  try {
    globToRegExp(p);
  } catch {
    return '模式无法解析，请检查特殊字符';
  }
  return '';
}

export function normalizePattern(pattern: string): string {
  let p = String(pattern ?? '').trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  if (p.endsWith('/')) p += '**';
  return p;
}

export function matchedPatterns(patterns: string[], path: string): string[] {
  return (patterns || []).filter((p) => {
    try {
      return globToRegExp(normalizePattern(p)).test(path);
    } catch {
      return false;
    }
  });
}

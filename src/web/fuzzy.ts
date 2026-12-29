/** 分支名模糊匹配：连续子串优先，其次按顺序匹配字符（子序列），分数越高越匹配。 */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) {
    // 前缀命中加分，位置越靠前越高
    const prefixBonus = direct === 0 ? 200 : 0;
    // 按路径分段命中（如 feat/coupon 命中 feat/coupon-stack）略加分
    const boundaryBonus = direct === 0 || /[/._-]/.test(t[direct - 1] ?? '') ? 40 : 0;
    return 1000 + prefixBonus + boundaryBonus - direct * 2 - (t.length - q.length) * 0.1;
  }
  let qi = 0;
  let score = 0;
  let last = -1;
  let streak = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] !== q[qi]) continue;
    const wordStart = i === 0 || /[/._\-\s]/.test(t[i - 1] ?? '');
    score += 10;
    if (i === last + 1) {
      streak++;
      score += 8 + streak * 2;
    } else {
      streak = 0;
      if (last >= 0) score -= 1;
    }
    if (wordStart) score += 12;
    last = i;
    qi++;
  }
  if (qi < q.length) return 0;
  return score - (t.length - q.length) * 0.1;
}

export interface FuzzyOption {
  name: string;
}

/** 按模糊匹配过滤并排序选项；query 为空时保持原顺序。 */
export function fuzzyFilter<T extends FuzzyOption>(options: T[], query: string): T[] {
  if (!query.trim()) return options.slice();
  return options
    .map((opt, index) => ({ opt, index, score: fuzzyScore(query, opt.name) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.opt);
}

import type { ReactNode } from 'react';

/** 轻量单行 Java 语法着色（与原型一致，仅用于只读源码与 diff 代码文本）。 */
const TOKEN_RE =
  /("""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\/\/.*$)|(\b(?:public|private|protected|static|final|class|interface|enum|record|extends|implements|return|if|else|for|new|throw|throws|void|boolean|int|long|double|float|char|byte|short|true|false|null|this|super|import|package|var|default|try|catch|finally|instanceof|switch|case|break|continue|do|while|abstract|synchronized|volatile|transient|native|yield|sealed|permits)\b)|(\b(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)[fFdDlL]?\b)|(\b[A-Z][A-Za-z0-9_]*\b)/g;

export function hl(code: string, keyPrefix = ''): ReactNode {
  const raw = String(code ?? '');
  if (!raw) return ' ';
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(raw))) {
    if (m.index > last) out.push(raw.slice(last, m.index));
    let cls = '';
    if (m[1]) cls = 'tok-str';
    else if (m[2]) cls = 'tok-com';
    else if (m[3]) cls = 'tok-kw';
    else if (m[4]) cls = 'tok-num';
    else if (m[5]) cls = 'tok-typ';
    out.push(
      <span key={`${keyPrefix}t${i++}`} className={cls}>
        {m[0]}
      </span>,
    );
    last = TOKEN_RE.lastIndex;
  }
  if (last < raw.length) out.push(raw.slice(last));
  return out.length ? out : ' ';
}

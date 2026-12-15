/* 搜索命中高亮：只切文本节点，不拼 HTML。
 * 用户词直接进 RegExp 会出灾难性回溯 / 语法错误；dangerouslySetInnerHTML
 * 更是现成的 XSS 面（RSS 标题本来就不可信）。这里只做 indexOf，安全且够快。
 * 与服务端搜索同口径：空格分隔多词（逐词高亮），双引号短语按整段高亮。 */

import type { ReactNode } from 'react';

export interface HighlightTextProps {
  text: string | null | undefined;
  query: string | null | undefined;
}

const MAX_TERMS = 8;

function splitTerms(query: string): string[] {
  const s = query.trim();
  if (!s) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null = re.exec(s);
  while (m && out.length < MAX_TERMS) {
    const raw = (m[1] ?? m[2] ?? '').replace(/^"+|"+$/g, '').trim();
    if (raw) {
      const key = raw.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(raw);
      }
    }
    m = re.exec(s);
  }
  return out;
}

export function HighlightText({ text, query }: HighlightTextProps): ReactNode {
  const hay = text == null ? '' : String(text);
  const needles = splitTerms(String(query ?? ''));
  if (!needles.length || !hay) return hay;
  const lowerHay = hay.toLowerCase();
  const lowers = needles.map((n) => n.toLowerCase());
  const out: ReactNode[] = [];
  let from = 0;
  let key = 0;
  for (;;) {
    let bestAt = -1;
    let bestLen = 0;
    for (let i = 0; i < lowers.length; i++) {
      const at = lowerHay.indexOf(lowers[i]!, from);
      if (at >= 0 && (bestAt < 0 || at < bestAt)) {
        bestAt = at;
        bestLen = lowers[i]!.length;
      }
    }
    if (bestAt < 0) break;
    if (bestAt > from) out.push(hay.slice(from, bestAt));
    out.push(
      <mark className="hl" key={key++}>
        {hay.slice(bestAt, bestAt + bestLen)}
      </mark>,
    );
    from = bestAt + bestLen;
  }
  if (from < hay.length) out.push(hay.slice(from));
  return out;
}

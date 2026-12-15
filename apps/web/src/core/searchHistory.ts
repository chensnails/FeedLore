/* 搜索历史（本机 localStorage，最多 10 条，最近在前）。
 * 只存搜索词，不上传服务端；清空入口在搜索框历史面板里。
 * 隐私模式 / 配额满时静默降级 —— 搜索历史只是便利功能，存不进不该影响搜索本身。 */

const KEY = 'feedlore.search.history.v1';
const MAX = 10;

function safeRead(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, MAX);
  } catch {
    return [];
  }
}

export function readSearchHistory(): string[] {
  return safeRead();
}

export function pushSearchHistory(q: string): string[] {
  const word = String(q || '').trim();
  if (!word) return safeRead();
  const next = [word, ...safeRead().filter((x) => x !== word)].slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 隐私模式或配额满：忽略 */
  }
  return next;
}

export function clearSearchHistory(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* 同上 */
  }
}

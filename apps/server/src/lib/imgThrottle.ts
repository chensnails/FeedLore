/* 图片代理的并发闸与刷新退避（纯逻辑、零依赖，便于单测）。
 *
 * 为什么需要：
 *  - 一屏 30 张图同时未命中 / 过期时，回源与 sharp 编码会一起冲上去；这里把
 *    回源与编码限制在固定并发内，其余排队（不丢请求，只晚一点拿槽）。
 *  - 过期刷新失败后如果每个请求都重试，上游挂掉会被反复打；退避从 5 分钟起、
 *    每次失败翻倍、封顶 1 小时，成功即清零。
 */

export interface Semaphore {
  run<T>(fn: () => Promise<T>): Promise<T>;
  active: () => number;
  waiting: () => number;
}

export function createSemaphore(limit: number): Semaphore {
  const max = Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.floor(limit)) : 1;
  let active = 0;
  const queue: Array<() => void> = [];

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= max) {
        await new Promise<void>((resolve) => queue.push(resolve));
      } else {
        active += 1;
      }
      try {
        return await fn();
      } finally {
        // 有排队者就直接把槽位让给它（active 不变）；否则归还槽位
        const next = queue.shift();
        if (next) next();
        else active -= 1;
      }
    },
    active: () => active,
    waiting: () => queue.length,
  };
}

export interface RefreshBackoff {
  /** 当前是否允许对该键发起一次刷新。 */
  can: (key: string, now?: number) => boolean;
  /** 记一次失败：冷却时间按失败次数指数增长并封顶。 */
  fail: (key: string, now?: number) => void;
  /** 刷新成功：清掉该键的失败记录。 */
  ok: (key: string) => void;
  clear: () => void;
  size: () => number;
}

export const REFRESH_BACKOFF_BASE_MS = 5 * 60_000;
export const REFRESH_BACKOFF_MAX_MS = 60 * 60_000;
export const REFRESH_BACKOFF_MAX_KEYS = 2000;

export function createRefreshBackoff(
  opts: { baseMs?: number; maxMs?: number; maxKeys?: number } = {},
): RefreshBackoff {
  const baseMs = opts.baseMs ?? REFRESH_BACKOFF_BASE_MS;
  const maxMs = opts.maxMs ?? REFRESH_BACKOFF_MAX_MS;
  const maxKeys = opts.maxKeys ?? REFRESH_BACKOFF_MAX_KEYS;
  const map = new Map<string, { fails: number; until: number }>();

  return {
    can(key, now = Date.now()) {
      const hit = map.get(key);
      return !hit || now >= hit.until;
    },
    fail(key, now = Date.now()) {
      const fails = Math.min((map.get(key)?.fails ?? 0) + 1, 12);
      const wait = Math.min(baseMs * 2 ** (fails - 1), maxMs);
      map.delete(key);
      map.set(key, { fails, until: now + wait });
      while (map.size > maxKeys) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
      }
    },
    ok(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    size: () => map.size,
  };
}

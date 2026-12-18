/**
 * Telegram 封面图地址刷新（按需自愈）。
 *
 * Telegram 的 telesco.pe 图片链接带时效：入库一两天后旧地址就开始 404，而条目只存了
 * 抓取当时的地址。没在被看到之前进过图片缓存的卡片，封面就永久「丢了」—— 卡片墙
 * 上只剩纯文字卡。好在条目 guid 是 `t.me/<频道>/<消息号>` 永久链接，抓一次单帖预览页
 * 就能拿到同一张图的新地址（见 telegramPost.ts）。
 *
 * 所以图片代理回源拿到 404/410 时调用这里：按旧地址反查条目 → 抓预览页换新地址 →
 * 回写 entries.image → 调用方用新地址再回源一次并照常入缓存。旧地址这一侧的缓存键
 * 仍保留，已经加载过旧页面的客户端也能立刻看到图。
 *
 * 只有 Telegram CDN 地址会走这条路，其它 404 原样透传。同一旧地址的并发请求合并成
 * 一次解析，并限制同时抓预览页的数量，避免一屏过期封面同时把 t.me 打满。
 */

import { type Db, entries } from '@feedlore/db';
import { eq } from 'drizzle-orm';
import { log } from './logger';
import { fetchTelegramPost, parseTelegramPostUrl } from './telegramPost';

/** Telegram 图片 CDN 的域名白名单（telesco.pe 分片与新版 telegram-cdn.org）。 */
const TG_CDN_HOST = /(?:^|\.)(?:telesco\.pe|telegram-cdn\.org)$/i;

export function isTelegramCdnUrl(raw: string): boolean {
  try {
    return TG_CDN_HOST.test(new URL(String(raw)).hostname);
  } catch {
    return false;
  }
}

/** 预览页抓取的并发上限：实测单次约 0.65s，4 个并发既能压住延迟也不会让 t.me 限流。 */
const MAX_CONCURRENT = 4;
const RESOLVE_TTL_MS = 30 * 60 * 1000;
const RESOLVE_MAX = 1000;

/** 旧地址 → 新地址的短期记忆：换地址后 entries.image 已指向新地址，旧地址再也查不到条目。 */
const resolved = new Map<string, { url: string; at: number }>();
/** 同一旧地址的并发解析去重。 */
const inFlight = new Map<string, Promise<string | null>>();

let active = 0;
const waiters: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function release(): void {
  const next = waiters.shift();
  if (next) next();
  else active -= 1;
}

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

function remember(from: string, to: string): void {
  resolved.delete(from);
  resolved.set(from, { url: to, at: Date.now() });
  while (resolved.size > RESOLVE_MAX) {
    const oldest = resolved.keys().next();
    if (oldest.done) break;
    resolved.delete(oldest.value);
  }
}

/** 测试用：清空记忆与在途表。 */
export function resetTelegramImageRefresh(): void {
  resolved.clear();
  inFlight.clear();
}

export interface RefreshOptions {
  /** 测试注入；默认抓真实的 t.me 单帖预览页。 */
  fetchPost?: typeof fetchTelegramPost;
  now?: number;
}

/**
 * 旧地址过期时换一个新的 Telegram 图片地址并回写条目；换不到返回 null。
 * 非 Telegram CDN 地址、条目找不到、帖子已删或预览页里没有图，都返回 null，由调用方
 * 按原错误透传。
 */
export async function refreshExpiredTelegramImage(
  db: Db,
  url: string,
  opts: RefreshOptions = {},
): Promise<string | null> {
  if (!isTelegramCdnUrl(url)) return null;

  const now = opts.now ?? Date.now();
  const memo = resolved.get(url);
  if (memo) {
    if (now - memo.at < RESOLVE_TTL_MS && memo.url !== url) return memo.url;
    if (now - memo.at >= RESOLVE_TTL_MS) resolved.delete(url);
  }

  const running = inFlight.get(url);
  if (running) return running;
  const job = doResolve(db, url, opts.fetchPost ?? fetchTelegramPost).finally(() =>
    inFlight.delete(url),
  );
  inFlight.set(url, job);
  return job;
}

async function doResolve(
  db: Db,
  url: string,
  fetchPost: typeof fetchTelegramPost,
): Promise<string | null> {
  let row:
    | {
        id: number;
        guid: string;
        link: string | null;
        image: string | null;
        images: string[] | null;
      }
    | undefined;
  try {
    const rows = await db
      .select({
        id: entries.id,
        guid: entries.guid,
        link: entries.link,
        image: entries.image,
        images: entries.images,
      })
      .from(entries)
      .where(eq(entries.image, url))
      .limit(1);
    row = rows[0];
  } catch (e) {
    log.warn('[img] telegram refresh lookup failed:', (e as Error)?.message ?? e);
    return null;
  }
  if (!row) return null;
  // 并发变体请求可能已经把条目改成新地址：直接复用（调用方会再校验能不能下载成功）。
  if (row.image && row.image !== url) {
    remember(url, row.image);
    return row.image;
  }

  const ref = parseTelegramPostUrl(row.guid) ?? parseTelegramPostUrl(row.link);
  if (!ref) return null;

  let post: Awaited<ReturnType<typeof fetchTelegramPost>> = null;
  try {
    post = await withSlot(() => fetchPost(ref, { timeoutMs: 8000 }));
  } catch {
    post = null;
  }
  const fresh = post?.images?.find((u) => u && u !== url && isTelegramCdnUrl(u));
  if (!fresh) return null;

  try {
    const nextImages = Array.isArray(row.images)
      ? row.images.map((u) => (u === url ? fresh : u))
      : row.images;
    await db
      .update(entries)
      .set({
        image: fresh,
        ...(Array.isArray(row.images) ? { images: nextImages } : {}),
      })
      .where(eq(entries.id, row.id));
  } catch (e) {
    // 回写失败也还能用新地址取图（只是下次还得再解析一遍），不要因此让这张图失败
    log.warn('[img] telegram refresh write-back failed:', (e as Error)?.message ?? e);
  }

  remember(url, fresh);
  return fresh;
}

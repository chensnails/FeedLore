/**
 * 单篇手动重新抓取。
 *
 * 与整轮刷新严格分工：这里只重拉**当前这一条**，复用 normalizeItem + 全文增强的
 * 同一条解析链，但绝不 upsert 整个频道、不写频道状态、不触发规则 / 关注 / 清理。
 * 写回时只覆盖内容字段；标题、发布时间、已读 / 收藏 / 关注标记原样保留，
 * 这样列表顺序和用户的读取痕迹不会因为一次「修图」被悄悄改掉。
 */

import {
  type ApiErrorCode,
  type EntryDetail,
  type EntryRefreshResponse,
  entryRefreshResponse,
} from '@feedlore/contract';
import { type Db, entries as entriesTable, feeds } from '@feedlore/db';
import { and, eq, inArray } from 'drizzle-orm';
import { ApiException, apiErrorKey, isApiErrorCode } from './apiError';
import { toEntryDetail } from './dto';
import { CARD_COLUMNS } from './entriesQuery';
import { type LoadedFeed, loadFeed } from './fetchNetwork';
import { enhanceWithFullText } from './fulltext';
import { type NormalizedItem, normalizeItem } from './rss';
import { getSource } from './settings';
import { fetchTelegramPost, parseTelegramPostUrl } from './telegramPost';
import { assertResponse } from './validate';

/** 同一 (用户, 条目) 的并发刷新合并成一次，防多标签页 / 双击把源站打穿。 */
const inFlight = new Map<string, Promise<EntryRefreshResponse>>();

export interface CurrentEntryRow {
  id: number;
  feedId: number;
  guid: string;
  feedUrl: string;
  feedSiteUrl: string | null;
  fullText: boolean;
  link: string | null;
  pwd: string | null;
  description: string | null;
  content: string | null;
  size: string | null;
  tags: string[];
  image: string | null;
  images: string[] | null;
  bodyJson: string | null;
  bodyVersion: number;
  links: string[] | null;
  sourceUrl: string | null;
}

function asApiException(err: unknown): ApiException {
  if (err instanceof ApiException) return err;
  const candidate = err as { code?: unknown; detail?: unknown; message?: unknown };
  if (isApiErrorCode(candidate?.code)) {
    return new ApiException(candidate.code as ApiErrorCode, {
      detail: candidate.detail === undefined ? undefined : String(candidate.detail),
    });
  }
  return new ApiException('E_FETCH_FAILED', {
    detail: String((candidate?.message ?? err) as unknown).slice(0, 300),
  });
}

function sameList(a: string[] | null | undefined, b: string[] | null | undefined): boolean {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

/** 只挑内容字段；空值不覆盖已有内容，避免一次失败抓取把正文 / 配图清空。 */
export function mergeEntryRefreshContent(
  row: CurrentEntryRow,
  fresh: Awaited<ReturnType<typeof enhanceWithFullText>>[number],
) {
  const merged = {
    link: fresh.link || row.link,
    pwd: fresh.pwd || row.pwd,
    description: fresh.description || row.description,
    content: String(fresh.content || '').trim() ? fresh.content : row.content,
    size: fresh.size || row.size,
    tags: fresh.tags.length ? fresh.tags : row.tags,
    image: fresh.image || row.image,
    images: fresh.images.length ? fresh.images : (row.images ?? []),
    links: fresh.links.length ? fresh.links : (row.links ?? []),
    sourceUrl: fresh.sourceUrl || row.sourceUrl,
    bodyJson: fresh.bodyJson || row.bodyJson,
    bodyVersion: fresh.bodyJson ? fresh.bodyVersion : row.bodyVersion,
  };
  const changed =
    merged.link !== row.link ||
    merged.pwd !== row.pwd ||
    merged.description !== row.description ||
    merged.content !== row.content ||
    merged.size !== row.size ||
    !sameList(merged.tags, row.tags) ||
    merged.image !== row.image ||
    !sameList(merged.images, row.images) ||
    !sameList(merged.links, row.links) ||
    merged.sourceUrl !== row.sourceUrl ||
    merged.bodyJson !== row.bodyJson ||
    merged.bodyVersion !== row.bodyVersion;
  return { merged, changed };
}

async function doRefresh(db: Db, uid: string, id: number): Promise<EntryRefreshResponse> {
  const rows = await db
    .select({
      id: entriesTable.id,
      feedId: entriesTable.feedId,
      guid: entriesTable.guid,
      feedUrl: feeds.url,
      feedSiteUrl: feeds.siteUrl,
      fullText: feeds.fullText,
      link: entriesTable.link,
      pwd: entriesTable.pwd,
      description: entriesTable.description,
      content: entriesTable.content,
      size: entriesTable.size,
      tags: entriesTable.tags,
      image: entriesTable.image,
      images: entriesTable.images,
      bodyJson: entriesTable.bodyJson,
      bodyVersion: entriesTable.bodyVersion,
      links: entriesTable.links,
      sourceUrl: entriesTable.sourceUrl,
    })
    .from(entriesTable)
    .innerJoin(feeds, eq(feeds.id, entriesTable.feedId))
    // owner 与 id 同时进 WHERE：猜中 id 也读不到别人订阅的内容。
    .where(and(eq(entriesTable.id, id), eq(feeds.ownerId, uid)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new ApiException('E_ENTRY_NOT_FOUND');

  const cfg = await getSource(db);
  let loaded: LoadedFeed;
  try {
    // 不带 etag / last-modified：手动刷新就是要绕过 304，真拿一次源站内容。
    loaded = await loadFeed(row.feedUrl, { timeoutMs: cfg.timeoutSeconds * 1000 });
  } catch (e) {
    throw asApiException(e);
  }
  if (loaded.notModified) throw new ApiException('E_FETCH_FAILED', { detail: 'unexpected 304' });

  // guid 是入库时的主键口径；guid 变更的源再按链接兜底匹配一次。
  const item =
    loaded.items.find((it) => it.guid === row.guid) ??
    loaded.items.find((it) => Boolean(row.link) && it.link === row.link);

  /* 频道型订阅（Telegram）只给最近约 20 条，老帖会滚出窗口 —— 这时按 guid 一定
   * 找不到，但帖子本身没消失，guid 就是可以直连的永久链接。这里绕过窗口回源单帖，
   * 拿不到就落回原来的「不在订阅源中」。 */
  let fresh = item;
  if (!fresh) {
    fresh = (await loadOutOfWindowPost(row, cfg.timeoutSeconds)) ?? undefined;
    if (!fresh) throw new ApiException('E_ENTRY_NOT_IN_FEED');
  }

  if (row.fullText) {
    try {
      const enhanced = await enhanceWithFullText(db, [fresh], {
        siteUrl: loaded.siteUrl,
        timeoutMs: Math.min(cfg.timeoutSeconds * 1000, 20_000),
        maxFetches: 1,
        force: true, // 手动刷新不吃 7 天全文缓存
      });
      fresh = enhanced[0] ?? fresh;
    } catch (e) {
      // 全文增强是可选增益，失败就退回订阅自带正文（与整轮刷新同口径）。
      void e;
    }
  }

  const { merged, changed } = mergeEntryRefreshContent(row, fresh);
  const refreshedAt = new Date();
  if (changed) {
    await db
      .update(entriesTable)
      .set({ ...merged, fetchedAt: refreshedAt })
      .where(
        and(
          eq(entriesTable.id, id),
          inArray(
            entriesTable.feedId,
            db.select({ id: feeds.id }).from(feeds).where(eq(feeds.ownerId, uid)),
          ),
        ),
      );
  }

  // 重读详情：图片代理化 / aiTags 等 DTO 口径必须与 GET /api/entries/:id 逐字一致。
  const detailRows = await db
    .select({ ...CARD_COLUMNS, content: entriesTable.content })
    .from(entriesTable)
    .innerJoin(feeds, eq(feeds.id, entriesTable.feedId))
    .where(and(eq(entriesTable.id, id), eq(feeds.ownerId, uid)))
    .limit(1);
  const detailRow = detailRows[0];
  if (!detailRow) throw new ApiException('E_ENTRY_NOT_FOUND');
  const entry: EntryDetail = toEntryDetail(detailRow);

  return assertResponse(
    entryRefreshResponse,
    {
      ok: true as const,
      id: String(id),
      changed,
      images: entry.images.length,
      refreshedAt: refreshedAt.toISOString(),
      entry,
    },
    'POST /api/entries/:id/refresh',
  );
}

/**
 * 订阅窗口里已经没有这条时，按永久链接直接回源单帖（目前只有 Telegram 频道适用）。
 *
 * 返回 null 表示「这条确实取不回来了」：不是频道帖子、帖子已删、网络失败 ——
 * 三种情况在用户看来都是「刷不出来」，统一落回 `E_ENTRY_NOT_IN_FEED`。
 */
async function loadOutOfWindowPost(
  row: CurrentEntryRow,
  timeoutSeconds: number,
): Promise<NormalizedItem | null> {
  // guid 是入库时的永久链接口径；个别源把消息号放在 link 里，两处都认一次。
  const ref = parseTelegramPostUrl(row.guid) ?? parseTelegramPostUrl(row.link);
  if (!ref) return null;

  const post = await fetchTelegramPost(ref, {
    timeoutMs: Math.min(Math.max(timeoutSeconds, 5) * 1000, 20_000),
  });
  if (!post) return null;

  /* 走与入库时同一条解析链（normalizeItem），标题 / 网盘口令 / 大小 / 标签 /
   * 链接集合 / 正文块全部按原口径重新推导，不在这里另写一套提取逻辑。
   * title 传空串：mergeEntryRefreshContent 本来就不碰标题列，标题留在库里那一条，
   * 不会因为帖子改过标题或解析不到「名称：」而被改写。 */
  return normalizeItem(
    {
      guid: row.guid,
      title: '',
      url: post.postUrl,
      content: post.html,
      enclosure: null,
      mediaImages: post.images,
      dateStr: post.publishedAt?.toISOString() ?? '',
    },
    '',
    { siteUrl: row.feedSiteUrl },
  );
}

/** 手动刷新单篇。并发去重只作用于这一条，不占用整轮抓取的运行槽位。 */
export function refreshSingleEntry(db: Db, uid: string, id: number): Promise<EntryRefreshResponse> {
  const key = `${uid}:${id}`;
  const running = inFlight.get(key);
  if (running) return running;
  const p = doRefresh(db, uid, id).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, p);
  return p;
}

/** 路由层统一包装：保留已知错误码（含 FeedError），其余归到 E_FETCH_FAILED。 */
export { apiErrorKey, asApiException };

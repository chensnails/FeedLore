/**
 * Telegram 频道帖子的单帖回源。
 *
 * 频道型订阅（RSSHub 的 `/telegram/channel/<频道>`）只暴露**最近约 20 条**消息，
 * 更早的帖子会滚出订阅窗口。手动重抓时按 guid 在窗口里找不到，只能报
 * 「这篇文章已不在订阅源中」—— 可帖子本身并没有消失，只是不再出现在 RSS 里。
 *
 * 好在 Telegram 条目的 guid 就是 `t.me/<频道>/<消息号>` 永久链接，帖子页本身
 * 一直可访问。这里直接抓单帖预览页（`?embed=1`，只含这一条消息，没有频道时间线
 * 的干扰）把正文与配图取回来，让滚出窗口的老帖也能重新抓取。
 *
 * 与全文增强的区别：全文增强是「去原文页抓更长的正文」，这里是「订阅窗口里已经
 * 没有这一条了，绕过窗口直接按永久链接取回同一条」。所以它只在按 guid 匹配失败
 * 时作为兜底触发，正常刷新路径一行不改。
 */

import { parseHTML } from 'linkedom';
import { safeFetch } from './net';

/** 与 fulltext 的原文抓取同一 UA：Telegram 对陌生 UA 也会给完整预览页，
 *  但保持一致可以少一处口径差异。 */
const UA = 'Mozilla/5.0 (compatible; FeedLore/2.8; +RSS reader)';
const FETCH_TIMEOUT_MS = 15_000;
/** 预览页比普通文章页小得多，按 2MB 兜底即可（实测单帖约 16KB）。 */
const MAX_HTML_BYTES = 2 * 1024 * 1024;

export interface TelegramPostRef {
  channel: string;
  id: string;
}

/**
 * 从 guid（或链接）里认出「频道帖子」永久链接。
 *
 * 只接受 `t.me/<频道>/<纯数字消息号>` 这一种形态：
 * - `/s/<频道>` 是网页预览页，不是某条消息；
 * - `/joinchat/...`、`/+<邀请码>` 是群邀请，没有消息号；
 * - `/c/<数字>` 是私有频道的内部编号，拼不出可访问的帖子地址。
 * 认不出来就返回 null，交给上层报原来的错。
 */
export function parseTelegramPostUrl(raw: string | null | undefined): TelegramPostRef | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!/^(?:www\.)?(?:t\.me|telegram\.me)$/i.test(u.hostname)) return null;
  const m = /^\/([A-Za-z0-9_]{3,64})\/(\d{1,12})\/?$/.exec(u.pathname);
  if (!m?.[1] || !m[2]) return null;
  return { channel: m[1], id: m[2] };
}

export interface TelegramPost {
  /** 帖子正文 HTML；配图已按出现顺序补成 <img>，可直接喂给 parseArticleHtml */
  html: string;
  /** 正文配图的绝对地址（与 html 里的 <img> 一致，供 mediaImages 兜底） */
  images: string[];
  publishedAt: Date | null;
  /** 帖子永久链接，落库后仍能点开 */
  postUrl: string;
}

/** HTML 属性值转义：CDN 地址里偶尔带 `&`，裸拼会截断 src。 */
function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * 从单帖预览页 HTML 里抽正文（纯函数，便于单测）。
 *
 * 认准 `data-post="<频道>/<消息号>"` 再取正文：频道改名、帖子被删、消息号越界时
 * Telegram 都会返回一个**别的**页面（空壳或最近一条），不加这道校验会把别人的
 * 内容写进当前条目。
 */
export function extractTelegramPost(
  html: string,
  postUrl: string,
  id: string,
): TelegramPost | null {
  const src = String(html ?? '');
  if (!src.trim()) return null;

  let document: ReturnType<typeof parseHTML>['document'];
  try {
    document = parseHTML(src).document;
  } catch {
    return null;
  }
  if (!document) return null;

  const wrap = document.querySelector(`.tgme_widget_message[data-post$="/${id}"]`);
  const textEl = wrap?.querySelector('.tgme_widget_message_text');
  if (!wrap || !textEl) return null;

  const textHtml = String(textEl.innerHTML ?? '').trim();
  if (!textHtml) return null;

  /* 配图在预览页里是 `background-image:url(...)` 的 <a>，不是 <img>。
   * 按 DOM 顺序取出后转成 figure 塞到正文前面 —— Telegram 的相册本来就在文字之上，
   * 这样图片顺序与频道里看到的一致，灯箱 / 原图工具也才有对象可用。 */
  const images: string[] = [];
  const seen = new Set<string>();
  for (const el of wrap.querySelectorAll('.tgme_widget_message_photo_wrap')) {
    const style = String(el.getAttribute('style') ?? '');
    const m = /background-image:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/i.exec(style);
    const url = m?.[1]?.trim().replace(/^\/\//, 'https://');
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    images.push(url);
  }
  const figureHtml = images.map((u) => `<figure><img src="${escapeAttr(u)}"/></figure>`).join('');

  // <time datetime> 是这条消息的发布时间（UTC）；页面上的可读文本是本地化格式，不用。
  const rawTime = wrap.querySelector('time')?.getAttribute('datetime') ?? '';
  const publishedAt = rawTime ? new Date(rawTime) : null;

  return {
    html: figureHtml + textHtml,
    images,
    publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null,
    postUrl,
  };
}

/**
 * 抓一条频道帖子的预览页。网络失败 / 超时 / 帖子已删都返回 null，
 * 由调用方决定是否回退到「不在订阅源中」的报错。
 */
export async function fetchTelegramPost(
  ref: TelegramPostRef,
  { timeoutMs = FETCH_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<TelegramPost | null> {
  const postUrl = `https://t.me/${ref.channel}/${ref.id}`;

  const ctl = new AbortController();
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => ctl.abort(), budget);
  try {
    const resp = await safeFetch(`${postUrl}?embed=1&mode=tme`, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      },
      signal: ctl.signal,
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const ct = resp.headers.get('content-type') ?? '';
    if (ct && !/text\/html|application\/xhtml\+xml/i.test(ct)) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const len = Number(resp.headers.get('content-length') ?? 0);
    if (len > MAX_HTML_BYTES) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > MAX_HTML_BYTES) return null;
    return extractTelegramPost(buf.toString('utf8'), postUrl, ref.id);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

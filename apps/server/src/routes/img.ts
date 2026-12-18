/**
 * 图片代理（契约：contract.img.proxy，`GET /api/img?u=<外链>`）。
 *
 * 为什么必须有它：
 *  1. **防盗链** —— 源站按 Referer 拦直连，卡片封面全白；
 *  2. **混合内容** —— https 页面里的 http 图会被浏览器直接拦掉；
 *  3. **签名过期** —— 部分 CDN 的地址带短时效 token，原文里的链接过几小时就 404。
 *
 * 它同时也是**本仓库第二危险的出网入口**（第一个是订阅抓取）：用户能让服务器
 * 去访问任意地址。因此三道闸门一个都不能省：
 *   ① `assertPublicHost` 字面量 + DNS 双段判定（内网/回环/云元数据一律 400）；
 *   ② `safeFetch` 自己跟重定向并**逐跳**重判（否则 302 到 127.0.0.1 就绕过了）；
 *   ③ 连接钉定到已校验 IP（防 DNS rebinding 的 TOCTOU）。
 *
 * 缓存两层，与 legacy 一致但补了两处：
 *  - L1 内存（500 条，LRU 近似）+ L2 `image_cache` 表；
 *  - 过期走 **stale-while-revalidate**：先给旧图，后台静默刷新，用户永远不等待；
 *  - 【新增】同键**并发去重** —— 一屏 30 张图同时请求、缓存又恰好过期时，
 *    legacy 会向同一张图并发回源 30 次；这里只放一个过去，其余等它的结果。
 *
 * 安全响应头（legacy 缺，这里必须补）：
 *  - `X-Content-Type-Options: nosniff`；
 *  - `Content-Security-Policy: default-src 'none'; sandbox` —— 关键在 **sandbox**：
 *    SVG 是"带脚本的图片"，通过 <img> 引用时不执行，但用户右键「在新标签打开」
 *    就是**同源**打开一个能跑 JS 的文档。sandbox 让它即使被直接打开也是无源沙箱。
 *  - Content-Type 严格限定 `image/*`，非图片一律 502（防上游拿 HTML 错误页当图，
 *    那会变成同源 XSS）。
 */

import dns from 'node:dns/promises';
import type { AuthInstance } from '@feedlore/auth';
import { img as imgSpec } from '@feedlore/contract';
import { type Db, imageCache } from '@feedlore/db';
import { zValidator } from '@hono/zod-validator';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { APP_VERSION } from '../env';
import { ApiException } from '../lib/apiError';
import {
  compressImage,
  IMG_MAX_BYTES,
  imageFileName,
  imageVariantKey,
  isImageType,
  normalizeImageWidth,
} from '../lib/image';
import { IMAGE_FETCH_ATTEMPTS, imageFetchHeaders } from '../lib/imageFetch';
import {
  negativeCacheDelete,
  negativeCacheGet,
  negativeCacheSet,
  resetNegativeCache,
} from '../lib/imgNegative';
import { log } from '../lib/logger';
import { assertPublicHost, safeFetch } from '../lib/net';
import { sourceSnapshot } from '../lib/settings';
import { refreshExpiredTelegramImage } from '../lib/telegramImage';
import { type AppEnv, requireAuth } from '../middleware/auth';

/* ============================================================================
 * 参数
 * ==========================================================================*/

/** 回源超时：大图 / 跨境 CDN 继续放宽到 40s（可用 IMG_TIMEOUT_MS 覆盖，硬顶 90s）。
 *  慢图片只影响这一张的后台刷新，不阻塞其余图片先返回。 */
const TIMEOUT_ENV = Number(process.env.IMG_TIMEOUT_MS);
const UPSTREAM_TIMEOUT_MS =
  Number.isFinite(TIMEOUT_ENV) && TIMEOUT_ENV > 0 ? Math.min(TIMEOUT_ENV, 90_000) : 40_000;
const L1_MAX = 500;

/** 缓存新鲜期：超过就转后台刷新（但**仍然先返回旧图**）。 */
/** 缓存新鲜期：超过就转后台刷新（但**仍然先返回旧图**）。每次读快照，管理员改参数即时生效。 */
const ttlMs = (): number => Math.max(1, sourceSnapshot()?.imgTtlDays ?? 7) * 86_400_000;
/** 库内保留天数：更老的直接删（由 `pruneImageCache` 在调度 tick 里清）。 */
export const imgKeepDays = (): number => Math.max(1, sourceSnapshot()?.imgKeepDays ?? 90);

/** 浏览器缓存时长：一天（内容按 key + 刷新时间戳打 ETag，过期后可 304 复用）。 */
const BROWSER_CACHE = 'public, max-age=86400, immutable';

/** 出网预检的 DNS 结果短缓存：一屏几十张图不必每张都解析一次。
 *  只用于路由层的第一次出网判定；safeFetch 仍逐跳重新 assertPublicHost，
 *  「每跳重校验 / 防 DNS rebinding」的安全语义不变。 */
const LOOKUP_TTL_MS = 30_000;
const LOOKUP_MAX = 512;
const lookupCache = new Map<
  string,
  { at: number; rows: Array<{ address: string; family: number }> }
>();

export async function cachedImageLookup(
  host: string,
  opts: { all: true },
): Promise<Array<{ address: string; family: number }>> {
  const hit = lookupCache.get(host);
  if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.rows;
  const rows = (await dns.lookup(host, opts)) as Array<{ address: string; family: number }>;
  if (lookupCache.size >= LOOKUP_MAX) lookupCache.clear();
  lookupCache.set(host, { at: Date.now(), rows });
  return rows;
}

const UA = `Mozilla/5.0 (compatible; FeedLore/${APP_VERSION})`;

/* ============================================================================
 * 缓存层
 * ==========================================================================*/

interface Cached {
  type: string;
  buf: Buffer;
  /** 本次内容落缓存的时间：刷新后 ETag 随之变化，浏览器不会一直拿旧图。 */
  stamp: number;
}

/** L1：内存。重启即失，只为扛住「同一张图一屏出现 5 次」这种热路径。 */
const l1 = new Map<string, Cached>();

function l1Get(key: string): Cached | undefined {
  const hit = l1.get(key);
  if (!hit) return undefined;
  // 近似 LRU：命中就挪到队尾（Map 保持插入序，删了重插即置后）
  l1.delete(key);
  l1.set(key, hit);
  return hit;
}

function l1Set(key: string, v: Cached): void {
  l1.delete(key);
  l1.set(key, v);
  if (l1.size > L1_MAX) {
    const oldest = l1.keys().next();
    if (!oldest.done) l1.delete(oldest.value);
  }
}

/** 同键并发去重：in-flight 的请求共享同一个 Promise。 */
const inFlight = new Map<string, Promise<Cached | null>>();

/** 清空内存缓存与在途表。测试用；管理端「清空图片缓存」也复用它（L1 不清会看起来没删掉）。 */
export function resetImageCache(): void {
  l1.clear();
  inFlight.clear();
  lookupCache.clear();
  resetNegativeCache();
}

/* ============================================================================
 * 上游抓取
 * ==========================================================================*/

interface UpstreamError extends Error {
  status?: number;
}

const upstreamError = (message: string, status: number): UpstreamError =>
  Object.assign(new Error(message), { status });

/**
 * 回源取图。
 *
 * 403 时的请求头升级是刻意的：一部分国内站点（以及部分对象存储的防盗链配置）
 * 只在「完全无 Referer」时才拦，另一些要求自家 Referer 或完整浏览器 UA。
 * 先不带，被拒了再逐级升级（见 lib/imageFetch.ts）；正常图一次请求就够。
 */
async function fetchUpstream(
  url: string,
  signal: AbortSignal,
): Promise<{ buf: Buffer; type: string; origSize: number }> {
  // 403 时逐级升级请求头：无 Referer → 带 origin → 浏览器 UA + Referer。
  // 只有被拒才多跑一次，正常图仍是一次请求。
  let resp: Response | null = null;
  for (let attempt = 0; attempt < IMAGE_FETCH_ATTEMPTS; attempt += 1) {
    resp = await safeFetch(url, {
      headers: imageFetchHeaders(url, attempt, UA),
      signal,
    });
    if (resp.status !== 403) break;
    try {
      await resp.body?.cancel();
    } catch {
      /* noop */
    }
  }
  if (!resp) throw upstreamError('fetch failed', 502);

  /* 上游明确应答了 4xx/5xx → **原样透传状态码**。
   * legacy v2.2.1 的教训：全包成 502 之后，排查时以为是代理/缓存坏了，
   * 其实只是图片源自己 403。透传才能一眼看出是谁的问题。 */
  if (!resp.ok) {
    try {
      await resp.body?.cancel();
    } catch {
      /* noop */
    }
    throw upstreamError(
      `upstream ${resp.status}`,
      resp.status >= 400 && resp.status <= 599 ? resp.status : 502,
    );
  }

  // 缺 Content-Type 的源不少（尤其老论坛），按 jpeg 兜底 —— nosniff 下这是安全的，
  // 浏览器不会把 JPEG 字节当 HTML 跑。
  const type = resp.headers.get('content-type') || 'image/jpeg';
  if (!isImageType(type)) throw upstreamError('not an image', 502);

  // 先看声明长度，避免把 200MB 拉进内存（有 content-length 时能提前止损）
  const declared = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > IMG_MAX_BYTES) {
    try {
      await resp.body?.cancel();
    } catch {
      /* noop */
    }
    throw upstreamError('image too large', 502);
  }

  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0) throw upstreamError('empty image', 502);
  if (buf.length > IMG_MAX_BYTES) throw upstreamError('image too large', 502);

  return { buf, type, origSize: buf.length };
}

/**
 * 回源取图，带一层 Telegram 过期地址自愈：telesco.pe 的签名地址一两天后就 404，
 * 此时按旧地址反查条目、抓单帖预览页换新地址再试一次（见 lib/telegramImage.ts）。
 * 其它 404/410 原样抛出，不改变「上游错误透传」的语义。
 */
async function fetchUpstreamWithRefresh(
  db: Db | null,
  url: string,
  signal: AbortSignal,
): Promise<{ buf: Buffer; type: string; origSize: number }> {
  try {
    return await fetchUpstream(url, signal);
  } catch (e) {
    const st = Number((e as UpstreamError)?.status);
    if (!db || (st !== 404 && st !== 410)) throw e;
    const fresh = await refreshExpiredTelegramImage(db, url);
    if (!fresh || fresh === url) throw e;
    return fetchUpstream(fresh, signal);
  }
}

/** 回源 → 压缩 → 写 L2/L1。失败抛带 status 的错误，调用方决定怎么回。
 *  `width` 是前端指定的变体宽度（0 = 默认长边），压缩上限取它与站点设置里较小者。 */
async function fetchAndCache(
  db: Db | null,
  key: string,
  url: string,
  width: number,
): Promise<Cached> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const { buf: raw, type, origSize } = await fetchUpstreamWithRefresh(db, url, ctl.signal);

    const snap = sourceSnapshot();
    const cap = Math.max(Number(snap?.imgMaxDim) || 0, 0);
    const maxDim = width > 0 ? (cap > 0 ? Math.min(width, cap) : width) : cap || undefined;
    const comp = await compressImage(raw, type, {
      maxDim,
      quality: snap?.imgQuality,
    });
    const out: Cached = comp
      ? { type: comp.contentType, buf: comp.buf, stamp: Date.now() }
      : { type, buf: raw, stamp: Date.now() };

    if (db) {
      try {
        await db
          .insert(imageCache)
          .values({
            key,
            contentType: out.type,
            data: out.buf,
            width: comp?.width ?? null,
            height: comp?.height ?? null,
            origSize,
            size: out.buf.length,
          })
          .onConflictDoUpdate({
            target: imageCache.key,
            set: {
              contentType: out.type,
              data: out.buf,
              width: comp?.width ?? null,
              height: comp?.height ?? null,
              origSize,
              size: out.buf.length,
              createdAt: new Date(),
            },
          });
      } catch (e) {
        // 落库失败不致命：图已经拿到，L1 还能用，用户这次不该看到错误
        log.warn('[img] image cache table write failed:', (e as Error)?.message ?? e);
      }
    }

    l1Set(key, out);
    // 真图写入时清掉该源图的负条目（负缓存按源图记，与宽度无关）：
    // 图恢复了就不该继续按 404 回
    negativeCacheDelete(imageVariantKey(url, 0));
    return out;
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================================
 * 响应
 * ==========================================================================*/

/** 强校验 ETag：缓存键（URL+档位的 sha256）+ 本次内容时间戳。
 *  刷新后时间戳变化，If-None-Match 不会把旧图当成新图永远 304。 */
export function imageEtag(key: string, stamp: number): string {
  return `"${key}-${stamp.toString(36)}"`;
}

function imageHeaders(v: Cached, key: string): Headers {
  return new Headers({
    ETag: imageEtag(key, v.stamp),
    'Cache-Control': BROWSER_CACHE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    // 图片本身不需要任何站点权限
    'Referrer-Policy': 'no-referrer',
  });
}

function imageResponse(v: Cached, key: string): Response {
  // 必须切出独立 ArrayBuffer：Buffer 常是池化切片，直接给 buffer 会带出无关字节
  const ab = v.buf.buffer.slice(
    v.buf.byteOffset,
    v.buf.byteOffset + v.buf.byteLength,
  ) as ArrayBuffer;
  const headers = imageHeaders(v, key);
  headers.set('Content-Type', v.type);
  headers.set('Content-Length', String(v.buf.length));
  return new Response(ab, { status: 200, headers });
}

function notModified(v: Cached, key: string): Response {
  return new Response(null, { status: 304, headers: imageHeaders(v, key) });
}

/* ============================================================================
 * 路由
 * ==========================================================================*/

/** `u` 用 z.string() 收，URL 合法性交给 assertPublicHost 统一判定：
 *  这里用 z.url() 会先于安全判定返回 400，报错文案也就变成 zod 的英文串。
 *  `w` 也按字符串收：非法值不该让整张图 400，交给 normalizeImageWidth 回落到默认图。 */
const imgQuery = z.object({ u: z.string().min(1).max(4000), w: z.string().optional() });
const rawQuery = z.object({ u: z.string().min(1).max(4000), dl: z.string().optional() });

/** 原图不入库缓存（可能 20MB），只在浏览器短缓存一小时。 */
const RAW_BROWSER_CACHE = 'private, max-age=3600';

function rawResponse(buf: Buffer, type: string, url: string, download: boolean): Response {
  const name = imageFileName(url, type);
  const headers = new Headers({
    'Cache-Control': RAW_BROWSER_CACHE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Referrer-Policy': 'no-referrer',
    'Content-Type': type,
  });
  // filename* 兼容非 ASCII；filename 是清洗过的 ASCII 回退。浏览器保存时用服务端命名，
  // 前端 <a> 不写 download 属性（沿用 core.downloadUrl 的约定）。
  headers.set(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  );
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  headers.set('Content-Length', String(buf.length));
  return new Response(ab, { status: 200, headers });
}

export function imgRoutes(db: Db | null, auth: AuthInstance | null) {
  // ⚠️ 链式返回，否则 hc<AppType> 看不到本路由（见 health.ts 注释）
  return (
    new Hono<AppEnv>()
      .get(
        imgSpec.proxy.path,
        requireAuth(auth, 'user'),
        zValidator('query', imgQuery),
        async (c) => {
          const { u: raw, w } = c.req.valid('query');
          // 只接受白名单档位；其余值忽略（当作默认 1280 长边），不因此报错
          const width = normalizeImageWidth(w);

          /* 重复协议头归一：个别源把图标写成 `https:https://...`，
           * 直接 new URL 会解析出主机名 "https:"，注定抓不到（legacy v2.2.5 修过）。 */
          const cleaned = raw.replace(/^(https?):\1:\/\//i, '$1://');

          if (/^data:/i.test(cleaned)) {
            // data URI 本身是完整资源，不需要也没有意义过代理；前端应当直通。
            throw new ApiException('E_IMAGE_DATA_URI_REJECTED');
          }

          // ① 出网判定（含 DNS 解析，内网/回环直接 400）。
          // 预检用 30s DNS 短缓存省掉「每张图一次解析」；真正回源的 safeFetch 不受影响。
          const info = await assertPublicHost(cleaned, { lookup: cachedImageLookup });
          const url = info.url;
          const key = imageVariantKey(url, width);
          const inm = c.req.header('If-None-Match');

          // ② L1
          const hot = l1Get(key);
          if (hot)
            return inm === imageEtag(key, hot.stamp)
              ? notModified(hot, key)
              : imageResponse(hot, key);

          // 负缓存按**源图**记、不带宽度：上游 404 与要哪个档位无关，而浏览器首屏请求的是
          // `?w=320` 变体、前端重试的 `?r=1` 又不带 w —— 按宽度记的话重试必然穿透。
          const negKey = imageVariantKey(url, 0);

          // ③ L2
          let l2: Cached | null = null;
          let fresh = false;
          if (db) {
            try {
              const [row] = await db
                .select({
                  contentType: imageCache.contentType,
                  data: imageCache.data,
                  createdAt: imageCache.createdAt,
                })
                .from(imageCache)
                .where(eq(imageCache.key, key))
                .limit(1);
              if (row) {
                const stamp = new Date(row.createdAt).getTime();
                l2 = { type: row.contentType, buf: row.data, stamp };
                fresh = Date.now() - stamp < ttlMs();
              }
            } catch (e) {
              // 库抖一下不该让图片全挂：当作未命中，直接回源
              log.warn('[img] image cache table read failed:', (e as Error)?.message ?? e);
            }
          }

          if (l2) {
            l1Set(key, l2);
            const hit = inm === imageEtag(key, l2.stamp);
            // 过期就该刷新，与 ETag 是否命中无关：immutable + 旧 ETag 会一直拿 304，
            // 若在这里短路返回，stamp 永远不前进，源图换了也永远看不到。
            // 过期时仍先把旧图发出去（用户不等待），刷新走后台去重表。
            if (!fresh && !inFlight.has(key)) {
              const job = fetchAndCache(db, key, url, width)
                .catch(() => null)
                .finally(() => inFlight.delete(key));
              inFlight.set(key, job);
            }
            return hit ? notModified(l2, key) : imageResponse(l2, key);
          }

          // ③.5 失败负缓存：只在 L1/L2 都没有时拦。
          // 不能提到 L2 之前 —— 否则「新宽度变体 404」会把已缓存的其它宽度真图一起遮住。
          const failedStatus = negativeCacheGet(negKey);
          if (failedStatus) {
            throw new ApiException('E_IMAGE_UPSTREAM_ERROR', { status: failedStatus });
          }

          // ④ 未命中：并发去重后再回源
          let job = inFlight.get(key);
          if (!job) {
            job = fetchAndCache(db, key, url, width).finally(() => inFlight.delete(key));
            inFlight.set(key, job);
          }

          let out: Cached | null;
          try {
            out = await job;
          } catch (e) {
            // 上游给了明确状态码就透传（403/404 让前端一眼看出是谁的问题），否则 504
            const st = Number((e as UpstreamError)?.status);
            const status = st >= 400 && st <= 599 ? st : 504;
            // 只有 404/410 会真正落进负缓存（其余状态码由 negativeCacheSet 自行忽略）
            negativeCacheSet(negKey, status);
            throw new ApiException('E_IMAGE_UPSTREAM_ERROR', { status });
          }
          if (!out) throw new ApiException('E_IMAGE_FETCH_FAILED');

          return inm === imageEtag(key, out.stamp)
            ? notModified(out, key)
            : imageResponse(out, key);
        },
      )
      /* 原图透传：与 /api/img 共用出网校验、403 升级、体积/超时上限，但绝不压缩、
       * 不写 image_cache（避免把 20MB 原图塞进缓存表）。错误负缓存仍共用源图键。 */
      .get(
        imgSpec.raw.path,
        requireAuth(auth, 'user'),
        zValidator('query', rawQuery),
        async (c) => {
          const { u: raw, dl } = c.req.valid('query');
          const cleaned = raw.replace(/^(https?):\1:\/\//i, '$1://');
          if (/^data:/i.test(cleaned)) throw new ApiException('E_IMAGE_DATA_URI_REJECTED');

          const info = await assertPublicHost(cleaned, { lookup: cachedImageLookup });
          const url = info.url;
          const negKey = imageVariantKey(url, 0);
          const failedStatus = negativeCacheGet(negKey);
          if (failedStatus) {
            throw new ApiException('E_IMAGE_UPSTREAM_ERROR', { status: failedStatus });
          }

          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), UPSTREAM_TIMEOUT_MS);
          try {
            const got = await fetchUpstreamWithRefresh(db, url, ctl.signal);
            negativeCacheDelete(negKey);
            return rawResponse(got.buf, got.type, url, dl === '1');
          } catch (e) {
            const st = Number((e as UpstreamError)?.status);
            const status = st >= 400 && st <= 599 ? st : 504;
            negativeCacheSet(negKey, status);
            throw new ApiException('E_IMAGE_UPSTREAM_ERROR', { status });
          } finally {
            clearTimeout(timer);
          }
        },
      )
  );
}

/**
 * 清理超期图片缓存；返回删除行数。
 * ⚠️ 必须在**调度 tick** 里调用（不是请求路径上）：`image_cache` 会随订阅量线性增长，
 *    legacy 每日跑一次，v2 挂在每小时最多一次的节流里。
 */
export async function pruneImageCache(db: Db | null): Promise<number> {
  if (!db) return 0;
  const before = new Date(Date.now() - imgKeepDays() * 86_400_000);
  try {
    // ⚠️ 不用 `.returning()`：几万行的 key 会被全拉回内存（entries 清理踩过同款）。
    // 走原始 SQL 只取 rowCount。
    const res = await db.execute(sql`
      delete from image_cache where created_at < ${before}
    `);
    return Number((res as unknown as { rowCount?: number | null }).rowCount ?? 0);
  } catch (e) {
    log.warn('[img] image cache prune failed:', (e as Error)?.message ?? e);
    return 0;
  }
}

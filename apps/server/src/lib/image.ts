/**
 * 图片：缓存键 + 压缩（移植自 legacy `lib/image.js` 与 `lib/util.js` 的两个函数）。
 *
 * 本文件是**纯变换**：给字节、给 URL，返回字节和键，不碰网络也不碰数据库。
 * 这样缓存层（routes/img.ts）怎么改都不会影响这里的可测性。
 *
 * 压缩的意义不是「省磁盘」而是「省首屏」：RSS 站点的配图动辄 800KB~3MB，
 * 30 条卡片一屏就能拉出几十 MB。统一缩到长边 1280、转 WebP q78，
 * 实测多数配图落到 30~120KB。
 */

import crypto from 'node:crypto';
import sharp from 'sharp';

/** 单个图片字节上限：超过直接放弃。旧值 8MB 会把超清图 / 扫描件挡在门外；
 *  默认放宽到 32MB（可用 IMG_MAX_BYTES 覆盖，硬顶 128MB），仍先查 content-length 再收 body。
 *  原图透传 `/api/img/raw` 共用这个上限，避免大图在代理层被静默截断。 */
const ENV_MAX_BYTES = Number(process.env.IMG_MAX_BYTES);
export const IMG_MAX_BYTES =
  Number.isFinite(ENV_MAX_BYTES) && ENV_MAX_BYTES > 0
    ? Math.min(ENV_MAX_BYTES, 128 * 1024 * 1024)
    : 32 * 1024 * 1024;

const MAX_DIM = Number(process.env.IMG_MAX_DIM) > 0 ? Number(process.env.IMG_MAX_DIM) : 1280;
const WEBP_QUALITY =
  Number(process.env.IMG_WEBP_QUALITY) > 0 ? Number(process.env.IMG_WEBP_QUALITY) : 78;

/**
 * 只重编码常见栅格图。
 * svg 是矢量（重编码反而失真且丢缩放能力）、ico 是图标、其余（webp 之外的新格式）不动。
 * webp 默认也不动（上游给的 webp 直接存即可）；只有从大档位派生小档位时才用
 * `allowWebp` 对自己的 webp 产物再编码。
 */
const RASTER = /^image\/(jpeg|jpg|png|gif|avif|bmp|tiff)$/i;
const WEBP = /^image\/webp$/i;

/**
 * 图片 URL 归一化（缓存键的输入）。
 *
 * 三件事，少一件就会「同一张图缓存成多份」：
 *  1. 去掉 fragment —— `#a` `#b` 指向同一张图；
 *  2. 去掉 `r` 参数 —— 前端重试时拼的 `?r=1` 若进了键，重试一次就多存一份；
 *  3. `URL.toString()` 顺带把主机名小写、补默认端口。
 */
export function canonicalImageUrl(u: string): string {
  try {
    const x = new URL(String(u ?? '').trim());
    x.hash = '';
    x.searchParams.delete('r');
    return x.toString();
  } catch {
    return String(u ?? '').trim();
  }
}

/** 缓存键 = 归一化 URL 的 sha256（与 image_cache.key 对齐，legacy 同款）。 */
export function imageCacheKey(u: string): string {
  return crypto.createHash('sha256').update(canonicalImageUrl(u)).digest('hex');
}

/** 允许的宽度档位：卡片 / 缩略图按屏宽取图，档位固定可枚举 —— 任意数字会把
 *  image_cache 撑成碎片，且每次请求都要多压一份。 */
export const IMG_WIDTHS = [320, 640, 960] as const;

/** 只认白名单档位；其余（空、负数、非数字、随意值）一律按「默认图」处理。 */
export function normalizeImageWidth(v: unknown): number {
  const n = Number(v);
  return Number.isInteger(n) && (IMG_WIDTHS as readonly number[]).includes(n) ? n : 0;
}

/** 压缩参数缺省值（与 sourceDefaults / env 兜底一致）。 */
export const DEFAULT_IMG_MAX_DIM = 1280;
export const DEFAULT_IMG_QUALITY = 78;

/** 压缩参数指纹版本：日后改压缩流程（输出格式/算法）时加一，旧缓存自然作废。 */
export const COMPRESS_KEY_VERSION = 1;

/** 压缩参数指纹：写进缓存键。管理员改 imgMaxDim / imgQuality 后立刻换一套键空间，
 *  不会继续按旧 TTL 发旧参数的图，也不用全库手动清缓存。 */
export function compressFingerprint(maxDim: number, quality: number): string {
  const cap = Number.isFinite(maxDim) && maxDim > 0 ? Math.floor(maxDim) : DEFAULT_IMG_MAX_DIM;
  const q = Number.isFinite(quality) && quality > 0 ? Math.floor(quality) : DEFAULT_IMG_QUALITY;
  return `c${COMPRESS_KEY_VERSION}-${cap}x${q}`;
}

/** 某请求档位实际落盘的长边：白名单档位被 imgMaxDim 封顶，0 = 默认档（= imgMaxDim）。
 *  顶到上线的档位与默认档落盘尺寸相同，缓存键也就归一到同一个，不再重复存多份。 */
export function effectiveImageDim(width: number, maxDim: number): number {
  const cap = Number.isFinite(maxDim) && maxDim > 0 ? Math.floor(maxDim) : DEFAULT_IMG_MAX_DIM;
  return width > 0 && width < cap ? width : cap;
}

/** 键空间：`sha256(归一化 URL)_<压缩指纹>`；默认（最大）档用 base，更小档位为 `base_w<尺寸>`。
 *  分隔符用 `_` 而非 `:`：缓存键会作为整站备份里的文件名（`images/<key>`），避免冒号。 */
export function imageKeyBase(u: string, maxDim: number, quality: number): string {
  return `${imageCacheKey(u)}_${compressFingerprint(maxDim, quality)}`;
}

/** 宽度变体独立缓存：有效尺寸等于默认档时复用 base 键，否则加 `_w<尺寸>` 后缀。 */
export function imageVariantKey(u: string, width: number, maxDim: number, quality: number): string {
  const base = imageKeyBase(u, maxDim, quality);
  const dim = effectiveImageDim(width, maxDim);
  return dim >= effectiveImageDim(0, maxDim) ? base : `${base}_w${dim}`;
}

/** 比目标档位更大的已存在档位（按尺寸升序、逐档尝试）：
 *  小图未命中时先从它 downscale，省掉一次回源和一次上游压缩；没有才回源。 */
export function largerVariantKeys(
  u: string,
  width: number,
  maxDim: number,
  quality: number,
): Array<{ key: string; dim: number }> {
  const capDim = effectiveImageDim(0, maxDim);
  const target = effectiveImageDim(width, maxDim);
  const base = imageKeyBase(u, maxDim, quality);
  const dims = new Set<number>([capDim]);
  for (const w of IMG_WIDTHS) {
    const d = effectiveImageDim(w, maxDim);
    if (d < capDim) dims.add(d);
  }
  return [...dims]
    .filter((d) => d > target)
    .sort((a, b) => a - b)
    .map((d) => ({ key: d >= capDim ? base : `${base}_w${d}`, dim: d }));
}

export interface CompressResult {
  buf: Buffer;
  contentType: string;
  width: number;
  height: number;
}

export interface CompressOptions {
  maxDim?: number;
  quality?: number;
  /** 允许已是 webp 的输入再编码：仅用于从已缓存的大档位派生小档位（见 routes/img.ts）。 */
  allowWebp?: boolean;
}

/**
 * 压缩成适合做卡片图 / 正文图的 WebP。
 *
 * 返回 null 的三种情况（调用方一律原样存原图）：
 *  - 不是栅格图（svg / ico / 未知类型）；
 *  - 压完反而更大（几十像素的小图，WebP 头比像素还大）；
 *  - sharp 解不开（损坏、CMYK JPEG 等）。
 *
 * ⚠️ `animated: false` 是**故意的**：GIF 只取第一帧。动图当卡片封面时
 * 体积能差 20 倍，而列表里根本看不出动。
 */
export async function compressImage(
  buf: Buffer,
  contentType: string,
  opts: CompressOptions = {},
): Promise<CompressResult | null> {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const type = String(contentType ?? '');
  if (!RASTER.test(type) && !(opts.allowWebp && WEBP.test(type))) return null;

  const maxDim = Number(opts.maxDim) > 0 ? Number(opts.maxDim) : MAX_DIM;
  const quality = Number(opts.quality) > 0 ? Number(opts.quality) : WEBP_QUALITY;

  try {
    const img = sharp(buf, { animated: false });
    const meta = await img.metadata();
    if (!meta.width || !meta.height) return null;

    let pipe = img;
    // 只缩不放：小图放大只会变模糊，体积还翻倍
    if (Math.max(meta.width, meta.height) > maxDim) {
      pipe = pipe.resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    const out = await pipe.webp({ quality, effort: 4 }).toBuffer({ resolveWithObject: true });

    if (out.data.length >= buf.length) return null;
    return {
      buf: out.data,
      contentType: 'image/webp',
      width: out.info.width,
      height: out.info.height,
    };
  } catch {
    return null;
  }
}

/** 图片类型的「能不能直接当 img src 用」判定（代理拒绝非图片上游）。 */
export function isImageType(contentType: string | null | undefined): boolean {
  return /^image\//i.test(String(contentType ?? ''));
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
};

/** 下载 / 新标签打开时的文件名：只取 URL 路径末段，清洗成安全 ASCII；
 *  没扩展名时按 Content-Type 补。调用方写进 Content-Disposition，不能有引号/控制字符。 */
export function imageFileName(url: string, contentType: string): string {
  let raw = '';
  try {
    const x = new URL(String(url ?? ''));
    raw = decodeURIComponent(x.pathname.split('/').pop() ?? '');
  } catch {
    raw = (String(url ?? '').split(/[?#]/)[0] ?? '').split('/').pop() ?? '';
  }
  const base = raw
    .replace(/[^\w.-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  const ext =
    EXT_BY_TYPE[
      String(contentType ?? '')
        .toLowerCase()
        .split(';')[0] ?? ''
    ] ?? 'img';
  if (/\.[a-z0-9]{2,5}$/i.test(base)) return base;
  return base ? `${base}.${ext}` : `image.${ext}`;
}

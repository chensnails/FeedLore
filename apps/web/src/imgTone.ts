/* 卡片封面亮度采样（会话级，纯计算，无网络请求）。
 *
 * 为什么需要：有图卡的标题压在封面底缘的遮罩上，主题文字色只有一种，
 * 亮图配亮主题、暗图配暗主题时对比度会掉到 WCAG AA 以下。
 * 图片加载完成后采样标题实际覆盖区域的相对亮度，给卡片写 data-tone="light|dark"，
 * 由 CSS 成对切换「标题文字色 + 遮罩色基」，中段图片依旧保持通透。
 *
 * 语义约束：
 * - 只采标题带（封面高度 55%~95%），避免顶部天空 / 底部纯色条误导；
 * - 缩到 12×6 采样，单张图成本可忽略；
 * - 跨域图片、canvas 不可用、读取失败 → 返回 null，调用方回退到主题默认色；
 * - 不缓存像素：同一张图在 srcset 变体下字节不同，且加载即采一次已足够便宜。
 */

export type CardTone = 'light' | 'dark';

/** WCAG 相对亮度分界：低于此值按暗底处理（黑罩 + 浅字），高于此值按亮底处理（白罩 + 深字）。 */
export const TONE_LUMA_THRESHOLD = 0.4;

/** sRGB 通道线性化（WCAG 2.1）。 */
function linearize(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 相对亮度，取值 0（纯黑）~1（纯白）。 */
export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/** 由平均相对亮度挑文字色语义：亮底 → light（深字），暗底 → dark（浅字）。 */
export function pickCardTone(luma: number): CardTone {
  return luma >= TONE_LUMA_THRESHOLD ? 'light' : 'dark';
}

const SAMPLE_W = 12;
const SAMPLE_H = 6;
const BAND_TOP = 0.55;
const BAND_BOTTOM = 0.95;

/** 采样图片标题带的平均相对亮度，失败返回 null。 */
export function detectCardTone(img: HTMLImageElement | null | undefined): CardTone | null {
  if (!img || !img.naturalWidth || !img.naturalHeight) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE_W;
    canvas.height = SAMPLE_H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const sy = Math.round(img.naturalHeight * BAND_TOP);
    const sh = Math.max(1, Math.round(img.naturalHeight * BAND_BOTTOM) - sy);
    ctx.drawImage(img, 0, sy, img.naturalWidth, sh, 0, 0, SAMPLE_W, SAMPLE_H);
    const { data } = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i + 3] ?? 0) < 128) continue;
      sum += relativeLuminance(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0);
      count++;
    }
    return count ? pickCardTone(sum / count) : null;
  } catch {
    return null;
  }
}

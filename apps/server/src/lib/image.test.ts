import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  compressFingerprint,
  compressImage,
  effectiveImageDim,
  imageCacheKey,
  imageFileName,
  imageKeyBase,
  imageVariantKey,
  largerVariantKeys,
  normalizeImageWidth,
} from './image';

test('normalizeImageWidth: 只接受 320/640/960 三个档位', () => {
  assert.equal(normalizeImageWidth('320'), 320);
  assert.equal(normalizeImageWidth('640'), 640);
  assert.equal(normalizeImageWidth(960), 960);
  for (const bad of [undefined, null, '', '0', '-320', '321', '640px', 'abc', '1e3']) {
    assert.equal(normalizeImageWidth(bad), 0, `应忽略 ${String(bad)}`);
  }
});

test('imageVariantKey: 压缩指纹进键，档位按有效尺寸归一，重试参数不入键', () => {
  const url = 'https://img.example/a.png';
  const cap = 1280;
  const q = 78;
  const base = imageKeyBase(url, cap, q);
  assert.ok(base.startsWith(imageCacheKey(url)), '基础键以 URL 哈希开头');
  // 默认档（w=0）与顶到上限的档位共用 base
  assert.equal(imageVariantKey(url, 0, cap, q), base);
  assert.equal(imageVariantKey(url, 1280, cap, q), base);
  assert.equal(imageVariantKey(url, 2000, cap, q), base);
  assert.equal(imageVariantKey(url, 320, cap, q), `${base}_w320`);
  assert.notEqual(imageVariantKey(url, 320, cap, q), imageVariantKey(url, 640, cap, q));
  // 重试参数 r 不进键：同一档位的重试必须命中同一份缓存
  assert.equal(imageVariantKey(url + '?r=1', 320, cap, q), imageVariantKey(url, 320, cap, q));
  // fragment 同样不影响
  assert.equal(imageVariantKey(url + '#x', 320, cap, q), imageVariantKey(url, 320, cap, q));
  // 换成旧的冒号写法会让整站备份文件名带冒号，新键全用 [_A-Za-z0-9-]
  assert.match(imageVariantKey(url, 320, cap, q), /^[A-Za-z0-9_-]+$/);
});

test('imageVariantKey: 改压缩参数立即换键空间；超上限档位归一', () => {
  const url = 'https://img.example/a.png';
  // 同 URL 同档位：调 imgQuality / imgMaxDim 后键必须变（旧缓存不再发出）
  assert.notEqual(imageVariantKey(url, 320, 1280, 78), imageVariantKey(url, 320, 1280, 70));
  assert.notEqual(imageVariantKey(url, 320, 1280, 78), imageVariantKey(url, 320, 960, 78));
  // imgMaxDim=640 时，640/960/默认三档实际都是 640 → 同一个键，不再重复存
  const capped = imageVariantKey(url, 0, 640, 78);
  assert.equal(imageVariantKey(url, 640, 640, 78), capped);
  assert.equal(imageVariantKey(url, 960, 640, 78), capped);
  assert.notEqual(imageVariantKey(url, 320, 640, 78), capped);
});

test('effectiveImageDim / compressFingerprint: 缺省与封顶', () => {
  assert.equal(effectiveImageDim(0, 1280), 1280);
  assert.equal(effectiveImageDim(320, 1280), 320);
  assert.equal(effectiveImageDim(960, 640), 640);
  // 非正 / 非法 maxDim 回落默认值
  assert.equal(effectiveImageDim(0, 0), 1280);
  assert.equal(effectiveImageDim(320, Number.NaN), 320);
  assert.equal(compressFingerprint(1280, 78), 'c1-1280x78');
  assert.equal(compressFingerprint(0, 0), 'c1-1280x78');
});

test('largerVariantKeys: 只列比目标更大的已存在档位，按尺寸升序，末位是默认大图键', () => {
  const url = 'https://img.example/a.png';
  const cap = 1280;
  const base = imageKeyBase(url, cap, 78);
  assert.deepEqual(largerVariantKeys(url, 320, cap, 78), [
    { key: `${base}_w640`, dim: 640 },
    { key: `${base}_w960`, dim: 960 },
    { key: base, dim: 1280 },
  ]);
  assert.deepEqual(largerVariantKeys(url, 640, cap, 78), [
    { key: `${base}_w960`, dim: 960 },
    { key: base, dim: 1280 },
  ]);
  assert.deepEqual(largerVariantKeys(url, 960, cap, 78), [{ key: base, dim: 1280 }]);
  assert.deepEqual(largerVariantKeys(url, 0, cap, 78), []);
  // imgMaxDim=640：只有 640 这一档可作派生源
  const base640 = imageKeyBase(url, 640, 78);
  assert.deepEqual(largerVariantKeys(url, 320, 640, 78), [{ key: base640, dim: 640 }]);
  assert.deepEqual(largerVariantKeys(url, 640, 640, 78), []);
  assert.deepEqual(largerVariantKeys(url, 960, 640, 78), []);
});

test('imageFileName: 取 URL 末段并清洗，缺扩展名按 Content-Type 补', () => {
  assert.equal(
    imageFileName('https://cdn.example/a/b/photo%202021.JPG?x=1', 'image/jpeg'),
    'photo_2021.JPG',
  );
  assert.equal(imageFileName('https://cdn.example/a/b/image', 'image/png'), 'image.png');
  assert.equal(imageFileName('https://cdn.example/', 'image/webp'), 'image.webp');
  assert.equal(imageFileName('bad url', 'image/gif'), 'bad_url.gif');
  // 引号 / 控制字符不能进 Content-Disposition
  assert.ok(!/["';\r\n]/.test(imageFileName('https://e.com/a"b\'c.png', 'image/png')));
});

test('compressImage: webp 源默认不重编码（显式 allowWebp 才允许降采样派生档位）', async () => {
  // 造一张 640x360 的噪声 webp：噪声在 320 档仍显著小于 640 档，压缩结果稳定
  const raw = Buffer.alloc(640 * 360 * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 31 + (i >> 5) * 17) & 0xff;
  const big = await sharp(raw, { raw: { width: 640, height: 360, channels: 3 } })
    .webp({ quality: 85 })
    .toBuffer();

  // 默认：上游给的 webp 原样存，不重编码
  assert.equal(await compressImage(big, 'image/webp', { maxDim: 320, quality: 85 }), null);
  // 派生档位：放行 webp 源，缩到 320
  const small = await compressImage(big, 'image/webp', {
    maxDim: 320,
    quality: 85,
    allowWebp: true,
  });
  assert.ok(small, 'allowWebp 时应产出小档位');
  assert.equal(small.contentType, 'image/webp');
  assert.ok(Math.max(small.width, small.height) <= 320);
  assert.ok(small.buf.length < big.length);
});

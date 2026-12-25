import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectCardTone,
  pickCardTone,
  relativeLuminance,
  TONE_LUMA_THRESHOLD,
} from '../src/imgTone.ts';

test('relativeLuminance: 遵循 WCAG 2.1 线性化，黑 0 / 白 1 / 红 0.2126', () => {
  assert.equal(relativeLuminance(0, 0, 0), 0);
  assert.equal(relativeLuminance(255, 255, 255), 1);
  assert.ok(Math.abs(relativeLuminance(255, 0, 0) - 0.2126) < 0.0001);
  assert.ok(relativeLuminance(128, 128, 128) > 0.2 && relativeLuminance(128, 128, 128) < 0.25);
});

test('pickCardTone: 亮底用深字（light），暗底用浅字（dark），阈值两侧不抖动', () => {
  assert.equal(pickCardTone(TONE_LUMA_THRESHOLD - 0.01), 'dark');
  assert.equal(pickCardTone(TONE_LUMA_THRESHOLD), 'light');
  assert.equal(pickCardTone(0), 'dark');
  assert.equal(pickCardTone(1), 'light');
});

test('detectCardTone: 无图 / 未加载 / 无 canvas 时返回 null，不抛错', () => {
  assert.equal(detectCardTone(null), null);
  assert.equal(detectCardTone({ naturalWidth: 0, naturalHeight: 0 }), null);
  const prev = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    assert.equal(detectCardTone({ naturalWidth: 640, naturalHeight: 480 }), null);
  } finally {
    globalThis.document = prev;
  }
});

test('detectCardTone: 采样标题带（55%~95%）像素亮度并给出对应色阶', () => {
  const prev = globalThis.document;
  const calls = [];
  globalThis.document = {
    createElement: (tag) => {
      calls.push(tag);
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: (...args) => calls.push(args.slice(1, 5)),
          getImageData: () => {
            const data = new Uint8ClampedArray(12 * 6 * 4);
            for (let i = 0; i < data.length; i += 4) {
              data[i] = 240;
              data[i + 1] = 240;
              data[i + 2] = 240;
              data[i + 3] = 255;
            }
            return { data };
          },
        }),
      };
    },
  };
  try {
    assert.equal(detectCardTone({ naturalWidth: 640, naturalHeight: 400 }), 'light');
    assert.equal(calls[0], 'canvas');
    // drawImage 的源矩形 y = 0.55 * 400 = 220，高 = 0.4 * 400 = 160
    assert.deepEqual(calls[1], [0, 220, 640, 160]);
  } finally {
    globalThis.document = prev;
  }
});

test('detectCardTone: getImageData 跨域抛错时安全回退 null', () => {
  const prev = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      getContext: () => ({
        drawImage: () => {},
        getImageData: () => {
          throw new Error('Tainted canvases may not be exported');
        },
      }),
    }),
  };
  try {
    assert.equal(detectCardTone({ naturalWidth: 640, naturalHeight: 400 }), null);
  } finally {
    globalThis.document = prev;
  }
});

/* 频道抽屉 aria-expanded 的源码守卫（node --test）
 *
 * 抽屉开合状态在 body class 上（手势、返回栈、按钮都收敛到两个 setter），
 * React 组件不持有这份状态。这里钉住「状态一变，setter 就把展开态同步给
 * 触发器按钮」——否则读屏用户只看到按钮标签，不知道抽屉是开是关。
 * 不 import core（它的求值会绑定全局事件），只做静态契约断言。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function setterBlock(src, fnName) {
  const at = src.indexOf(`export function ${fnName}(`);
  assert.ok(at >= 0, `未找到 ${fnName}`);
  const end = src.indexOf('\n}\n', at);
  return src.slice(at, end >= 0 ? end : undefined);
}

test('卡片页：setCardsDrawer 同步 aria-expanded 到 #cardsMenuBtn', () => {
  const block = setterBlock(read('../src/core/feeds.ts'), 'setCardsDrawer');
  assert.match(block, /classList\.toggle\('cards-drawer-open', on\)/);
  assert.match(block, /getElementById\('cardsMenuBtn'\)/);
  assert.match(block, /setAttribute\('aria-expanded', on \? 'true' : 'false'\)/);
});

test('文章页：setReaderDrawer 同步 aria-expanded 到 #readerMenuBtn', () => {
  const block = setterBlock(read('../src/core/reader.view.ts'), 'setReaderDrawer');
  assert.match(block, /classList\.toggle\('reader-drawer-open', on\)/);
  assert.match(block, /getElementById\('readerMenuBtn'\)/);
  assert.match(block, /setAttribute\('aria-expanded', on \? 'true' : 'false'\)/);
});

test('两个触发器都有初始 aria-expanded 与 aria-controls', () => {
  const cards = read('../src/views/CardsView.tsx');
  const reader = read('../src/views/ReaderView.tsx');
  assert.match(
    cards,
    /id="cardsMenuBtn"[\s\S]{0,160}aria-controls="cardsSide"[\s\S]{0,80}aria-expanded="false"/,
  );
  assert.match(
    reader,
    /id="readerMenuBtn"[\s\S]{0,160}aria-controls="readerSide"[\s\S]{0,80}aria-expanded="false"/,
  );
  // 被控元素真实存在
  assert.match(read('../src/views/CardsView.parts.tsx'), /id="cardsSide"/);
  assert.match(read('../src/views/ReaderView.parts.tsx'), /id="readerSide"/);
});

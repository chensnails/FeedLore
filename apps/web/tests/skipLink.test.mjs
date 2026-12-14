/* 键盘导航入口（skip link）的回归（node --test）
 *
 * 这个链接平时移出视口，只有键盘 Tab 到它才显形；点一下要把焦点交给
 * 当前可见视图的 <main> 并把内容区滚回顶部。错一格，读屏用户就会被留在
 * 顶栏或隐藏视图里，而视觉用户完全看不出来。这里用假 DOM 覆盖三条契约：
 *   1. 首屏把 href 从默认的 #readerView 校正到真实可见的视图；
 *   2. 点击聚焦的是可见视图的 main（不是隐藏的那个），并滚它的内容区；
 *   3. 视图切换后 href 跟着变，下次点击不会跳回旧视图。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { EVENT } from '../src/kernel/events.ts';
import { installSkipLink } from '../src/ui/skipLink.ts';

/** 造一个只带 skip link / 三视图容器的最小 DOM。 */
function fakeDom(t, { visible = 'readerView' } = {}) {
  // 同进程里其它测试 / UI 回归也会读 globalThis.window：用完必须还原，
  // 否则会污染后面 pnpm test 串起来的 jsdom 用例。
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const listeners = new Map();
  const winListeners = new Map();
  const views = ['readerView', 'cardsView', 'aiView'].map((id) => {
    const scrolled = { top: -1 };
    const main = {
      tag: 'main',
      scrollTo(o) {
        scrolled.top = o.top;
      },
    };
    const view = {
      id,
      hidden: id !== visible,
      focused: false,
      focusArgs: null,
      focus(o) {
        this.focused = true;
        this.focusArgs = o;
      },
      main,
      scrolled,
      querySelector(sel) {
        return sel.includes('main.') ? main : null;
      },
    };
    return view;
  });
  const link = {
    attrs: { href: '#readerView' },
    handlers: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    addEventListener(type, fn) {
      this.handlers[type] = fn;
    },
  };
  const find = (id) => views.find((v) => v.id === id) || (id === 'skipMain' ? link : null);
  globalThis.document = {
    getElementById: find,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    CustomEvent: class {
      constructor(type, opts) {
        this.type = type;
        this.detail = opts?.detail;
      }
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    scrollTo() {},
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });
  return { link, views, listeners };
}

test('首屏：href 校正到真实可见视图（账号偏好可能是卡片页）', (t) => {
  const { link } = fakeDom(t, { visible: 'cardsView' });
  installSkipLink();
  assert.equal(link.attrs.href, '#cardsView');
});

test('点击：聚焦可见视图容器，内容区回到顶部', (t) => {
  const { link, views } = fakeDom(t, { visible: 'aiView' });
  installSkipLink();
  let prevented = false;
  link.handlers.click({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true, '必须阻止默认跳转，否则浏览器跳到静态 href');
  const ai = views.find((v) => v.id === 'aiView');
  assert.equal(ai.focused, true, '焦点应落在 AI 页容器');
  assert.equal(ai.focusArgs.preventScroll, true);
  assert.equal(ai.scrolled.top, 0, '内容区应滚回顶部');
  const reader = views.find((v) => v.id === 'readerView');
  assert.equal(reader.focused, false, '隐藏视图不能被聚焦');
});

test('视图切换后：href 同步到新视图，再次点击落到新容器', (t) => {
  const { link, views } = fakeDom(t, { visible: 'readerView' });
  installSkipLink();
  assert.equal(link.attrs.href, '#readerView');
  const cards = views.find((v) => v.id === 'cardsView');
  cards.hidden = false;
  views.find((v) => v.id === 'readerView').hidden = true;
  globalThis.window.dispatchEvent(new globalThis.window.Event(EVENT.VIEW));
  assert.equal(link.attrs.href, '#cardsView');
  link.handlers.click({ preventDefault() {} });
  assert.equal(cards.focused, true);
});

/* 跳到主内容（键盘导航入口）
 *
 * index.html 里 <a id="skipMain"> 是页面第一个可聚焦元素，平时移出视口，
 * 只有键盘 Tab 到它时才显形。默认 href 指向 #readerView（首屏视图），但用户
 * 可能停在卡片页 / AI 页，静态 href 会跳到隐藏容器 —— 这里在点击时按
 * hidden 属性重新定位当前视图容器（三视图由一个 switchView 控制，任一时刻
 * 恰有一个不带 hidden），把焦点交给它并滚到内容顶部。
 *
 * 为什么不直接用 core 的 scrollActiveTop：这里是纯 DOM 增强，要在 React 挂载
 * 之前就可用，且只碰「可见容器 + 它的滚动区」，不引入 core 的状态依赖。
 */

import { EVENT, on } from '../kernel/events.ts';

/** 与 index.html 三视图容器 id 一致；顺序即首屏默认视图优先。 */
const VIEW_IDS = ['readerView', 'cardsView', 'aiView'] as const;

/** 当前可见的视图容器：hidden 属性由 switchView 互斥切换。 */
function visibleView(): HTMLElement | null {
  for (const id of VIEW_IDS) {
    const el = document.getElementById(id);
    if (el && !el.hidden) return el;
  }
  return null;
}

export function installSkipLink(): void {
  const link = document.getElementById('skipMain');
  if (!link) return;
  // 默认视图可能不是 reader（账号偏好记在 users.prefs.layout.tab），
  // 首屏脚本就把 href 校正到真实可见的那个，键盘用户不必先猜一次。
  const syncHref = () => {
    const v = visibleView();
    if (v) link.setAttribute('href', '#' + v.id);
  };
  syncHref();
  link.addEventListener('click', (ev) => {
    const view = visibleView();
    if (!view) return;
    ev.preventDefault();
    // 焦点落在外层视图容器：它在 index.html 里带 tabindex=-1 + aria-labelledby
    // （指向本页标题），是 skip link 的编程落点；read 屏从「主区 + 标题」开始。
    // 不在内部 <main> 上重复挂 tabindex —— 那会打乱滚动容器的 DOM 契约。
    if (typeof view.focus === 'function') view.focus({ preventScroll: true });
    // 内容区是独立滚动容器（文章 .reader-main / 卡片 main.wrap / AI .ex-wrap），
    // 滚它本身；window 那次兜底给窄屏没有独立容器的场合。
    const scroller =
      view.querySelector<HTMLElement>('main.reader-main, main.wrap, main.ex-wrap') || view;
    if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: 0 });
    else scroller.scrollTop = 0;
    window.scrollTo({ top: 0 });
  });
  // 视图切换后 href 要跟着变，否则下次点击又跳回旧视图。
  on(EVENT.VIEW, syncHref);
}

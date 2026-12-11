/* 笺川核心逻辑 · 移动端侧滑抽屉手势（文章页 / 卡片页共用）
 *
 * 从 reader.ts 抽出来：卡片页也有了频道抽屉，两页的手势规则一模一样，
 * 没有理由各写一份。差异只在「用哪个抽屉」——由 state.tab 决定：
 *   reader → #readerSide / #readerMask / body.reader-drawer-open
 *   cards  → #cardsSide  / #cardsMask  / body.cards-drawer-open
 * 开合状态仍由各自的模块持有（setReaderDrawer / setCardsDrawer），这里只负责手势本身。
 *
 * 规则（与原文章页手势一致）：
 * 未打开时，手指在阅读区域向右横滑即可「拖」出抽屉；
 * 已打开时，向左横滑即可收回；竖滑交给页面自己滚动，互不干扰。识别区比旧版 60px 左边缘宽，
 * 单手更易够到；同时做了一组冲突规避：
 *   - 宽屏并排布局（>720px）/ 其它页面没有抽屉，不拦截（避免误锁页面滚动）；
 *   - 设置 / 命令面板 / 任意模态弹层开着时不拦截；
 *   - 触摸点在可横向滚动的容器内（如 <pre> 代码块）时，让容器自己滚，不抢抽屉手势；
 *   - 关闭态下的左滑直接放弃，避免把抽屉反向误拉出。
 * ============================================================ */

import { isOn } from '../kernel/bridge.ts';
import { setCardsDrawer } from './feeds.ts';
import { setReaderDrawer } from './reader.ts';
import { state } from './state.ts';

const THRESH = 48; // 松手判定开 / 关的最小位移（px）
const drawerMode = () =>
  window.innerWidth <= 720 ||
  window.matchMedia('(max-height: 500px) and (pointer: coarse)').matches;

/** 当前页面用哪套抽屉；不是带抽屉的页面则返回 null */
function target(): DrawerTarget | null {
  if (state.tab === 'cards') {
    return {
      sideId: 'cardsSide',
      maskId: 'cardsMask',
      cls: 'cards-drawer-open',
      set: setCardsDrawer,
    };
  }
  if (state.tab === 'reader') {
    return {
      sideId: 'readerSide',
      maskId: 'readerMask',
      cls: 'reader-drawer-open',
      set: setReaderDrawer,
    };
  }
  return null;
}

const SIDE_W = () =>
  sideOf(active)?.getBoundingClientRect().width || Math.min(272, window.innerWidth * 0.84);

/** 任意模态是否已打开：桥状态是快路径，语义 DOM 兜住 CardDetail / DetailSheet / Dropdown / Lightbox。
 *  SettingsModal / ConfirmDialog 关闭后 DOM 仍在、hidden 挂在祖先上，必须查 closest('[hidden]')。 */
const MODAL_SEL = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
function anyModalOpen(): boolean {
  if (isOn('settingsOpen') || isOn('cmdkOpen') || isOn('confirmOpen')) return true;
  return Array.from(document.querySelectorAll(MODAL_SEL)).some((el) => !el.closest('[hidden]'));
}

/** target() 描述当前页面用哪套抽屉：两侧面板 id、body 上的开合类名、开合 setter。 */
interface DrawerTarget {
  sideId: string;
  maskId: string;
  cls: string;
  set: (open: boolean) => void;
}

const sideOf = (t: DrawerTarget | null) => (t ? document.getElementById(t.sideId) : null);
const maskOf = (t: DrawerTarget | null) => (t ? document.getElementById(t.maskId) : null);
let x0 = 0,
  y0 = 0,
  dragging = false,
  decided = false,
  dir = 0;
let active: DrawerTarget | null = null;
let cleanupTimer: ReturnType<typeof setTimeout> | null = null;

function clearDragStyles(cur: DrawerTarget) {
  const side = sideOf(cur);
  if (side) {
    side.style.transition = '';
    side.style.transform = '';
    side.style.visibility = '';
  }
  const mask = maskOf(cur);
  if (mask) {
    mask.style.opacity = '';
    mask.style.visibility = '';
  }
}

/** px = 抽屉已滑出的像素（0=关，抽屉宽=开）→ 换算成 translateX 百分比 */
function place(px: number) {
  const w = SIDE_W();
  px = Math.max(0, Math.min(w, px));
  const pct = px / w;
  const side = sideOf(active);
  if (side) {
    // 收起态由 CSS 设了 visibility:hidden（不能占 Tab 序）；拖出来的过程还没加 open 类，
    // 得在这里临时放开，否则跟手时抽屉是空的。
    side.style.visibility = 'visible';
    side.style.transform = `translateX(${(-104 + pct * 104).toFixed(2)}%)`;
  }
  const mask = maskOf(active);
  if (mask) {
    mask.style.visibility = 'visible';
    mask.style.opacity = String(pct);
  }
}

/** 触摸点是否落在可横向滚动的容器内（如 <pre> 代码块）：是则把横滑让给容器，不抢抽屉手势 */
function inHorizontalScroller(el: EventTarget | null) {
  let n = el instanceof Element ? el : null;
  while (n && n.nodeType === 1 && n !== document.body) {
    // 主内容区是纵向滚动容器；少量布局溢出会让其 overflow-x 计算为 auto，
    // 不能因此屏蔽整篇文章的抽屉手势。内部真正的横向滚动区仍优先处理。
    if (n.matches('.reader-main, #cardsRoot > main.wrap')) return false;
    if (n.scrollWidth > n.clientWidth + 1) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll' || ox === 'overlay') return true;
    }
    n = n.parentElement;
  }
  return false;
}

document.addEventListener(
  'touchstart',
  /** @param {*} [ev] */ (ev) => {
    const t = ev.touches && ev.touches[0];
    if (!t) return;
    // 宽屏并排布局 / 当前页面没有抽屉，不拦截（避免误锁页面滚动）
    const cur = drawerMode() ? target() : null;
    if (!cur) {
      dragging = false;
      active = null;
      return;
    }
    if (anyModalOpen()) {
      dragging = false;
      active = null;
      return;
    }
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      cleanupTimer = null;
      if (active) clearDragStyles(active);
    }
    const open = document.body.classList.contains(cur.cls);
    // 触摸点在可横向滚动容器里时，让容器自己滚，不抢手势
    if (!open && inHorizontalScroller(ev.target)) {
      dragging = false;
      return;
    }
    x0 = t.clientX;
    y0 = t.clientY;
    dragging = true;
    decided = false;
    dir = 0;
    active = cur;
  },
  { passive: true },
);

document.addEventListener(
  'touchmove',
  /** @param {*} [ev] */ (ev) => {
    if (!dragging || !active) return;
    const t = ev.touches && ev.touches[0];
    if (!t) return;
    const dx = t.clientX - x0,
      dy = t.clientY - y0;
    if (!decided) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; // 等方向明确
      if (Math.abs(dy) > Math.abs(dx)) {
        dragging = false;
        return;
      } // 竖滑 → 不接管
      decided = true;
      dir = dx >= 0 ? 1 : -1;
      const open = document.body.classList.contains(active.cls);
      // 关闭态只接受「右滑拉出」；左滑直接放弃，避免把抽屉反向误拉出
      if (!open && dir < 0) {
        dragging = false;
        return;
      }
      const side0 = sideOf(active);
      if (side0) side0.style.transition = 'none'; // 跟手期间关掉过渡
    }
    if (dir > 0)
      place(Math.max(0, dx)); // 从 0 滑出
    else place(SIDE_W() + dx); // 已开 → 从满位左收（dx 为负）
    if (ev.cancelable) ev.preventDefault(); // 拦掉默认横滑 / 回弹
  },
  { passive: false },
);

document.addEventListener(
  'touchend',
  /** @param {*} [ev] */ (ev) => {
    if (!dragging || !active) return;
    dragging = false;
    if (!decided) return; // 只是轻点，没拖动
    const t = ev.changedTouches && ev.changedTouches[0];
    if (!t) return;
    const cur = active;
    const dx = t.clientX - x0;
    const open =
      dir > 0
        ? dx >= THRESH // 右滑够距 → 开
        : !(dx <= -THRESH); // 左滑够距 → 关，否则维持开
    const sideEl = sideOf(cur);
    if (sideEl) {
      sideEl.style.transition = ''; // 恢复过渡，交给 CSS 吸附
      sideEl.style.transform = open ? 'translateX(0%)' : 'translateX(-104%)';
    }
    const maskEl = maskOf(cur);
    if (maskEl) maskEl.style.opacity = open ? '1' : '0';
    cur.set(open); // 类切换 + 页面滚动锁
    // 吸附动画结束后把内联样式交还给 CSS，避免后续用按钮开关时内联值压住类样式
    cleanupTimer = setTimeout(() => {
      clearDragStyles(cur);
      if (active === cur) active = null;
      cleanupTimer = null;
    }, 300);
  },
  { passive: true },
);

document.addEventListener(
  'touchcancel',
  () => {
    if (active) clearDragStyles(active);
    dragging = false;
    decided = false;
    active = null;
  },
  { passive: true },
);

/* 移动端浮层历史栈：把「返回手势」借给弹层（v3.1）。
 *
 * 手机上的返回手势（Android 返回 / iOS 侧滑）不是按键事件，页面收不到任何 keydown，
 * 唯一能感知的信号是 popstate。而笺川只写 replaceState（见 util.hash.ts：文章不进历史，
 * 否则读完 20 篇要按 20 次后退），历史里永远只有一条 —— 浮层开着时返回就等于离开页面，
 * standalone PWA 里直接退出应用。
 *
 * 所以浮层打开时「借」一条历史（pushState），关闭时还回去（history.back()）：
 *   - 用户点 × / 遮罩 / Esc 关闭 → releaseLayer() 清账并 back 掉那条
 *   - 用户手势返回 → popstate 关最上层（调它注册的 close）
 * 自己 back 出来的那一发 popstate 用 selfBack 计数吞掉，不能再关第二层。
 *
 * 只在 coarse pointer（触屏）上启用：桌面按后退仍应是「回上一页」，
 * 不该变成「关弹窗」——那会把网页的导航语义整个改掉。
 */

interface Layer {
  token: number;
  close: () => void;
}

const layers: Layer[] = [];
const layerPops = new WeakSet<Event>();
/** 浮层消费的返回事件不应同时触发视图导航。 */
export const isLayerPop = (event: Event) => layerPops.has(event);
let seq = 0;
/** 我们自己调 history.back() 时置位：那一发 popstate 只用来清账 */
let selfBack = 0;
/** 已发出、还没等到对应 popstate 的 back 次数 */
let awaitingBack = 0;
/* 关浮层与「马上又打开」常只隔几十毫秒（切频道后立刻点菜单、关掉设置又点详情），
 * 而 history.back() 是异步的：它还没落地就 pushState 压新条目，back 会把**新条目**
 * 弹掉，历史指针错位；紧接着到达的 popstate 还会把刚打开的浮层又关一次。
 * 所以 back 未落地时不开新条目，先把 push 排到这发 popstate 之后（60ms 兜底），
 * 保证「先退后进」：历史长度不膨胀，也不会误关。 */
let queuedPush: (() => void) | null = null;

function flushQueuedPush() {
  const fn = queuedPush;
  queuedPush = null;
  if (fn) fn();
}

/** 触屏 + 支持 History API 才压历史 */
function enabled(): boolean {
  try {
    if (typeof history === 'undefined' || typeof history.pushState !== 'function') return false;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(pointer: coarse)').matches;
  } catch (_) {
    return false;
  }
}

/** 压一层：返回栈顶时先调 close 把浮层关掉。返回的 token 交给 releaseLayer 清账。 */
export function pushLayer(close: () => void): number {
  const token = ++seq;
  if (!enabled()) return token;
  layers.push({ token, close });
  const write = () => {
    try {
      /* 关浮层时的 history.back() 会让浏览器「恢复」上一条历史记录的滚动位置 ——
       * 它连固定容器内部的滚动一起还原（实测：频道抽屉滚到 1344px，切频道收起后
       * 位置被抹回 0，重新打开就回到顶部）。笺川的滚动全由自己管（置顶 / 抽屉记忆 /
       * 篇内位置），关掉这条隐式恢复，避免它和我们的恢复互相覆盖。 */
      if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
      history.pushState({ ...(history.state || {}), fl: token }, '');
    } catch (_) {
      /* 沙箱 / 隐私模式禁写历史：退化成「返回照旧离开页面」，不影响浮层本身 */
    }
  };
  if (awaitingBack > 0) {
    queuedPush = write;
    // 兜底：某些环境 back 不产生 popstate（或那一发被别处消费），别让浮层的历史条目永远欠着
    setTimeout(() => {
      if (queuedPush === write) {
        awaitingBack = 0;
        flushQueuedPush();
      }
    }, 60);
    return token;
  }
  write();
  return token;
}

/** 浮层被 UI 主动关掉（× / 遮罩 / Esc / 代码里 setX(false)）：把借来的历史还回去。
 *  已经被 popstate 关掉的那层不在栈里，直接返回，不会重复 back。 */
export function releaseLayer(token: number) {
  const i = layers.findIndex((l) => l.token === token);
  if (i < 0) return;
  const top = i === layers.length - 1;
  layers.splice(i, 1);
  // 只有栈顶才还历史：中间层被关掉时它的历史条目已经错位，
  // 再 back 会把下面那层误关掉（浮层嵌套极少，宁可留一条空记录）
  if (!top) return;
  selfBack += 1;
  awaitingBack += 1;
  try {
    history.back();
  } catch (_) {
    selfBack -= 1;
    awaitingBack -= 1;
    flushQueuedPush();
  }
}

window.addEventListener('popstate', (event) => {
  if (selfBack > 0) {
    layerPops.add(event);
    selfBack -= 1;
    if (awaitingBack > 0) awaitingBack -= 1;
    flushQueuedPush();
    return;
  }
  const top = layers.pop();
  if (top) {
    layerPops.add(event);
    top.close();
  }
});

/** 测试 / 诊断用：当前栈里还有几层 */
export function layerCount(): number {
  return layers.length;
}

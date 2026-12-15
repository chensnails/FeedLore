/* 笺川核心逻辑 · 文章页：置顶目标 / 手风琴 / 篇内阅读位置 / 深链恢复 / 展开收起 / 条目状态。
 * 从 reader.ts 抽出：这些都是「围绕某一篇文章」的状态与交互，共用同一份置顶目标，
 * 与加载 / 滚动定位（reader.flow.ts）通过少量 import 组合。
 * ============================================================ */

import { EVENT, emit, on } from '../kernel/events.ts';
import { readFeedsQuery, writeFeedsQuery } from '../kernel/query.ts';
// feeds.ts 只依赖 state / util / kernel，不反向 import 本文件，无循环依赖
import { render } from './feeds.ts';
import {
  findArtItemEl,
  loadReader,
  PIN_SCROLL_KEYS,
  readerPendingReset,
  readerScroller,
  renderReader,
  scrollReaderToArt,
} from './reader.flow.ts';
import { layoutPref, setLayout, state } from './state.ts';
import type { Card, EntityId, EntryFlagPatch } from './types.ts';
import { apiFetch, httpError, toast, writeHash } from './util.ts';

/* 当前「置顶目标」：由展开 / 收起 / 深链恢复写入；加载与滚动定位（reader.flow.ts）
 * 只在时间窗内读它做重校，用户一动手就由 clearReaderPin 作废。 */
export let readerPinnedId: EntityId | null = null;
export let readerPinnedAt = 0;

export function clearReaderPin() {
  readerPinnedId = null;
  readerPinnedAt = 0;
}

/** 等条件成立：以列表重绘 / 视图切换事件为主，100ms 心跳只作兜底。
 *  旧写法是 25ms 一轮的固定轮询（最长 5s = 200 次定时回调）；深链恢复、
 *  展开确认都走这里，改事件驱动后主线程少一大串空转定时器。 */
function waitUntil(ok: () => boolean, maxMs: number): Promise<void> {
  if (ok()) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(beat);
      clearTimeout(deadline);
      stopReader();
      stopView();
      resolve();
    };
    const tick = () => {
      if (ok()) finish();
    };
    const stopReader = on(EVENT.READER, tick);
    const stopView = on(EVENT.VIEW, tick);
    const beat = setInterval(tick, 100);
    const deadline = setTimeout(finish, maxMs);
  });
}

/* ---------- 手风琴模式 ---------- */
export let accordionOn = layoutPref.accordion;
export function readerAccordionOn() {
  return accordionOn;
}
export function readerToggleAccordion() {
  accordionOn = !accordionOn;
  setLayout('accordion', accordionOn); // 按账号持久化
  renderReader();
  toast(accordionOn ? '已开启单篇展开' : '已改为可同时展开多篇');
}

/* ---------- 篇内阅读位置（刷新 / 深链回到同一篇时恢复） ----------
 * 地址栏 hash 只记到文章 id，刷新后 restoreReaderArt 一律从标题开始 ——
 * 长文读一半刷新（手机上更常见：PWA 被系统回收后重开）就得重新找。
 * 这里按文章记「标题行已滚出视口多少」，放本机 localStorage：
 *   · 同一浏览器换标签 / 重开 PWA 仍接得上；旧版会话级 v1 首次读取时迁移过来；
 *   · 只给 hash 恢复用；从列表点一篇仍然置顶，不改变既有入口策略；
 *   · 偏移按文章高度 clamp，正文和图片异步撑开也不会滚到文章外。 */
const READ_POS_KEY = 'feedlore.readPos.v2';
const READ_POS_LEGACY_KEY = 'feedlore.readPos.v1';
const READ_POS_MAX = 60; // 最多记 60 篇，够覆盖一次连续阅读，又不让本地存储无限长
const READ_POS_MIN = 24; // 还在标题附近不值得恢复（否则等于把「置顶」又挪了一下）
let readPosCache: Record<string, unknown> | null = null;

function readPosMap(): Record<string, unknown> {
  if (readPosCache) return readPosCache;
  try {
    let raw = localStorage.getItem(READ_POS_KEY);
    // 旧版是会话级存储：迁移一次即可，别让已经读了一半的长文在新版里丢掉位置。
    if (!raw) {
      const legacy = sessionStorage.getItem(READ_POS_LEGACY_KEY);
      if (legacy) {
        const parsedLegacy: unknown = JSON.parse(legacy);
        if (parsedLegacy && typeof parsedLegacy === 'object') {
          localStorage.setItem(READ_POS_KEY, legacy);
          sessionStorage.removeItem(READ_POS_LEGACY_KEY);
          raw = legacy;
        }
      }
    }
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    readPosCache = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch (_) {
    readPosCache = {};
  }
  return readPosCache ?? {};
}

function persistReadPos() {
  try {
    localStorage.setItem(READ_POS_KEY, JSON.stringify(readPosMap()));
  } catch (_) {
    /* 隐私模式 / 配额满：忽略 */
  }
}

function readSavedOffset(id: EntityId) {
  const v = readPosMap()[String(id)];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function saveReadPos(id: EntityId, offset: number) {
  const map = readPosMap();
  map[String(id)] = Math.round(offset);
  const keys = Object.keys(map);
  if (keys.length > READ_POS_MAX) {
    for (const k of keys.slice(0, keys.length - READ_POS_MAX)) delete map[k];
  }
  persistReadPos();
}

function dropReadPos(id: EntityId) {
  const map = readPosMap();
  if (!(String(id) in map)) return;
  delete map[String(id)];
  persistReadPos();
}

/** 滚动时记下「当前顶到视口上沿的那一篇」读到了哪里。
 *  取顶边已越过容器上沿的最后一篇：手风琴下就是正在读的那篇；多篇展开时
 *  也仍然对应用户视线所在的位置。只记真正读到正文里的偏移（≥ READ_POS_MIN）。 */
function rememberReadingPos() {
  if (state.tab !== 'reader' || readerPinnedId != null) return; // 置顶/恢复自己写的 scrollTop 不算阅读位置
  const main = readerScroller();
  if (!main) return;
  const mainTop = main.getBoundingClientRect().top;
  const items = Array.from(document.querySelectorAll<HTMLElement>('#readerList .art-item'));
  /* 列表项按文档顺序竖排，顶边单调：二分找「顶边已越过视口上沿的最后一篇」。
     原来每次停滚都要逐条读 rect（上百条 = 上百次强制布局），现在只测 log2(n) 次。 */
  let lo = 0;
  let hi = items.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = items[mid];
    if (!el) break;
    if (el.getBoundingClientRect().top <= mainTop + 2) {
      at = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const pick: HTMLElement | null = at >= 0 ? (items[at] ?? null) : null;
  // 二分只看顶边：at 已是「顶边越过上沿的最后一条」，若它整条已滚出视口，
  // 下一条的顶边必然还在 mainTop+2 之外 —— 视口里此刻没有任何一篇的正文。
  // 旧补偿挪到 at+1 会算出负 offset 走 dropReadPos，把用户实际读到的位置清掉。
  if (pick && pick.getBoundingClientRect().bottom <= mainTop) return;
  if (!pick) return;
  const id = pick.dataset.id;
  if (!id) return;
  const offset = Math.round(mainTop - pick.getBoundingClientRect().top);
  if (offset >= READ_POS_MIN) saveReadPos(id, offset);
  else dropReadPos(id); // 回到标题附近 = 从头读，别在下次刷新时把人拽回中间
}
let readPosTimer: ReturnType<typeof setTimeout> | null = null;
document.addEventListener(
  'scroll',
  /** @param {*} [ev] */ (ev) => {
    const main = readerScroller();
    if (!main || ev.target !== main || readPosTimer) return;
    readPosTimer = setTimeout(() => {
      readPosTimer = null;
      rememberReadingPos();
    }, 250);
  },
  { capture: true, passive: true },
);

/** 恢复篇内位置：只动 .reader-main，按实际布局逐次逼近。
 *  正文/图片是异步到达的，单次测量可能偏 —— 初始两帧对齐，之后每次图片
 *  加载完再对齐一次（3 秒内）；用户一动手就彻底停手。
 */
function restoreReaderOffset(id: EntityId, offset: number) {
  const main = readerScroller();
  if (!main) return;
  const want = String(id);
  let cancelled = false;
  const timers: ReturnType<typeof setTimeout>[] = [];

  const cleanup = () => {
    cancelled = true;
    for (const t of timers) clearTimeout(t);
    timers.length = 0;
    document.removeEventListener('wheel', onUser, true);
    document.removeEventListener('touchmove', onUser, true);
    document.removeEventListener('keydown', onUser, true);
    document.removeEventListener('pointerdown', onUser, true);
  };
  const onUser = (ev: Event) => {
    if (ev.type === 'keydown') {
      if (!(ev instanceof KeyboardEvent) || !PIN_SCROLL_KEYS.has(ev.key)) return;
    }
    cleanup();
  };

  const place = () => {
    if (cancelled || state.tab !== 'reader') return;
    const el = findArtItemEl(want);
    if (!el) return;
    const mr = main.getBoundingClientRect();
    const itemTop = main.scrollTop + (el.getBoundingClientRect().top - mr.top);
    // 最多滚到「文章底部还留六成屏」的位置，短文不会被顶出视口
    const limit = Math.max(0, itemTop + el.offsetHeight - Math.round(main.clientHeight * 0.6));
    const max = Math.max(0, main.scrollHeight - main.clientHeight);
    const target = Math.max(0, Math.min(itemTop + offset, limit, max));
    if (Math.abs(main.scrollTop - target) > 1) main.scrollTop = target;
  };

  document.addEventListener('wheel', onUser, { capture: true, passive: true });
  document.addEventListener('touchmove', onUser, { capture: true, passive: true });
  document.addEventListener('keydown', onUser, true);
  document.addEventListener('pointerdown', onUser, true);

  place();
  requestAnimationFrame(() => {
    if (!cancelled) place();
  });
  /* 展开是 React 异步提交：首帧量到的可能还是收起行（行高小 → clamp 把人停在
   * 文章上方）。后台标签页 / PWA 被系统恢复时 rAF 根本不跑，只靠上面那一帧会
   * 一直停在错误位置 —— 再用定时器逼近几次，3 秒内收敛，期间用户一动手即停。 */
  for (const delay of [60, 200, 600, 1200, 2400]) {
    timers.push(
      setTimeout(() => {
        if (!cancelled) place();
      }, delay),
    );
  }
  const el = findArtItemEl(want);
  if (el)
    for (const img of el.querySelectorAll('img'))
      img.addEventListener('load', () => {
        if (!cancelled) place();
      });
  timers.push(setTimeout(cleanup, 3000));
}

/* ---------- 文章展开 / 置顶 ---------- */

export async function expandReaderArt(id: EntityId) {
  /* 手风琴（默认开启）：展开这一条之前会把其它展开的收掉。
   * 滚动策略（修正「切换文章后新文章不从顶部开始」的老问题）：
   * 进入一篇文章 = 它的标题行对齐滚动容器顶部（sticky 工具条下方）——
   * 读完当前篇、切到另一篇，就从新文章的开头接着读。
   * 旧实现是「点哪停哪」的锚点补偿：展开后把目标补滚回点击时的位置。
   * 那条策略与「进入即置顶」互斥 —— 点了列表中段的一篇，视口停在那儿，
   * 新文章的开头反而落在视口下半屏，读起来像「跳进文章中间」。
   * 现在统一为：进入即置顶（收起其它篇造成的位移由这次主动滚动一并抵消），
   * 点上方一篇与点下方一篇走同一条路径，行为一致。 */
  if (accordionOn) {
    for (const openId of Array.from(state.rdExpanded)) {
      if (String(openId) !== String(id)) state.rdExpanded.delete(openId);
    }
  }

  state.rdExpanded.add(id);
  renderReader();
  markEntryRead(id); // 展开了就算读过了
  writeHash('#reader/art/' + id); // 地址栏留当前篇（刷新/回来据此恢复）

  // 置顶：等 DOM 提交后按实际布局把这一篇顶到内容区顶部（详见 scrollReaderToArt）
  readerPinnedId = id;
  readerPinnedAt = Date.now();
  scrollReaderToArt(id);

  if (state.rdBody.has(id) || state.rdBodyErr.has(id)) return;
  await fetchReaderBody(id);
  renderReader();
  // 正文是异步到达的，插入后列表布局会变 —— 再对准一次，避免停在偏移处。
  // 只在真正改变布局的这里做（而不是挂进 renderReader 全局）。
  scrollReaderToArt(id);
}

async function fetchReaderBody(id: EntityId) {
  try {
    const res = await apiFetch('/api/entries/' + encodeURIComponent(id));
    if (!res.ok) throw await httpError(res);
    state.rdBody.set(id, await res.json());
    state.rdBodyErr.delete(id);
  } catch (_) {
    state.rdBodyErr.add(id);
  }
}

/** 按 id 取一条（返回 Card 全字段，含真实 feedId）。
 *  给「只有条目 id、且这条多半不在任何已加载列表里」的入口用——探索页引用卡点开
 *  直接进正文弹层。列表是时间分页的（频道动辄几千条），靠翻页按 id 定位走不通；
 *  这里只要一次详情请求，深度无关。
 *  被删 / 无权 → null；其它错误往上抛，由调用方给提示。 */
export async function readerEntryCard(id: EntityId): Promise<Card | null> {
  const res = await apiFetch('/api/entries/' + encodeURIComponent(id));
  if (res.status === 404) return null;
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as Card;
}

/** 单篇手动重新抓取的超时：RSS 回源 25s + 全文抓取 20s，给足余量但不无限挂。 */
const ENTRY_REFRESH_TIMEOUT_MS = 120_000;

/** 卡面上属于「内容」的字段：单篇重抓后要跟着换，标记与顺序不在其列。 */
const CARD_CONTENT_FIELDS = [
  'name',
  'desc',
  'size',
  'tags',
  'aiTags',
  'link',
  'pwd',
  'links',
  'image',
  'images',
  'bodyJson',
  'bodyVersion',
  'sourceUrl',
  'date',
  'feedId',
  'feedName',
] as const;

/**
 * 刷新返回的详情 → 覆盖两页列表里同 id 卡片的「内容类」字段。
 *
 * 为什么不是重拉列表：列表是时间分页的（频道动辄几千条），重拉会丢掉用户已经
 * 翻出来的位置，也会把点开即已读这类乐观更新冲掉。这里只按 id 找到那一个对象、
 * 展开覆盖内容字段，数组顺序与下标完全不动。
 * 标记态（已读 / 收藏）一律以列表现值为准 —— 列表可能刚做过乐观更新还没回写，
 * 拿服务端详情覆盖会闪一下。
 */
function replaceCardFieldsInLists(id: EntityId, detail: Record<string, unknown>): void {
  const key = String(id);

  const patch: Record<string, unknown> = {};
  for (const f of CARD_CONTENT_FIELDS) if (f in detail) patch[f] = detail[f];

  const swap = (list: Card[]): { next: Card[]; changed: boolean } => {
    const idx = list.findIndex((x) => String(x.id) === key);
    if (idx < 0) return { next: list, changed: false };
    const cur = list[idx]!;
    // 所有内容字段都相等就不换引用，避免无意义重渲染
    const same = Object.keys(patch).every(
      (k) => JSON.stringify((cur as Record<string, unknown>)[k]) === JSON.stringify(patch[k]),
    );
    if (same) return { next: list, changed: false };
    const arr = list.slice();
    arr[idx] = { ...cur, ...patch } as Card;
    return { next: arr, changed: true };
  };

  const rd = swap(state.rdEntries);
  if (rd.changed) state.rdEntries = rd.next;
  const cards = swap(state.entries);
  if (cards.changed) state.entries = cards.next;
}

/**
 * 单篇「重新抓取」：服务端只改这一条的内容字段。
 * 这里做两件事：
 *  1) 换掉正文缓存（当前展开的那篇立刻显示新正文）；
 *  2) **按 id 原位替换两页列表里的那张卡片**（封面图 / 摘要 / 大小 / 标签 / 链接），
 *     否则刷新完回到列表，卡面还是旧图 —— 用户会以为没生效。
 * 顺序（数组下标）与已读 / 收藏等标记都不动：只换那一个对象的字段，不重排也不重拉列表。
 * 服务端已对同一 (用户, 条目) 做并发去重，前端按钮仍会独立防重复点击。
 */
export async function readerRefreshEntry(id: EntityId) {
  const res = await apiFetch('/api/entries/' + encodeURIComponent(id) + '/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    timeoutMs: ENTRY_REFRESH_TIMEOUT_MS,
  });
  if (!res.ok) throw await httpError(res);
  const payload = await res.json();
  const detail = payload.entry;
  state.rdBody.set(id, detail);
  state.rdBodyErr.delete(id);
  // 列表卡片按 id 原位换字段（见 replaceCardFieldsInLists：只换那一个对象的字段，
  // 不重排顺序、不重拉列表、不碰已读与收藏）。
  replaceCardFieldsInLists(id, detail);
  renderReader();
  render(); // 卡片墙也要跟着重绘，否则切回卡片页看到的是旧封面
  return payload as {
    ok: true;
    id: string;
    changed: boolean;
    images: number;
    refreshedAt: string;
    entry: import('./types.ts').EntryDetail;
  };
}

/** 正文加载失败的「重试」：清掉错误标记再拉一次；成功后会解除展开体里的错误提示 */
export async function readerRetryBody(id: EntityId) {
  if (!state.rdBodyErr.has(id)) return;
  state.rdBodyErr.delete(id);
  renderReader();
  await fetchReaderBody(id);
  renderReader();
  scrollReaderToArt(id);
}

/** 翻页失败后的「重试」：错误标记就是自动加载的刹车，重试前先松开 */
export function readerRetryMore() {
  state.rdLoadMoreErr = false;
  return loadReader();
}

/** 空态 / 错误态上的「再试一次」：整个列表重置重拉 */
export function readerReload() {
  return loadReader({ reset: true });
}

export function collapseReaderArt(id: EntityId) {
  state.rdExpanded.delete(id);
  // 收起后不再有「置顶目标」：否则列表变动时的重校会一直把这一条往回顶
  if (String(readerPinnedId) === String(id)) clearReaderPin();
  renderReader();
  writeHash('#reader'); // 收起后地址栏回到「文章」页，不再指着一篇
  dropReadPos(id); // 收起了就是没在读，别在下次刷新时恢复这一篇的中间位置
  /* 正文一塌陷视口常停在空白处：把标题行钉回吸顶条下方。
   * 走和展开同一条收敛路径（只动 .reader-main），不用原生 scrollIntoView
   * （那会连带滚所有祖先容器，且在旧布局里测量）。
   * 顺手立一个置顶标记：不是为了让翻页重校，而是让用户一动手就打断这 12 帧修正。 */
  readerPinnedId = id;
  readerPinnedAt = Date.now();
  scrollReaderToArt(id);
}

export function readerToggleArt(id: EntityId) {
  if (state.rdExpanded.has(id)) collapseReaderArt(id);
  else expandReaderArt(id);
}

export function readerCollapseAll() {
  for (const id of state.rdExpanded) dropReadPos(id);
  state.rdExpanded.clear();
  clearReaderPin(); // 全部收起 → 没有置顶目标
  renderReader();
  toast('已全部收起');
}

const FLASH_MS = 1500; // 高亮停留时长（与 style.css 的 artFlash 对齐）
const FOCUS_MAX_PAGES = 8; // 为目标文章最多往后翻几页：再远就不该假装找得到

/** 把某篇文章「指给用户看」：滚到它并让文章框闪一下（卡片页 → 文章页的落点指示）。
 *  列表是分页的，目标可能不在首屏 —— 往后翻若干页找，翻不到就明说，不静默。
 *  高亮走 state.rdFlashId 而不是直接给 DOM 加类：阅读页整棵列表由 React 渲染，
 *  任何一次重绘都会按自己算出的 className 覆盖掉手写上去的类。
 */
export async function focusReaderArt(id: EntityId) {
  const want = String(id);
  // 目标文章可能正赶上一次在途加载（switchView 的自动加载 / jumpToFeed 排队的重置）。
  // 此刻列表还是旧的甚至空的，直接找会误判「找不到」。加载是串行的（rdLoading 一次性封锁），
  // 轮询到它落地再找即可；最多等约 5s，避免极端情况下死等。
  await waitUntil(() => !state.rdLoading, 5000);
  let el = findArtItemEl(want);
  for (let i = 0; !el && i < FOCUS_MAX_PAGES && state.rdHasMore; i++) {
    await loadReader();
    el = findArtItemEl(want);
  }
  if (!el) {
    toast('这条不在该频道最近的内容里，已跳到频道列表');
    return false;
  }
  state.rdFlashId = want;
  renderReader();
  /* 卡片页「在文章页查看」= 一次到位：直接展开并置顶。
   * expandReaderArt 负责收起其它篇、标已读、写 hash、置顶（直写 scrollTop）；
   * 旧实现只把一条**收起**的行滚到视口中间，用户还得再点一次才看到文章，
   * 而且用的是原生 scrollIntoView —— 会连带滚所有祖先容器。 */
  await expandReaderArt(want);
  /* 展开可能被随后落地的重置重载清掉（列表整体换一遍，rdExpanded 一起清空）。
     用户点「在文章页查看」要的结果是「看到这篇的正文」，所以等加载彻底安静后确认一次：
     目标还在列表里就补展开；换成别的频道（目标已不在）则说明是用户的新意图，不抢。
     这道确认是给入口竞态兜底，不替代 jumpToFeed 里「只发一次首屏请求」的修正。 */
  await waitUntil(() => !state.rdLoading && !readerPendingReset, 5000);
  if (
    !state.rdExpanded.has(want) &&
    state.rdEntries.some(/** @param {*} [e] */ (e) => String(e.id) === want)
  ) {
    await expandReaderArt(want);
  }
  setTimeout(() => {
    if (state.rdFlashId !== want) return; // 期间又跳了别处，交给那一次去收
    state.rdFlashId = null;
    renderReader();
  }, FLASH_MS);
  return true;
}

/** 已读 / 未读 / 收藏 */

/** 从地址栏 hash 恢复某一篇（刷新 / 从别处回来的深链）：
 *  等列表落地、必要时往后翻页找到它，然后展开并**置顶**——
 *  与「点下一篇进入一篇文章」的滚动策略一致：谁进来都从文章开头看起。
 */
export async function restoreReaderArt(id: EntityId) {
  const want = String(id);
  await waitUntil(() => !state.rdLoading, 5000);
  let el = findArtItemEl(want);
  for (let i = 0; !el && i < FOCUS_MAX_PAGES && state.rdHasMore; i++) {
    await loadReader();
    el = findArtItemEl(want);
  }
  if (!el) {
    /* hash 深链常来自 popstate：事件到得比列表重拉早，此刻目标还没进 DOM，
       上面那轮翻页也就扑空了。给列表一个落地的窗口再找一次——
       真不在列表里（被筛选掉 / 已删）才放弃，别把「稍后到」误判成「找不到」。 */
    await waitUntil(() => !!findArtItemEl(want), 3000);
    el = findArtItemEl(want);
  }
  if (!el) return false;
  const saved = readSavedOffset(want);
  await expandReaderArt(want);
  /* 深链可能来自 hashchange/popstate（真浏览器切 hash 不重载页面）：此时 switchView
     的首屏 loadReader({reset:true}) 和这次展开会交错，落地后把 rdExpanded 整批清掉，
     表现为地址栏指着一篇、列表里却只有收起的行。与 focusReaderArt 同一套兜底：
     等加载与排队重置都安静后再确认一次，目标还在列表里就补展开。 */
  await waitUntil(() => !state.rdLoading && !readerPendingReset, 5000);
  if (
    !state.rdExpanded.has(want) &&
    state.rdEntries.some(/** @param {*} [e] */ (e) => String(e.id) === want)
  ) {
    await expandReaderArt(want);
  }
  /* 同一篇刷新/重开：回到上次读到的位置（正文已落地、布局稳定后再对）。
   * 换了一篇时 saveReadPos 里根本没有它的记录，仍然走「进入即置顶」。 */
  if (saved != null && saved >= READ_POS_MIN) {
    // 先放开置顶：否则展开时那条收敛循环还在往回写 scrollTop，恢复会被拖回标题
    clearReaderPin();
    restoreReaderOffset(want, saved);
  }
  return true;
}
/** 就地换掉一条条目（不改原对象）：列表项是 React.memo 的，
 *  引用不变就不会重绘，所以状态变化必须产出新对象。返回替换后的那条。 */
function replaceEntry(list: Card[], idx: number, patch: EntryFlagPatch): Card[] {
  const next: Card = { ...list[idx]!, ...patch };
  const arr = list.slice();
  arr[idx] = next;
  return arr;
}

/** 改某条目已读态后，同步所属频道在 feedList 里的未读计数（侧栏频道 / 分组据此渲染）。
 *  不在此处 reloadFeeds（避免一次标已读就打一次 /api/feeds），而是就地算准；
 *  下次切换频道 / 拉取订阅源 / 自动刷新时再从服务端校正。
 */
function bumpFeedUnread(feedId: EntityId, delta: number) {
  if (feedId == null) return;
  const list = state.feedList;
  if (!Array.isArray(list)) return;
  const id = String(feedId);
  const idx = list.findIndex((f) => String(f.id) === id);
  if (idx < 0) return;
  const f = list[idx]!;
  const next = Math.max(0, (Number(f.unreadCount) || 0) + delta);
  if (next === Number(f.unreadCount)) return;
  // 换新对象：与 replaceEntry 同口径，保证引用变化、侧栏重算时拿到的就是最新值
  const arr = list.slice();
  arr[idx] = Object.assign({}, f, { unreadCount: next });
  state.feedList = arr;
  // 同步回 Query 缓存：feeds 的真源在缓存里，只在 state 上改的话，下一次
  // 读缓存（切视图 / 自动刷新取数）会把未读数盖回旧值，角标又跳回去。
  syncFeedMirrorToQuery();
}

/** 把 state 里的订阅源镜像写回 Query 缓存（乐观更新后调用，保持两者一致）。 */
export function syncFeedMirrorToQuery() {
  const base = readFeedsQuery();
  if (!base || !Array.isArray(state.feedList)) return;
  writeFeedsQuery({ ...base, feeds: state.feedList });
}

/** 文章页与卡片页各持一份条目列表（state.rdEntries / state.entries），同一行在两边
 *  是两个不同对象。状态变化要两边一起换新对象，任一视图切回来时读到的才是同一状态。 */
function findEntry(id: EntityId): Card | null {
  const key = String(id);
  return (
    state.rdEntries.find((x) => String(x.id) === key) ||
    state.entries.find((x) => String(x.id) === key) ||
    null
  );
}

/** 就地改一条的状态：内存（两页列表）+ 侧栏计数 + 重绘（原 paintEntryFlag 的就地 DOM 改类名移除） */
export function applyEntryFlag(id: EntityId, patch: EntryFlagPatch) {
  const key = String(id);
  const rdIdx = state.rdEntries.findIndex((x) => String(x.id) === key);
  const cardIdx = state.entries.findIndex((x) => String(x.id) === key);
  if (rdIdx < 0 && cardIdx < 0) return;
  const e = (rdIdx >= 0 ? state.rdEntries[rdIdx] : state.entries[cardIdx])!;
  const wasRead = !!e.isRead;
  const wasFav = !!e.isFavorite;
  const next: EntryFlagPatch = {};
  if (patch.isRead !== undefined) next.isRead = !!patch.isRead;
  if (patch.isFavorite !== undefined) next.isFavorite = !!patch.isFavorite;
  if (rdIdx >= 0) state.rdEntries = replaceEntry(state.rdEntries, rdIdx, next);
  if (cardIdx >= 0) state.entries = replaceEntry(state.entries, cardIdx, next);
  const now = Object.assign({}, e, next);
  const inReader = rdIdx >= 0;
  const inCards = cardIdx >= 0;

  if (wasRead !== now.isRead) {
    state.rdFlags.unread = Math.max(0, (state.rdFlags.unread || 0) + (now.isRead ? -1 : 1));
    // 同步所属频道的未读计数：两页侧栏的频道徽标与分组计数都从 feedList 实时重算，
    // 否则把一组文章全点完已读，分组 / 频道栏的未读数还停在旧值（本页不重新拉订阅源）。
    bumpFeedUnread(now.feedId, now.isRead ? -1 : 1);
  }
  if (wasFav !== now.isFavorite) {
    state.rdFlags.favorite = Math.max(0, (state.rdFlags.favorite || 0) + (now.isFavorite ? 1 : -1));
  }

  if (inReader) renderReader();
  // 卡片列表只在可见时重绘：隐藏时重排整墙卡片没有意义，切回卡片页时 switchView 会再刷一次
  if (inCards && state.tab === 'cards') emit(EVENT.CARDS);

  // 在「收藏」范围里取消收藏 = 明确的「移出这里」，立刻从列表拿掉。
  if (inReader && state.rdScope === 'favorite' && !now.isFavorite) {
    state.rdEntries = state.rdEntries.filter((x) => String(x.id) !== String(id));
    state.rdOffset = Math.max(0, state.rdOffset - 1);
    renderReader();
  }
}

/** 打标记：先乐观更新界面，再发请求；失败回滚并提示 */
export async function setEntryFlag(id: EntityId, patch: EntryFlagPatch) {
  const e = findEntry(id);
  const before = e ? { isRead: !!e.isRead, isFavorite: !!e.isFavorite } : null;
  if (e) applyEntryFlag(id, patch);
  try {
    const res = await apiFetch('/api/entries/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await httpError(res);
    const d = await res.json();
    if (e) applyEntryFlag(id, { isRead: d.isRead, isFavorite: d.isFavorite });
    return true;
  } catch (err) {
    if (e && before) applyEntryFlag(id, before);
    toast('标记失败：' + (err.message || err), false);
    return false;
  }
}

/** 点开正文 / 打开卡片详情即视为已读（只在还没读过时发请求）。
 *  两页共用：不论条目此刻在哪个列表里，状态都同步到两边。 */
export function markEntryRead(id: EntityId) {
  const e = findEntry(id);
  if (!e || e.isRead) return;
  setEntryFlag(id, { isRead: true });
}

/** 收藏 / 取消收藏（原 toggleFavorite(el) → 改按 id） */
export function readerToggleFav(id: EntityId) {
  const e = state.rdEntries.find((x) => String(x.id) === String(id));
  const next = !(e && e.isFavorite);
  setEntryFlag(id, { isFavorite: next }).then(
    /** @param {*} [ok] */ (ok) => {
      if (ok) toast(next ? '已收藏' : '已取消收藏');
    },
  );
}

/** 多选批量标记：逐条 PATCH（与单条同一接口、同一口径），分批并发限制压力。
 *  先乐观更新所有选中条目，失败条目回滚并提示；不改顺序、不重拉列表。 */
export async function readerBulkPatch(ids: EntityId[], patch: EntryFlagPatch): Promise<number> {
  const list = (ids || []).filter((id) => id != null);
  if (!list.length) return 0;
  const before = new Map<string, EntryFlagPatch>();
  for (const id of list) {
    const e = findEntry(id);
    if (e) before.set(String(id), { isRead: !!e.isRead, isFavorite: !!e.isFavorite });
  }
  for (const id of list) applyEntryFlag(id, patch);
  const failed: string[] = [];
  const worker = async (id: EntityId) => {
    try {
      const res = await apiFetch('/api/entries/' + encodeURIComponent(String(id)), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw await httpError(res);
      const d = await res.json();
      const cur = findEntry(id);
      if (cur && (cur.isRead !== d.isRead || cur.isFavorite !== d.isFavorite)) {
        applyEntryFlag(id, { isRead: d.isRead, isFavorite: d.isFavorite });
      }
    } catch {
      failed.push(String(id));
    }
  };
  const CHUNK = 6;
  for (let i = 0; i < list.length; i += CHUNK) {
    await Promise.all(list.slice(i, i + CHUNK).map(worker));
  }
  if (failed.length) {
    for (const key of failed) {
      const id = list.find((x) => String(x) === key);
      const prev = before.get(key);
      if (id != null && prev) applyEntryFlag(id, prev);
    }
    toast(`有 ${failed.length} 篇标记失败，已恢复原状态`, false);
  }
  const ok = list.length - failed.length;
  const what =
    patch.isRead === true
      ? '已标为已读'
      : patch.isRead === false
        ? '已标为未读'
        : patch.isFavorite === true
          ? '已收藏'
          : patch.isFavorite === false
            ? '已取消收藏'
            : '已完成';
  if (ok > 0) toast(`${what} ${ok} 篇`);
  return ok;
}

/** 已读回退成未读：展开即已读之后，误点 / 想稍后再读的常见补救 */
export function readerMarkUnread(id: EntityId) {
  const e = state.rdEntries.find((x) => String(x.id) === String(id));
  if (!e || !e.isRead) return;
  setEntryFlag(id, { isRead: false }).then(
    /** @param {*} [ok] */ (ok) => {
      if (ok) toast('已标为未读');
    },
  );
}

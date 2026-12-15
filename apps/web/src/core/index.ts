/* 笺川核心逻辑的统一入口（原 src/core/app.js，v2.1.0 起拆分为同目录多个模块）。
 *
 * 组件一律 `import { core } from '@core'`（别名见 vite.config.mjs / tests/ui/build.mjs），
 * 不依赖任何 window 全局桥。
 *
 * 导入顺序即模块求值顺序，必须保持单向依赖：
 *   util → state → feeds → reader → autorefresh → ui → bootstrap
 * bootstrap 放在最后，它负责首屏主题 / 视图应用、登录态校验与首次数据加载。
 */

import * as J from './aiJob.ts';
import * as F from './feeds.ts';
import * as R from './reader.ts';
import * as S from './state.ts';
import type { EntityId, EntryFlagPatch, SortMode, ViewMode } from './types.ts';
import * as U from './util.ts';
import './drawer.ts'; // 侧滑抽屉手势（文章页 / 卡片页共用），依赖 reader 与 feeds 的 setter
import * as AR from './autorefresh.ts';
import { rememberChannelDrawerScroll } from './channelDrawerScroll.ts';
// 移动端返回手势：浮层开合时借 / 还一条历史（模块内部自注册 popstate）
import { layerCount, pushLayer, releaseLayer } from './ui.backstack.ts';
import * as UI from './ui.ts';
import './bootstrap.ts';

/**
 * 卡片页按标签筛选（手动 tag / AI 标签 aiTag 互斥）。
 *
 * 与文章页同一口径：点标签 = 「在全库找这个标签」，频道 / 分组筛选让位
 * （见 feeds.js#applyCardScope 的 scope=all）。区别只在于结果仍留在卡片页展示，
 * 不再因为 0 命中就自动跳到文章页 —— 空态会就地说明并给「清除标签」的出口。
 *
 * 再点同一个标签 = 取消筛选，回到卡片页原来的全部频道列表。
 * @param {*} [t]
 * @param {*} [ai]
 */

function cardsTagFilter(t: string | null, ai: boolean) {
  const next = t || null;
  const field = ai ? 'aiTag' : 'tag';
  const other = ai ? 'tag' : 'aiTag';
  if (S.state[field] === next && S.state[other] == null) return;
  S.state[field] = next;
  S.state[other] = null;
  if (next) {
    S.state.feedFilter = null;
    S.state.cardGroup = null;
  }
  const p = F.loadPage(true);
  S.scrollActiveTop('auto');
  return p;
}
export const core = {
  state: S.state,
  switchView: UI.switchView,
  applyTheme: S.applyTheme,
  openSettings: S.openSettings,
  selectScope: UI.selectScope,
  jumpToFeed: UI.jumpToFeed,
  focusSearchBox: UI.focusSearchBox,
  exportOpml: UI.exportOpml,
  downloadUrl: UI.downloadUrl,
  shortFeedName: U.shortFeedName,
  feedTitle: U.feedTitle,
  THEME_MODES: S.THEME_MODES,
  THEME_META: S.THEME_META,
  refresh: UI.refreshFeeds,
  cycleTheme: S.cycleTheme,
  scrollTop: () => S.scrollActiveTop(U.prefersReducedMotion() ? 'auto' : 'smooth'),
  activeScrollTop: S.activeScrollTop,
  // —— 设置弹层 / 外观 / 关于（已 React 化） ——
  apiFetch: U.apiFetch,
  httpError: U.httpError,
  errText: U.errText,
  uploadArchive: U.uploadArchive,
  goLogin: U.goLogin,
  // 模型调用的前端上限（200s）：AI 相关 POST 一律传 timeoutMs: core.AI_TIMEOUT_MS，
  // 否则会被 30s 写超时误杀（服务端一次调用允许 180s）
  AI_TIMEOUT_MS: U.NET_AI_TIMEOUT_MS,
  // AI 异步任务：提交即返回 jobId，前端按 1.5s 间隔轮询（见 core/aiJob.js）
  submitAiJob: (body: import('./types.ts').AiJobBody) => J.submitAiJob(core, body),
  pollAiJob: (jobId: string, opts?: import('./types.ts').AiPollOpts) =>
    J.pollAiJob(core, jobId, opts),
  AI_JOB_POLL_MS: J.AI_JOB_POLL_MS,
  AI_JOB_FAST_POLL_MS: J.AI_JOB_FAST_POLL_MS,
  isAdmin: S.isAdmin,
  isReadonly: S.isReadonly,
  isWritable: S.isWritable,
  toast: U.toast,
  confirm: U.confirm,
  // —— 覆盖层（v2.1.0 起 React 化，组件 src/ui/Overlays.jsx） ——
  getToastState: () => U.toastState,
  getToastQueue: U.getToastQueue,
  runToastAction: U.runToastAction,
  getConfirmState: () => U.confirmState,
  settleConfirm: U.settleConfirm,
  cancelConfirm: U.cancelConfirm,
  getNewPillState: () => AR.newPillState,
  getLightboxState: () => UI.lightboxState,
  stepLightbox: UI.stepLightbox,
  applyPendingFresh: AR.applyPendingFresh,
  closeLightbox: UI.closeLightbox,
  lockPageScroll: S.lockPageScroll,
  unlockPageScroll: S.unlockPageScroll,
  getSettingsSummary: S.getSettingsSummary,
  getAppearance: S.readAppearance,
  setAppearance: S.setAppearance,
  resetAppearance: S.resetAppearance,
  // —— 数据源面板（P2c） ——
  loadFeeds: F.loadFeeds,
  loadPage: F.loadPage,
  /* DOM 时代手动重绘筛选下拉的钩子。React 化后下拉随 state 自动重绘，这里是
   * 保留的兼容空实现（测试桩同名义 noop 仍被调用并断言，语义不变）。 */
  renderFeedSelect: () => {},
  renderReaderChannels: R.renderReaderChannels,
  scheduleAutoRefresh: AR.scheduleAutoRefresh,
  setLayout: S.setLayout,
  setSettingsSummary: S.setSettingsSummary,
  bindSections: UI.bindSections,
  groupFeeds: F.groupFeeds,
  // —— 账号 / 状态面板（P2d） ——
  promptInstall: UI.promptInstall,
  linkLabel: U.linkLabel,
  // —— 卡片视图（P3b） ——
  /* 换频道 / 分组 / 搜索词都算「换了列表」，落筛选后立刻回顶（瞬时，与文章页
     selectScope / jumpToFeed 的 scrollReaderTop 一致）。不回顶的话旧位置会被
     浏览器夹到新内容的底部，底部哨兵一露头就自动续拉，越拉越贴底 —— 表现为
     切换频道后列表自己一直往下滚。 */
  filterEntries: () => F.applyFilters(),
  firstPageSize: F.firstPageSize,
  cardsSearch: (v: string) => {
    // 空白归一：首尾空格 / 连续空格与服务端分词口径一致，也避免「同词不同空格」重复请求
    v = String(v ?? '')
      .trim()
      .replace(/\s+/g, ' ');
    // 同值不重拉：去抖到期 / 回车时词没变，重拉只会白闪骨架并把页面拽回顶部。
    // 但挂着标签时清标签本身就是变化，仍要重置。
    if (v === S.state.q && S.state.tag == null && S.state.aiTag == null) return;
    S.state.q = v;
    S.state.tag = null;
    S.state.aiTag = null;
    /* 搜索默认按相关度：标题 > 标签 > 摘要 > 正文，避免「正文中偶然而命中」排在标题命中前面。
     * 走 setLayout 而不是只给本次请求塞参数，是为了让排序菜单如实显示当前档位，
     * 用户也能随时改回最新 / 最早 / 名称；没词时 relevance 档等价于最新。 */
    if (v && S.state.sort !== 'relevance') S.setLayout('sort', 'relevance');
    const p = F.loadPage(true, true);
    S.scrollActiveTop('auto');
    return p;
  },
  cardsFilterFeed: (v: EntityId | null) => {
    // 同文章页：切频道会重绘频道列表，抽屉的 scrollTop 被夹回 0，先把真实位置记下来
    if (typeof window !== 'undefined' && window.innerWidth <= 720)
      rememberChannelDrawerScroll('cards');
    const next = v ? v : null;
    // 再点同一频道不重拉：侧栏 / 抽屉的 retap 会平滑回顶，重拉只会白闪骨架。
    // 频道 id 有 number / string 两种来源（标签条传 id、下拉传 String(id)），按串比。
    // 挂着分组筛选时点频道是「换筛选」，仍要重置。
    const same =
      next == null
        ? S.state.feedFilter == null
        : S.state.feedFilter != null && String(next) === String(S.state.feedFilter);
    if (same && S.state.cardGroup == null) return;
    S.state.feedFilter = next;
    S.state.cardGroup = null;
    S.state.tag = null;
    S.state.aiTag = null;
    const p = F.loadPage(true);
    S.scrollActiveTop('auto');
    return p;
  },
  /* 卡片页「只看这组」：与文章页 readerSetGroup 同一套交互 ——
   * 再点同一个组取消筛选；选中分组时清掉频道筛选、展开该组（否则点了却看不见）。 */
  cardsFilterGroup: (g: string | null) => {
    const next = g === S.state.cardGroup ? null : g;
    S.state.cardGroup = next;
    if (next != null) {
      S.state.feedFilter = null;
      S.state.tag = null;
      S.state.aiTag = null;
      R.rdExpandGroup(next);
    }
    const p = F.loadPage(true);
    S.scrollActiveTop('auto');
    return p;
  },
  /* 排序 / 标签都已是服务端筛选（loadPage 带 sort / tag）：改它们 = 换列表，
     必须重置重载并瞬时回顶，与换频道 / 搜索同一套。只 render() 不重拉的话，
     用户看到的还是旧顺序 / 旧标签的那一页。同值直接返回，不白闪骨架。 */
  cardsSort: (v: SortMode) => {
    if (S.state.sort === v) return;
    S.setLayout('sort', v); // LAYOUT_MIRROR 会把值回填到 state.sort
    const p = F.loadPage(true);
    S.scrollActiveTop('auto');
    return p;
  },
  cardsView: (m: ViewMode) => F.setViewMode(m),
  cardsTag: (t: string | null) => cardsTagFilter(t, false),
  /* AI 标签与手动标签物理隔离，筛选也必须分开：点「AI 标签」组走 aiTag 参数，
   * 不能塞进 tag（那只查 entries.tags，会把人带到 0 条或错误结果）。
   * 两类标签都是全库检索，结果仍留在卡片页（见 cardsTagFilter）。 */
  cardsAiTag: (t: string | null) => cardsTagFilter(t, true),
  cardsLoadMore: () => F.loadPage(false),
  cardsRetryMore: () => {
    S.state.loadMoreErr = false;
    return F.loadPage(false);
  },
  // 窄屏频道抽屉（与文章页同一套交互）
  cardsToggleDrawer: F.cardsToggleDrawer,
  cardsCloseDrawer: F.cardsCloseDrawer,
  cardsSetFlag: (id: EntityId, patch: EntryFlagPatch) => UI.cardSetFlag(id, patch),
  cardsDetailRead: (id: EntityId) => UI.cardDetailRead(id),
  // 移动端浮层历史栈：打开浮层时借一条历史，返回手势先关它（桌面为 no-op）
  pushOverlay: (close: () => void) => pushLayer(close),
  releaseOverlay: (token: number) => releaseLayer(token),
  overlayLayerCount: () => layerCount(),
  copyText: U.copyText,
  openLinkMenu: U.openLinkMenu,
  fmtDate: U.fmtDate,
  // —— 视图导航 / ⋮ 菜单快照 ——
  getShell: UI.shellSnapshot,
  // —— 日报开关（账号级，关掉即收起三视图导航里的日报入口） ——
  digestIsEnabled: UI.digestIsEnabled,
  setDigestEnabled: UI.setDigestEnabled,
  fmtFull: U.fmtFull,
  fmtBadge: U.fmtBadge,
  // —— 文章视图（P3c） ——
  readerSetScope: R.readerSetScope,
  readerSetFeed: R.readerSetFeed,
  readerSetGroup: R.readerSetGroup,
  readerSetWatch: R.readerSetWatch,
  readerOpenSource: R.readerOpenSource,
  readerSearch: R.readerSearch,
  readerToggleArt: R.readerToggleArt,
  readerCollapseAll: R.readerCollapseAll,
  readerReadAll: R.readerReadAll,
  readerToggleFav: R.readerToggleFav,
  readerMarkUnread: R.readerMarkUnread,
  readerBulkPatch: R.readerBulkPatch,
  readerReload: R.readerReload,
  readerRefreshEntry: R.readerRefreshEntry,
  readerRetryBody: R.readerRetryBody,
  readerEntryCard: R.readerEntryCard,
  readerRetryMore: R.readerRetryMore,
  readerSetTag: R.readerSetTag,
  // 旧入口保留兼容：就地筛选，不再跳卡片页（见 reader.js#readerSetTag）
  readerTagToCards: UI.readerTagToCards,
  restoreReaderArt: R.restoreReaderArt,
  readerToggleAccordion: R.readerToggleAccordion,
  readerAccordionOn: R.readerAccordionOn,
  readerToggleDrawer: R.readerToggleDrawer,
  readerCloseDrawer: R.readerCloseDrawer,
  // —— 频道栏分组折叠 + 栏宽 ——
  readerCollapsedGroups: R.rdCollapsedGroups,
  readerToggleGroupCollapse: R.readerToggleGroupCollapse,
  readerToggleAllGroups: R.readerToggleAllGroups,
  getReaderSideWidth: () => S.layoutPref.readerSideWidth,
  setReaderSideWidth: S.setReaderSideWidth,
  applyReaderSideWidth: S.applyReaderSideWidth,
  readerSideCap: S.readerSideCap,
  READER_SIDE_DEFAULT: S.READER_SIDE_DEFAULT,
  READER_SIDE_MIN: S.READER_SIDE_MIN,
  READER_SIDE_MAX: S.READER_SIDE_MAX,
};

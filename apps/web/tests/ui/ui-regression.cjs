/* 笺川前端 UI 回归测试（jsdom，运行时挂载真实 React 组件）。
 *
 * 覆盖：
 *  - 设置弹层 SettingsModal（外壳 + 数据源 / 模型 / 账号 / 外观 / 状态 / 关于六面板）
 *  - AI 视图 AiView（导航 / 日报 / 日报设置）
 *  - 卡片视图 CardsView（工具栏 / 标签 / 卡片·列表 / 骨架 / 空态）
 *  - 跨面板共享机制（宿主开合 / tab 显隐 / 桥调用 / 权限过滤）
 *
 * 运行：`npm run test:ui`（先由 tests/ui/build.mjs 用 esbuild 打包三个挂载入口，再跑本文件）。
 * 数据源 / 卡片面板配一个「迷你服务端」：feeds / settings / groupOrder / entries 常驻内存，
 * apiFetch 桩按 server.js 的真实契约响应（DTO 字段、clampInt、归一化、去重、400/403/404），
 * loadFeeds / cardsLoad 桩复刻 app.js 桥写共享 state 的语义。
 * 拖拽路径用 monkey-patch 的 document.elementFromPoint + 元素级 getBoundingClientRect。 */
const { JSDOM, VirtualConsole } = require('jsdom');
const fs = require('node:fs');
const path = require('node:path');
// 服务端错误体现在只回「码 + 英文说明」，中文由前端词典产出（src/core/errorText.js）。
// 这里直接引真词典，面板断言才能验证 code → 中文这条链路，而不是测一个桩。
const { errorText } = require('../../src/core/errorText.ts');
// AI 异步任务客户端用真实实现（提交 + 轮询），桩只负责「服务端会怎么回」：
// 测的是组件在 queued → succeeded 之间的行为，不是再抄一份轮询逻辑。
const aiJobClient = require('../../src/core/aiJob.ts');

const dom = new JSDOM(
  '<!DOCTYPE html><html><body>' +
    '<div id="settingsRoot"></div>' +
    '<div id="aiRoot"></div>' +
    '<div id="cardsRoot"></div>' +
    '<div id="readerRoot"></div>' +
    '<div id="overlaysRoot"></div>' +
    '</body></html>',
  {
    url: 'http://localhost:3000/',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  },
);
const w = dom.window;
global.window = w;
global.document = w.document;
global.navigator = w.navigator;
global.HTMLElement = w.HTMLElement;
global.SVGElement = w.SVGElement;
global.Element = w.Element;
global.Node = w.Node;
global.KeyboardEvent = w.KeyboardEvent;
global.MouseEvent = w.MouseEvent;
global.location = w.location; // AccountPane 读取 location.host 显示安装域名
global.requestAnimationFrame = (cb) => w.requestAnimationFrame(cb);
global.cancelAnimationFrame = (id) => w.cancelAnimationFrame(id);
// Radix 原语（V4.5 AlertDialog）在 bundle 里裸用这些浏览器全局；bundle 在 Node 全局执行，
// 需要从 jsdom window 桥接过去。这是补齐测试环境，不是放宽任何断言。
global.getComputedStyle = (...a) => w.getComputedStyle(...a);
global.MutationObserver = w.MutationObserver;
global.ResizeObserver =
  w.ResizeObserver ||
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
global.DOMRect = w.DOMRect;
global.NodeFilter = w.NodeFilter; // Radix FocusScope 的 getTabbableCandidates 用 TreeWalker/SHOW_ELEMENT
// 事件构造器也接到 jsdom realm：Radix 内部 new Event/KeyboardEvent 派发到 jsdom 节点时，
// 若用 Node 原生 Event 会触发 "parameter 1 is not of type 'Event'"（跨 realm）。
global.Event = w.Event;
global.CustomEvent = w.CustomEvent;
global.FocusEvent = w.FocusEvent || w.Event;
global.PointerEvent = w.PointerEvent || w.MouseEvent;
global.confirm = () => true; // SourcePane 删除订阅 / AccountPane 删除用户前的确认
// matchMedia：jsdom 不实现。外观面板靠它判断窄屏（阅读宽度在 ≤720px 下禁用），
// 用一个可变开关模拟断点变化，change 监听才测得到。
let narrowMatches = false;
const mqListeners = new Set();
w.matchMedia = (q) => {
  const media = String(q);
  return {
    // getter：设置弹层（≤820）与阅读宽度（≤720）共用同一个「窄屏」开关，模拟真实视口
    get matches() {
      return narrowMatches && (media.indexOf('720px') >= 0 || media.indexOf('820px') >= 0);
    },
    media,
    onchange: null,
    addEventListener: (type, fn) => {
      if (type === 'change') mqListeners.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === 'change') mqListeners.delete(fn);
    },
    addListener: (fn) => mqListeners.add(fn),
    removeListener: (fn) => mqListeners.delete(fn),
    dispatchEvent: () => false,
  };
};
const setNarrow = (v) => {
  narrowMatches = !!v;
  mqListeners.forEach((fn) => fn({ matches: narrowMatches, media: '(max-width: 720px)' }));
};
let promptValue = 'newpass9';
global.prompt = () => promptValue; // AccountPane「改密码」弹窗
// 剪贴板 & 安全上下文（状态面板「复制诊断」依赖）；写入内容记入 clipboardWrites。
// 注意：bundle 里裸写 navigator，Node 的 globalThis.navigator 是只读访问器，
// 顶部 `global.navigator = w.navigator` 静默失败，故这里直接给两者的 navigator 都挂上。
const clipboardStub = {
  writeText: (t) => {
    clipboardWrites.push(String(t));
    return Promise.resolve();
  },
};
w.navigator.clipboard = clipboardStub;
try {
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    value: clipboardStub,
    configurable: true,
  });
} catch (_) {
  /* 忽略 */
}
try {
  Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
} catch (_) {
  /* 只读时忽略 */
}
// ---- 与线上 window.feedlore 同构的桩 ----
const calls = [];
const noop =
  (name) =>
  (...a) =>
    calls.push([name, ...a]);
const appearance = {
  theme: 'auto',
  accent: 'blue',
  fontSize: 'm',
  density: 'compact',
  listDensity: 'compact',
  readerFont: 'sans',
  readerLh: 'm',
  readerGap: 'm',
  readerIndent: 'm',
  readerFs: 'm',
  readerWidth: 'm',
};
const fireAppearanceChanged = () => w.dispatchEvent(new w.Event('__appearanceChanged'));

let adminFlag = true;
let versionResponse = { ok: true, version: '1.2.0', updateEnabled: true };
let checkResponse = {
  ok: true,
  hasUpdate: true,
  current: '1.2.0',
  latest: '1.3.0',
  releaseUrl: 'https://github.com/chensnails/feedlore/releases/tag/v1.3.0',
};

// 模型面板的可变响应（复刻 /api/prefs GET 的 llm 视图字段：不回填明文，只给 set + 掩码）
let prefsLlm = {
  baseUrl: 'https://api.siliconflow.cn/v1',
  model: 'Qwen/Qwen3-8B',
  temperature: 0.3,
  thinking: false,
  thinkingDepth: 'medium',
  apiKeySet: false,
  apiKeyHint: '',
};
/* 多路提供商与能力路由（0015）：mock 与服务端契约同源。 */
// 0017：厂商 → 模型两层。default 模型挂在厂商下，Key 只在厂商上。
let prefsVendors = [
  {
    id: 'v1',
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    modelCount: 1,
    apiKeySet: false,
    apiKeyHint: '',
  },
];
let prefsModels = [
  {
    id: 'm1',
    vendorId: 'v1',
    vendorName: '硅基流动',
    name: '',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen3-8B',
    temperature: 0.3,
    thinking: false,
    thinkingDepth: 2,
    isDefault: true,
    apiKeySet: false,
    apiKeyHint: '',
  },
];
const prefsRoutes = {};
let prefsVendorSeq = 1;
let prefsModelSeq = 1;
let prefsPostOk = true;
// 视图按服务端 listLlmVendors / listLlmModels 的口径拼：模型跟着厂商的 Key 状态走
const vendorViews = () =>
  prefsVendors.map((v) => ({
    ...v,
    modelCount: prefsModels.filter((m) => m.vendorId === v.id).length,
  }));
const modelViews = () =>
  prefsModels.map((m) => {
    const v = prefsVendors.find((x) => x.id === m.vendorId) || {};
    return {
      ...m,
      vendorName: v.name || '',
      baseUrl: v.baseUrl || '',
      apiKeySet: !!v.apiKeySet,
      apiKeyHint: v.apiKeyHint || '',
    };
  });
// 日报：账号级开关（layout.digestEnabled）+ 整组按账号配置（prefs.digest）
let prefsDigestEnabled = true;
const DIGEST_CFG_DEFAULT = {
  auto: false,
  time: '08:00',
  mode: 'enabled',
  feeds: [],
  maxPerFeed: 20,
  maxTotal: 150,
  keepDays: 30,
  style: '',
  lastAuto: '',
};
let prefsDigest = Object.assign({}, DIGEST_CFG_DEFAULT);
// AI 智能标签开关（账号级，现在挂在「模型」页）
let prefsAiTagsEnabled = false;
// AI 用量（GET /api/ai-usage）
const aiUsagePayload = {
  today: { calls: 3, fails: 1, promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
  days7: { calls: 9, fails: 1, promptTokens: 3000, completionTokens: 1500, totalTokens: 4500 },
  days30: { calls: 21, fails: 2, promptTokens: 9000, completionTokens: 4500, totalTokens: 13500 },
  byKind: [
    { kind: 'digest', calls: 12, fails: 0, totalTokens: 10000 },
    { kind: 'entry_ai', calls: 9, fails: 2, totalTokens: 3500 },
  ],
  series: [{ date: '2026-11-15', calls: 3, totalTokens: 1500 }],
};
// AI 请求明细（GET /api/ai-requests）——「模型状态」列表
const aiRequestsPayload = {
  requests: [
    {
      id: 2,
      kind: 'entry_ai',
      model: 'Qwen/Qwen3-8B',
      label: '例子条目：一次把阅读器做对',
      ok: true,
      calls: 1,
      durationMs: 1200,
      promptTokens: 800,
      completionTokens: 200,
      totalTokens: 1000,
      error: '',
      createdAt: new Date(Date.now() - 60e3).toISOString(),
    },
    {
      id: 1,
      kind: 'digest',
      model: 'Qwen/Qwen3-8B',
      label: '日报 2026-11-15',
      ok: false,
      calls: 1,
      durationMs: 4200,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: 'The model request timed out',
      createdAt: new Date(Date.now() - 3600e3).toISOString(),
    },
  ],
  keep: 200,
  keepDays: 30,
};
// 上游 /models 返回的模型名（POST /api/llm/models）
const modelsPayload = ['Qwen/Qwen3-8B', 'deepseek-ai/DeepSeek-V3'];
let modelsFailNext = false;

/* ---------- 迷你服务端（内存版，契约对齐 server.js / db.js） ---------- */
let miniNextId = 10;
const nextId = () => String(miniNextId++);
const clampInt = (v, d, lo, hi) => {
  const n = parseInt(v, 10);
  const x = Number.isFinite(n) ? n : d;
  return Math.min(Math.max(x, lo), hi);
};
const miniFeeds = [
  {
    id: '1',
    url: 'https://example.com/feed.xml',
    title: '例子星球',
    customTitle: null,
    groupName: '科技',
    enabled: true,
    cardEnabled: true,
    fullText: true,
    refreshMinutes: null,
    sortOrder: 0,
    entryCount: 12,
    lastFetchedAt: Date.now(),
    status: null,
    error: '',
  },
  {
    id: '2',
    url: 'https://tg.example/rss/channel/demo',
    title: 'demo - Telegram Channel',
    customTitle: null,
    groupName: '科技',
    enabled: true,
    cardEnabled: false,
    fullText: false,
    refreshMinutes: 60,
    sortOrder: 1,
    entryCount: 4,
    lastFetchedAt: Date.now() - 7200000,
    status: 'error',
    error: '502 Bad Gateway',
  },
  {
    id: '3',
    url: 'https://blog.example.org/atom.xml',
    title: '某人的博客',
    customTitle: null,
    groupName: '',
    enabled: false,
    cardEnabled: true,
    fullText: false,
    refreshMinutes: null,
    sortOrder: 2,
    entryCount: 88,
    lastFetchedAt: null,
    status: null,
    error: '',
  },
];
let miniGroupOrder = ['科技'];
// 关注保留天数（规则 panel 的自动退出设置）
let miniWatchExpireDays = 90;
// Webhook 通知地址（规则 panel 的「通知与保留」）
let miniWebhook = '';
// 条目过滤规则（v2.7.0）：WatchPane（规则 tab）读 /api/prefs 的 filters，保存后由 mock 的 sanitize 回填
let miniFilters = [
  { id: 'f1', on: true, act: 'block', field: 'title', kind: 'kw', pattern: '广告' },
  { id: 'f2', on: true, act: 'allow', field: 'desc', kind: 're', pattern: 'sk-' },
];
// 关注 / 屏蔽规则（v2.10.0 起带 scope）：w1 是老数据（没有 scope = 全部频道），w2 限定「科技」分组
let miniWatchRules = [
  { id: 'w1', name: 'AI 关注', keywords: ['OpenAI'], act: 'watch', notify: false, on: true },
  {
    id: 'w2',
    name: '屏蔽广告',
    keywords: ['广告'],
    act: 'block',
    notify: false,
    on: true,
    scope: { all: false, groups: ['科技'], feeds: [] },
  },
];
// 与 server/src/lib/scope.ts 的清洗口径对齐
const normScope = (s) => {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { all: true, groups: [], feeds: [] };
  if (s.all === true) return { all: true, groups: [], feeds: [] };
  return {
    all: false,
    groups: Array.isArray(s.groups)
      ? s.groups
          .filter((g) => typeof g === 'string')
          .map((g) => (g === '' ? '' : g.trim().slice(0, 40)))
          .filter((g, i, a) => a.indexOf(g) === i)
      : [],
    feeds: Array.isArray(s.feeds)
      ? s.feeds
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0)
          .filter((n, i, a) => a.indexOf(n) === i)
      : [],
  };
};
const normKws = (v) =>
  (Array.isArray(v) ? v : String(v == null ? '' : v).split(/\r?\n/))
    .map((s) => String(s).trim())
    .filter(Boolean)
    .filter((s, i, a) => a.indexOf(s) === i)
    .slice(0, 20);
const miniSettingsSource = {
  refreshMinutes: 30,
  keepPerFeed: 300,
  keepDays: 0,
  timeoutSeconds: 25,
  concurrency: 3,
  autoRefreshMinutes: 0,
  proxyUrl: 'socks5://127.0.0.1:1080',
};
// 测试可控的挂起 / 失败开关
let addShouldFail = false;
let importShouldFail = false;
let uploadFail = false; // 账号导入 / 整站还原的上传结果（成功时按 URL 回不同结构）
let importLlmOutcome = 'applied'; // 账号导入回显的模型配置结果，见 llmImportOutcome 契约
let refreshAllFailed = false;
let patchFailNext = false;
let feedsFailNext = false;
let feedsEmptyNext = false;
let cfgHold = null; // 挂起 GET /api/config（测 cfgLoaded 守卫）
let patchHold = null; // 挂起 PATCH（测保存期间控件禁用）
let urlProbeFail = false; // 改订阅地址后「服务端按新地址试抓」的成败（测当场反馈）

/* ---------- 账号 / 状态面板（P2d）测试可控状态 ---------- */
let miniUsers = [
  { id: '1', username: 'tester', role: 'admin', createdAt: null, feedCount: 3, isSelf: true },
  { id: '2', username: 'alice', role: 'user', createdAt: null, feedCount: 1, isSelf: false },
];
let usersFailNext = false;
// 登录设备（GET /api/sessions）：一台本机 + 一台手机
let miniSessions = [
  {
    id: 'sess-current',
    current: true,
    ip: '192.0.2.10',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    createdAt: '2026-11-01T08:00:00.000Z',
    lastSeenAt: '2026-11-04T09:30:00.000Z',
    expiresAt: '2026-12-01T08:00:00.000Z',
  },
  {
    id: 'sess-phone',
    current: false,
    ip: '192.0.2.44',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
    createdAt: '2026-11-02T10:00:00.000Z',
    lastSeenAt: '2026-11-04T09:00:00.000Z',
    expiresAt: '2026-12-02T10:00:00.000Z',
  },
];
let accountPostOk = true;
let sessionsDeleteFail = false;
let tokenDeleteFail = false;
// MCP 访问令牌（GET / POST / DELETE /api/mcp-tokens）
let miniTokens = [
  {
    id: 't1',
    name: '我的 Claude',
    prefix: 'flm_abc',
    createdAt: '2026-10-01T00:00:00.000Z',
    lastUsedAt: null,
  },
];
let statusFailNext = false;
let promptInstallResult = false;
const clipboardWrites = [];
/* ---- 视图导航 / ⋮ 菜单读取的 shell 快照 ---- */
const shellSnap = {
  stat: 12,
  subtitle: '拾取值得读的 · 采集 2/3 个频道',
  view: 'reader',
  themeLabel: '跟随系统',
  themeIco: 'theme-auto',
  installReady: false,
  statVisible: false,
  digestVisible: true,
};
/* ---- 覆盖层（toast / 新内容浮标 / 灯箱，v2.1.0 React 化）测试可控状态 ---- */
const overlayState = {
  toast: { msg: '', ok: true, show: false },
  pill: { show: false, text: '' },
  box: { src: '', show: false },
  confirm: {
    open: false,
    title: '',
    desc: '',
    confirmText: '确定',
    cancelText: '取消',
    danger: false,
    input: null,
  },
};
const overlaysTick = () => w.dispatchEvent(new w.Event('__overlaysTick'));
// /api/status 快照（字段对齐 server.js 的实际返回）
const statusPayload = () => ({
  app: {
    uptimeSec: 3661,
    startedAt: Date.now() - 3661000,
    node: 'v22.22.2',
    version: '1.6.0',
    pid: 123,
    memory: { rss: 104857600, heapUsed: 52428800 },
    container: { memoryUsed: 125829120, memoryLimit: 268435456, cpuPercent: 3 },
    loadavg: [0.5, 0.4, 0.3],
    cpuCount: 4,
    now: Date.now(),
  },
  db: {
    ready: true,
    latencyMs: 2,
    pool: { total: 3, max: 10, idle: 7, waiting: 0 },
    tables: { feeds: 3, entries: 200, digests: 5 },
    sizeBytes: 52428800,
  },
  rss: {
    refreshMinutes: 30,
    concurrency: 3,
    timeoutSeconds: 25,
    lastRefreshAt: Date.now() - 60000,
    nextRefreshAt: Date.now() + 1200000,
    dueCount: 1,
    refreshing: 0,
    lastResult: { added: 5, failed: 1, durationMs: 1200, pruned: 0, skipped: 0, autoDisabled: 1 },
    feeds: {
      total: 3,
      enabled: 2,
      cardEnabled: 2,
      neverFetched: 1,
      perFeedInterval: 1,
      error: 1,
      autoDisabled: 1,
    },
    entries: {
      total: 200,
      unread: 50,
      favorite: 8,
      added24h: 20,
      oldest: Date.now() - 2592000000,
      newest: Date.now(),
    },
    keepPerFeed: 300,
    keepDays: 0,
    autoRefreshMinutes: 0,
    feedFailLimit: 5,
    problems: [
      {
        feedId: '2',
        title: 'demo - Telegram Channel',
        error: '502 Bad Gateway',
        enabled: false,
        failStreak: 5,
      },
    ],
  },
  digest: {
    autoUsers: 2,
    totalUsers: 5,
    nextRunAt: Date.now() + 86400000,
    latest: {
      date: '2026-10-16',
      fallback: false,
      model: 'Qwen/Qwen3-8B',
      stats: { collected: 20, kept: 12, feeds: 3 },
    },
    oldestDate: '2026-10-01',
    count: 5,
  },
});

/* ---------- AI 视图（P3a）测试可控状态 ---------- */
const miniDigestDates = ['2026-10-15'];
let genFailNext = false;
const miniDigestFor = (date) => {
  if (date !== '2026-10-15') return null;
  return {
    date,
    generatedAt: Date.now(),
    model: 'Qwen/Qwen3-8B',
    overview: '今日概览一句话',
    fallback: false,
    usedMapReduce: false,
    error: '',
    stats: { collected: 20, kept: 12, feeds: 3 },
    highlights: [{ text: '亮点一', item: { name: '条目A' } }],
    sections: [
      {
        title: '分类一',
        items: [
          {
            comment: '点评',
            item: {
              name: '条目X',
              link: 'https://example.com/x',
              image: 'https://img.example/x.png',
              size: '1.2G',
              feedName: '频道一',
            },
          },
        ],
      },
    ],
  };
};
const todayStr = () =>
  new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

/* ---------- 卡片视图（P3b）测试可控状态 ---------- */
const miniEntriesAll = () => [
  {
    id: 'e1',
    name: '条目一',
    desc: '描述一',
    tags: ['标签A', '标签B'],
    image: 'https://img.example/1.png',
    size: '1.2G',
    date: '2026-10-15T10:00:00Z',
    link: 'https://pan.quark.cn/s/abc',
    links: ['https://pan.quark.cn/s/abc', 'https://pan.baidu.com/s/xyz'],
    sourceUrl: 'https://example.com/a',
    feedId: '1',
    pwd: 'm8k2',
    feedName: '例子星球 - Telegram Channel',
    isRead: false,
    isFavorite: false,
  },
  {
    id: 'e2',
    name: '条目二',
    desc: '',
    tags: ['标签A'],
    image: '',
    size: '',
    date: '2026-10-14T10:00:00Z',
    link: '',
    links: [],
    sourceUrl: '',
    feedId: '2',
    pwd: null,
    feedName: 'demo',
    isRead: true,
    isFavorite: true,
  },
];

/* 详情接口（GET /api/entries/:id）比卡片多返回正文：e1 有正文与提取码，e2 什么正文都没有。
 * detailBodyMode 切换 e1 的正文形态（text 有文字 / images 纯图块 / no-text 老数据无文字），
 * 用来验证「摘要不会和正文重复出现两遍」。 */
let detailBodyMode = 'text';
/** 阅读页展开正文的形态：v1（纯文本）/ rich（bodyVersion 2 结构化块） */
let readerBodyMode = 'v1';
const miniEntryDetail = (id) => {
  const base = miniEntriesAll().find((x) => x.id === id);
  if (!base) return null;
  const d = Object.assign({}, base, {
    content: id === 'e1' ? '正文第一段，说明这份资源怎么取。\n附线路两条，第二条是备份。' : '',
    bodyJson: null,
    images: [],
    pwd: id === 'e1' ? 'm8k2' : null,
  });
  if (id === 'e1' && detailBodyMode === 'images') {
    d.content = '';
    d.bodyJson = JSON.stringify([{ t: 'img', src: 'https://img.example/1.png' }]);
  } else if (id === 'e1' && detailBodyMode === 'rich') {
    d.content = '';
    d.bodyVersion = 2;
    d.bodyJson = JSON.stringify([
      { t: 'h', level: 3, v: [{ t: 'text', v: '小节' }] },
      { t: 'p', v: [{ t: 'text', v: '图文正文' }] },
      { t: 'img', src: 'https://img.example/1.png' },
    ]);
  } else if (id === 'e1' && detailBodyMode === 'no-text') {
    d.content = '';
  } else if (id === 'e1' && detailBodyMode === 'long') {
    // 40 段长正文：用来验证「一次铺开 + 吸顶收起」，不再有折叠分支
    d.content = Array.from(
      { length: 30 },
      (_, i) => `这是第 ${i + 1} 段正文，用来验证卡片详情一次铺开后的阅读与关闭。`,
    ).join('\n');
  }
  return d;
};

const toDto = (f) => ({
  id: String(f.id),
  url: f.url,
  title: f.title || f.url,
  customTitle: f.customTitle || null,
  siteUrl: null,
  description: '',
  icon: null,
  enabled: !!f.enabled,
  cardEnabled: !!f.cardEnabled,
  fullText: !!f.fullText,
  groupName: f.groupName || '',
  sortOrder: Number(f.sortOrder || 0),
  entryCount: Number(f.entryCount || 0),
  unreadCount: Number(f.unreadCount || 0),
  lastFetchedAt: f.lastFetchedAt || null,
  refreshMinutes: f.refreshMinutes == null ? null : Number(f.refreshMinutes),
  effectiveRefreshMinutes:
    f.refreshMinutes == null ? miniSettingsSource.refreshMinutes : Number(f.refreshMinutes),
  nextRefreshAt: null,
  status: f.status || null,
  error: f.error || '',
});
const groupsOf = (feeds) => {
  const set = new Set();
  for (const f of feeds) {
    const g = (f.groupName || '').trim();
    if (g) set.add(g);
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'zh'));
};
const feedsPayload = () => {
  const feeds = miniFeeds
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map(toDto);
  if (feedsEmptyNext)
    return {
      feeds: [],
      total: 0,
      enabled: 0,
      cardEnabled: 0,
      groups: [],
      groupOrder: miniGroupOrder.slice(),
      flags: {},
      refreshMinutes: miniSettingsSource.refreshMinutes,
      keepDays: miniSettingsSource.keepDays,
      autoRefreshMinutes: miniSettingsSource.autoRefreshMinutes,
    };
  return {
    feeds,
    total: feeds.length,
    enabled: feeds.filter((f) => f.enabled).length,
    cardEnabled: feeds.filter((f) => f.cardEnabled).length,
    groups: groupsOf(feeds),
    groupOrder: miniGroupOrder.slice(),
    flags: { total: 0, unread: 0, favorite: 0 },
    refreshMinutes: miniSettingsSource.refreshMinutes,
    keepDays: miniSettingsSource.keepDays,
    autoRefreshMinutes: miniSettingsSource.autoRefreshMinutes,
  };
};
const normUrl = (u) => String(u || '').replace(/\/+$/, '');
const pushFeed = (url, groupName) => {
  miniFeeds.push({
    id: nextId(),
    url,
    title: url.replace(/^https?:\/\//, '').split('/')[0],
    customTitle: null,
    groupName: groupName || '',
    enabled: true,
    cardEnabled: true,
    refreshMinutes: null,
    sortOrder: Math.max(...miniFeeds.map((f) => f.sortOrder), -1) + 1,
    entryCount: 0,
    lastFetchedAt: null,
    status: null,
    error: '',
  });
};

// 与核心 reader.ts applyEntryFlag 同口径：文章 / 卡片两份列表同步换新对象，
// 未读计数与收藏计数只按「前后态真的变了」调整一次（走 stub 的用例据此断言两页同步）。
const applyFlagEverywhere = (id, patch) => {
  const st = w.feedlore.state;
  const key = String(id);
  const rdIdx = (st.rdEntries || []).findIndex((x) => String(x.id) === key);
  const cIdx = (st.entries || []).findIndex((x) => String(x.id) === key);
  if (rdIdx < 0 && cIdx < 0) return null;
  const before = rdIdx >= 0 ? st.rdEntries[rdIdx] : st.entries[cIdx];
  if (rdIdx >= 0) {
    const arr = st.rdEntries.slice();
    arr[rdIdx] = Object.assign({}, arr[rdIdx], patch);
    st.rdEntries = arr;
  }
  if (cIdx >= 0) {
    const arr = st.entries.slice();
    arr[cIdx] = Object.assign({}, arr[cIdx], patch);
    st.entries = arr;
  }
  st.rdFlags = st.rdFlags || { total: 0, unread: 0, favorite: 0 };
  if (patch.isRead !== undefined && !!patch.isRead !== !!before.isRead) {
    const d = patch.isRead ? -1 : 1;
    st.rdFlags.unread = Math.max(0, Number(st.rdFlags.unread || 0) + d);
    const fi = (st.feedList || []).findIndex((f) => String(f.id) === String(before.feedId));
    if (fi >= 0) {
      const arr = st.feedList.slice();
      arr[fi] = Object.assign({}, arr[fi], {
        unreadCount: Math.max(0, Number(arr[fi].unreadCount || 0) + d),
      });
      st.feedList = arr;
    }
  }
  if (patch.isFavorite !== undefined && !!patch.isFavorite !== !!before.isFavorite) {
    st.rdFlags.favorite = Math.max(
      0,
      Number(st.rdFlags.favorite || 0) + (patch.isFavorite ? 1 : -1),
    );
  }
  return before;
};

// 回顶钮读的「当前容器滚动位置」：真实核心按 state.tab 选容器，这里由测试直接给值
let stubScrollTop = 0;

/* AI 异步任务的「迷你任务表」：POST 建一条 queued，第一次 GET 就直接给终态。
   这样轮询循环不需要真的等 1.5 秒，测试仍然走完整的 提交 → 轮询 → 终态 路径。 */
let aiJobSeq = 0;
const aiJobsById = new Map();

w.feedlore = {
  errText: errorText,
  // 组件通过 core 调用（真实实现，桩只替换 apiFetch 这一层）
  submitAiJob: (body) => aiJobClient.submitAiJob(w.feedlore, body),
  pollAiJob: (id, opts) => aiJobClient.pollAiJob(w.feedlore, id, opts),
  /* 探索引用卡按 id 取详情（与 core/reader.articles.ts#readerEntryCard 同口径）：
     404 → null，其它错误抛出；请求本身仍走下面被记录的 apiFetch 桩。 */
  readerEntryCard: async (id) => {
    const res = await w.feedlore.apiFetch('/api/entries/' + encodeURIComponent(id));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  },
  activeScrollTop: () => stubScrollTop,
  __setScrollTop: (v) => {
    stubScrollTop = Number(v) || 0;
  },
  scrollTop: () => {
    calls.push(['scrollTop']);
  },
  apiFetch: (url, opts) => {
    calls.push(['apiFetch', url, opts && opts.method, opts && opts.body]);
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    const ok = (data, status = 200) =>
      Promise.resolve({ ok: true, status, json: () => Promise.resolve(data) });
    const bad = (error, status = 400) =>
      Promise.resolve({ ok: false, status, json: () => Promise.resolve({ error }) });

    // ---- 模型 / 关于 / 偏好 ----
    if (url.indexOf('/api/ai-usage') === 0 && method === 'GET') return ok(aiUsagePayload);
    if (url.indexOf('/api/ai-requests') === 0 && method === 'GET') return ok(aiRequestsPayload);
    if (url === '/api/llm/models' && method === 'POST') {
      if (modelsFailNext) {
        modelsFailNext = false;
        return ok({ ok: false, models: [], error: 'The upstream returned 404 for /models' });
      }
      return ok({ ok: true, models: modelsPayload.slice() });
    }
    if (url === '/api/prefs' && method === 'GET') {
      return ok({
        llm: prefsLlm,
        groupOrder: miniGroupOrder.slice(),
        filters: miniFilters.slice(),
        watchRules: miniWatchRules.slice(),
        layout: { digestEnabled: prefsDigestEnabled },
        digest: Object.assign({}, prefsDigest),
        aiTags: { enabled: prefsAiTagsEnabled },
        watchExpireDays: miniWatchExpireDays,
        webhookUrl: miniWebhook,
        llmProviders: prefsModels.slice(),
        llmVendors: vendorViews(),
        llmModels: modelViews(),
        llmRoutes: Object.assign({}, prefsRoutes),
      });
    }
    if (url === '/api/prefs' && method === 'POST') {
      if (!prefsPostOk) return bad('炸了', 500);
      if (body && Array.isArray(body.groupOrder)) {
        miniGroupOrder = body.groupOrder
          .filter((g) => typeof g === 'string')
          .map((g) => g.trim().slice(0, 40))
          .filter(Boolean);
      }
      if (body && body.llm) {
        const patch = Object.assign({}, prefsLlm);
        if (typeof body.llm.baseUrl === 'string') patch.baseUrl = body.llm.baseUrl;
        if (typeof body.llm.model === 'string') patch.model = body.llm.model;
        if (body.llm.temperature != null) patch.temperature = body.llm.temperature;
        // 与 lib/llm.js sanitizeUserLlm 同口径：思考只认严格布尔 / 三档白名单
        if (typeof body.llm.thinking === 'boolean') patch.thinking = body.llm.thinking;
        if (['low', 'medium', 'high'].indexOf(body.llm.thinkingDepth) >= 0)
          patch.thinkingDepth = body.llm.thinkingDepth;
        if (body.llm.clearApiKey) {
          patch.apiKeySet = false;
          patch.apiKeyHint = '';
        } else if (body.llm.apiKey) {
          patch.apiKeySet = true;
          patch.apiKeyHint = 'sk-…abcd';
        }
        prefsLlm = patch;
      }
      // 日报整组：服务端 lib/prefs.js sanitizeDigest 的口径（白名单 + clamp + lastAuto 由服务端独占）
      if (body && body.digest && typeof body.digest === 'object') {
        const d = body.digest;
        const merged = Object.assign({}, prefsDigest, d);
        prefsDigest = {
          auto: merged.auto === true,
          time:
            /^\d{2}:\d{2}$/.test(String(merged.time)) && merged.time < '24:00'
              ? String(merged.time)
              : DIGEST_CFG_DEFAULT.time,
          mode: ['enabled', 'all', 'custom'].indexOf(merged.mode) >= 0 ? merged.mode : 'enabled',
          feeds: Array.isArray(merged.feeds)
            ? merged.feeds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
            : [],
          maxPerFeed: clampInt(merged.maxPerFeed, 20, 1, 100),
          maxTotal: clampInt(merged.maxTotal, 150, 10, 500),
          keepDays: clampInt(merged.keepDays, 30, 1, 365),
          style: typeof merged.style === 'string' ? merged.style.trim().slice(0, 2000) : '',
          lastAuto: prefsDigest.lastAuto, // 客户端提交一律不影响
        };
      }
      // AI 智能标签开关：与 lib/prefs.js sanitizeAiTags 同口径，只认严格布尔
      if (
        body &&
        body.aiTags &&
        typeof body.aiTags === 'object' &&
        typeof body.aiTags.enabled === 'boolean'
      ) {
        prefsAiTagsEnabled = body.aiTags.enabled;
      }
      // v2.7.0：过滤规则 —— 复刻服务端 sanitizeFilters 的清洗口径（空模式丢弃）后回填
      if (Array.isArray(body && body.filters)) {
        miniFilters = body.filters
          .filter(
            (f) => f && typeof f === 'object' && typeof f.pattern === 'string' && f.pattern.trim(),
          )
          .slice(0, 50)
          .map((f, i) => ({
            id: typeof f.id === 'string' && f.id.trim() ? f.id.trim().slice(0, 40) : 'f' + (i + 1),
            on: f.on !== false,
            act: f.act === 'allow' ? 'allow' : 'block',
            field: ['title', 'desc', 'content', 'all'].indexOf(f.field) >= 0 ? f.field : 'all',
            kind: f.kind === 're' ? 're' : 'kw',
            pattern: f.pattern.trim().slice(0, 200),
            scope: normScope(f.scope),
          }));
      }
      // v2.10.0：关注 / 屏蔽规则同样带 scope，空关键字规则被丢弃
      if (Array.isArray(body && body.watchRules)) {
        miniWatchRules = body.watchRules
          .map((r) => {
            const keywords = normKws(r && r.keywords);
            if (!r || !keywords.length) return null;
            const act = r.act === 'block' ? 'block' : 'watch';
            return {
              id:
                typeof r.id === 'string' && r.id.trim()
                  ? r.id.trim().slice(0, 40)
                  : 'w' + (miniWatchRules.length + 1),
              name: typeof r.name === 'string' ? r.name.trim().slice(0, 40) : '',
              keywords,
              act,
              notify: act === 'watch' && r.notify === true,
              on: r.on !== false,
              scope: normScope(r.scope),
            };
          })
          .filter(Boolean)
          .slice(0, 30);
      }
      if (body && body.watchExpireDays !== undefined) {
        const n = Number(body.watchExpireDays);
        miniWatchExpireDays = Number.isFinite(n) ? Math.min(3650, Math.max(0, Math.round(n))) : 90;
      }
      if (body && typeof body.webhookUrl === 'string') {
        miniWebhook = body.webhookUrl.trim().slice(0, 600);
      }
      /* 0017：厂商 → 模型两层（与服务端 lib/llmProviders.ts 同口径） */
      if (body && body.llmVendor) {
        const p = body.llmVendor;
        const id = p.id || 'mock-vendor-' + ++prefsVendorSeq;
        const old = prefsVendors.find((x) => x.id === id) || {};
        const baseUrl = String(p.baseUrl || old.baseUrl || '').replace(/\/+$/, '');
        const name =
          String(p.name || old.name || '').trim() ||
          String(baseUrl)
            .replace(/^[a-z]+:\/\//, '')
            .split('/')[0];
        const keySet = p.apiKey === '' ? false : p.apiKey ? true : !!old.apiKeySet;
        const view = { id, name, baseUrl, apiKeySet: keySet, apiKeyHint: keySet ? 'sk-…mock' : '' };
        prefsVendors = old.id
          ? prefsVendors.map((x) => (x.id === id ? view : x))
          : prefsVendors.concat([view]);
      }
      if (body && body.llmVendorDelete) {
        prefsVendors = prefsVendors.filter((x) => x.id !== body.llmVendorDelete);
        prefsModels = prefsModels.filter((m) => m.vendorId !== body.llmVendorDelete);
      }
      if (body && body.llmModel) {
        const p = body.llmModel;
        const id = p.id || 'mock-model-' + ++prefsModelSeq;
        const old = prefsModels.find((x) => x.id === id) || {};
        const view = {
          id,
          vendorId: p.vendorId || old.vendorId || '',
          name: p.name != null ? String(p.name) : old.name || '',
          model: p.model || old.model || '',
          temperature:
            p.temperature == null
              ? old.temperature == null
                ? 0.3
                : old.temperature
              : p.temperature,
          thinking: typeof p.thinking === 'boolean' ? p.thinking : !!old.thinking,
          thinkingDepth: p.thinkingDepth == null ? old.thinkingDepth || 0 : p.thinkingDepth,
          isDefault: p.isDefault === true || !!old.isDefault,
        };
        prefsModels = old.id
          ? prefsModels.map((x) => (x.id === id ? view : x))
          : prefsModels.concat([view]);
        if (p.isDefault === true)
          prefsModels = prefsModels.map((x) => Object.assign({}, x, { isDefault: x.id === id }));
        if (!prefsModels.some((x) => x.isDefault) && prefsModels.length) {
          prefsModels = prefsModels.map((x, i) => Object.assign({}, x, { isDefault: i === 0 }));
        }
      }
      if (body && body.llmModelDelete) {
        prefsModels = prefsModels.filter((x) => x.id !== body.llmModelDelete);
        if (prefsModels.length && !prefsModels.some((x) => x.isDefault)) {
          prefsModels = prefsModels.map((x, i) => Object.assign({}, x, { isDefault: i === 0 }));
        }
      }
      if (body && body.llmRoutes && typeof body.llmRoutes === 'object') {
        for (const k of Object.keys(body.llmRoutes)) {
          prefsRoutes[k] = Object.assign({}, prefsRoutes[k] || {}, body.llmRoutes[k]);
        }
      }
      return ok({
        ok: true,
        groupOrder: miniGroupOrder.slice(),
        layout: {},
        filters: miniFilters.slice(),
        watchRules: miniWatchRules.slice(),
        digest: Object.assign({}, prefsDigest),
        aiTags: { enabled: prefsAiTagsEnabled },
        watchExpireDays: miniWatchExpireDays,
        webhookUrl: miniWebhook,
      });
    }
    if (url === '/api/watch/apply' && method === 'POST') {
      return ok({ ok: true, tagged: 20, watching: 5, blocked: 2, cleared: 1 });
    }
    if (url === '/api/digest/test-llm') return ok({ ok: true, reply: 'pong' });
    if (url === '/api/version') return ok(versionResponse);
    if (url === '/api/version/check') return ok(checkResponse);

    // ---- 数据源面板（P2c） ----
    if (url === '/api/feeds' && method === 'GET') {
      if (feedsFailNext) {
        feedsFailNext = false;
        return bad('HTTP 500', 500);
      }
      return ok(feedsPayload());
    }
    if (url === '/api/feeds/reorder' && method === 'POST') {
      const items = Array.isArray(body && body.feeds)
        ? body.feeds
        : Array.isArray(body)
          ? body
          : [];
      for (const it of items) {
        const f = miniFeeds.find((x) => String(x.id) === String(it.id));
        if (!f) continue;
        f.sortOrder = clampInt(it.sortOrder, f.sortOrder, 0, 100000);
        const gn = String(it.groupName != null ? it.groupName : '')
          .trim()
          .slice(0, 40);
        f.groupName = gn || '';
      }
      return ok({ ok: true, updated: items.length });
    }
    if (url === '/api/feeds' && method === 'POST') {
      if (addShouldFail) {
        addShouldFail = false;
        return bad('E_FETCH_FAILED');
      }
      const u = String((body && body.url) || '').trim();
      if (!/^https?:\/\//i.test(u)) return bad('E_RSS_URL_SCHEME_UNSUPPORTED');
      if (miniFeeds.some((f) => f.url === u)) return bad('E_FEED_URL_DUPLICATE');
      pushFeed(u, body && body.groupName);
      const nf = miniFeeds[miniFeeds.length - 1];
      return ok({ ok: true, existed: false, feed: toDto(nf), added: 3 });
    }
    if (url === '/api/feeds/refresh' && method === 'POST') {
      return ok({
        ok: true,
        at: new Date().toISOString(),
        added: 5,
        skipped: 0,
        failed: refreshAllFailed ? [{ feedId: '1', error: 'timeout' }] : [],
      });
    }
    if (url === '/api/feeds/refresh-progress' && method === 'GET') {
      return ok({ running: false, label: '', total: 0, done: 0, startedAt: null });
    }
    if (url === '/api/feeds/import' && method === 'POST') {
      if (importShouldFail) {
        importShouldFail = false;
        return bad('E_UNEXPECTED_OPML');
      }
      const text = String((body && body.opml) || '');
      if (!text.trim()) return bad('E_EMPTY_OPML');
      const urls = [...text.matchAll(/xmlUrl="([^"]+)"/g)].map((m) => m[1]).filter(Boolean);
      const existing = new Set(miniFeeds.map((f) => normUrl(f.url)));
      const seen = new Set();
      const groups = new Set();
      let added = 0;
      const grp = /data-group="甲组"/.test(text) ? '甲组' : '';
      for (const u of urls) {
        const nu = normUrl(u);
        if (!nu || seen.has(nu) || existing.has(nu)) continue;
        seen.add(nu);
        pushFeed(u, grp);
        added++;
        if (grp) groups.add(grp);
      }
      return ok({ ok: true, added, duplicated: urls.length - added, groups: [...groups] });
    }
    const feedRoute = url.match(/^\/api\/feeds\/([^/]+)(\/refresh)?$/);
    if (feedRoute) {
      const id = feedRoute[1];
      const f = miniFeeds.find((x) => String(x.id) === String(id));
      if (!f) return bad('E_FEED_NOT_FOUND', 404);
      if (feedRoute[2] && method === 'POST') {
        f.entryCount += 3;
        f.lastFetchedAt = Date.now();
        return ok({ ok: true, result: { added: 3 }, feed: toDto(f) });
      }
      if (method === 'PATCH' || method === 'POST') {
        if (patchHold) return patchHold;
        if (patchFailNext) {
          patchFailNext = false;
          return bad('boom', 500);
        }
        if (body.enabled !== undefined) f.enabled = !!body.enabled;
        if (body.cardEnabled !== undefined) f.cardEnabled = !!body.cardEnabled;
        if (body.fullText !== undefined) f.fullText = !!body.fullText;
        if (body.groupName !== undefined)
          f.groupName = String(body.groupName).trim().slice(0, 40) || '';
        if (body.title !== undefined)
          f.customTitle = String(body.title).trim().slice(0, 200) || null;
        if (body.sortOrder !== undefined)
          f.sortOrder = clampInt(body.sortOrder, f.sortOrder, 0, 100000);
        if (body.refreshMinutes !== undefined) {
          const raw = body.refreshMinutes;
          const n = Number(raw);
          f.refreshMinutes =
            raw === null || raw === '' || raw === 'global' || !Number.isFinite(n) || n <= 0
              ? null
              : clampInt(n, 30, 5, 1440);
        }
        // 订阅地址：与真服务端同规则 —— 协议校验、每用户内 URL 唯一、改地址后按新地址试抓（probe）
        let urlChanged = false;
        if (body.url !== undefined) {
          const nu = String(body.url).trim();
          if (!/^https?:\/\//i.test(nu)) return bad('E_RSS_URL_SCHEME_UNSUPPORTED');
          if (miniFeeds.some((x) => x.id !== f.id && normUrl(x.url) === normUrl(nu))) {
            return bad('E_FEED_URL_DUPLICATE', 409);
          }
          if (normUrl(nu) !== normUrl(f.url)) {
            f.url = nu;
            urlChanged = true;
          }
        }
        return ok({
          ok: true,
          urlChanged: urlChanged || undefined,
          probe: urlChanged
            ? urlProbeFail
              ? { ok: false, error: '拿不到该地址的 feed' }
              : { ok: true, added: 4 }
            : undefined,
          feed: toDto(f),
        });
      }
      if (method === 'DELETE') {
        const i = miniFeeds.indexOf(f);
        if (i >= 0) miniFeeds.splice(i, 1);
        return ok({ ok: true });
      }
    }
    if (url === '/api/config' && method === 'GET') {
      if (cfgHold) return cfgHold;
      if (!adminFlag) return bad('E_ADMIN_ONLY', 403);
      // 站点级只剩采集参数：模型与日报都改走 /api/prefs（账号级）
      return ok({
        username: 'tester',
        role: 'admin',
        source: Object.assign({}, miniSettingsSource),
      });
    }
    if (url === '/api/config' && method === 'POST') {
      if (body && body.source) {
        const s = body.source;
        if (s.refreshMinutes !== undefined)
          miniSettingsSource.refreshMinutes = clampInt(s.refreshMinutes, 20, 5, 1440);
        if (s.keepPerFeed !== undefined)
          miniSettingsSource.keepPerFeed = clampInt(s.keepPerFeed, 300, 0, 5000);
        if (s.keepDays !== undefined)
          miniSettingsSource.keepDays = clampInt(s.keepDays, 0, 0, 3650);
        if (s.timeoutSeconds !== undefined)
          miniSettingsSource.timeoutSeconds = clampInt(s.timeoutSeconds, 25, 5, 120);
        if (s.concurrency !== undefined)
          miniSettingsSource.concurrency = clampInt(s.concurrency, 3, 1, 10);
        if (s.autoRefreshMinutes !== undefined)
          miniSettingsSource.autoRefreshMinutes = clampInt(s.autoRefreshMinutes, 0, 0, 1440);
        if (s.proxyUrl !== undefined)
          miniSettingsSource.proxyUrl = String(s.proxyUrl || '')
            .trim()
            .slice(0, 500);
      }
      return ok({ ok: true });
    }
    // ---- 登录设备（会话管理） ----
    if (url === '/api/sessions' && method === 'GET') {
      return ok({ sessions: miniSessions.map((x) => Object.assign({}, x)) });
    }
    if (url === '/api/sessions/revoke-others' && method === 'POST') {
      const n = miniSessions.filter((x) => !x.current).length;
      miniSessions = miniSessions.filter((x) => x.current);
      return ok({ ok: true, revoked: n });
    }
    const sessRoute = url.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessRoute && method === 'DELETE') {
      const sid = decodeURIComponent(sessRoute[1]);
      const sess = miniSessions.find((x) => x.id === sid);
      if (!sess) return bad('E_SESSION_NOT_FOUND', 404);
      if (sess.current) return bad('E_CANNOT_REVOKE_CURRENT', 400);
      if (sessionsDeleteFail) {
        sessionsDeleteFail = false;
        return bad('boom', 500);
      }
      miniSessions = miniSessions.filter((x) => x.id !== sid);
      return ok({ ok: true });
    }
    // ---- MCP 访问令牌 ----
    if (url === '/api/mcp-tokens' && method === 'GET') {
      return ok({ tokens: miniTokens.map((x) => Object.assign({}, x)) });
    }
    if (url === '/api/mcp-tokens' && method === 'POST') {
      const tn = String((body && body.name) || '').trim();
      if (!tn) return bad('E_BAD_REQUEST');
      const tk = {
        id: 't' + (miniTokens.length + 1),
        name: tn,
        prefix: 'flm_new',
        createdAt: '2026-11-14T00:00:00.000Z',
        lastUsedAt: null,
      };
      miniTokens.push(tk);
      return ok({ ok: true, secret: 'flm_new_S3CR3T', token: Object.assign({}, tk) });
    }
    const tokRoute = url.match(/^\/api\/mcp-tokens\/([^/]+)$/);
    if (tokRoute && method === 'DELETE') {
      const tid = decodeURIComponent(tokRoute[1]);
      if (tokenDeleteFail) {
        tokenDeleteFail = false;
        return bad('boom', 500);
      }
      miniTokens = miniTokens.filter((x) => x.id !== tid);
      return ok({ ok: true });
    }
    // ---- 账号 / 用户管理 / 状态（P2d） ----
    if (url === '/api/users' && method === 'GET') {
      if (usersFailNext) {
        usersFailNext = false;
        return bad('boom', 500);
      }
      return ok({ users: miniUsers.map((u) => Object.assign({}, u)) });
    }
    if (url === '/api/users' && method === 'POST') {
      const un = String((body && body.username) || '').trim();
      if (!un) return bad('E_BAD_REQUEST');
      if (String((body && body.password) || '').length < 4) return bad('E_PASSWORD_TOO_SHORT');
      if (miniUsers.some((u) => u.username === un)) return bad('E_USERNAME_TAKEN');
      const nu = {
        id: String(100 + miniUsers.length),
        username: un,
        role: body.role === 'admin' || body.role === 'readonly' ? body.role : 'user',
        createdAt: null,
        feedCount: 0,
        isSelf: false,
      };
      miniUsers.push(nu);
      return ok({ ok: true, user: { id: nu.id, username: nu.username, role: nu.role } });
    }
    const userRoute = url.match(/^\/api\/users\/(\d+)$/);
    if (userRoute) {
      const uid = userRoute[1];
      const u = miniUsers.find((x) => x.id === uid);
      if (!u) return bad('E_USER_NOT_FOUND', 404);
      if (method === 'PATCH') {
        if (body && body.role !== undefined)
          u.role = body.role === 'admin' || body.role === 'readonly' ? body.role : 'user';
        if (body && typeof body.password === 'string') {
          if (body.password.length < 4) return bad('E_PASSWORD_TOO_SHORT');
        }
        return ok({ ok: true, user: { id: u.id, username: u.username, role: u.role } });
      }
      if (method === 'DELETE') {
        miniUsers = miniUsers.filter((x) => x.id !== uid);
        return ok({ ok: true });
      }
    }
    if (url === '/api/account' && method === 'POST') {
      if (!accountPostOk) return bad('E_CURRENT_PASSWORD_WRONG');
      if (!body || (!String(body.username || '').trim() && !String(body.newPassword || '')))
        return bad('E_NOTHING_TO_UPDATE');
      if (body.newPassword && String(body.newPassword).length < 4)
        return bad('E_NEW_PASSWORD_TOO_SHORT');
      return ok({
        ok: true,
        username: String(body.username || '').trim() || 'tester',
        role: 'admin',
      });
    }
    if (url === '/api/logout' && method === 'POST') return ok({ ok: true });
    if (url === '/api/status' && method === 'GET') {
      if (statusFailNext) {
        statusFailNext = false;
        return bad('HTTP 500', 500);
      }
      return ok(statusPayload());
    }
    // ---- AI 视图 / 日报（P3a） ----
    if (url === '/api/digests' && method === 'GET') return ok({ dates: miniDigestDates.slice() });
    if (url.startsWith('/api/digest?') && method === 'GET') {
      const date = decodeURIComponent(url.split('date=')[1] || '');
      return ok({ date, digest: miniDigestFor(date) });
    }
    // 旧同步入口保留（CLI/脚本），网页已不再调用
    if (url === '/api/digest/generate' && method === 'POST') {
      if (genFailNext) {
        genFailNext = false;
        return bad('E_MODEL_URL_UNREACHABLE', 502);
      }
      const date = todayStr();
      const d = Object.assign(miniDigestFor('2026-10-15'), { date });
      if (!miniDigestDates.includes(date)) miniDigestDates.unshift(date);
      return ok({ ok: true, cached: false, digest: d });
    }
    // ---- AI 异步任务：提交即返回 queued，第一次轮询就给终态 ----
    if (url === '/api/ai/jobs' && method === 'POST') {
      const id = 'job-' + ++aiJobSeq;
      const kind = String((body && body.kind) || '');
      const job = {
        id,
        kind,
        status: 'queued',
        label:
          kind === 'digest'
            ? '日报'
            : kind === 'explore'
              ? '探索：' + ((body && body.question) || '')
              : (body && body.action) || '单篇 AI',
        result: null,
        error: '',
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        durationMs: 0,
      };
      aiJobsById.set(id, job);
      return ok({ ok: true, job });
    }
    const aiJobMatch = url.match(/^\/api\/ai\/jobs\/([^/]+)$/);
    if (aiJobMatch && method === 'GET') {
      const job = aiJobsById.get(aiJobMatch[1]);
      if (!job) return bad('E_AI_JOB_NOT_FOUND', 404);
      if (job.status !== 'succeeded' && job.status !== 'failed') {
        if (job.kind === 'digest') {
          if (genFailNext) {
            genFailNext = false;
            job.status = 'failed';
            job.error = 'E_MODEL_URL_UNREACHABLE: the model base URL is unreachable';
          } else {
            const date = todayStr();
            const d = Object.assign(miniDigestFor('2026-10-15'), { date });
            if (!miniDigestDates.includes(date)) miniDigestDates.unshift(date);
            job.status = 'succeeded';
            job.result = { cached: false, digest: d };
          }
        } else if (job.kind === 'ai_tags') {
          job.status = 'succeeded';
          job.result = { tags: ['测试', '标签'], model: 'Qwen/Qwen3-8B' };
        } else if (job.kind === 'explore') {
          job.status = 'succeeded';
          job.result = {
            answer: '按你的订阅，最近值得看的是这几条 [#1]。',
            refs: [
              {
                id: 'e1',
                name: '最近的好剧推荐',
                feedName: '影视小报',
                date: '2026-11-16',
                desc: '摘要',
                image: null,
              },
            ],
            model: 'Qwen/Qwen3-8B',
            matched: 12,
          };
        } else {
          job.status = 'succeeded';
          job.result = { result: '这是 AI 生成的摘要。' };
        }
        job.finishedAt = new Date().toISOString();
        job.durationMs = 12;
      }
      return ok({ ok: true, job });
    }
    // ---- 卡片视图 / 条目（P3b） ----
    if (url.indexOf('/api/entries?') === 0 && method === 'GET') {
      const params = new URLSearchParams(url.split('?')[1]);
      const q = params.get('q') || '';
      let list = miniEntriesAll();
      // 分组 / 频道筛选：feeds= 是显式白名单（空串 = 什么都不返回，与服务端一致）
      const feedsParam = params.get('feeds');
      if (feedsParam !== null) {
        const ids = feedsParam.split(',').filter(Boolean);
        list = list.filter((e) => ids.indexOf(String(e.feedId)) >= 0);
      }
      if (q) list = list.filter((e) => (e.name + e.desc + (e.tags || []).join('')).indexOf(q) >= 0);
      return ok({
        entries: list,
        tags: [
          { tag: '标签A', n: 2 },
          { tag: '标签B', n: 1 },
        ],
        hasMore: false,
      });
    }
    const entryRoute = url.match(/^\/api\/entries\/([^/]+)$/);
    if (entryRoute && method === 'PATCH') return ok({ ok: true });
    if (entryRoute && method === 'GET') {
      const d = miniEntryDetail(decodeURIComponent(entryRoute[1]));
      return d ? ok(d) : bad('E_ENTRY_NOT_FOUND', 404);
    }
    return bad('未实现的路由：' + method + ' ' + url, 404);
  },
  isAdmin: () => adminFlag,
  isReadonly: () => !!(w.feedlore && w.feedlore.state && w.feedlore.state.role === 'readonly'),
  isWritable: () => !(w.feedlore && w.feedlore.state && w.feedlore.state.role === 'readonly'),
  toast: noop('toast'),
  downloadUrl: noop('downloadUrl'),
  goLogin: noop('goLogin'),
  // 导出包上传：请求体是 File 本身，桩只记录 URL / 文件名并回固定结果
  uploadArchive: (url, file) => {
    calls.push(['uploadArchive', url, file && file.name]);
    if (uploadFail) {
      return Promise.resolve({
        ok: false,
        status: 400,
        json: async () => ({ error: 'E_IMPORT_INVALID', message: 'bad archive', status: 400 }),
      });
    }
    const body =
      url === '/api/restore'
        ? {
            ok: true,
            kind: 'site',
            counts: {
              users: 1,
              accounts: 1,
              feeds: 2,
              entries: 5,
              digests: 0,
              images: 0,
              articles: 0,
            },
          }
        : {
            ok: true,
            kind: 'user',
            feeds: { inserted: 1, skipped: 2 },
            entries: { inserted: 3, skipped: 4 },
            digests: { inserted: 0, skipped: 1 },
            prefs: true,
            llm: importLlmOutcome,
          };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  },
  lockPageScroll: noop('lockPageScroll'),
  unlockPageScroll: noop('unlockPageScroll'),
  getSettingsSummary: () => '共 12 个订阅源 · 采集开启 10 个 · 卡片展示 8 个',
  setSettingsSummary: (v) => calls.push(['setSettingsSummary', v]),
  getAppearance: () => Object.assign({}, appearance),
  setAppearance: (k, v) => {
    calls.push(['setAppearance', k, v]);
    appearance[k] = v;
    fireAppearanceChanged();
  },
  applyTheme: (m, animate) => {
    calls.push(['applyTheme', m, animate]);
    appearance.theme = m;
    fireAppearanceChanged();
  },
  resetAppearance: () => {
    calls.push(['resetAppearance']);
    Object.assign(appearance, {
      theme: 'auto',
      accent: 'blue',
      fontSize: 'm',
      density: 'compact',
      listDensity: 'compact',
      readerFont: 'sans',
      readerLh: 'm',
      readerGap: 'm',
      readerIndent: 'm',
      readerFs: 'm',
      readerWidth: 'm',
    });
    fireAppearanceChanged();
  },

  /* ---- 数据源面板桥（P2c，对齐 app.js 语义） ---- */
  state: {
    feedList: [],
    feedMeta: {},
    groupOrder: [],
    collapsedGroups: new Set(),
    srcGroupsOpen: [],
    tag: null,
    username: 'tester',
    role: 'admin',
    entries: [],
    tags: [],
    q: '',
    feedFilter: null,
    cardGroup: null,
    sort: 'new',
    size: 'all',
    view: 'grid',
    tab: 'reader',
    hasMore: false,
    loading: false,
    loadError: false,
    offset: 0,
    pageSize: 24,
    rdEntries: [],
    rdExpanded: new Set(),
    rdBody: new Map(),
    rdBodyErr: new Set(),
    rdScope: 'all',
    rdFeedId: null,
    rdGroup: null,
    rdQ: '',
    rdFlags: { total: 2, unread: 1, favorite: 1 },
    rdLoading: false,
    rdReadError: false,
    rdReadErrorMsg: '',
  },
  loadFeeds: async () => {
    const res = await w.feedlore.apiFetch('/api/feeds');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    w.feedlore.state.feedList = data.feeds || [];
    w.feedlore.state.feedMeta = data;
    w.feedlore.state.groupOrder = Array.isArray(data.groupOrder) ? data.groupOrder : [];
    w.feedlore.state.collapsedGroups = new Set(layoutStub.collapsedGroups);
    w.feedlore.state.srcGroupsOpen = (layoutStub.srcGroupsOpen || []).slice();
    if (data.flags) w.feedlore.state.rdFlags = data.flags;
    calls.push(['loadFeeds']);
    w.feedlore.renderFeedSelect();
    return data;
  },
  loadPage: noop('loadPage'),
  renderFeedSelect: noop('renderFeedSelect'),
  renderReaderChannels: noop('renderReaderChannels'),
  scheduleAutoRefresh: noop('scheduleAutoRefresh'),
  setLayout: (k, v) => {
    calls.push(['setLayout', k, v]);
    if (k === 'collapsedGroups') layoutStub.collapsedGroups = v;
    if (k === 'srcGroupsOpen') {
      layoutStub.srcGroupsOpen = v;
      w.feedlore.state.srcGroupsOpen = v.slice();
    }
  },
  bindSections: (root) => {
    calls.push(['bindSections']);
    const saved = layoutStub.sections;
    (root || document).querySelectorAll('details.sec[data-sec]').forEach((d) => {
      if (d.dataset.secBound === '1') return;
      d.dataset.secBound = '1';
      const k = d.getAttribute('data-sec');
      if (k in saved) d.open = !!saved[k];
      d.addEventListener('toggle', () => {
        saved[k] = d.open;
      });
    });
  },
  exportOpml: noop('exportOpml'),
  // v1.6.0：账号面板「一键安装」桥（旧 app.js promptInstall）
  promptInstall: () => {
    calls.push(['promptInstall']);
    return Promise.resolve(promptInstallResult);
  },
  // —— 视图导航 / ⋮ 溢出菜单读取的 shell 快照 ——
  getShell: () => Object.assign({}, shellSnap),
  switchView: (v) => {
    calls.push(['switchView', v]);
    shellSnap.view = v;
    shellSnap.statVisible = v === 'cards';
    shellTick();
  },
  // 日报开关：与 core/reader.ts 同口径——写偏好 + 刷顶栏快照；关掉时正停在日报页要弹回文章页
  digestIsEnabled: () => shellSnap.digestVisible !== false,
  setDigestEnabled: (on) => {
    calls.push(['setDigestEnabled', on]);
    const next = on !== false;
    shellSnap.digestVisible = next;
    if (!next && shellSnap.view === 'ai') shellSnap.view = 'reader';
    shellTick();
  },
  refresh: () => {
    calls.push(['refresh']);
    return Promise.resolve();
  },
  // —— v2.1.0：覆盖层（组件见 src/ui/Overlays.jsx） ——
  getToastState: () => Object.assign({}, overlayState.toast),
  getNewPillState: () => Object.assign({}, overlayState.pill),
  getLightboxState: () => Object.assign({}, overlayState.box),
  // v1.3.8-test2：统一确认框（组件在 Overlays，设置面板只 await 结果）
  getConfirmState: () => Object.assign({}, overlayState.confirm),
  confirm: (opts) => {
    calls.push(['confirm', opts]);
    return Promise.resolve(opts && opts.input ? promptValue : true);
  },
  settleConfirm: (ok, v) => {
    calls.push(['settleConfirm', ok, v]);
    overlayState.confirm = Object.assign({}, overlayState.confirm, { open: false });
    overlaysTick();
  },
  cancelConfirm: () => {
    calls.push(['cancelConfirm']);
    overlayState.confirm = Object.assign({}, overlayState.confirm, { open: false });
    overlaysTick();
  },
  applyPendingFresh: () => {
    calls.push(['applyPendingFresh']);
  },
  closeLightbox: () => {
    calls.push(['closeLightbox']);
    overlayState.box = { src: '', show: false };
    overlaysTick();
  },
  stepLightbox: (d) => {
    calls.push(['stepLightbox', d]);
  },
  cycleTheme: () => calls.push(['cycleTheme']),
  openSettings: (t) => {
    calls.push(['openSettings', t]);
  },
  // v1.7.0：AI 视图桥（P3a；v1.4.0 起子页导航随「日报设置」一起删除）
  linkLabel: (url) => {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (_) {
      return '链接';
    }
  },
  // v1.8.0：卡片视图桥（P3b，对齐 app.js 语义）
  fmtDate: (d) => (d ? String(d).slice(0, 10) : ''),
  copyText: (t) => {
    clipboardWrites.push(String(t));
    return Promise.resolve(true);
  },
  openLinkMenu: (_anchor, urls, onPick) => {
    calls.push(['openLinkMenu', urls.length]);
    onPick(urls[1] || urls[0]);
  },
  // 与 core/feeds.ts firstPageSize 同口径：窄屏一小批（≤20），桌面整批。骨架屏用它对齐首屏张数。
  firstPageSize: () => {
    const narrow = w.innerWidth <= 720;
    return narrow ? Math.min(w.feedlore.state.pageSize, 20) : w.feedlore.state.pageSize;
  },
  filterEntries: () => {
    const st = w.feedlore.state;
    let list = (st.entries || []).filter((e) => {
      if (st.tag && !(e.tags || []).includes(st.tag)) return false;
      if (st.size && st.size !== 'all') {
        if (!e.size) return false;
      }
      return true;
    });
    if (st.sort === 'name') list = list.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return list;
  },
  cardsSearch: (v) => {
    w.feedlore.state.q = v;
    w.feedlore.state.tag = null;
    // 与 core/index.ts 同口径：搜索默认按相关度，之后用户仍可从 ⋮ 菜单改档
    if (v && w.feedlore.state.sort !== 'relevance') w.feedlore.state.sort = 'relevance';
    return cardsLoad(true);
  },
  cardsFilterFeed: (v) => {
    w.feedlore.state.feedFilter = v ? v : null;
    w.feedlore.state.cardGroup = null;
    w.feedlore.state.tag = null;
    return cardsLoad(true);
  },
  // 与 core/index.js 同口径：再点同一个组 = 取消；选中分组时清掉频道筛选
  cardsFilterGroup: (g) => {
    calls.push(['cardsFilterGroup', g]);
    const st = w.feedlore.state;
    st.cardGroup = g === st.cardGroup ? null : g;
    if (st.cardGroup != null) {
      st.feedFilter = null;
      st.tag = null;
    }
    return cardsLoad(true);
  },
  cardsSort: (v) => {
    w.feedlore.state.sort = v;
    cardsTick();
  },
  cardsView: (m) => {
    w.feedlore.state.view = m;
    cardsTick();
  },
  cardsTag: (t) => {
    w.feedlore.state.tag = t || null;
    cardsTick();
  },
  cardsLoadMore: () => cardsLoad(false),
  // 窄屏频道抽屉（v1.3.10）：与真实 core 一样，状态落在 body 的类上
  cardsToggleDrawer: () => {
    const on = !w.document.body.classList.contains('cards-drawer-open');
    w.document.body.classList.toggle('cards-drawer-open', on);
    calls.push(['cardsToggleDrawer', on]);
  },
  cardsCloseDrawer: () => {
    w.document.body.classList.remove('cards-drawer-open');
    calls.push(['cardsCloseDrawer']);
  },
  // 条目状态改动一律「换新对象」，与 core 同口径（列表项是 React.memo 的，引用不变不重绘）；
  // 文章页与卡片页两份列表一起换，谁切回来看到的都是同一状态
  cardsSetFlag: async (id, patch) => {
    applyFlagEverywhere(id, patch);
    cardsTick();
    readerTick();
    return true;
  },
  // 打开卡片详情即记为已读（真实实现见 core/ui.ts cardDetailRead → reader.ts markEntryRead）
  cardsDetailRead: (id) => {
    calls.push(['cardsDetailRead', id]);
    applyFlagEverywhere(id, { isRead: true });
    cardsTick();
    readerTick();
  },
  jumpToFeed: (id, focusId) => {
    calls.push(['jumpToFeed', id, focusId]);
  },
  // v1.9.0：阅读页桥（P3c，对齐 app.js 语义）
  fmtFull: (d) => (d ? String(d).slice(0, 16).replace('T', ' ') : ''),
  fmtBadge: (n) => {
    const v = Math.max(0, Math.floor(Number(n) || 0));
    if (v < 1000) return String(v);
    const compact = (unit) => {
      const tenths = Math.round(v / (unit / 10));
      if (tenths >= 100) return String(Math.round(tenths / 10));
      return (tenths / 10).toFixed(1).replace(/\.0$/, '');
    };
    if (v >= 100000000) return compact(100000000) + '亿';
    if (v >= 10000) return compact(10000) + 'w';
    return compact(1000) + 'k';
  },
  readerAccordionOn: () => true,
  readerSetScope: (scope) => {
    calls.push(['readerSetScope', scope]);
    const st = w.feedlore.state;
    st.rdScope = scope;
    st.rdFeedId = null;
    st.rdGroup = null;
    st.rdWatch = null;
    st.__watchPrevScope = null;
    readerTick();
  },
  // 与 core/reader.ts 同口径：进入关注/屏蔽强制忽略范围，退出还原
  readerSetWatch: (key) => {
    calls.push(['readerSetWatch', key]);
    const st = w.feedlore.state;
    let v = key === 'watch' || key === 'block' ? key : null;
    if (v && st.rdWatch === v) v = null;
    if (!v && !st.rdWatch) return;
    if (v) {
      if (!st.rdWatch) st.__watchPrevScope = st.rdScope !== 'all' ? st.rdScope : null;
      st.rdScope = 'all';
    } else {
      st.rdScope = st.__watchPrevScope || 'all';
      st.__watchPrevScope = null;
    }
    st.rdWatch = v;
    st.rdFeedId = null;
    st.rdGroup = null;
    readerTick();
  },
  readerSetFeed: (id) => {
    calls.push(['readerSetFeed', id]);
    w.feedlore.state.rdFeedId = Number(id);
    w.feedlore.state.rdGroup = null;
    w.feedlore.state.rdScope = 'all';
    w.feedlore.state.rdWatch = null;
    readerTick();
  },
  readerSetGroup: (g) => {
    calls.push(['readerSetGroup', g]);
    const st = w.feedlore.state;
    // 与 core/reader.ts 同口径：再点同一个组 = 取消筛选
    st.rdGroup = g === st.rdGroup ? null : g;
    st.rdFeedId = null;
    readerTick();
  },
  readerOpenSource: () => calls.push(['readerOpenSource']),
  readerSearch: (q) => {
    calls.push(['readerSearch', q]);
    w.feedlore.state.rdQ = q;
    readerTick();
  },
  readerToggleArt: (id) => {
    calls.push(['readerToggleArt', id]);
    const st = w.feedlore.state;
    if (st.rdExpanded.has(id)) {
      st.rdExpanded.delete(id);
    } else {
      st.rdExpanded.add(id);
      if (!st.rdBody.has(id)) {
        const base = {
          id,
          name: '条目一',
          tags: ['标签A'],
          aiTags: ['AI标签A'],
          link: 'https://pan.quark.cn/s/abc',
          links: ['https://pan.quark.cn/s/abc'],
          sourceUrl: 'https://example.com/a',
          date: '2026-10-15T10:00:00Z',
        };
        st.rdBody.set(
          id,
          readerBodyMode === 'rich'
            ? Object.assign(base, {
                bodyVersion: 2,
                content: '',
                bodyJson: JSON.stringify([
                  { t: 'h', level: 2, v: [{ t: 'text', v: '小节标题' }] },
                  {
                    t: 'p',
                    v: [
                      { t: 'text', v: '正文 ' },
                      { t: 'a', href: 'https://example.com/x', v: [{ t: 'text', v: '链接' }] },
                    ],
                  },
                  { t: 'list', ordered: false, items: [[{ t: 'p', v: [{ t: 'text', v: '甲' }] }]] },
                  { t: 'quote', blocks: [{ t: 'p', v: [{ t: 'text', v: '引用' }] }] },
                  { t: 'pre', code: 'const a = 1;', lang: 'js' },
                  { t: 'img', src: 'https://img.example/b.png' },
                  {
                    t: 'table',
                    head: [[{ t: 'text', v: '名称' }], [{ t: 'text', v: '说明' }]],
                    rows: [[[{ t: 'text', v: '甲' }], [{ t: 'text', v: '乙' }]]],
                  },
                  {
                    t: 'figure',
                    img: { src: 'https://img.example/fig.png', alt: '示意' },
                    caption: [{ t: 'text', v: '图注文字' }],
                  },
                ]),
              })
            : readerBodyMode === 'long'
              ? Object.assign(base, {
                  bodyVersion: 1,
                  // 40 段长正文：用来验证长文一次铺开，而不是折叠后分两次渲染
                  content: Array.from(
                    { length: 30 },
                    (_, i) => `这是第 ${i + 1} 段正文，用来验证长文一次铺开后的阅读节奏。`,
                  ).join('\n'),
                })
              : Object.assign(base, {
                  bodyVersion: 1,
                  content: '第一段正文。\n第二段正文。',
                }),
        );
      }
    }
    readerTick();
  },
  readerCollapseAll: () => {
    calls.push(['readerCollapseAll']);
    w.feedlore.state.rdExpanded.clear();
    readerTick();
  },
  readerReadAll: () => calls.push(['readerReadAll']),
  readerToggleFav: (id) => {
    calls.push(['readerToggleFav', id]);
    const st = w.feedlore.state;
    // 与 core/reader.ts applyEntryFlag 同口径：换掉那一条对象，其余保持同一引用
    st.rdEntries = (st.rdEntries || []).map((x) =>
      String(x.id) === String(id) ? Object.assign({}, x, { isFavorite: !x.isFavorite }) : x,
    );
    readerTick();
  },
  readerTagToCards: (t, ai) => calls.push(['readerTagToCards', t, !!ai]),
  readerSetTag: (t, ai) => calls.push(['readerSetTag', t, !!ai]),
  readerToggleAccordion: () => calls.push(['readerToggleAccordion']),
  readerToggleDrawer: () => calls.push(['readerToggleDrawer']),
  readerCloseDrawer: () => calls.push(['readerCloseDrawer']),
  // —— 频道栏分组折叠 + 栏宽（折叠集合与栏宽存在 stub 的 state 上，模拟账号布局偏好） ——
  readerCollapsedGroups: () => new Set((w.feedlore.state.rdCollapsedGroups || []).map(String)),
  readerToggleGroupCollapse: (g) => {
    calls.push(['readerToggleGroupCollapse', g]);
    const st = w.feedlore.state;
    const set = new Set((st.rdCollapsedGroups || []).map(String));
    const k = String(g || '');
    if (set.has(k)) set.delete(k);
    else set.add(k);
    st.rdCollapsedGroups = Array.from(set);
    readerTick();
    cardsTick(); // 折叠集合两边共用（侧栏 + 卡片页筛选），核心改动会派发两个信号
  },
  readerToggleAllGroups: () => {
    calls.push(['readerToggleAllGroups']);
    const st = w.feedlore.state;
    const names = (st.feedList || []).map((f) => String(f.groupName || '').trim());
    const uniq = Array.from(new Set(names));
    const cur = (st.rdCollapsedGroups || []).map(String);
    st.rdCollapsedGroups = uniq.length && uniq.every((n) => cur.indexOf(n) >= 0) ? [] : uniq;
    readerTick();
    cardsTick();
  },
  READER_SIDE_DEFAULT: 232,
  READER_SIDE_MIN: 180,
  READER_SIDE_MAX: 400,
  readerSideCap: () => Math.max(180, Math.min(400, Math.floor((w.innerWidth || 1024) * 0.4))),
  getReaderSideWidth: () =>
    w.feedlore.state.readerSideWidth == null ? 232 : w.feedlore.state.readerSideWidth,
  applyReaderSideWidth: (px) => {
    const v = Math.min(w.feedlore.readerSideCap(), Math.max(180, Math.round(Number(px)) || 232));
    document.documentElement.style.setProperty('--reader-side-w', v + 'px');
    return v;
  },
  setReaderSideWidth: (px) => {
    const v = w.feedlore.applyReaderSideWidth(px);
    calls.push(['setReaderSideWidth', v]);
    w.feedlore.state.readerSideWidth = v;
  },
  feedTitle: (f) =>
    !f || typeof f !== 'object' ? f || '' : f.customTitle || f.title || f.url || '',
  shortFeedName: (n) =>
    String(n || '')
      .replace(/\s*-\s*Telegram Channel\s*$/i, '')
      .trim(),
  groupFeeds(feeds) {
    const map = new Map();
    for (const f of feeds) {
      const g = String(f.groupName || '').trim();
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(f);
    }
    const order = w.feedlore.state.groupOrder || [];
    const seen = new Set();
    const names = [];
    for (const g of order)
      if (g && map.has(g) && !seen.has(g)) {
        names.push(g);
        seen.add(g);
      }
    for (const g of map.keys())
      if (g && !seen.has(g)) {
        names.push(g);
        seen.add(g);
      }
    if (map.has('')) names.push('');
    return names.map((name) => ({ name, feeds: map.get(name) }));
  },
};
// v2.0.0：组件改为 `import { core } from '@core'`，测试用 tests/ui/stub-core.js 顶上这个别名；
// 替身读的是 Node 的 globalThis.__uiCore（bundle 在 Node 里执行），这里把同一份桩暴露出去。
global.__uiCore = w.feedlore;
const layoutStub = { collapsedGroups: [], srcGroupsOpen: [], sections: {} };

/* 卡片视图（P3b）：复刻 app.js 的 loadPage 语义（数据归共享 state，UI 靠 __cardsTick 重绘） */
const cardsTick = () => w.dispatchEvent(new w.Event('__cardsTick'));
const shellTick = () => w.dispatchEvent(new w.Event('__shellTick'));
const readerTick = () => w.dispatchEvent(new w.Event('__readerTick'));

/** 阅读页条目（P3c 测试用） */
const READER_ENTRIES = () => [
  {
    id: 'r1',
    name: '文章一',
    desc: '这是一段用于列表摘要的纯文本描述，长度足够撑满两行。',
    tags: ['标签A'],
    aiTags: ['AI标签A'],
    size: '2.5G',
    date: '2026-10-15T10:00:00Z',
    feedName: '例子星球 - Telegram Channel',
    isRead: false,
    isFavorite: false,
    sourceUrl: 'https://example.com/a1',
    image: '/api/img?u=https%3A%2F%2Fexample.com%2Fa1.jpg&w=400',
  },
  {
    id: 'r2',
    name: '文章二',
    desc: '',
    tags: [],
    size: '',
    date: '2026-10-14T10:00:00Z',
    feedName: 'demo',
    isRead: true,
    isFavorite: true,
  },
];
const readerSetEntries = (list) => {
  w.feedlore.state.rdEntries = list;
  readerTick();
};
async function cardsLoad(reset) {
  const s = w.feedlore;
  if (s.state.loading) return;
  s.state.loading = true;
  if (reset) {
    s.state.offset = 0;
    s.state.hasMore = true;
    s.state.entries = [];
  }
  cardsTick();
  try {
    const qs = new URLSearchParams({
      limit: String(s.state.pageSize || 24),
      offset: String(s.state.offset || 0),
    });
    if (s.state.q) qs.set('q', s.state.q);
    qs.set('sort', s.state.sort || 'new');
    // 与 core/feeds.ts 的 loadPage 同口径：分组优先于频道
    if (s.state.cardGroup != null) {
      const ids = (s.state.feedList || [])
        .filter((f) => f.cardEnabled && String(f.groupName || '').trim() === s.state.cardGroup)
        .map((f) => f.id);
      qs.set('feeds', ids.join(','));
    } else if (s.state.feedFilter) qs.set('feeds', String(s.state.feedFilter));
    else qs.set('scope', 'cards');
    const res = await s.apiFetch('/api/entries?' + qs.toString());
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (reset) s.state.tags = data.tags || [];
    const seen = new Set(s.state.entries.map((e) => e.id));
    for (const e of data.entries || []) if (!seen.has(e.id)) s.state.entries.push(e);
    s.state.offset += (data.entries || []).length;
    s.state.hasMore = !!data.hasMore && (data.entries || []).length > 0;
    s.state.loadError = false;
  } catch (err) {
    if (!s.state.entries.length) s.state.loadError = true;
    else s.toast('加载失败：' + (err.message || err), false);
  } finally {
    s.state.loading = false;
    cardsTick();
  }
}

require('./.build/mount-settings.cjs');
require('./.build/mount-ai.cjs');
require('./.build/mount-cards.cjs');
require('./.build/mount-reader.cjs');
require('./.build/mount-overlays.cjs');
require('./.build/mount-error-boundary.cjs');
require('./.build/kernel.cjs');
require('./.build/ui.cjs');
const __mount = w.__mount;
const __mountAi = w.__mountAi;
const __mountCards = w.__mountCards;
const __mountReader = w.__mountReader;
const __mountOverlays = w.__mountOverlays;
const __mountScrollTop = w.__mountScrollTop;
__mount(document.getElementById('settingsRoot'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 轮询等待条件成立（最多 ms 毫秒），容忍 jsdom 下 React 渲染 / 副作用的时序抖动
const waitFor = async (fn, ms = 1000, step = 20) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (fn()) return true;
    } catch (_) {
      /* 元素尚未就绪 */
    }
    await sleep(step);
  }
  return false;
};
/* 详情动作行（.btn-fav / .btn-jump）依赖异步拉正文：CardDetail 在 full 到位前渲染
 * .art-loading，此时没有动作行。旧写法用固定 sleep(40) 后裸 .click()，jsdom 下偶发
 * 渲染更慢就命中 null → 未捕获 FATAL 吞掉整份报告（且掩盖前面 t() 的真实失败）。
 * 这里等到元素就绪再点；超时不抛，留给紧随其后的 t() 断言去判 FAIL，既不误杀也不掩盖。 */
const clickReady = async (sel, ms = 1200) => {
  await waitFor(() => !!document.querySelector(sel), ms);
  const el = document.querySelector(sel);
  if (el) el.click();
};
/* 打开详情弹窗后正文走异步 query，旧写法固定 sleep(60) 等渲染：jsdom 慢时断言
 * 命中 .art-loading（正文未到位）而误报 FAIL。改为等到目标正文节点出现再断言。 */
const waitReady = (sel, ms = 1500) => waitFor(() => !!document.querySelector(sel), ms);
/* 关闭弹窗是异步的（Radix Dialog 状态落地 + React 卸载）；直接 sleep(40) 后再开新弹窗，
 * 旧正文节点可能还没卸载，waitReady 会命中旧 DOM 立即返回 → 断言读到上一模式的内容。
 * 显式等旧遮罩消失，保证下一次打开是干净的 DOM。 */
const waitGone = (sel, ms = 1500) => waitFor(() => !document.querySelector(sel), ms);
const mask = () => document.querySelector('.modal-mask');
// 窄屏下 .tab 里还有描述文字，按 .tab-label 比对才不会被 desc 干扰
const tabBtn = (label) =>
  [...document.querySelectorAll('.tabs .tab')].find((b) => {
    const l = b.querySelector('.tab-label');
    return (l ? l.textContent : b.textContent) === label;
  });
const clickTab = (label) => tabBtn(label).click();
const callsOf = (name) => calls.filter((c) => c[0] === name);
const lastCall = (name) => {
  const c = callsOf(name);
  return c[c.length - 1];
};
const setInput = (sel, v) => {
  const input = document.querySelector(sel);
  // React 会给实例打 value 补丁做变更追踪；必须走原型 setter 才能让 onChange 感知到变化（测试专用）
  const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
  setter.call(input, v);
  input.dispatchEvent(new w.Event('input', { bubbles: true }));
};
const setArea = (sel, v) => {
  const el = document.querySelector(sel);
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, v);
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
};
const setVal = (el, v) => {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
  setter.call(el, v);
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
};
const setAreaEl = (el, v) => {
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
};
// 统一设置「选择器」的值：原生 <select> 走 value setter，自绘 Dropdown（button.dd-trigger）
// 走真实交互（展开 → 点对应选项），这样 onChange 与真机一致。Dropdown 的触发器带原生 value
// 属性，读值断言（el.value）仍照旧可用。
const setSel = async (sel, v) => {
  const el = document.querySelector(sel);
  if (!el) throw new Error('无选择器: ' + sel);
  if (el.classList && el.classList.contains('dd-trigger')) {
    if (el.disabled) return;
    el.click();
    await sleep(40);
    const _wrap = document.querySelector(el.getAttribute('data-wrap') || '#' + (el.id || ''));
    const items = [...document.querySelectorAll('.dd-item')];
    const target = items.find((it) => {
      const lab = it.querySelector('.dd-item-label');
      return (
        it.getAttribute('data-value') === String(v) ||
        (lab && lab.getAttribute('data-value') === String(v))
      );
    });
    if (!target) {
      if (el.click) el.click();
      throw new Error('下拉无选项: ' + v);
    }
    target.click();
    await sleep(40);
    return;
  }
  Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
};
const setSelEl = async (el, v) => {
  if (el.classList && el.classList.contains('dd-trigger')) {
    if (el.disabled) return;
    el.click();
    await sleep(40);
    const target = [...document.querySelectorAll('.dd-item')].find(
      (it) => it.getAttribute('data-value') === String(v),
    );
    if (!target) {
      el.click();
      throw new Error('下拉无选项: ' + v);
    }
    target.click();
    await sleep(40);
    return;
  }
  Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
};
const keydown = (el, key) =>
  el.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true }));
const clickEl = (sel) => document.querySelector(sel).click();
const postsTo = (url) => callsOf('apiFetch').filter((c) => c[1] === url && c[2] === 'POST');
const patchesTo = (url) => callsOf('apiFetch').filter((c) => c[1] === url && c[2] === 'PATCH');
const lastPostBody = (url) => JSON.parse(postsTo(url)[postsTo(url).length - 1][3]);
const lastPatchBody = (url) => {
  const p = patchesTo(url);
  return p.length ? JSON.parse(p[p.length - 1][3]) : null;
};
const countApi = (url, method) =>
  callsOf('apiFetch').filter((c) => c[1] === url && (c[2] || 'GET') === (method || 'GET')).length;
const deletesTo = (url) => callsOf('apiFetch').filter((c) => c[1] === url && c[2] === 'DELETE');
const rowOf = (id) => document.querySelector('.feed-row[data-id="' + id + '"]');
const rowIds = () =>
  [...document.querySelectorAll('.feed-row')].map((r) => r.getAttribute('data-id'));
const headNames = () =>
  [...document.querySelectorAll('.feed-group-head')].map((h) => h.getAttribute('data-group'));
/** #feedList 的直接子元素里按 DOM 顺序归纳「分组 → 行 id 列表」 */
const rowsByGroup = () => {
  const out = new Map();
  let cur = '';
  for (const el of document.querySelector('#feedList').children) {
    if (el.classList.contains('feed-group-head')) cur = el.getAttribute('data-group') || '';
    else if (el.classList.contains('feed-row')) {
      if (!out.has(cur)) out.set(cur, []);
      out.get(cur).push(el.getAttribute('data-id'));
    }
  }
  return out;
};
/* ---- A 方案（列表 + 详情两层）辅助 ---- */
const sheetEl = () => document.querySelector('.ds-sheet');
const openSheet = async (id) => {
  rowOf(id).click();
  await sleep(50);
};
const closeSheet = async () => {
  document.querySelector('.ds-close').click();
  await sleep(50);
};
/** 命名分组默认收起：把当前所有收起的组逐个点开（拖拽 / 行级用例的前置） */
const expandAllGroups = async () => {
  for (const h of [...document.querySelectorAll('#feedList .feed-group-head.collapsed')]) {
    h.click();
    await sleep(30);
  }
};
/** 找最近一条带「撤销」动作的 toast（可按首参文案过滤），返回调用记录 */
const undoToast = (msg) => {
  const list = callsOf('toast').filter(
    (c) => c[3] && typeof c[3].action === 'function' && (msg == null || c[1] === msg),
  );
  return list[list.length - 1];
};
const fireBlur = (el) => el.dispatchEvent(new w.FocusEvent('focusout', { bubbles: true }));
/** 详情层输入框按回车：先聚焦 —— jsdom 里未聚焦的元素 blur() 不会派发 focusout，
 *  而真实浏览器里回车时输入框本来就是焦点态。 */
const pressEnter = (sel) => {
  const el = document.querySelector(sel);
  el.focus();
  keydown(el, 'Enter');
};
const pressEsc = (sel) => {
  const el = document.querySelector(sel);
  el.focus();
  keydown(el, 'Escape');
};
const stubRect = (el, top, height) => {
  el.getBoundingClientRect = () => ({
    top,
    height,
    bottom: top + height,
    left: 0,
    right: 100,
    width: 100,
    x: 0,
    y: top,
  });
};
const origEFP =
  typeof w.document.elementFromPoint === 'function'
    ? w.document.elementFromPoint.bind(w.document)
    : null;
const withEFP = (el, fn) => {
  w.document.elementFromPoint = () => el;
  try {
    fn();
  } finally {
    if (origEFP) w.document.elementFromPoint = origEFP;
    else delete w.document.elementFromPoint;
  }
};

(async () => {
  await sleep(60);
  const results = [];
  /* V4.0：每条用例打上类别标签，报告时分成「行为测试」与「架构契约」两组。
   * 判定依据：函数体读源码文本（fs.readFileSync / readFile）即为架构契约守卫 —— 它钉的是
   * 「源码/CSS 长这样」，不是用户可见行为。V4 后续重构会重命名模块、换掉自研实现，
   * 这类守卫的红灯是「预期契约变更」的信号，和行为回归要分开看，避免混在一起误判。
   * 用函数源码静态判定，不改任何一条既有用例。 */
  const kindOf = (fn) =>
    /\breadFileSync\b|\breadFile\b/.test(String(fn)) ? 'contract' : 'behavior';
  const t = (name, fn) => {
    const kind = kindOf(fn);
    try {
      fn();
      results.push(['PASS', name, kind]);
    } catch (e) {
      results.push(['FAIL', name + ' —— ' + e.message, kind]);
    }
  };
  /* 异步用例必须排队串行（用 ta 注册）：它们会临时替换 fetch 桩、改共享 state，
     并发启动会互相踩桩 —— 表现为「同一份代码这次过、下次挂」的假失败。 */
  let pending = Promise.resolve();
  const ta = (name, fn) => {
    const kind = kindOf(fn);
    pending = pending.then(async () => {
      try {
        await fn();
        results.push(['PASS', name, kind]);
      } catch (e) {
        results.push(['FAIL', name + ' —— ' + (e && e.message), kind]);
      }
    });
    return pending;
  };

  // ============ index.html 挂载点（防「手术误删挂载点」回归） ============
  // 背景：v1.7.0 迁移 AI 视图时，替换区间跨过了 #settingsRoot，导致设置弹层不再挂载、
  // 设置按钮失效（直到 v1.8.2 才发现）。这里把四个挂载点钉死。
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  t('首屏优化：热启动跳过 350ms（缓存命中时不等满）', () => {
    if (indexHtml.indexOf('rs[ri].transferSize === 0') < 0)
      throw new Error('未按资源缓存命中判断热启动');
    if (indexHtml.indexOf('warm ? 0 : Math.max') < 0) throw new Error('热启动未跳过等待');
    // 冷启动的 350ms 保底仍在，不能有「无脑不等」的写法
    if (indexHtml.indexOf('Math.max(0, 350') < 0) throw new Error('冷启动保底丢失');
  });
  t('首屏优化：骨架 CSS 同源抽取（标记 + 构建插件都在）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const vite = fs.readFileSync(path.join(__dirname, '..', '..', 'vite.config.ts'), 'utf8');
    if (css.indexOf('CRITICAL_SHELL:START') < 0 || css.indexOf('CRITICAL_SHELL:END') < 0)
      throw new Error('style.css 缺骨架标记');
    if (vite.indexOf('inlineCriticalShell') < 0 || vite.indexOf('transformIndexHtml') < 0)
      throw new Error('构建插件未内联骨架');
    // 骨架里必须有主题变量与 body 背景，否则深色首屏会闪白
    const m = /CRITICAL_SHELL:START[\s\S]*?\*\/([\s\S]*?)CRITICAL_SHELL:END/.exec(css);
    if (!m || m[1].indexOf('--bg:') < 0 || m[1].indexOf('background: var(--bg)') < 0)
      throw new Error('骨架缺主题变量/背景');
  });
  t('首屏优化：内联骨架去注释、图片档位用白名单、灯箱复用已加载变体', () => {
    const root = path.join(__dirname, '..', '..');
    const vite = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8');
    if (vite.indexOf('[\\s\\S]*?') < 0 || vite.indexOf('/*') < 0)
      throw new Error('内联骨架未去注释（20KB 里 22% 是维护说明）');
    const thumb = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.parts.tsx'), 'utf8');
    if (!/widthSrcSet\(thumb, \[320, 640\]\)/.test(thumb) || /\[200, 400\]/.test(thumb))
      throw new Error('缩略图不在服务端白名单档位上，会拉默认大图');
    const ex = fs.readFileSync(path.join(root, 'src', 'ai', 'ExplorePane.tsx'), 'utf8');
    if (!/widthVariant\(hit\.image, 320\)/.test(ex)) throw new Error('探索缩略图档位未归位');
    const lb = fs.readFileSync(path.join(root, 'src', 'core', 'ui.lightbox.ts'), 'utf8');
    if (!/currentSrc/.test(lb)) throw new Error('灯箱没有复用浏览器已选中的图片变体');
  });
  t('首屏优化：路由零外部依赖、命令面板按需加载', () => {
    const root = path.join(__dirname, '..', '..');
    const router = fs.readFileSync(path.join(root, 'src', 'kernel', 'router.ts'), 'utf8');
    if (/from ['"]react-router-dom['"]/.test(router))
      throw new Error('路由表不应再拉整个 react-router');
    if (!/matchSegments/.test(router)) throw new Error('零依赖匹配器缺失');
    const points = fs.readFileSync(path.join(root, 'src', 'kernel', 'mount-points.ts'), 'utf8');
    if (!/id: 'cmdkRoot', lazy: true/.test(points)) throw new Error('命令面板未标记按需加载');
    const mounts = fs.readFileSync(path.join(root, 'src', 'kernel', 'mounts.tsx'), 'utf8');
    if (!/CommandPalette: \(\) => import\('\.\.\/cmdk\/CommandPalette'\)/.test(mounts))
      throw new Error('命令面板懒加载器缺失');
    if (!/installCmdkShortcut/.test(mounts)) throw new Error('⌘K 引导加载缺失');
  });
  t('交互性能：深链/展开等待改事件驱动，不再 25ms 空轮询', () => {
    const root = path.join(__dirname, '..', '..', 'src', 'core', 'reader.articles.ts');
    const src = fs.readFileSync(root, 'utf8');
    if (!/function waitUntil\(/.test(src) || !/on\(EVENT\.READER/.test(src))
      throw new Error('等待逻辑未接列表重绘事件');
    if (/setTimeout\(r, 25\)/.test(src)) throw new Error('25ms 固定轮询回潮');
    const hub = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'core', 'scrollSentinel.ts'),
      'utf8',
    );
    if (!/requestAnimationFrame\(flush\)/.test(hub)) throw new Error('哨兵滚动未按帧合并');
    for (const f of ['src/core/reader.flow.ts', 'src/views/CardsView.tsx']) {
      const s = fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
      if (!/registerSentinelCheck/.test(s)) throw new Error(f + ' 未接入统一滚动调度');
    }
  });
  t('index.html：React 挂载点齐全', () => {
    // v1.6.0：全局顶栏并入各视图后不再有独立的 <header class="topbar"> 顶栏元素
    for (const id of [
      'settingsRoot',
      'cmdkRoot',
      'aiRoot',
      'cardsRoot',
      'readerRoot',
      'overlaysRoot',
    ]) {
      if (indexHtml.indexOf('id="' + id + '"') < 0) throw new Error('缺 #' + id);
    }
    if (indexHtml.indexOf('<header class="topbar"') >= 0)
      throw new Error('顶栏已并入各视图，不应再有独立 <header class="topbar">');
  });
  t('index.html：仅剩 Vite 模块入口（/app.js 已退役）', () => {
    const appRefs = (indexHtml.match(/src="\/app\.js"/g) || []).length;
    const modRefs = (indexHtml.match(/src="\/src\/main\.tsx"/g) || []).length;
    if (appRefs !== 0) throw new Error('public/app.js 应已退役，仍被引用 ' + appRefs + ' 次');
    if (modRefs !== 1) throw new Error('/src/main.tsx 引用 ' + modRefs + ' 次');
  });

  // 阅读页网格必须落在挂载点 #readerRoot 自身：以前是外面套一层 + display:contents 抹盒子，
  // 而「display:contents 的祖先 + position:sticky」在部分引擎会静默失效（头部跟着内容滚走）。
  t('style.css：#readerRoot 自己承载阅读页网格（不靠 display:contents 抹盒子）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const m = css.match(/\.reader\s*>\s*#readerRoot\s*\{([^}]*)\}/);
    if (!m) throw new Error('缺 .reader > #readerRoot 规则');
    if (m[1].indexOf('display: grid') < 0)
      throw new Error('应设 display:grid，实际：' + m[1].trim());
    if (m[1].indexOf('var(--reader-side-w)') < 0) throw new Error('网格列宽应引用 --reader-side-w');
    const cards = css.match(/\.cards-sticky\s*\{([^}]*)\}/);
    if (!cards) throw new Error('缺 .cards-sticky 规则');
    if (/display:\s*contents/.test(cards[1])) {
      throw new Error(
        '.cards-sticky 不能再是 display:contents（吸顶元素挂在没有盒子的父级下面会失效）',
      );
    }
    if (!/position:\s*sticky/.test(cards[1])) throw new Error('.cards-sticky 自己应承担吸顶');
  });

  // 动效令牌（v1.5.2 修复 P1）：--dur-* 必须给出具体时长，严禁自引用 var(--dur-xxx)。
  // 自引用会形成 CSS 循环依赖、解析为「保证无效值」，使全站 transition/animation 回落 0s 硬切。
  t('style.css：动效令牌 --dur-* 不得自引用，且核心令牌须为具体时长', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const decls = [...css.matchAll(/--(dur-[a-z]+)\s*:\s*([^;]*);/g)];
    if (!decls.length) throw new Error('未找到任何 --dur-* 令牌声明');
    const coreDurs = ['dur-fast', 'dur-base', 'dur-med'];
    const seen = new Set();
    for (const [, name, rawVal] of decls) {
      if (seen.has(name)) continue; // 只看 :root 首次定义
      seen.add(name);
      const val = rawVal.trim();
      if (new RegExp('var\\(--' + name + '\\)').test(val)) {
        throw new Error(name + ' 自引用 var(--' + name + ')，会形成循环依赖使全站动效失效');
      }
      if (coreDurs.includes(name) && !/^[0-9.]+s$/.test(val)) {
        throw new Error(name + ' 必须是具体时长（如 .15s），实际：' + val);
      }
    }
  });

  // 移动端弹层只有一种形态（v1.3.6）：.dd-sheet 自己就是整屏，别再长出 .dd-page 这类形态变体类
  t('style.css：移动端弹层单一整屏形态（.dd-sheet 自带 100dvh，无 .dd-page 变体）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const m = css.match(/\.dd-sheet\s*\{([^}]*)\}/);
    if (!m) throw new Error('缺 .dd-sheet 规则');
    if (m[1].indexOf('100dvh') < 0)
      throw new Error('.dd-sheet 应自带整屏高度，实际：' + m[1].trim());
    if (/\.dd-page|\.dd-mask-page|ddUp|ddFade/.test(css))
      throw new Error('半屏 / 整屏已合并，那些是死类与死动画');
    for (const f of ['src/views/Dropdown.tsx', 'src/views/CardDetail.tsx']) {
      if (fs.readFileSync(path.join(root, f), 'utf8').indexOf('dd-page') >= 0)
        throw new Error(f + ' 仍在渲染 dd-page');
    }
  });

  // 设置弹层的 tab 栏 / 标题栏不许被压扁（v1.3.9）：.tabs 一旦 overflow 不是 visible，
  // 它作为 flex item 的自动最小尺寸就变成 0，会被 .modal-body 的长内容挤到 0 高，
  // 再被 overflow-y:hidden 整条裁掉 —— 症状就是「设置里子页全没了」。
  t('style.css：.tabs / .modal-head / .confirm-foot 不参与压缩', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    for (const sel of ['.tabs', '.modal-head', '.confirm-foot']) {
      const m = css.match(new RegExp(sel.replace('.', '\\.') + '\\s*\\{([^}]*)\\}'));
      if (!m) throw new Error('缺 ' + sel + ' 规则');
      if (!/flex:\s*0\s+0\s+auto/.test(m[1]))
        throw new Error(
          sel + ' 必须 flex:0 0 auto，否则长内容会把它挤扁：' + m[1].trim().slice(0, 120),
        );
    }
  });

  // 卡片页与文章页共用一套抽屉（v1.3.10）：「和文章页一样」不能靠两份长得差不多的规则维持，
  // 必须是同一条规则；同时窄屏不该再留工具栏里的频道下拉（两个入口抢同一件事）。
  t('style.css：卡片页抽屉复用文章页那套规则 + 窄屏收起频道下拉', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const masks = [...css.matchAll(/\.reader-mask,\s*\.cards-mask\s*\{([^}]*)\}/g)].map(
      (m) => m[1],
    );
    if (!masks.some((x) => x.includes('position: fixed')))
      throw new Error('遮罩应由 .reader-mask, .cards-mask 共用同一条规则');
    const sides = [...css.matchAll(/\.reader-side,\s*\.cards-side\s*\{([^}]*)\}/g)].map(
      (m) => m[1],
    );
    const drawer = sides.find((x) => x.includes('position: fixed'));
    if (!drawer) throw new Error('抽屉应由 .reader-side, .cards-side 共用同一条规则');
    if (drawer.indexOf('var(--z-drawer)') < 0) throw new Error('抽屉没走 --z-drawer 层级');
    if (drawer.indexOf('min(272px, 84vw)') < 0) throw new Error('抽屉宽度应与文章页一致');
    // 收起态必须真的不可达：只写 translateX(-104%) 的话，抽屉还在 Tab 序与无障碍树里
    if (!/visibility:\s*hidden/.test(drawer))
      throw new Error('收起态抽屉应 visibility:hidden（否则屏外内容仍可 Tab）');
    if (!/visibility 0s linear \.26s/.test(drawer))
      throw new Error('收起态应把 visibility 的隐藏推迟到滑出动画结束');
    if (
      !/body\.reader-drawer-open\s+\.reader-side,\s*body\.cards-drawer-open\s+\.cards-side\s*\{[^}]*visibility:\s*visible/.test(
        css,
      )
    ) {
      throw new Error('展开态抽屉应立刻 visibility:visible');
    }
    if (!/body\.cards-drawer-open\s+\.cards-side\s*\{\s*transform:\s*none/.test(css))
      throw new Error('缺 body.cards-drawer-open 的展开态');
    // ≤1080px 起抽屉就是唯一入口，头部下拉整体退场（不再只管窄屏工具栏那一处）
    if (!/#feedDD\s*\{\s*display:\s*none/.test(css))
      throw new Error('≤1080px 应把频道下拉收起（抽屉代替）');
  });

  // 频道抽屉滚动位置记忆（两页共用）：切频道收起 → 再打开不该回到顶部。
  // 两个真因各钉一条：焦点把顶部关闭按钮滚进可视区；列表没有 scrollTop 记忆。
  t('频道抽屉：两页共用滚动位置记忆 + 选中项可见校正 + focus preventScroll', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
    const helper = read('src/core/channelDrawerScroll.ts');
    const rv = read('src/core/reader.view.ts');
    const fd = read('src/core/feeds.ts');

    // 共用模块：关闭前 remember、打开后 restore；只认两个 variant，不许两页各写一份
    if (!/export function rememberChannelDrawerScroll/.test(helper))
      throw new Error('缺 rememberChannelDrawerScroll');
    if (!/export function restoreChannelDrawerScroll/.test(helper))
      throw new Error('缺 restoreChannelDrawerScroll');
    if (!/export function revealScrollTop/.test(helper)) throw new Error('缺选中项可见纯函数');
    if (/scrollIntoView\s*\(/.test(helper.replace(/\/\/.*$/gm, '')))
      throw new Error('抽屉聚焦不能用 scrollIntoView（会连带滚祖先 / 抢手势）');

    for (const [name, src, variant] of [
      ['文章页', rv, 'reader'],
      ['卡片页', fd, 'cards'],
    ]) {
      const open = src.indexOf('if (on) {');
      const close = src.indexOf('} else {', open);
      const openSeg = src.slice(open, close);
      const closeSeg = src.slice(close, close + 500);
      if (!openSeg.includes(`restoreChannelDrawerScroll('${variant}')`))
        throw new Error(name + '打开抽屉未恢复滚动位置');
      if (!closeSeg.includes(`rememberChannelDrawerScroll('${variant}')`))
        throw new Error(name + '收起抽屉未记滚动位置');
      if (!/focus\(\{ preventScroll: true \}\)/.test(openSeg))
        throw new Error(name + '打开时焦点未 preventScroll：关闭按钮会被滚进可视区');
    }

    // 唯一实现：helper 里只认两个 side id，两页 core 不再各自读写 scrollTop
    if ((helper.match(/sideId\s*=|'readerSide'|'cardsSide'/g) || []).length < 3)
      throw new Error('抽屉容器 id 映射不完整');
    if (!/getBoundingClientRect/.test(helper)) throw new Error('选中项可见校正需读几何');
  });

  // 窄屏卡片页顶栏压成一行 + 排序收成图标按钮（v1.3.11）：
  // 两行顶栏在手机上白吃一张卡片的高度；「最新发布 ▾」这种带文字的方块在 360px 下把标题挤没。
  t('style.css + sprite：卡片页窄屏一行顶栏、排序图标模式', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (!/\.dd-icon\s*\{\s*display:\s*none/.test(css))
      throw new Error('图标模式下 .dd-icon 应默认隐藏（宽屏仍用文字）');
    if (!/\.cards-head,\s*\.cards-head \.page-tools[^{]*\{\s*display:\s*contents/.test(css)) {
      throw new Error(
        '窄屏应把 .cards-head / .page-tools 退化成 display:contents，子元素才能并进同一行',
      );
    }
    if (!/#sortDD \.dd-label,\s*#sortDD \.dd-caret\s*\{\s*display:\s*none/.test(css))
      throw new Error('窄屏排序应只留图标');
    if (!/#sortDD \.dd-trigger\.has-icon/.test(css))
      throw new Error('缺排序图标按钮的方形尺寸规则');
    if (!/#sortDD \.dd-trigger\.has-icon\s*\{[^}]*background-image:\s*none/.test(css)) {
      throw new Error(
        '图标模式要去掉 .select 自带的下拉箭头背景，否则 32px 方块里会挤出第二个箭头',
      );
    }
    // 视图切换的尺寸已上移到基础规则（桌面与窄屏同高），窄屏只管排位
    if (!/#viewMode\s*\{\s*order:\s*4/.test(css))
      throw new Error('窄屏视图切换应排在第 4 位（标题右侧、搜索左侧）');
    if (!/\.viewmode\s*\{[^}]*height:\s*var\(--head-ctl/.test(css))
      throw new Error('视图切换外壳应跟 --head-ctl 走，与标题行其它按钮同高');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    if (html.indexOf('id="i-sort"') < 0) throw new Error('缺 #i-sort 图标');
  });

  // 两页头部同构（v1.3.10 统一）：一条「标题 + 图标工具组」吸顶条 + 一行搜索/筛选。
  // 此前卡片页桌面压根没有标题行（只有工具栏），文章页有 —— 同一个产品跑出两套头部。
  // 这组断言守的是「结构同构」，不是像素：谁把 .cards-head 藏回去、把排序塞回工具栏、
  // 把文章页的「频道」文字收掉或把放大镜挪到最左，都会在这里被拦下。
  t('style.css + 视图：文章页与卡片页共用同一套头部结构', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (/\.cards-search-toggle,\s*\.cards-head\s*\{\s*display:\s*none/.test(css)) {
      throw new Error('桌面卡片页也应有标题行，不能把 .cards-head 一起隐藏');
    }
    // 两页头部走同一组选择器（.page-head / .reader-head / .cards-head 共用一条规则）
    const headRule =
      [...css.matchAll(/\.page-head,[\s\S]{0,120}?\{([^}]*)\}/g)].map((m) => m[1])[0] || '';
    if (!/display:\s*flex/.test(headRule)) throw new Error('两页头部应由同一条 flex 规则定义');
    if (!/position:\s*sticky/.test(headRule))
      throw new Error('两页头部应同一条吸顶规则（top: --topbar-h）');
    if (!/min-height:\s*var\(--head-h\)/.test(headRule))
      throw new Error('头部高度应走 --head-h 令牌');
    if (!/\.page-head \.dd-trigger\s*\{[^}]*height:\s*var\(--head-ctl\)/.test(css)) {
      throw new Error('头部下拉应与其它图标按钮同高（--head-ctl）');
    }
    // 排序 / 视图切换 / 搜索都在标题行里，卡片页不再单独留一行工具栏
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    const head = cards.slice(cards.indexOf('wrap cards-head'), cards.indexOf('id="tagBar"'));
    // v1.6.0：排序 / 视图切换移入右侧 ⋮ 菜单（OverflowMenu），不再是工具栏上的并排控件
    if (head.indexOf('OverflowMenu') < 0 || head.indexOf('head-right') < 0) {
      throw new Error('右簇应含 ⋮ 溢出菜单（排序 / 视图切换 / 三视图 / 主题 / 设置）');
    }
    if (head.indexOf('cardControls') < 0 || head.indexOf('sortValue') < 0) {
      throw new Error('卡片页 ⋮ 菜单应传入排序与视图切换（cardControls / sortValue）');
    }
    if (head.indexOf('search-box page-search') < 0) {
      throw new Error('搜索框应住在标题行里，不该再单独占一行');
    }
    if (/className="wrap toolbar"/.test(cards)) {
      throw new Error('搜索搬进标题行后，卡片页不该还留着一层 .toolbar（那是多余的一整行高度）');
    }
    // 文章页：搜索同样在头部行内，且与卡片页一致地排在右簇末端（工具组之后）
    const reader = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    const rh = reader.slice(
      reader.indexOf('reader-head page-head'),
      reader.indexOf('className="reader-list"'),
    );
    if (rh.indexOf('reader-search page-search') < 0) throw new Error('文章页搜索应住在头部行里');
    if (rh.indexOf('reader-search page-search') < rh.indexOf('reader-head-tools')) {
      throw new Error('搜索应排在工具组之后（右簇末端），两页顺序必须一致');
    }
    if (
      reader
        .slice(reader.indexOf('className="reader-list"'))
        .indexOf('reader-search page-search') >= 0
    ) {
      throw new Error('文章页不应再有独立的搜索行');
    }
    // v1.6.0：文章页右簇（动作 + 搜索 + ⋮）统一收进 .reader-head-tools
    const tools = reader.slice(
      reader.indexOf('reader-head-tools'),
      reader.indexOf('id="readerList"'),
    );
    if (tools.indexOf('readerSearchToggle') < 0) throw new Error('文章页右簇缺搜索放大镜');
    if (tools.indexOf('OverflowMenu') < 0) throw new Error('文章页右簇缺 ⋮ 菜单');
    // 右簇整体靠右：auto 外边距挂在工具组上。挂在搜索框上会让右簇裂成两段 ——
    // 搜索现在是右簇的末端，空白必须出现在它前面（标题之后），而不是工具组与搜索之间。
    if (!/\.reader-head-tools\s*\{[^}]*margin-left:\s*auto/.test(css)) {
      throw new Error('右簇应靠右（.page-tools / .reader-head-tools 的 margin-left:auto）');
    }
    if (/\.reader-menu-label\s*\{\s*display:\s*none/.test(css)) {
      throw new Error('窄屏频道开关要保留「频道」文字，一枚光秃秃的 ☰ 读不出是菜单还是收起');
    }
  });

  // 断点体系（v1.3.10 头部重构）：720 换导航形态、820 / 720 换密度。
  // 这两个语义以后就是全站约定，谁再临时自造 640 / 900 之类的断点做布局降级，
  // 页面就会开始「一档一档地跳」，所以在这里钉住。
  t('style.css：断点体系（1080 导航降级 / 720 密度降级）+ 头部令牌', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');

    // 令牌
    if (!/--head-h:\s*48px/.test(css)) throw new Error('缺 --head-h 桌面值');
    if (!/--head-ctl:\s*32px/.test(css)) throw new Error('缺 --head-ctl 桌面值');
    const tablet = css.match(/--head-h:\s*44px;\s*--head-ctl:\s*36px/);
    if (!tablet)
      throw new Error('移动档应把 --head-h / --head-ctl 覆盖成 44 / 36（控件变大、条更矮）');

    // ≤720：侧栏收进抽屉 + 频道按钮出场 + 筛选下拉退场（导航降级统一到 720，与 JS resize 阈值一致）
    const iReaderRoot = css.indexOf('.reader > #readerRoot');
    const iMedia =
      iReaderRoot >= 0 ? css.lastIndexOf('@media (max-width: 720px)', iReaderRoot) : -1;
    const iMediaEnd = iReaderRoot >= 0 ? css.indexOf('@media (max-width: 560px)', iReaderRoot) : -1;
    const navBlock = iMedia >= 0 ? css.slice(iMedia, iMediaEnd >= 0 ? iMediaEnd : css.length) : '';
    if (iMedia < 0) throw new Error('缺 ≤720px 导航降级段（阅读页分栏降单列）');
    if (
      !/\.reader\s*>\s*#readerRoot\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/.test(
        navBlock,
      )
    ) {
      throw new Error('≤720px 应把阅读页分栏降成单列（网格在 #readerRoot 上）');
    }
    if (!/\.reader-side, \.cards-side\s*\{[^}]*position:\s*fixed/.test(navBlock)) {
      throw new Error('≤720px 应把两页的频道栏变成抽屉（同一条规则）');
    }
    if (!/\.reader-menu-btn, \.cards-menu-btn\s*\{[^}]*display:\s*inline-flex/.test(navBlock)) {
      throw new Error('≤720px 两页都该出现「频道」按钮');
    }
    if (!/#feedDD\s*\{\s*display:\s*none/.test(navBlock)) {
      throw new Error('≤720px 抽屉是唯一入口，头部筛选下拉该退场');
    }
    // 导航降级只写 720 这一档，不得再保留 1080 段
    if (css.indexOf('@media (max-width: 1080px)') >= 0)
      throw new Error('不应再保留 @media (max-width: 1080px) 导航降级段');

    // 触屏命中区：视觉 36px，纵向补到 44px（只扩上下，避免和邻键抢点击）
    if (!/\.page-head \.btn::after[\s\S]{0,200}?- 44px\) \/ 2/.test(css)) {
      throw new Error('移动端命中区应纵向补到 44px');
    }
  });

  // 正文字号归 --reader-fs 管：任何媒体查询里给 .art-text 重设 font-size 都会让
  // 手机端的「正文字号」失效（曾被 ≤720px 段钉成 --fs-md 盖掉）。
  t('style.css：媒体查询不得覆盖 .art-text 的字号，且 xs / xl 两档齐全', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const blocks = [];
    let i = 0;
    while ((i = css.indexOf('@media', i)) >= 0) {
      const brace = css.indexOf('{', i);
      if (brace < 0) break;
      let depth = 0,
        j = brace;
      for (; j < css.length; j++) {
        if (css[j] === '{') depth++;
        else if (css[j] === '}') {
          depth--;
          if (!depth) break;
        }
      }
      blocks.push(css.slice(brace, j + 1));
      i = j + 1;
    }
    if (blocks.some((b) => /\.art-text[^{]*\{[^}]*font-size\s*:/.test(b))) {
      throw new Error('媒体查询里给 .art-text 设了 font-size，会盖掉 --reader-fs');
    }
    for (const v of ['xs', 's', 'm', 'l', 'xl']) {
      if (!new RegExp('html\\[data-reader-fs="' + v + '"\\]\\s*\\{[^}]*--reader-fs').test(css)) {
        throw new Error('缺少正文字号档位: ' + v);
      }
    }
  });

  // 段距 / 首行缩进：三档齐全，m 档保持改造前的硬编码值，正文真的读 token。
  t('style.css：段距 / 首行缩进三档齐全，默认档等于旧硬编码值', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    for (const v of ['s', 'm', 'l']) {
      if (!new RegExp('html\\[data-reader-gap="' + v + '"\\]\\s*\\{[^}]*--reader-gap').test(css))
        throw new Error('缺少段距档位: ' + v);
      if (
        !new RegExp('html\\[data-reader-indent="' + v + '"\\]\\s*\\{[^}]*--reader-indent').test(css)
      )
        throw new Error('缺少缩进档位: ' + v);
    }
    if (!/--reader-gap:\s*1\.15em/.test(css) || !/--reader-gap-rich:\s*1\.05em/.test(css))
      throw new Error('段距默认档应与改造前一致（1.15em / 1.05em）');
    if (!/--reader-indent:\s*2em/.test(css)) throw new Error('缩进默认档应与改造前一致（2em）');
    if (!/\.art-text p \+ p\s*\{[^}]*margin-top:\s*var\(--reader-gap\)/.test(css))
      throw new Error('普通正文段距未走 token');
    if (!/\.art-rich p \+ p\s*\{[^}]*margin-top:\s*var\(--reader-gap-rich\)/.test(css))
      throw new Error('结构化正文段距未走 token');
    if (!/\.art-text p\.is-prose\s*\{[^}]*text-indent:\s*var\(--reader-indent\)/.test(css))
      throw new Error('散文段缩进未走 token');
  });

  // 搜索框统一成胶囊 + 去掉头部那条分隔线（v1.3.10）
  // 三处搜索（卡片页 .search-box、文章页 .reader-search、共用 .page-search）必须
  // 共用一条输入框规则，否则又会退化成「两个页面两种搜索框」。
  t('style.css：两页搜索框统一胶囊、头部不画分隔线', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (!/--search-h:\s*32px/.test(css))
      throw new Error('缺 --search-h 令牌（胶囊定高，须与 --head-ctl 同高）');
    if (!/--head-ctl:\s*32px/.test(css)) throw new Error('缺 --head-ctl 桌面值');
    if (!/--search-w:\s*560px/.test(css)) throw new Error('缺 --search-w 令牌（桌面宽度上限）');
    const input = css.match(
      /\.page-search input,\s*\.reader-search input,\s*\.search-box input \{([^}]*)\}/,
    );
    if (!input) throw new Error('三处搜索框必须共用一条规则');
    if (!/height:\s*var\(--search-h\)/.test(input[1]))
      throw new Error('搜索框高度应引用 --search-h');
    if (!/border-radius:\s*var\(--radius-pill\)/.test(input[1])) {
      throw new Error('搜索框应统一成胶囊（999px），不再是方角矩形');
    }
    if (!/padding:\s*0 var\(--sp-8\) 0 36px/.test(input[1])) {
      throw new Error('胶囊左右内边距要按端头重排（左 36px 给图标）');
    }
    // 头部条不画底边线
    const head = css.match(/\.page-head,\s*\.reader-head,\s*\.cards-head \{([^}]*)\}/);
    if (!head) throw new Error('缺两页共用的头部条规则');
    if (!/border-bottom:\s*0/.test(head[1])) throw new Error('头部条不该再画底部分隔线');
    // 窄屏卡片页那条线同理（它就是贴在搜索框上方的那条）
    const i720 = css.lastIndexOf('@media (max-width: 720px)');
    const sticky = css.slice(i720, css.indexOf('@media (max-width: 560px)', i720));
    const stickyRule = sticky.match(/\.cards-sticky \{([^}]*)\}/);
    if (!stickyRule) throw new Error('缺窄屏吸顶栏规则');
    if (!/border-bottom:\s*0/.test(stickyRule[1])) throw new Error('窄屏吸顶栏也不该有分隔线');
    // 移动端只留图标入口
    if (!/--search-w:\s*100%/.test(sticky)) throw new Error('窄屏搜索胶囊应回落到整行');
    if (!/\.page-search \{\s*display:\s*none/.test(sticky)) {
      throw new Error('≤720px 搜索框应整块退场，只留放大镜入口');
    }
  });

  // 设置面板控件统一（v2.10.0）：文本 / 文本域 / 下拉共用一套外观。
  // 之前只有 .form-row 里的控件有完整样式，「添加订阅」、用户添加、规则卡片等
  // 落到浏览器默认控件，同一面板里高度、圆角、底色、焦点环各不相同。
  t('style.css：设置面板的输入框 / 文本域 / 下拉统一外观', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const rules = [...css.matchAll(/(\.settings-modal[^{}]*)\{([^}]*)\}/g)].map((m) => ({
      sel: m[1].trim(),
      body: m[2],
    }));
    const ctl = rules.find(
      (r) =>
        /:where\(input:not\(\[type="checkbox"\]\)/.test(r.sel) &&
        /padding:\s*var\(--sp-3\)/.test(r.body),
    );
    if (!ctl) throw new Error('缺设置面板统一控件规则（文本类输入框）');
    for (const token of [
      'border: 1px solid var(--border-strong)',
      'border-radius: var(--radius-md)',
      'background: var(--panel-2)',
      'font-size: var(--fs-md)',
    ]) {
      if (!ctl.body.includes(token)) throw new Error(`统一控件规则缺 ${token}`);
    }
    // 必须排除：搜索胶囊、勾选 / 文件控件、行内微编辑（序号 / 分组 / 标题 / 地址）
    for (const sel of [
      '[type="search"]',
      '[type="checkbox"]',
      '[type="radio"]',
      '[type="file"]',
      '.feed-order',
      '.feed-group-edit',
      '.feed-title-edit',
      '.feed-url-edit',
    ]) {
      if (!ctl.sel.includes(sel)) throw new Error(`统一控件规则应排除 ${sel}`);
    }
    if (!rules.some((r) => r.sel === '.settings-modal :where(textarea)')) {
      throw new Error('文本域也要纳入统一外观');
    }
    if (
      !rules.some(
        (r) =>
          /:where\(input/.test(r.sel) &&
          /:focus/.test(r.sel) &&
          /var\(--focus-(ring|halo)\)/.test(r.body),
      )
    ) {
      throw new Error('设置面板控件应有统一焦点环');
    }
    if (!rules.some((r) => /:where\(input, textarea\)::placeholder/.test(r.sel))) {
      throw new Error('占位符颜色应统一');
    }

    // 下拉：同底色 / 同圆角 / 同焦点环；紧凑下拉（频率 / 用户角色）保留小尺寸
    const sel = rules.find(
      (r) => /\.select:not\(\.feed-freq\):not\(\.u-role\)/.test(r.sel) && !/:focus/.test(r.sel),
    );
    if (!sel) throw new Error('设置面板下拉需与文本控件同一套外观');
    if (
      !/border-radius:\s*var\(--radius-md\)/.test(sel.body) ||
      !/background:\s*var\(--panel-2\)/.test(sel.body)
    ) {
      throw new Error('设置面板下拉应沿用输入框的圆角和底色');
    }
    if (!/box-shadow:\s*none/.test(sel.body)) throw new Error('设置面板下拉应压掉拟物投影');
    if (
      !rules.some(
        (r) =>
          /\.select:not\(\.feed-freq\):not\(\.u-role\):focus/.test(r.sel) &&
          /var\(--focus-(ring|halo)\)/.test(r.body),
      )
    ) {
      throw new Error('设置面板下拉也要有统一焦点环');
    }

    // 特例只许改布局，不许再各自长出一套皮
    const num = css.match(/\.source-opts input\[type="number"\] \{([^}]*)\}/);
    if (!num || !/width:\s*104px/.test(num[1])) throw new Error('数据源数字框应只定宽度');
    if (/border|background|padding/.test(num[1])) throw new Error('数据源数字框不该再自带外观覆盖');
    const pat = css.match(/\.filter-row \.filter-pattern \{([^}]*)\}/);
    if (!pat) throw new Error('缺过滤规则输入框规则');
    if (/border|background|padding/.test(pat[1])) throw new Error('过滤规则输入框只该定布局');
  });

  // 视图导航与页面头部的工具图标同尺寸；吸顶偏移量取头部实测高度（含 1px 底边线），
  // 否则吸顶条的顶端会被头部压住一条缝。
  t('style.css + 头部：工具图标同一尺寸，吸顶偏移量取自实测高度', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (!/--ico-ctl:\s*1rem/.test(css)) throw new Error('缺 --ico-ctl 令牌（工具图标尺寸）');
    const icoRule = css.match(/\.viewnav-btn \.ico,[\s\S]{0,240}?\{([^}]*)\}/);
    if (!icoRule) throw new Error('缺「视图导航 + 页面头部」共用的图标尺寸规则');
    if (!/\.page-head \.btn \.ico/.test(icoRule[0]))
      throw new Error('图标规则必须同时覆盖页面头部（.page-head .btn .ico）');
    if (
      !/width:\s*var\(--ico-ctl\)/.test(icoRule[1]) ||
      !/font-size:\s*var\(--ico-ctl\)/.test(icoRule[1])
    ) {
      throw new Error('.ico 自带 font-size，只改按钮字号带不动图标，宽高与字号都要钉到 --ico-ctl');
    }
    // 吸顶偏移：头部（.reader-head / .cards-head / .page-head）的实测高度
    const hook = fs.readFileSync(path.join(root, 'src', 'shell', 'useTopbarHeight.ts'), 'utf8');
    if (!/getBoundingClientRect\(\)\.height/.test(hook) || !/Math\.ceil/.test(hook)) {
      throw new Error('--topbar-h 应按实测高度取整（含小数像素时吸顶会露 1px 缝）');
    }
    // v1.6.0 App Shell：头部在内容区独立滚动容器内 sticky top:0 钉住，不随内容移动
    const head = css.match(/\.page-head,\s*\.reader-head,\s*\.cards-head \{([^}]*)\}/);
    if (!head || !/top:\s*0/.test(head[1])) throw new Error('合并后头部应自己贴顶（top:0）');
    if (!/\.reader-main \{[^}]*overflow-y:\s*auto/.test(css))
      throw new Error('.reader-main 应是独立滚动容器');
    if (!/#cardsRoot > main\.wrap \{[^}]*overflow-y:\s*auto/.test(css))
      throw new Error('卡片 main 应是独立滚动容器');
  });

  // 窄屏视图切换（v1.3.10）：文字收掉后不能再让两个按钮平分整条宽度 ——
  // 那样就是「一条空胶囊里飘着两个小图标」，比右侧工具按钮显眼得多却什么都没写。
  t('style.css：窄屏视图切换改成图标方块组', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    // v1.3.11：断点从 560 抬到 820 —— 文字在 820 就被 .btn-label 收掉，
    // 外壳却留到 560 才散，中间 260px 是一条空胶囊。断点必须与文字隐藏同步。
    const blocks = [...css.matchAll(/@media \(max-width: 820px\) \{([\s\S]*?)\n\}/g)].map(
      (m) => m[1],
    );
    const block = blocks.find((b) => /\.viewnav\s*\{/.test(b));
    if (!block) throw new Error('缺 ≤820px 的 .viewnav 规则');
    // 必须排在「组件统一 1)」之后：同特异度靠源顺序取胜，写在前面会被反盖
    const unified = css.indexOf('.seg, .viewnav {');
    const at = css.search(/@media \(max-width: 820px\) \{\s*\.viewnav \{/);
    if (unified < 0 || at < unified)
      throw new Error('窄屏 .viewnav 必须排在 .seg, .viewnav 之后才生效');
    const nav = block.match(/\.viewnav\s*\{([^}]*)\}/);
    if (/flex:\s*1/.test(nav[1])) throw new Error('视图切换不该再吃满剩余宽度：' + nav[1].trim());
    if (!/margin-right:\s*auto/.test(nav[1]))
      throw new Error('不再 flex:1 后要靠 margin-right:auto 把工具按钮推到右边');
    if (!/background:\s*none/.test(nav[1]) || !/border:\s*0/.test(nav[1]))
      throw new Error('窄屏应去掉分段控件的外框');
    if (!/box-shadow:\s*none/.test(nav[1]))
      throw new Error('外框去掉后拟态内阴影也要撤掉，否则留下一条凹槽');
    const btn = block.match(/\.viewnav-btn\s*\{([^}]*)\}/);
    if (!btn || !/width:\s*var\(--head-ctl\)/.test(btn[1])) {
      throw new Error(
        '视图按钮外框应走 --head-ctl，与右侧工具按钮同一把尺子（旧值 32 与 36 差 4px，并排一眼看得出）',
      );
    }
    if (!/\.viewnav-btn\.active\s*\{[^}]*background:\s*var\(--accent-soft\)/.test(block))
      throw new Error('选中项应改用 --accent-soft 打底');
  });

  // 卡片页频道筛选的组头折叠（v1.3.8）：整行可点 + 移动端命中区够大 + 能力默认关
  t('style.css + 视图：分组折叠开关（整行可点、触屏 44px、不传 collapsible 仍是纯标题）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const fold = css.match(/\.dd-group-fold\s*\{([^}]*)\}/);
    if (!fold) throw new Error('缺 .dd-group-fold 规则');
    if (fold[1].indexOf('cursor: pointer') < 0)
      throw new Error('组头不该用默认光标，实际：' + fold[1].trim());
    const touch = css.match(/\.dd-sheet-body \.dd-group-fold\s*\{([^}]*)\}/);
    if (!touch) throw new Error('缺移动端 .dd-sheet-body .dd-group-fold 规则');
    if (touch[1].indexOf('min-height: 44px') < 0)
      throw new Error('移动端组头命中区应 ≥44px，实际：' + touch[1].trim());
    const dd = fs.readFileSync(path.join(root, 'src', 'views', 'Dropdown.tsx'), 'utf8');
    if (dd.indexOf('<div className="dd-group"') < 0)
      throw new Error('不传 collapsible 时仍应是纯文本分组标题');
    if (
      fs
        .readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8')
        .indexOf('collapsible') < 0
    ) {
      throw new Error('卡片页频道筛选未开启折叠能力');
    }
  });

  // 卡片页跳文章页的高亮：CSS 动画时长必须与 core 里清除 rdFlashId 的定时器一致，
  // 否则类先消失（看不到高亮）或动画先结束（高亮框一直亮着）
  t('style.css + reader.js：跳转高亮的时长与类名对齐', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const rule = css.match(/\.art-item\.is-flash\s*\{([^}]*)\}/);
    if (!rule) throw new Error('缺 .art-item.is-flash 规则');
    const anim = css.match(/@keyframes artFlash\s*\{([\s\S]*?)\n\}/);
    if (!anim) throw new Error('缺 @keyframes artFlash');
    const dur = rule[1].match(/animation:\s*artFlash\s+([\d.]+)s/);
    if (!dur) throw new Error('.is-flash 未按秒设 artFlash 时长，实际：' + rule[1].trim());
    const js = fs.readFileSync(path.join(root, 'src', 'core', 'reader.articles.ts'), 'utf8');
    const flashMs = js.match(/const FLASH_MS\s*=\s*(\d+)/);
    if (!flashMs) throw new Error('reader.ts 缺 FLASH_MS');
    if (Number(dur[1]) * 1000 !== Number(flashMs[1])) {
      throw new Error(`CSS ${dur[1]}s 与 FLASH_MS ${flashMs[1]}ms 不一致`);
    }
  });

  // 函数改名后核心内部引用必须一起改：expandRdGroup → rdExpandGroup 曾漏掉一处，
  // 点频道直接抛 ReferenceError（列表不切换），而 UI 测试用的是桩核心，发现不了。
  t('核心：readerSetFeed 引用 rdExpandGroup，无遗留旧名', () => {
    const js = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'core', 'reader.view.ts'),
      'utf8',
    );
    if (/(^|[^\w.])expandRdGroup\s*\(/.test(js))
      throw new Error('reader.ts 仍在调用已改名的 expandRdGroup');
    const start = js.indexOf('export function readerSetFeed');
    const end = js.indexOf('export function readerSetWatch');
    const fn = start >= 0 && end > start ? js.slice(start, end) : '';
    if (!fn) throw new Error('找不到 readerSetFeed');
    if (fn.indexOf('rdExpandGroup(') < 0)
      throw new Error('readerSetFeed 未在选中频道时展开所属分组');
  });

  // 关注/屏蔽视图下 rdScope 仍是 'all'：早退条件漏掉 rdWatch 会让「全部文章」变成死按钮
  t('核心：readerSetScope 早退条件包含 rdWatch', () => {
    const js = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'core', 'reader.view.ts'),
      'utf8',
    );
    const start = js.indexOf('export function readerSetScope');
    const end = js.indexOf('export function readerSetGroup');
    const fn = start >= 0 && end > start ? js.slice(start, end) : '';
    if (!fn) throw new Error('找不到 readerSetScope');
    const guard = (fn.match(/if \(\s*scope === state\.rdScope[\s\S]*?\)\s*return;/) || [])[0] || '';
    if (!/state\.rdWatch == null/.test(guard)) {
      throw new Error('readerSetScope 早退条件漏了 rdWatch：关注视图里点「全部文章」会被短路');
    }
    if (!/state\.rdTag == null[\s\S]*state\.rdAiTag == null/.test(guard)) {
      throw new Error('readerSetScope 早退条件漏了标签筛选：带标签时点「全部文章」无法清除');
    }
  });

  // ============ 外壳与宿主 ============
  t('初始：遮罩常驻但 hidden', () => {
    const m = mask();
    if (!m) throw new Error('无遮罩');
    if (m.hidden !== true) throw new Error('初始应隐藏');
  });
  t('初始：__settingsOpen 未定义/false', () => {
    if (w.__settingsOpen) throw new Error('__settingsOpen=' + w.__settingsOpen);
  });
  // React 宿主要等 useEffect 注册 window.__settingsHost：不等就直接 .open() 会抛 FATAL，
  // 把 454 项断言一起打断（负载高的 runner 上真踩过）
  await waitFor(() => !!w.__settingsHost, 2000);
  t('初始：宿主已注册', () => {
    if (!w.__settingsHost) throw new Error('宿主未注册');
  });

  w.__settingsHost.open('source');
  await waitFor(() => w.__settingsOpen === true && mask().hidden === false, 1000);
  t('host.open 打开（hidden=false）', () => {
    if (mask().hidden !== false) throw new Error('未打开');
  });
  t('__settingsOpen 同步=true', () => {
    if (w.__settingsOpen !== true) throw new Error('window.__settingsOpen=' + w.__settingsOpen);
  });
  t('打开时锁屏', () => {
    if (!callsOf('lockPageScroll').length) throw new Error('lockPageScroll 未调用');
  });
  t('9 个 tab（管理员）', () => {
    if (document.querySelectorAll('.tabs .tab').length !== 9)
      throw new Error('实际 ' + document.querySelectorAll('.tabs .tab').length);
  });
  t('设置导航含「规则」tab', () => {
    const w = [...document.querySelectorAll('.tabs .tab')].find(
      (x) => x.textContent.trim() === '规则',
    );
    if (!w || w.dataset.tab !== 'watch') throw new Error('规则 tab 缺失或 data-tab 不对');
  });
  t('source tab 默认高亮', () => {
    if (!tabBtn('数据源').classList.contains('active')) throw new Error('source 未高亮');
  });
  t('副标题取 getSettingsSummary', () => {
    const s = document.querySelector('.modal-sub').textContent;
    if (s !== '共 12 个订阅源 · 采集开启 10 个 · 卡片展示 8 个') throw new Error('实际: ' + s);
  });

  // ---- 导航分组 / 图标 / 搜索（A+B 信息架构） ----
  t('导航按 内容/智能/账户/系统 分组', () => {
    const labels = [...document.querySelectorAll('.tab-group-label')].map((x) => x.textContent);
    if (labels.join('|') !== '内容|智能|账户|系统') throw new Error(labels.join('|'));
    const groupOf = (name) =>
      document
        .querySelector('#settingsTab-' + name)
        .closest('.tab-group')
        .querySelector('.tab-group-label');
    if (groupOf('source').textContent !== '内容') throw new Error('source 分组');
    if (groupOf('model').textContent !== '智能') throw new Error('model 分组');
    if (groupOf('digest').textContent !== '智能') throw new Error('digest 应在智能组');
    if (groupOf('account').textContent !== '账户') throw new Error('account 分组');
    if (groupOf('status').textContent !== '系统') throw new Error('status 分组');
  });
  t('日报归智能组且排在模型之下（AI 能力类归一处）', () => {
    const smart = [...document.querySelectorAll('.tab-group')].find(
      (g) => g.querySelector('.tab-group-label')?.textContent === '智能',
    );
    const names = [...smart.querySelectorAll('.tab')].map((b) => b.dataset.tab);
    if (names.join('|') !== 'model|digest')
      throw new Error('智能组顺序应为 model|digest，实际 ' + names.join('|'));
  });
  t('每个 tab 都有可解析的 sprite 图标', () => {
    for (const btn of document.querySelectorAll('.tabs .tab')) {
      const use = btn.querySelector('.tab-ico use');
      if (!use) throw new Error(btn.dataset.tab + ' 缺图标');
      const href = use.getAttribute('href') || '';
      if (href.slice(0, 3) !== '#i-' || indexHtml.indexOf('id="' + href.slice(1) + '"') < 0) {
        throw new Error(btn.dataset.tab + ' 图标未定义: ' + href);
      }
    }
  });
  setInput('#settingsSearch', '日报');
  await sleep(40);
  t('搜索：按名称/描述/关键词过滤', () => {
    const names = [...document.querySelectorAll('.tabs .tab')].map((x) => x.dataset.tab);
    if (names.join(',') !== 'digest') throw new Error(names.join(','));
  });
  setInput('#settingsSearch', '代理');
  await sleep(40);
  t('搜索：关键词命中（代理 → 数据源）', () => {
    const names = [...document.querySelectorAll('.tabs .tab')].map((x) => x.dataset.tab);
    if (names.join(',') !== 'source') throw new Error(names.join(','));
  });
  setInput('#settingsSearch', '不存在的分区');
  await sleep(40);
  t('搜索无结果：空态文案且无 tab', () => {
    if (document.querySelectorAll('.tabs .tab').length !== 0) throw new Error('仍有 tab');
    const empty = document.querySelector('.settings-empty');
    if (!empty || empty.textContent.indexOf('没有匹配') < 0) throw new Error('缺空态');
  });
  document.querySelector('.settings-search-clear').click();
  await sleep(40);
  t('清除搜索：恢复 9 个 tab 且输入框清空', () => {
    if (document.querySelectorAll('.tabs .tab').length !== 9)
      throw new Error('tab 数 ' + document.querySelectorAll('.tabs .tab').length);
    if (document.querySelector('#settingsSearch').value !== '') throw new Error('输入框未清空');
    if (document.activeElement !== document.querySelector('#settingsSearch'))
      throw new Error('焦点未回到搜索框');
  });
  setInput('#settingsSearch', '模型');
  await sleep(40);
  document
    .querySelector('#settingsSearch')
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await sleep(80);
  t('搜索回车：打开第一个匹配分区', () => {
    if (document.querySelector('#settingsTab-model')?.getAttribute('aria-selected') !== 'true')
      throw new Error('未进入模型分区');
  });
  document.querySelector('.settings-search-clear').click();
  await sleep(40);
  document.querySelector('#settingsTab-source').click();
  await sleep(80);

  // ============ 面板挂载（全部 React 渲染，无 legacy 容器） ============
  t('source 为 React 渲染', () => {
    if (!document.querySelector('.tab-pane[data-pane="source"]'))
      throw new Error('无 React source 面板');
  });
  t('无 legacy 容器（P2d 已退役）', () => {
    if (document.getElementById('legacyPanes')) throw new Error('#legacyPanes 仍在');
    if (document.querySelector('.tab-pane-legacy')) throw new Error('.tab-pane-legacy 仍在');
  });

  // ============ 数据源面板（A 方案：列表 + 详情两层） ============
  await sleep(40);
  t('数据源：分组头有按钮语义与展开态', () => {
    const heads = [...document.querySelectorAll('#feedList .feed-group-head')];
    if (!heads.length) return; // 迷你数据没分组时跳过
    const h = heads[0];
    if (h.getAttribute('role') !== 'button') throw new Error('缺 role=button');
    if (h.getAttribute('tabindex') !== '0') throw new Error('不可聚焦');
    const exp = h.getAttribute('aria-expanded');
    if (exp !== 'true' && exp !== 'false') throw new Error('aria-expanded=' + exp);
  });
  t('进入面板即拉频道列表（loadFeeds 桥）', () => {
    if (!countApi('/api/feeds')) throw new Error('未 GET /api/feeds');
  });
  t('挂载即重启自动刷新定时器', () => {
    if (!callsOf('scheduleAutoRefresh').length) throw new Error('scheduleAutoRefresh 未调用');
  });
  t('pushSummary 同步副标题', () => {
    if (!callsOf('setSettingsSummary').length) throw new Error('setSettingsSummary 未调用');
  });
  t('管理员进入拉取采集参数', () => {
    if (!countApi('/api/config')) throw new Error('未 GET /api/config');
  });
  // 表单直接展示：进面板就能看能改，不该再有「点修改才展开」的一层
  t('采集参数表单直接展示', () => {
    if (document.querySelector('[data-sec="src-params"] .ro-toggle'))
      throw new Error('采集参数仍有「修改」按钮');
    if (!document.querySelector('#srcRefresh')) throw new Error('采集参数表单未渲染');
  });
  await sleep(40);
  t('采集参数各控件回填', () => {
    const v = (s) => document.querySelector(s).value;
    if (v('#srcRefresh') !== '30') throw new Error('refresh: ' + v('#srcRefresh'));
    if (v('#srcKeep') !== '300') throw new Error('keep: ' + v('#srcKeep'));
    if (v('#srcKeepDays') !== '0') throw new Error('keepDays: ' + v('#srcKeepDays'));
    if (v('#srcTimeout') !== '25') throw new Error('timeout: ' + v('#srcTimeout'));
    if (v('#srcConcurrency') !== '3') throw new Error('concurrency: ' + v('#srcConcurrency'));
    if (v('#srcAutoRefresh') !== '0') throw new Error('autoRefresh: ' + v('#srcAutoRefresh'));
  });
  t('出网代理回填（v1.5.0 修复：原实现漏返该字段）', () => {
    if (document.querySelector('#srcProxy').value !== 'socks5://127.0.0.1:1080')
      throw new Error('proxy: ' + document.querySelector('#srcProxy').value);
  });
  t('采集参数摘要行', () => {
    const s = document.querySelector('#srcParamsSub').textContent;
    if (
      s.indexOf('每 30 分钟抓取') < 0 ||
      s.indexOf('保留 300 条') < 0 ||
      s.indexOf('不限时长') < 0 ||
      s.indexOf('代理 socks5://127.0.0.1:1080') < 0
    )
      throw new Error(s);
  });
  t('bindSections 已套用（sec-bound 标记）', () => {
    if (document.querySelector('[data-sec="src-params"]').dataset.secBound !== '1')
      throw new Error('未绑定');
  });
  t('A 方案：命名分组默认收起，未分组常开', () => {
    const tech = document.querySelector('.feed-group-head[data-group="科技"]');
    if (!tech.classList.contains('collapsed')) throw new Error('科技应默认收起');
    if (tech.getAttribute('aria-expanded') !== 'false') throw new Error('aria-expanded 应为 false');
    if (document.querySelector('.feed-group-head[data-group=""]').classList.contains('collapsed'))
      throw new Error('未分组不应收起');
    if (rowIds().join(',') !== '3') throw new Error('初始只该露未分组行: ' + rowIds().join(','));
  });
  document.querySelector('.feed-group-head[data-group="科技"]').click();
  await sleep(40);
  t('点组头展开：srcGroupsOpen 持久化 + 行现身', () => {
    const last = callsOf('setLayout').filter((c) => c[1] === 'srcGroupsOpen');
    if (!last.length || last[last.length - 1][2].indexOf('科技') < 0)
      throw new Error(JSON.stringify(last));
    if (w.feedlore.state.srcGroupsOpen.indexOf('科技') < 0) throw new Error('state 未写入');
    if (rowIds().join(',') !== '1,2,3') throw new Error(rowIds().join(','));
  });
  t('3 个频道行', () => {
    if (rowIds().join(',') !== '1,2,3') throw new Error(rowIds().join(','));
  });
  t('分组顺序：科技在前、未分组在后且渲染未分组头', () => {
    if (headNames().join('|') !== '科技|') throw new Error(headNames().join('|'));
    const heads = document.querySelectorAll('.feed-group-head');
    if (!heads[1].querySelector('.feed-group-name.muted')) throw new Error('未分组头应 muted');
    if (heads[0].querySelector('.feed-group-n').textContent !== '2') throw new Error('科技计数');
    if (heads[1].querySelector('.feed-group-n').textContent !== '1') throw new Error('未分组计数');
  });
  t('行是紧凑行：整行命中 + 桌面快捷开关（采集/卡片）', () => {
    const r1 = rowOf('1');
    if (r1.getAttribute('role') !== 'button' || r1.getAttribute('tabindex') !== '0')
      throw new Error('行缺按钮语义');
    if (!r1.querySelector('.feed-caret')) throw new Error('缺进入详情的箭头');
    if (!r1.querySelector('[data-toggle="1"]').checked) throw new Error('f1 采集应开');
    if (!rowOf('1').querySelector('[data-card-toggle="1"]').checked) throw new Error('f1 卡片应开');
    if (rowOf('2').querySelector('[data-card-toggle="2"]').checked) throw new Error('f2 卡片应关');
    if (rowOf('3').querySelector('[data-toggle="3"]').checked) throw new Error('f3 采集应关');
    if (!rowOf('3').classList.contains('off')) throw new Error('f3 行应 off');
    if (!rowOf('2').classList.contains('no-card')) throw new Error('f2 行应 no-card');
    // 重编辑控件（频率/分组/序号/全文/改名/改址/删除）收进详情层，不再摆在行里
    if (
      r1.querySelector(
        '.feed-freq, .feed-order, [data-fulltext-toggle], [data-rename], [data-del], [data-url], [data-group], [data-refresh]',
      )
    ) {
      throw new Error('行里还残留重编辑控件');
    }
  });
  t('状态文案（条目数 / 频率 / 抓取时间）', () => {
    const s = rowOf('1').querySelector('.feed-stat').textContent;
    if (s.indexOf('12 条') < 0 || s.indexOf('每 30 分钟') < 0 || s.indexOf('今天') < 0)
      throw new Error(s);
    const s3 = rowOf('3').querySelector('.feed-stat').textContent;
    if (s3.indexOf('尚未抓取') < 0) throw new Error(s3);
  });
  t('抓取失败标记（status=error）', () => {
    const err = rowOf('2').querySelector('.feed-stat .err');
    if (!err || err.textContent.indexOf('抓取失败') < 0) throw new Error('无 err 标记');
  });
  t('底部计数', () => {
    const s = document.querySelector('#settingsHint').textContent;
    if (
      s.indexOf('2 / 3 个频道在定时采集') < 0 ||
      s.indexOf('2 个在「卡片」页展示') < 0 ||
      s.indexOf('1 个分组') < 0
    )
      throw new Error(s);
  });
  t('频道列表摘要行', () => {
    const s = document.querySelector('#feedToolbarHint').textContent;
    if (
      s.indexOf('3 个频道') < 0 ||
      s.indexOf('1 个分组') < 0 ||
      s.indexOf('1 个单独设了频率') < 0 ||
      s.indexOf('点行编辑') < 0
    )
      throw new Error(s);
  });

  // ---- 详情层：点行打开，全部编辑控件收在层内 ----
  await openSheet('1');
  t('点行开详情层：dialog 语义 + 标题/副标题', () => {
    const sh = sheetEl();
    if (!sh) throw new Error('无 .ds-sheet');
    if (sh.getAttribute('role') !== 'dialog' || sh.getAttribute('aria-modal') !== 'true')
      throw new Error('缺 dialog 语义');
    if (sh.querySelector('.ds-title').textContent !== '例子星球')
      throw new Error(sh.querySelector('.ds-title').textContent);
    if (sh.querySelector('.ds-sub').textContent.indexOf('example.com/feed.xml') < 0)
      throw new Error('副标题应是地址');
    if (sh.querySelector('.ds-head[data-sheet-grip]'))
      throw new Error('下滑关闭已下线，不该再有抓取区');
  });
  t('详情层回填：名称/地址/分组/频率/序号', () => {
    if (document.querySelector('#dsName').value !== '例子星球') throw new Error('名称');
    if (document.querySelector('#dsUrl').value !== 'https://example.com/feed.xml')
      throw new Error('地址');
    if (document.querySelector('#dsGroup').value !== '科技') throw new Error('分组');
    const sel = document.querySelector('#dsFreq');
    if (sel.classList.contains('own') || sel.value !== '') throw new Error('f1 应跟随全局');
    const shown = sel.querySelector('.dd-label');
    if (!shown || shown.textContent.indexOf('跟随全局（30 分钟）') < 0)
      throw new Error('默认项: ' + (shown ? shown.textContent : 'null'));
    if (document.querySelector('#dsOrder').value !== '1')
      throw new Error('序号: ' + document.querySelector('#dsOrder').value);
  });
  t('分组候选：自绘「选组」按钮存在（不用 datalist）', () => {
    if (!document.querySelector('#dsGroupPick')) throw new Error('无 #dsGroupPick');
    if (document.querySelector('#groupList'))
      throw new Error('datalist 应已移除（移动端渲染成空心胶囊）');
    if (!document.querySelector('#dsGroup').closest('.input-with-btn'))
      throw new Error('分组输入框应与选组按钮并排');
  });
  // 选组：展开 → 点已有分组 → 回填输入框并触发保存
  document.querySelector('#dsGroupPick').click();
  await sleep(50);
  {
    const opts = [...document.querySelectorAll('#dsGroupDD .dd-item .dd-item-label')].map((o) =>
      o.textContent.trim(),
    );
    if (!opts.length) throw new Error('选组下拉无候选');
    const other = opts.find((o) => o !== '科技') || opts[0];
    const target = [...document.querySelectorAll('#dsGroupDD .dd-item')].find(
      (el) => el.textContent.trim() === other,
    );
    if (!target) throw new Error('找不到分组项: ' + other);
    target.click();
    await sleep(60);
    t('分组：选已有组回填输入框', () => {
      if (document.querySelector('#dsGroup').value !== other)
        throw new Error('未回填: ' + document.querySelector('#dsGroup').value);
    });
  }
  t('详情层开关：采集/卡片/全文', () => {
    if (!document.querySelector('[data-sheet-toggle="1"]').checked) throw new Error('采集');
    if (!document.querySelector('[data-sheet-card="1"]').checked) throw new Error('卡片');
    if (!document.querySelector('[data-sheet-fulltext="1"]').checked) throw new Error('全文');
  });
  document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(40);
  t('Esc 先关详情层，设置外壳保持打开', () => {
    if (sheetEl()) throw new Error('详情层未关');
    if (mask().hidden !== false) throw new Error('外壳被连带关了');
  });
  keydown(rowOf('2'), 'Enter');
  await sleep(50);
  t('键盘 Enter 也能开行详情', () => {
    if (!sheetEl()) throw new Error('未打开');
  });
  t('单独频率 own 态（详情层内）', () => {
    const sel = document.querySelector('#dsFreq');
    if (!sel.classList.contains('own') || sel.value !== '60')
      throw new Error(sel.className + '/' + sel.value);
    if (document.querySelector('[data-sheet-fulltext="2"]').checked) throw new Error('f2 全文应关');
    if (document.querySelector('#dsName').value !== 'demo - Telegram Channel')
      throw new Error('名称框: ' + document.querySelector('#dsName').value);
    if (document.querySelector('.ds-title').textContent !== 'demo') throw new Error('标题应是短名');
  });
  document.querySelector('[data-sheet-fulltext="2"]').click();
  await sleep(80);
  t('全文开关（详情层）：PATCH fullText + toast 带撤销', () => {
    const body = lastPatchBody('/api/feeds/2');
    if (!body || body.fullText !== true) throw new Error(JSON.stringify(body));
    if (!document.querySelector('[data-sheet-fulltext="2"]').checked) throw new Error('未生效');
    const u = undoToast();
    if (!u || String(u[1]).indexOf('已开启全文抓取') !== 0) throw new Error('无撤销 toast');
    if (u[3].actionText !== '撤销') throw new Error('动作文案');
  });
  await undoToast()[3].action();
  await sleep(80);
  t('撤销全文开关：按旧值再落库 + 控件回滚', () => {
    const body = lastPatchBody('/api/feeds/2');
    if (!body || body.fullText !== false) throw new Error(JSON.stringify(body));
    if (document.querySelector('[data-sheet-fulltext="2"]').checked) throw new Error('未回滚');
    if (!callsOf('toast').some((c) => String(c[1]).startsWith('已撤销')))
      throw new Error('无撤销 toast');
  });
  document.querySelector('[data-sheet-fulltext="2"]').click();
  await sleep(80); // 再开回去，保持后续用例的前置态
  await closeSheet();

  // ---- 添加订阅 ----
  const postsBeforeEmpty = postsTo('/api/feeds').length;
  clickEl('#addFeedBtn');
  await sleep(30);
  t('空地址添加：err 提示且不发请求', () => {
    if (postsTo('/api/feeds').length !== postsBeforeEmpty) throw new Error('不应 POST');
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('请先填入 RSS 地址') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });
  setInput('#rssUrl', 'https://new.example.com/rss.xml');
  clickEl('#addFeedBtn');
  await sleep(80);
  t('添加成功：POST + ok 提示 + 新行 + toast + 重拉', () => {
    const body = lastPostBody('/api/feeds');
    if (body.url !== 'https://new.example.com/rss.xml') throw new Error(JSON.stringify(body));
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('已添加') < 0)
      throw new Error(r.className + '/' + r.textContent);
    if (!rowOf('10')) throw new Error('新行未出现');
    if (document.querySelector('#rssUrl').value !== '') throw new Error('地址框未清空');
    if (!callsOf('toast').some((c) => c[1] === '订阅已添加')) throw new Error('无 toast');
    if (countApi('/api/feeds') < 2) throw new Error('未重拉列表');
    if (!callsOf('loadPage').length) throw new Error('未刷页面');
  });
  setInput('#rssUrl', 'https://bad.example.com/x');
  addShouldFail = true;
  clickEl('#addFeedBtn');
  await sleep(80);
  t('添加失败：显示服务端错误', () => {
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('抓取失败') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });

  // ---- OPML 导入 / 导出 ----
  clickEl('#exportOpmlBtn');
  t('导出 OPML 走桥', () => {
    if (!callsOf('exportOpml').length) throw new Error('exportOpml 未调用');
  });
  const opmlInput = document.querySelector('#opmlFile');
  opmlInput.click = () => calls.push(['opmlFileClick']);
  clickEl('#importOpmlBtn');
  t('导入按钮触发文件选择', () => {
    if (!callsOf('opmlFileClick').length) throw new Error('未触发 #opmlFile');
  });
  const opmlText =
    '<?xml version="1.0"?><opml version="1.0"><body data-group="甲组">' +
    '<outline text="甲域" title="甲域">' +
    '<outline type="rss" text="源一" xmlUrl="https://one.example.com/rss"/>' +
    '<outline type="rss" text="源二" xmlUrl="https://two.example.com/rss"/>' +
    '</outline></body></opml>';
  Object.defineProperty(opmlInput, 'files', {
    value: [{ name: 'subs.opml', text: () => Promise.resolve(opmlText) }],
    configurable: true,
  });
  opmlInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(80);
  await expandAllGroups(); // 新导入的「甲组」默认收起，行级断言前先展开
  t('OPML 导入：POST 原样文本 + 新行 + 分组 + 计数', () => {
    if (!postsTo('/api/feeds/import').length) throw new Error('未 POST import');
    const body = lastPostBody('/api/feeds/import');
    if (body.opml !== opmlText) throw new Error('opml 文本不符');
    if (!rowOf('11') || !rowOf('12')) throw new Error('新行缺失: ' + rowIds().join(','));
    if (headNames().indexOf('甲组') < 0) throw new Error('无甲组头: ' + headNames().join('|'));
    const r = document.querySelector('#feedResult');
    if (
      !r.classList.contains('ok') ||
      r.textContent.indexOf('已导入 2 个新频道') < 0 ||
      r.textContent.indexOf('1 个分组') < 0
    )
      throw new Error(r.className + '/' + r.textContent);
    if (opmlInput.value !== '') throw new Error('文件框应重置');
    const by = rowsByGroup().get('甲组');
    if (!by || by.join(',') !== '11,12') throw new Error('甲组行: ' + (by || []).join(','));
  });
  const opml2 =
    '<opml><body><outline type="rss" text="源三" xmlUrl="https://three.example.com/rss"/></body></opml>';
  Object.defineProperty(opmlInput, 'files', {
    value: [{ name: 'x.opml', text: () => Promise.resolve(opml2) }],
    configurable: true,
  });
  importShouldFail = true;
  opmlInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(80);
  t('导入失败：err 提示', () => {
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('文件看起来不是 OPML') < 0)
      throw new Error(r.className + '/' + r.textContent);
    if (rowOf('13')) throw new Error('不应添加');
  });

  // ---- 行内快捷开关（桌面）：即改即生效 + 撤销 ----
  rowOf('3').querySelector('[data-toggle="3"]').click();
  await sleep(80);
  t('采集开关：PATCH enabled + off 移除 + toast 带撤销', () => {
    const body = lastPatchBody('/api/feeds/3');
    if (!body || body.enabled !== true) throw new Error(JSON.stringify(body));
    if (rowOf('3').classList.contains('off')) throw new Error('仍 off');
    if (!undoToast('已开启采集')) throw new Error('无撤销 toast');
  });
  rowOf('2').querySelector('[data-card-toggle="2"]').click();
  await sleep(80);
  t('卡片开关：PATCH cardEnabled + no-card 移除', () => {
    const body = lastPatchBody('/api/feeds/2');
    if (!body || body.cardEnabled !== true) throw new Error(JSON.stringify(body));
    if (rowOf('2').classList.contains('no-card')) throw new Error('仍 no-card');
    if (!undoToast('已在卡片页展示')) throw new Error('无撤销 toast');
  });

  // ---- 保存期间禁用 + 失败回滚 ----
  let releasePatch;
  patchHold = new Promise((r) => {
    releasePatch = r;
  });
  const pendCb = rowOf('3').querySelector('[data-toggle="3"]');
  pendCb.click();
  await sleep(30);
  t('保存期间：行内快捷开关禁用（pendingIds）', () => {
    if (!pendCb.disabled) throw new Error('采集开关未禁用');
    if (!rowOf('3').querySelector('[data-card-toggle="3"]').disabled)
      throw new Error('卡片开关未禁用');
  });
  await openSheet('3');
  t('保存期间：详情层控件同步禁用', () => {
    if (!document.querySelector('[data-sheet-freq="3"]').disabled) throw new Error('频率未禁用');
    if (!document.querySelector('[data-sheet-toggle="3"]').disabled) throw new Error('采集未禁用');
    if (!document.querySelector('[data-sheet-card="3"]').disabled) throw new Error('卡片未禁用');
    if (!document.querySelector('[data-sheet-fulltext="3"]').disabled)
      throw new Error('全文未禁用');
    const del = document.querySelector('.ds-foot .btn-danger');
    if (!del || !del.disabled) throw new Error('删除未禁用');
  });
  miniFeeds.find((f) => f.id === '3').enabled = false;
  releasePatch({ ok: true, json: () => Promise.resolve({ ok: true, feed: null }) });
  await sleep(80);
  patchHold = null;
  t('保存后：解禁且状态生效', () => {
    if (document.querySelector('[data-sheet-toggle="3"]').disabled) throw new Error('未解禁');
    if (document.querySelector('[data-sheet-toggle="3"]').checked)
      throw new Error('详情层开关应回到关');
    if (!rowOf('3').classList.contains('off')) throw new Error('未 off');
  });
  await closeSheet();
  patchFailNext = true;
  rowOf('1').querySelector('[data-toggle="1"]').click();
  await sleep(80);
  t('开关保存失败：错误 toast 且回滚', () => {
    const errToasts = callsOf('toast').filter(
      (c) => typeof c[1] === 'string' && c[1].indexOf('保存失败') >= 0,
    );
    if (!errToasts.length) throw new Error('无错误 toast');
    if (errToasts[errToasts.length - 1][2] !== false) throw new Error('toast 未标失败态');
    if (rowOf('1').classList.contains('off')) throw new Error('状态未回滚');
    if (!rowOf('1').querySelector('[data-toggle="1"]').checked) throw new Error('checkbox 未回滚');
    if (rowOf('1').querySelector('[data-toggle="1"]').disabled) throw new Error('未解禁');
  });

  // ---- 频道分组：详情层内提交式（打字不发请求，失焦才保存） ----
  await openSheet('2');
  const patchesBeforeGrp = patchesTo('/api/feeds/2').length;
  setVal(document.querySelector('#dsGroup'), '甲组');
  await sleep(50);
  t('分组输入：打字期间不发请求、草稿本地生效', () => {
    if (patchesTo('/api/feeds/2').length !== patchesBeforeGrp)
      throw new Error('打字即保存（旧 bug 复发）');
    if (document.querySelector('#dsGroup').value !== '甲组') throw new Error('草稿未本地生效');
  });
  fireBlur(document.querySelector('#dsGroup'));
  await sleep(80);
  t('分组失焦提交：PATCH groupName + 新分组头 + toast 带撤销', () => {
    const body = lastPatchBody('/api/feeds/2');
    if (!body || body.groupName !== '甲组') throw new Error(JSON.stringify(body));
    if (headNames().indexOf('甲组') < 0) throw new Error('无甲组头');
    if (document.querySelector('#dsGroup').value !== '甲组') throw new Error('回写');
    if (!undoToast('已归入「甲组」')) throw new Error('无撤销 toast');
  });
  // 无草稿再失焦：不发请求
  const patchesBeforeSame = patchesTo('/api/feeds/2').length;
  fireBlur(document.querySelector('#dsGroup'));
  await sleep(60);
  t('分组无草稿失焦：不发请求', () => {
    if (patchesTo('/api/feeds/2').length !== patchesBeforeSame) throw new Error('重复提交');
  });
  // Escape：清草稿恢复原值、不发请求（第一击让字段消化，详情层不关）
  const patchesBeforeEsc = patchesTo('/api/feeds/2').length;
  setVal(document.querySelector('#dsGroup'), '临时');
  await sleep(30);
  document
    .querySelector('#dsGroup')
    .dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(60);
  t('分组 Escape：清草稿恢复原值且不发请求', () => {
    if (document.querySelector('#dsGroup').value !== '甲组') throw new Error('未恢复');
    if (patchesTo('/api/feeds/2').length !== patchesBeforeEsc) throw new Error('发了请求');
    if (!sheetEl()) throw new Error('Esc 不该连带关详情层');
  });
  await setSel('#dsFreq', '720');
  await sleep(80);
  t('频率修改：PATCH refreshMinutes=720 + own 态 + toast 带撤销', () => {
    const body = lastPatchBody('/api/feeds/2');
    if (!body || body.refreshMinutes !== 720) throw new Error(JSON.stringify(body));
    const sel = document.querySelector('#dsFreq');
    if (sel.value !== '720' || !sel.classList.contains('own'))
      throw new Error(sel.value + '/' + sel.className);
    if (!undoToast('该频道已设为每 12 小时抓取')) throw new Error('无撤销 toast');
  });
  await setSel('#dsFreq', '');
  await sleep(80);
  t('频率跟随全局：PATCH null + 回落非 own', () => {
    const body = lastPatchBody('/api/feeds/2');
    if (!body || body.refreshMinutes !== null) throw new Error(JSON.stringify(body));
    if (document.querySelector('#dsFreq').classList.contains('own')) throw new Error('仍 own');
    if (!undoToast('已改为跟随全局频率')) throw new Error('无撤销 toast');
  });
  const reorderBefore = postsTo('/api/feeds/reorder').length;
  setVal(document.querySelector('#dsOrder'), '3');
  fireBlur(document.querySelector('#dsOrder'));
  await sleep(80);
  t('序号重排：reorder POST + 序号回显', () => {
    if (postsTo('/api/feeds/reorder').length !== reorderBefore + 1) throw new Error('reorder 未发');
    const body = lastPostBody('/api/feeds/reorder');
    const f2 = body.feeds.find((x) => x.id === '2');
    if (!f2 || f2.sortOrder !== 3 || f2.groupName !== '甲组')
      throw new Error(JSON.stringify(body.feeds));
    if (document.querySelector('#dsOrder').value !== '3')
      throw new Error('序号: ' + document.querySelector('#dsOrder').value);
    const by = rowsByGroup().get('甲组');
    if (by.join(',') !== '11,12,2') throw new Error('甲组行序: ' + by.join(','));
  });
  await closeSheet();
  await openSheet('12');
  setVal(document.querySelector('#dsOrder'), '0');
  fireBlur(document.querySelector('#dsOrder'));
  await sleep(40);
  t('非法序号：不发请求且恢复显示', () => {
    if (postsTo('/api/feeds/reorder').length !== reorderBefore + 1)
      throw new Error('不应发 reorder');
    if (document.querySelector('#dsOrder').value !== '2')
      throw new Error('恢复值: ' + document.querySelector('#dsOrder').value);
  });
  await closeSheet();
  // ---- 重命名：详情层名称框（失焦 / Enter 提交，Esc 取消） ----
  await openSheet('1');
  t('重命名：详情层名称框预填展示名', () => {
    if (document.querySelector('#dsName').value !== '例子星球')
      throw new Error(document.querySelector('#dsName').value);
  });
  setVal(document.querySelector('#dsName'), '例子星球 Pro');
  pressEnter('#dsName');
  await sleep(80);
  t('重命名提交：PATCH title + 行标题更新 + toast 带撤销', () => {
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.title !== '例子星球 Pro') throw new Error(JSON.stringify(body));
    if (rowOf('1').querySelector('.feed-title').textContent !== '例子星球 Pro')
      throw new Error(rowOf('1').querySelector('.feed-title').textContent);
    if (!undoToast('名称已更新')) throw new Error('无撤销 toast');
    if (document.querySelector('#dsName').value !== '例子星球 Pro') throw new Error('名称框未回写');
  });
  setVal(document.querySelector('#dsName'), '');
  fireBlur(document.querySelector('#dsName'));
  await sleep(80);
  t('清空名称：恢复订阅源原标题', () => {
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.title !== '') throw new Error(JSON.stringify(body));
    if (rowOf('1').querySelector('.feed-title').textContent !== '例子星球')
      throw new Error('未恢复原标题');
    if (!undoToast('已恢复原标题')) throw new Error('无撤销 toast');
  });
  await closeSheet();
  await openSheet('3');
  setVal(document.querySelector('#dsName'), '临时');
  pressEsc('#dsName');
  await sleep(60);
  t('重命名取消：Esc 恢复原值、不 PATCH、层不关', () => {
    const bodies = patchesTo('/api/feeds/3').map((c) => JSON.parse(c[3]));
    if (bodies.some((b) => 'title' in b)) throw new Error('不应提交 title');
    if (document.querySelector('#dsName').value !== '某人的博客')
      throw new Error('未恢复: ' + document.querySelector('#dsName').value);
    if (!sheetEl()) throw new Error('Esc 不该关详情层');
  });
  await closeSheet();
  /* ---- 改订阅地址：详情层内提交 / 服务端校验反馈 / 改完按新地址试抓（probe） ---- */
  await openSheet('1');
  t('改地址：地址框预填完整原地址', () => {
    if (document.querySelector('#dsUrl').value !== 'https://example.com/feed.xml')
      throw new Error(document.querySelector('#dsUrl').value);
  });
  setVal(document.querySelector('#dsUrl'), 'ftp://example.com/feed.xml');
  pressEnter('#dsUrl');
  await sleep(80);
  t('改地址：非法协议 → 失败 toast，原地址不动', () => {
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.url !== 'ftp://example.com/feed.xml') throw new Error(JSON.stringify(body));
    const f1 = w.feedlore.state.feedList.find((f) => f.id === '1');
    if (f1.url !== 'https://example.com/feed.xml') throw new Error('地址被改了');
    if (!callsOf('toast').some((c) => c[2] === false && /地址未更新/.test(c[1])))
      throw new Error('无失败 toast');
  });
  setVal(document.querySelector('#dsUrl'), 'https://tg.example/rss/channel/demo');
  pressEnter('#dsUrl');
  await sleep(80);
  t('改地址：撞上自己另一个频道 → 判重文案进 toast', () => {
    if (!callsOf('toast').some((c) => /另一个频道/.test(c[1]))) throw new Error('无判重提示');
    if (w.feedlore.state.feedList.find((f) => f.id === '1').url !== 'https://example.com/feed.xml')
      throw new Error('地址不应变');
  });
  setVal(document.querySelector('#dsUrl'), 'https://example.com/feed.atom');
  pressEnter('#dsUrl');
  await sleep(80);
  t('改地址提交：PATCH url + 地址框回写 + 试抓成功反馈', () => {
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.url !== 'https://example.com/feed.atom')
      throw new Error(JSON.stringify(body));
    if (document.querySelector('#dsUrl').value !== 'https://example.com/feed.atom')
      throw new Error('地址框未回写');
    if (!callsOf('toast').some((c) => c[1] === '订阅地址已更新')) throw new Error('无成功 toast');
    if (!callsOf('toast').some((c) => /新地址可用/.test(c[1]))) throw new Error('无试抓反馈');
  });
  const patchesBeforeSameUrl = patchesTo('/api/feeds/1').length;
  pressEnter('#dsUrl');
  await sleep(60);
  t('改地址：原值直接回车不发请求', () => {
    if (patchesTo('/api/feeds/1').length !== patchesBeforeSameUrl) throw new Error('重复提交');
  });
  const patchesBeforeUrlEsc = patchesTo('/api/feeds/1').length;
  setVal(document.querySelector('#dsUrl'), 'https://never.example/rss');
  pressEsc('#dsUrl');
  await sleep(60);
  t('改地址取消：Esc 恢复原值且不 PATCH', () => {
    if (patchesTo('/api/feeds/1').length !== patchesBeforeUrlEsc) throw new Error('发了请求');
    if (document.querySelector('#dsUrl').value !== 'https://example.com/feed.atom')
      throw new Error('值不该留下');
  });
  urlProbeFail = true;
  setVal(document.querySelector('#dsUrl'), 'https://mirror.example.com/rss');
  pressEnter('#dsUrl');
  await sleep(80);
  urlProbeFail = false;
  t('改地址：新地址当场抓不到 → 失败态提示但地址保留', () => {
    if (document.querySelector('#dsUrl').value !== 'https://mirror.example.com/rss')
      throw new Error('地址应保留');
    if (!callsOf('toast').some((c) => c[2] === false && /新地址抓取失败/.test(c[1])))
      throw new Error('无试抓失败提示');
  });
  [...document.querySelectorAll('.ds-foot .btn')].find((b) => b.textContent === '立即抓取').click();
  await sleep(80);
  t('立即抓取（详情层底栏）：POST :id/refresh + toast', () => {
    if (!postsTo('/api/feeds/1/refresh').length) throw new Error('未 POST');
    if (!callsOf('toast').some((c) => c[1] === '新增 3 条')) throw new Error('无 toast');
  });
  await closeSheet();
  const toastCountBeforeDel = callsOf('toast').length;
  await openSheet('10');
  [...document.querySelectorAll('.ds-foot .btn-danger')][0].click();
  await sleep(80);
  t('删除订阅：危险确认 → DELETE + 行消失 + 层自动关 + toast 带撤销', () => {
    if (
      !callsOf('confirm').some((c) => c[1] && c[1].danger === true && /删除订阅/.test(c[1].title))
    )
      throw new Error('未走危险确认');
    if (!deletesTo('/api/feeds/10').length) throw new Error('未 DELETE');
    if (rowOf('10')) throw new Error('行仍在');
    if (sheetEl()) throw new Error('详情层应随删除关闭');
    if (callsOf('toast').length <= toastCountBeforeDel) throw new Error('无 toast');
    if (!undoToast('订阅已删除')) throw new Error('无撤销 toast');
  });
  const postsBeforeRestore = postsTo('/api/feeds').length;
  await undoToast('订阅已删除')[3].action();
  await sleep(150);
  t('删除撤销：按快照重建订阅（POST）+ 行回来', () => {
    if (postsTo('/api/feeds').length !== postsBeforeRestore + 1) throw new Error('未重建');
    const body = lastPostBody('/api/feeds');
    if (body.url !== 'https://new.example.com/rss.xml') throw new Error(JSON.stringify(body));
    if (!rowOf('13')) throw new Error('恢复的行未出现: ' + rowIds().join(','));
    if (!callsOf('toast').some((c) => String(c[1]).startsWith('已恢复订阅')))
      throw new Error('无恢复 toast');
  });
  // 再删一次（不撤销）：未分组只剩 f3，供后面拖拽用例断言「未分组头消失」
  await openSheet('13');
  [...document.querySelectorAll('.ds-foot .btn-danger')][0].click();
  await sleep(80);
  t('重复删除稳定：再删恢复的订阅', () => {
    if (!deletesTo('/api/feeds/13').length) throw new Error('未 DELETE');
    if (rowOf('13')) throw new Error('行仍在');
  });

  // ---- 折叠分组（展开集合按账号持久化） ----
  const techHead = document.querySelector('.feed-group-head[data-group="科技"]');
  techHead.click();
  await sleep(40);
  t('折叠分组：setLayout 持久化 + 行隐藏', () => {
    const last = callsOf('setLayout').filter((c) => c[1] === 'srcGroupsOpen');
    if (!last.length || last[last.length - 1][2].indexOf('科技') >= 0)
      throw new Error(JSON.stringify(last));
    if (
      !document.querySelector('.feed-group-head[data-group="科技"]').classList.contains('collapsed')
    )
      throw new Error('未 collapsed');
    if (rowsByGroup().has('科技') && rowsByGroup().get('科技').length) throw new Error('行未隐藏');
  });
  t('折叠态写入共享 state（srcGroupsOpen）', () => {
    if (w.feedlore.state.srcGroupsOpen.indexOf('科技') >= 0) throw new Error('state 未写入');
  });
  document.querySelector('.feed-group-head[data-group="科技"]').click();
  await sleep(40);
  t('再次点击展开', () => {
    if (
      document.querySelector('.feed-group-head[data-group="科技"]').classList.contains('collapsed')
    )
      throw new Error('仍 collapsed');
    if ((rowsByGroup().get('科技') || []).join(',') !== '1')
      throw new Error('科技行: ' + (rowsByGroup().get('科技') || []).join(','));
  });

  // ---- details 开合状态跨次进入（bindSections 持久化） ----
  // 采集参数是「高级组」的代表：默认收起 + 压暗 + 标题旁「高级」标。
  // 模型页的思考开关已提为常用组，高级机制改由这里守着。
  t('高级组默认收起并带「高级」标（采集参数）', () => {
    const p = document.querySelector('[data-sec="src-params"]');
    if (!p) throw new Error('缺采集参数分组');
    if (!p.classList.contains('is-advanced')) throw new Error('缺 is-advanced');
    if (!p.querySelector('.sec-adv')) throw new Error('缺「高级」标');
    if (p.open) throw new Error('高级组应默认收起');
  });
  const paramsDetails = document.querySelector('[data-sec="src-params"]');
  paramsDetails.open = true;
  paramsDetails.dispatchEvent(new w.Event('toggle', { bubbles: true }));
  await sleep(20);
  clickTab('外观');
  await sleep(40);
  const feedsGetsBefore = countApi('/api/feeds');
  clickTab('数据源');
  // 二次进入要等 React 重挂 + loadFeeds 落地 + bindSections 回填开合状态：
  // 固定 sleep 在负载高的 runner 上会假红（CI 真红过一次，读的是还没挂上的面板）
  await waitFor(
    () =>
      countApi('/api/feeds') > feedsGetsBefore &&
      document.querySelector('[data-sec="src-params"]')?.open === true &&
      !document
        .querySelector('.feed-group-head[data-group="科技"]')
        ?.classList.contains('collapsed'),
    2000,
  );
  t('二次进入重新 loadFeeds', () => {
    if (countApi('/api/feeds') !== feedsGetsBefore + 1)
      throw new Error('GET 次数=' + countApi('/api/feeds'));
  });
  t('details 开合状态跨次进入保持', () => {
    if (document.querySelector('[data-sec="src-params"]').open !== true)
      throw new Error('未记住展开');
  });
  t('折叠分组跨次进入保持（展开态也记）', () => {
    if (
      document.querySelector('.feed-group-head[data-group="科技"]').classList.contains('collapsed')
    )
      throw new Error('展开态未保持');
  });

  // ---- 拖拽：频道跨组 ----
  const row1 = rowOf('1');
  const row3 = rowOf('3');
  stubRect(row1, 0, 100);
  withEFP(row1, () => {
    row3
      .querySelector('.drag-handle')
      .dispatchEvent(
        new w.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0, clientY: 0 }),
      );
    document.dispatchEvent(
      new w.MouseEvent('pointermove', { bubbles: true, clientX: 40, clientY: 10 }),
    );
    document.dispatchEvent(
      new w.MouseEvent('pointerup', { bubbles: true, clientX: 40, clientY: 10 }),
    );
  });
  await sleep(60);
  t('拖拽跨组：reorder POST + f3 归入科技 + 侧栏同步', () => {
    const body = lastPostBody('/api/feeds/reorder');
    const f3 = body.feeds.find((x) => x.id === '3');
    if (!f3 || f3.groupName !== '科技' || f3.sortOrder !== 0)
      throw new Error(JSON.stringify(body.feeds.find((x) => x.id === '3')));
    const by = rowsByGroup();
    if ((by.get('科技') || []).join(',') !== '3,1')
      throw new Error('科技行: ' + (by.get('科技') || []).join(','));
    if (by.has('')) throw new Error('无未分组频道时不应渲染未分组头');
    if (headNames().indexOf('') >= 0) throw new Error(headNames().join('|'));
    if (!callsOf('renderReaderChannels').length) throw new Error('未同步频道侧栏');
    if (!callsOf('renderFeedSelect').length) throw new Error('未同步筛选下拉');
  });

  // ---- 拖拽：分组重排 ----
  const headJia = document.querySelector('.feed-group-head[data-group="甲组"]');
  const headTech = document.querySelector('.feed-group-head[data-group="科技"]');
  stubRect(headTech, 0, 40);
  const prefsPostsBefore = postsTo('/api/prefs').length;
  withEFP(headTech, () => {
    headJia
      .querySelector('.drag-handle')
      .dispatchEvent(
        new w.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0, clientY: 0 }),
      );
    document.dispatchEvent(
      new w.MouseEvent('pointermove', { bubbles: true, clientX: 40, clientY: 10 }),
    );
    document.dispatchEvent(
      new w.MouseEvent('pointerup', { bubbles: true, clientX: 40, clientY: 10 }),
    );
  });
  await sleep(60);
  t('分组拖拽：POST /api/prefs groupOrder + 头序变化', () => {
    if (postsTo('/api/prefs').length !== prefsPostsBefore + 1) throw new Error('未 POST prefs');
    const body = lastPostBody('/api/prefs');
    if (body.groupOrder.join(',') !== '甲组,科技') throw new Error(JSON.stringify(body.groupOrder));
    if (headNames()[0] !== '甲组') throw new Error(headNames().join('|'));
  });

  // ---- 分组重命名（v2.9.0 新增）：组头内联编辑，组内频道一并改名 ----
  const _prefsBeforeGrp = postsTo('/api/prefs').length;
  clickEl('.feed-group-head[data-group="科技"] .feed-group-rename');
  await sleep(50);
  t('分组重命名：点击组头按钮出输入框并预填原组名', () => {
    const ed = document.querySelector('.feed-group-edit');
    if (!ed) throw new Error('无 .feed-group-edit');
    if (ed.value !== '科技') throw new Error('预填: ' + ed.value);
  });
  const _patchesBeforeGr = patchesTo('/api/feeds/1').length;
  setVal(document.querySelector('.feed-group-edit'), '技术');
  await sleep(40);
  fireBlur(document.querySelector('.feed-group-edit'));
  await sleep(150);
  t('分组重命名提交：组内 PATCH + groupOrder 同步 + 新组头 + toast', () => {
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.groupName !== '技术') throw new Error('PATCH feed1: ' + JSON.stringify(body));
    const prefsBody = lastPostBody('/api/prefs');
    if (
      !Array.isArray(prefsBody.groupOrder) ||
      prefsBody.groupOrder.indexOf('技术') < 0 ||
      prefsBody.groupOrder.indexOf('科技') >= 0
    ) {
      throw new Error('groupOrder: ' + JSON.stringify(prefsBody.groupOrder));
    }
    const heads = headNames();
    if (heads.indexOf('技术') < 0) throw new Error('无新技术头');
    if (heads.indexOf('科技') >= 0) throw new Error('旧组头仍在');
    if (
      !callsOf('toast').some(
        (c) => typeof c[1] === 'string' && c[1].indexOf('分组已改名「技术」') === 0,
      )
    )
      throw new Error('toast 不符: ' + JSON.stringify(callsOf('toast').slice(-1)));
    if (!document.querySelector('.feed-group-head[data-group="技术"] .feed-group-n'))
      throw new Error('新组计数缺失');
    // 改名要带走展开态：旧名在展开集合里，否则改完分组会突然收起来
    if (
      document.querySelector('.feed-group-head[data-group="技术"]').classList.contains('collapsed')
    )
      throw new Error('改名后组被收起');
  });

  // ---- 采集参数保存（含 cfgLoaded 守卫） ----
  clickTab('外观');
  await sleep(40);
  let releaseCfg;
  cfgHold = new Promise((r) => {
    releaseCfg = r;
  });
  clickTab('数据源');
  await sleep(40);
  const cfgPostsBefore = postsTo('/api/config').length;
  clickEl('#saveSourceBtn');
  await sleep(30);
  t('配置未加载完：保存被拦截（复刻 srcFormReady）', () => {
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('设置尚未加载完成') < 0)
      throw new Error(r.className + '/' + r.textContent);
    if (postsTo('/api/config').length !== cfgPostsBefore) throw new Error('不应 POST');
  });
  releaseCfg({
    ok: true,
    json: () =>
      Promise.resolve({
        username: 'tester',
        role: 'admin',
        source: Object.assign({}, miniSettingsSource),
      }),
  });
  await sleep(60);
  cfgHold = null;
  // 表单已在面板里，迟到配置到达后直接回填（无需再点展开）
  await sleep(60);
  t('迟到配置到达后回填', () => {
    if (document.querySelector('#srcRefresh').value !== '30')
      throw new Error(document.querySelector('#srcRefresh').value);
  });
  await setSel('#srcKeepDays', '90');
  clickEl('#saveSourceBtn');
  await sleep(80);
  t('保存采集参数：POST source 全字段 + ok 提示 + 重启自动刷新', () => {
    const body = lastPostBody('/api/config');
    // v2 契约是整数：表单字符串在提交前转成 number
    if (body.source.refreshMinutes !== 30 || body.source.keepDays !== 90)
      throw new Error(JSON.stringify(body.source));
    if (body.source.proxyUrl !== 'socks5://127.0.0.1:1080')
      throw new Error('proxy: ' + body.source.proxyUrl);
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('抓取设置已保存') < 0)
      throw new Error(r.className + '/' + r.textContent);
    const sch = callsOf('scheduleAutoRefresh');
    if (sch.length < 2) throw new Error('保存后应重启定时器');
  });

  // ---- 刷新全部（成功 / 有失败） ----
  clickEl('#refreshAllFeedsBtn');
  await sleep(80);
  t('刷新全部：POST + ok 结果 + 重拉', () => {
    if (!postsTo('/api/feeds/refresh').length) throw new Error('未 POST');
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('抓取完成，新增 5 条') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });
  refreshAllFailed = true;
  clickEl('#refreshAllFeedsBtn');
  await sleep(80);
  t('刷新全部（有失败频道）：err 态', () => {
    const r = document.querySelector('#feedResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('1 个频道失败') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });
  refreshAllFailed = false;

  // 进度：源码守卫确保按钮有 done/total 展示、定时器在收尾时清理、轮询失败静默
  t('刷新全部：按钮显示 done/total 进度，且轮询定时器有清理', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'settings', 'SourcePane.tsx'),
      'utf8',
    );
    if (src.indexOf('/api/feeds/refresh-progress') < 0) throw new Error('缺进度端点');
    if (src.indexOf('refreshProgress.done') < 0 || src.indexOf('refreshProgress.total') < 0)
      throw new Error('按钮未展示 done/total');
    const clears = (src.match(/clearInterval\(progressTimer\.current\)/g) || []).length;
    if (clears < 2) throw new Error('进度定时器需在 finally 与卸载时各清理一次，实际 ' + clears);
  });
  // ---- 异常路径：列表拉取失败 / 空列表 ----
  clickTab('外观');
  await sleep(40);
  feedsFailNext = true;
  clickTab('数据源');
  await waitFor(
    () => document.querySelector('#feedList .hint')?.textContent.indexOf('读取失败') >= 0,
    2000,
  );
  t('频道列表拉取失败：列表区提示', () => {
    const hint = document.querySelector('#feedList .hint');
    if (!hint || hint.textContent.indexOf('读取失败') < 0)
      throw new Error(hint && hint.textContent);
  });
  clickTab('外观');
  await sleep(40);
  feedsEmptyNext = true;
  clickTab('数据源');
  await waitFor(
    () => document.querySelector('#feedList .hint')?.textContent.indexOf('还没有订阅源') >= 0,
    2000,
  );
  t('空列表：引导文案 + 底部兜底', () => {
    const hint = document.querySelector('#feedList .hint');
    if (!hint || hint.textContent.indexOf('还没有订阅源') < 0)
      throw new Error(hint && hint.textContent);
    if (
      document.querySelector('#settingsHint').textContent.indexOf('添加一个 RSS 地址即可开始') < 0
    )
      throw new Error(document.querySelector('#settingsHint').textContent);
  });
  feedsEmptyNext = false;

  // ============ A 方案：批量 / 搜索 / 移动端手势 ============
  clickTab('外观');
  await sleep(40);
  clickTab('数据源');
  await waitFor(() => !!rowOf('1'), 2000);
  t('回到数据源：列表恢复正常', () => {
    if (rowIds().length !== 5) throw new Error(rowIds().join(','));
  });

  // ---- 批量模式：勾选后统一操作，撤销按原值还原 ----
  clickEl('#bulkToggleBtn');
  await sleep(40);
  const bulkBtn = (label) =>
    [...document.querySelectorAll('.pane-foot-btns button')].find((b) => b.textContent === label);
  const mustUndo = (msg) => {
    const c = undoToast(msg);
    if (!c) throw new Error('缺少撤销 toast：' + msg);
    return c;
  };
  t('批量模式：行变勾选、快捷开关隐藏、底部动作条 + 分组强制展开', () => {
    if (!document.querySelector('#bulkToggleBtn').classList.contains('active'))
      throw new Error('按钮未激活');
    if (document.querySelector('#bulkToggleBtn').textContent !== '完成')
      throw new Error('#bulkToggleBtn 文案');
    const row = rowOf('1');
    if (row.getAttribute('role') === 'button') throw new Error('批量下行不该是按钮');
    if (!row.querySelector('.feed-check')) throw new Error('缺勾选框');
    if (row.querySelector('.feed-quick')) throw new Error('批量下应隐藏快捷开关');
    if (!document.querySelector('.bulk-lead')) throw new Error('缺已选计数');
    if (
      document.querySelector('#feedToolbarHint').textContent.indexOf('勾选后在底部统一操作') < 0
    ) {
      throw new Error(document.querySelector('#feedToolbarHint').textContent);
    }
    if (document.querySelector('.feed-group-head.collapsed'))
      throw new Error('批量下不应有收起的组');
    const off = bulkBtn('关采集');
    if (!off || off.disabled !== true) throw new Error('未选时动作应禁用');
  });
  const bulkP1 = patchesTo('/api/feeds/1').length;
  bulkBtn('关采集').click();
  await sleep(40);
  t('批量动作：未勾选时点击无副作用', () => {
    if (patchesTo('/api/feeds/1').length !== bulkP1) throw new Error('未选也发了请求');
  });
  rowOf('3').querySelector('.feed-check').click();
  rowOf('1').querySelector('.feed-check').click();
  await sleep(40);
  t('勾选：行标 selected + 计数 + 动作解禁', () => {
    if (!rowOf('3').classList.contains('selected') || !rowOf('1').classList.contains('selected'))
      throw new Error('未标 selected');
    if (document.querySelector('.bulk-lead').textContent.indexOf('2') < 0)
      throw new Error(document.querySelector('.bulk-lead').textContent);
    if (bulkBtn('关采集').disabled) throw new Error('动作仍禁用');
  });
  const p1BeforeBulk = patchesTo('/api/feeds/1').length;
  const p3BeforeBulk = patchesTo('/api/feeds/3').length;
  bulkBtn('关采集').click();
  await sleep(120);
  t('批量关采集：只改需要改的频道（f3 已关，不重复 PATCH）', () => {
    if (patchesTo('/api/feeds/1').length !== p1BeforeBulk + 1) throw new Error('f1 未 PATCH');
    if (patchesTo('/api/feeds/3').length !== p3BeforeBulk) throw new Error('f3 不该再 PATCH');
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.enabled !== false) throw new Error(JSON.stringify(body));
    if (!rowOf('1').classList.contains('off')) throw new Error('行未 off');
    if (!undoToast('已停止采集 1 个频道')) throw new Error('无撤销 toast');
  });
  await mustUndo('已停止采集 1 个频道')[3].action();
  await sleep(150);
  t('批量撤销：按原值还原', () => {
    const body = lastPatchBody('/api/feeds/1');
    if (!body || body.enabled !== true) throw new Error(JSON.stringify(body));
    if (rowOf('1').classList.contains('off')) throw new Error('未还原');
    if (!callsOf('toast').some((c) => String(c[1]).startsWith('已撤销')))
      throw new Error('无撤销完成 toast');
  });
  bulkBtn('全选').click();
  await sleep(40);
  t('全选：选中数跟随、按钮文案互换', () => {
    if (document.querySelector('.bulk-lead').textContent.indexOf('5') < 0)
      throw new Error(document.querySelector('.bulk-lead').textContent);
    if (!bulkBtn('全不选')) throw new Error('未变全不选');
    if (!rowOf('2').classList.contains('selected')) throw new Error('未全选');
  });
  bulkBtn('全不选').click();
  await sleep(40);
  t('全不选：全部取消', () => {
    if (document.querySelector('.bulk-lead').textContent.indexOf('0') < 0)
      throw new Error(document.querySelector('.bulk-lead').textContent);
    if (!bulkBtn('全选')) throw new Error('未变回全选');
  });
  rowOf('11').querySelector('.feed-check').click();
  rowOf('12').querySelector('.feed-check').click();
  await sleep(40);
  promptValue = '技术';
  bulkBtn('移组').click();
  await sleep(120);
  t('批量移组：确认框输入组名 + 逐个 PATCH + 撤销 toast', () => {
    if (!callsOf('confirm').some((c) => c[1] && c[1].input)) throw new Error('未弹输入确认');
    const b11 = lastPatchBody('/api/feeds/11');
    const b12 = lastPatchBody('/api/feeds/12');
    if (!b11 || b11.groupName !== '技术') throw new Error(JSON.stringify(b11));
    if (!b12 || b12.groupName !== '技术') throw new Error(JSON.stringify(b12));
    if (!undoToast('已移入「技术」（2 个频道）')) throw new Error('无撤销 toast');
    const tech = rowsByGroup().get('技术') || [];
    if (tech.indexOf('11') < 0 || tech.indexOf('12') < 0)
      throw new Error('未移入: ' + tech.join(','));
  });
  await mustUndo('已移入「技术」（2 个频道）')[3].action();
  await sleep(200);
  promptValue = 'newpass9';
  t('批量移组撤销：回到原分组', () => {
    const b11 = lastPatchBody('/api/feeds/11');
    if (!b11 || b11.groupName !== '甲组') throw new Error(JSON.stringify(b11));
    if ((rowsByGroup().get('甲组') || []).indexOf('11') < 0) throw new Error('未回甲组');
  });
  const postsBeforeBulkRestore = postsTo('/api/feeds').length;
  t('批量操作后勾选仍保留（移组撤销不清选择）', () => {
    if (!rowOf('11').classList.contains('selected') || !rowOf('12').classList.contains('selected'))
      throw new Error('勾选丢失');
  });
  bulkBtn('删除').click();
  await sleep(200);
  t('批量删除：danger 确认 + 逐个 DELETE + 退出批量 + 撤销 toast', () => {
    const lastConfirm = callsOf('confirm').slice(-1)[0];
    if (!lastConfirm || lastConfirm[1].danger !== true) throw new Error('未走 danger 确认');
    if (!deletesTo('/api/feeds/11').length || !deletesTo('/api/feeds/12').length)
      throw new Error('未 DELETE');
    if (rowOf('11') || rowOf('12')) throw new Error('行仍在');
    if (document.querySelector('#bulkToggleBtn').textContent !== '批量')
      throw new Error('未退出批量');
    if (!undoToast('已删除 2 个订阅')) throw new Error('无撤销 toast');
  });
  await mustUndo('已删除 2 个订阅')[3].action();
  await sleep(250);
  t('批量删除撤销：按快照重建（保留原分组），新 id 行回来', () => {
    if (rowOf('14') == null || rowOf('15') == null)
      throw new Error('恢复行缺失: ' + rowIds().join(','));
    const posts = postsTo('/api/feeds').slice(postsBeforeBulkRestore);
    if (posts.length < 2) throw new Error('未重建 2 个');
    if (posts.some((c) => JSON.parse(c[3]).groupName !== '甲组')) {
      throw new Error(JSON.stringify(posts.map((c) => JSON.parse(c[3]))));
    }
    if (!callsOf('toast').some((c) => String(c[1]).startsWith('已恢复订阅')))
      throw new Error('无恢复 toast');
  });

  // ---- 搜索：跨分组过滤 + 空结果 ----
  setVal(document.querySelector('.feed-filter-input'), 'demo');
  await sleep(40);
  t('搜索：收起的分组命中时也展开，未命中分组整体不渲染', () => {
    if (rowIds().join(',') !== '2') throw new Error(rowIds().join(','));
    if (headNames().join('|') !== '甲组') throw new Error(headNames().join('|'));
  });
  setVal(document.querySelector('.feed-filter-input'), 'zzz');
  await sleep(40);
  t('搜索无结果：空状态文案', () => {
    const msg = document.querySelector('#feedList .pane-msg');
    if (!msg || msg.textContent.indexOf('没有匹配的频道') < 0)
      throw new Error(msg && msg.textContent);
    if (rowIds().length) throw new Error('仍渲染行: ' + rowIds().join(','));
  });
  setVal(document.querySelector('.feed-filter-input'), '');
  await sleep(40);
  t('清空搜索：回到全部分组', () => {
    // 批量删除撤销后 11/12 以 14/15 重建，原 id 已不在
    if (rowIds().slice().sort().join(',') !== '1,14,15,2,3') throw new Error(rowIds().join(','));
  });

  // ---- 移动端（≤720）：详情层贴底 + 手势关闭 ----
  setNarrow(true);
  await sleep(40);
  t('窄屏：设置外壳进下钻内容态', () => {
    if (!document.querySelector('.settings-modal.mobile-pane')) throw new Error('未进移动内容态');
  });
  await openSheet('2');
  t('窄屏：详情层仍是 dialog，带返回按钮', () => {
    const sh = sheetEl();
    if (!sh || sh.getAttribute('role') !== 'dialog') throw new Error('无详情层');
    if (!sh.querySelector('.ds-back')) throw new Error('缺返回按钮');
  });
  clickEl('.ds-back');
  await sleep(60);
  t('窄屏：返回按钮关层', () => {
    if (sheetEl()) throw new Error('未关');
  });
  await openSheet('2');
  const fireTouch = (type, y) => {
    const ev = new w.Event(type, { bubbles: true, cancelable: true });
    ev.touches = [{ clientX: 100, clientY: y }];
    sheetEl().querySelector('.ds-head').dispatchEvent(ev);
  };
  fireTouch('touchstart', 10);
  fireTouch('touchmove', 70);
  fireTouch('touchmove', 130);
  fireTouch('touchend', 130);
  await sleep(320);
  t('窄屏：详情层不再响应下滑（出口是 × / 返回键），设置外壳留在原地', () => {
    if (!sheetEl()) throw new Error('下滑把详情层关了');
    if (mask().hidden !== false) throw new Error('设置外壳被连带关闭');
    if (!document.querySelector('.settings-modal.mobile-pane')) throw new Error('外壳离开内容态');
  });
  document.querySelector('.ds-close').click();
  await sleep(60);
  t('窄屏：点 × 收起详情层，设置外壳仍在', () => {
    if (sheetEl()) throw new Error('未关闭');
    if (mask().hidden !== false) throw new Error('设置外壳被连带关闭');
  });
  setNarrow(false);
  await sleep(60);
  t('宽屏恢复：外壳回桌面布局', () => {
    if (document.querySelector('.settings-modal.mobile-pane')) throw new Error('仍在移动态');
  });

  // ============ 模型面板（0017 厂商 → 模型两层：厂商折叠组 + 详情层） ============
  clickTab('模型');
  await sleep(120);

  const accessSec = () => document.querySelector('[data-sec="llm-access"]');
  const modelRows = () => [...document.querySelectorAll('[data-sec="llm-access"] [data-model-id]')];
  const vendorRows = () => [
    ...document.querySelectorAll('[data-sec="llm-access"] details[data-vendor-id]'),
  ];
  const rowByName = (rows, name) =>
    rows.find((r) => r.querySelector('.sl-name').textContent === name);
  const editVendor = (name) => {
    const g = rowByName(vendorRows(), name);
    if (!g) throw new Error('找不到厂商组：' + name);
    g.querySelector('.sl-group-edit').click();
  };

  t('模型页三区：模型接入 / 任务分配 / 运行状态（折叠），模型与厂商不再分区', () => {
    const acc = accessSec();
    const cap = document.querySelector('[data-sec="llm-capabilities"]');
    const st = document.querySelector('[data-sec="llm-status"]');
    if (!acc || !cap || !st) throw new Error('缺区块');
    if (!acc.open || !cap.open) throw new Error('常用区应默认展开');
    if (st.open) throw new Error('运行状态应默认折叠');
    if (
      document.querySelector('[data-sec="llm-library"]') ||
      document.querySelector('[data-sec="llm-vendors"]')
    ) {
      throw new Error('模型与厂商应合并在「模型接入」里');
    }
    if (document.querySelector('[data-pane="model"] .model-card'))
      throw new Error('旧大卡片外观应已移除');
    if (document.querySelector('#saveLlmBtn')) throw new Error('模型页不该再有整页保存按钮');
    if (document.querySelector('[data-sec="llm-api"]') || document.querySelector('#llmBaseUrl')) {
      throw new Error('旧「默认模型表单」应已移除（地址与 Key 归厂商）');
    }
    const grp = document.querySelector('[data-sec="llm-access"] details[data-vendor-id="v1"]');
    if (!grp) throw new Error('厂商应是可折叠组');
    if (!grp.querySelector('.sl-models [data-model-id="m1"]'))
      throw new Error('模型应缩进挂在厂商下');
    if (!grp.querySelector('[data-vendor-add="v1"]')) throw new Error('组内应有「添加模型」');
  });

  t('厂商组：默认展开默认模型所在厂商，点厂商行可收起', () => {
    if (!vendorRows()[0].open) throw new Error('默认模型所在厂商应默认展开');
  });
  vendorRows()[0].querySelector('summary').click();
  await sleep(60);
  t('点厂商行收起：组折叠，模型行仍在 DOM 但不可见', () => {
    if (vendorRows()[0].open) throw new Error('未收起');
    if (modelRows().length !== 1) throw new Error('模型行不该被删除');
  });
  vendorRows()[0].querySelector('summary').click();
  await sleep(60);
  if (!vendorRows()[0].open) throw new Error('再点未展开');

  t('模型行：缩进在厂商组下，副标题给温度 / 思考，默认徽标就位', () => {
    const rows = modelRows();
    if (rows.length !== 1) throw new Error('行数 ' + rows.length);
    const row = rows[0];
    if (!row.classList.contains('is-nested')) throw new Error('模型行应是缩进行');
    if (row.querySelector('.sl-name').textContent !== 'Qwen/Qwen3-8B')
      throw new Error('名称: ' + row.querySelector('.sl-name').textContent);
    const sub = row.querySelector('.sl-sub').textContent;
    if (sub.indexOf('温度 0.3') < 0 || sub.indexOf('硅基流动') >= 0)
      throw new Error('副标题: ' + sub);
    if (!row.querySelector('.sl-badge') || row.querySelector('.sl-badge').textContent !== '默认')
      throw new Error('缺默认徽标');
    if (row.getAttribute('role') !== 'button' || row.tabIndex !== 0)
      throw new Error('整行应可键盘操作');
  });

  t('厂商组头：名称 / 域名与模型数 / Key 状态 / 编辑入口', () => {
    const rows = vendorRows();
    if (rows.length !== 1) throw new Error('组数 ' + rows.length);
    const head = rows[0].querySelector('.sl-group-head');
    if (!head) throw new Error('缺组头');
    if (head.querySelector('.sl-name').textContent !== '硅基流动') throw new Error('名称');
    if (head.querySelector('.sl-sub').textContent.indexOf('api.siliconflow.cn') < 0)
      throw new Error('域名');
    if (head.querySelector('.sl-sub').textContent.indexOf('1 个模型') < 0)
      throw new Error('模型数');
    if (head.querySelector('.sl-badge').textContent !== '未设 Key')
      throw new Error('Key 徽标: ' + head.querySelector('.sl-badge').textContent);
    if (!head.querySelector('.sl-group-edit')) throw new Error('缺编辑按钮');
  });

  // —— 模型详情层：参数编辑、即时保存、测试、上游列表 ——
  modelRows()[0].dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await sleep(80);
  t('键盘 Enter 打开模型详情层，字段齐全且不含 Key', () => {
    if (!sheetEl()) throw new Error('未打开详情层');
    if (document.querySelector('.ds-title').textContent.indexOf('模型') < 0)
      throw new Error('标题: ' + document.querySelector('.ds-title').textContent);
    for (const id of [
      '#modelVendor',
      '#modelName',
      '#modelUpstream',
      '#modelTemp',
      '#modelThinking',
      '#modelIsDefault',
    ]) {
      if (!document.querySelector(id)) throw new Error('缺 ' + id);
    }
    if (!document.querySelector('#modelUpstream').closest('.input-with-btn'))
      throw new Error('获取列表按钮应贴在模型名输入框旁');
    if (document.querySelector('#vendorKey')) throw new Error('Key 不该出现在模型层');
  });
  t('默认模型：勾选且锁定（全站唯一）', () => {
    const box = document.querySelector('#modelIsDefault');
    if (box.checked !== true || box.disabled !== true) throw new Error('默认模型应勾选并锁定');
  });
  t('思考关闭时深度行隐藏', () => {
    if (document.querySelector('#modelDepth').closest('.form-row').hidden !== true)
      throw new Error('深度行不该可见');
  });
  document.querySelector('#modelThinking ~ .switch-slider').click();
  await sleep(40);
  t('打开思考后深度行出现，默认中档', () => {
    if (document.querySelector('#modelDepth').closest('.form-row').hidden !== false)
      throw new Error('深度行未出现');
    if (document.querySelector('#modelDepth').value !== 'medium')
      throw new Error('档位: ' + document.querySelector('#modelDepth').value);
  });
  setInput('#modelTemp', '0.4');
  await setSel('#modelDepth', 'high');
  document.querySelector('#modelSheetSave').click();
  await sleep(150);
  t('保存模型：POST llmModel（只发模型字段，不含地址 / Key）', () => {
    const body = lastPostBody('/api/prefs');
    if (!body.llmModel) throw new Error('body: ' + JSON.stringify(body));
    const m = body.llmModel;
    if (m.id !== 'm1' || m.vendorId !== 'v1') throw new Error('定位: ' + JSON.stringify(m));
    if (m.model !== 'Qwen/Qwen3-8B' || m.temperature !== 0.4)
      throw new Error('参数: ' + JSON.stringify(m));
    if (m.thinking !== true || m.thinkingDepth !== 3) throw new Error('思考: ' + JSON.stringify(m));
    if (m.isDefault !== true) throw new Error('默认标记丢失');
    if ('apiKey' in m || 'baseUrl' in m) throw new Error('模型层不该带地址或 Key');
  });
  t('保存后详情层关闭，列表副标题同步', () => {
    if (sheetEl()) throw new Error('详情层未关闭');
    const sub = modelRows()[0].querySelector('.sl-sub').textContent;
    if (sub.indexOf('温度 0.4') < 0 || sub.indexOf('思考深') < 0) throw new Error('副标题: ' + sub);
  });

  modelRows()[0].click();
  await sleep(60);
  document.querySelector('#fetchUpstreamBtn').click();
  await sleep(120);
  t('获取上游模型：POST /api/llm/models { vendorId }，返回后出现下拉', () => {
    const body = lastPostBody('/api/llm/models');
    if (body.vendorId !== 'v1') throw new Error('body: ' + JSON.stringify(body));
    if (!document.querySelector('#modelUpstreamPick')) throw new Error('应出现上游模型下拉');
  });
  document.querySelector('#modelUpstreamPick').click();
  await sleep(60);
  t('上游模型下拉逐项列出', () => {
    const opts = [...document.querySelectorAll('.dd-panel .dd-item .dd-item-label')].map(
      (x) => x.textContent,
    );
    if (opts.join('|') !== modelsPayload.join('|')) throw new Error(opts.join(','));
  });
  {
    const target = [...document.querySelectorAll('.dd-panel .dd-item')].find(
      (el) => el.textContent.indexOf('DeepSeek-V3') >= 0,
    );
    if (target) target.click();
    await sleep(60);
  }
  t('选上游模型回填模型名', () => {
    if (document.querySelector('#modelUpstream').value !== 'deepseek-ai/DeepSeek-V3')
      throw new Error('值: ' + document.querySelector('#modelUpstream').value);
  });
  modelsFailNext = true;
  document.querySelector('#fetchUpstreamBtn').click();
  await sleep(120);
  t('获取失败：保留手填并标红说明原因', () => {
    const tip = document
      .querySelector('#modelUpstream')
      .closest('.form-row')
      .querySelector('.form-tip.is-warn');
    if (!tip || tip.textContent.indexOf('404') < 0)
      throw new Error('提示: ' + (tip ? tip.textContent : 'null'));
    if (!document.querySelector('#modelUpstream')) throw new Error('输入框应仍在');
  });
  document.querySelector('#modelSheetTest').click();
  await sleep(120);
  t('详情层测试：POST test-llm 带该模型的 modelId，内联 ok', () => {
    const body = lastPostBody('/api/digest/test-llm');
    if (body.modelId !== 'm1') throw new Error('body: ' + JSON.stringify(body));
    const r = document.querySelector('#modelSheetResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('模型可用') < 0)
      throw new Error('结果: ' + r.textContent);
  });
  prefsPostOk = false;
  setInput('#modelTemp', '0.6');
  document.querySelector('#modelSheetSave').click();
  await sleep(120);
  t('保存失败：详情层留在原地并内联报错', () => {
    const r = document.querySelector('#modelSheetResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('炸了') < 0)
      throw new Error('结果: ' + r.textContent);
    if (!sheetEl()) throw new Error('失败时不该关层');
  });
  prefsPostOk = true;
  await closeSheet();

  // —— 厂商详情层：地址与 Key 的唯一来源 ——
  editVendor('硅基流动');
  await sleep(80);
  t('厂商详情层：只含地址与 Key 的反自动填充防护，无模型字段', () => {
    if (!document.querySelector('#vendorBaseUrl')) throw new Error('缺地址');
    if (document.querySelector('#modelUpstream') || document.querySelector('#modelTemp'))
      throw new Error('模型字段不该在厂商层');
    const url = document.querySelector('#vendorBaseUrl');
    if (url.getAttribute('data-fl-no-autofill') !== 'true')
      throw new Error('缺 data-fl-no-autofill 标记');
    if (url.getAttribute('autocomplete') !== 'off') throw new Error('autocomplete 未关闭');
    if (document.querySelector('#vendorKey').placeholder !== 'sk-...')
      throw new Error('占位: ' + document.querySelector('#vendorKey').placeholder);
  });
  setInput('#vendorBaseUrl', 'https://api.siliconflow.cn/v1');
  setInput('#vendorKey', 'sk-vendor-1');
  document.querySelector('#vendorSheetSave').click();
  await sleep(160);
  t('保存厂商：POST llmVendor 带 Key，徽标翻为「Key 已设」', () => {
    const body = lastPostBody('/api/prefs');
    if (!body.llmVendor || body.llmVendor.apiKey !== 'sk-vendor-1')
      throw new Error('body: ' + JSON.stringify(body));
    if (vendorRows()[0].querySelector('.sl-badge').textContent !== 'Key 已设') {
      throw new Error('徽标: ' + vendorRows()[0].querySelector('.sl-badge').textContent);
    }
  });
  vendorRows()[0].querySelector('.sl-group-edit').click();
  await sleep(60);
  t('已设 Key：占位改「已保存」并出现清除按钮', () => {
    if (document.querySelector('#vendorKey').placeholder !== '已保存，留空则不修改')
      throw new Error('占位: ' + document.querySelector('#vendorKey').placeholder);
    const btn = [...document.querySelectorAll('.ds-body .input-with-btn button')].find(
      (b) => b.textContent === '清除',
    );
    if (!btn) throw new Error('缺清除按钮');
  });
  setInput('#vendorName', '硅基流动（新）');
  document.querySelector('#vendorSheetSave').click();
  await sleep(160);
  t('Key 留空保存：请求体不含 apiKey，名称即时更新', () => {
    const body = lastPostBody('/api/prefs');
    if ('apiKey' in body.llmVendor) throw new Error('不应传 apiKey: ' + JSON.stringify(body));
    if (vendorRows()[0].querySelector('.sl-name').textContent !== '硅基流动（新）')
      throw new Error('名称未更新');
  });
  vendorRows()[0].querySelector('.sl-group-edit').click();
  await sleep(60);
  {
    const btn = [...document.querySelectorAll('.ds-body .input-with-btn button')].find(
      (b) => b.textContent === '清除',
    );
    if (btn) btn.click();
    await sleep(30);
  }
  document.querySelector('#vendorSheetSave').click();
  await sleep(160);
  t('清除 Key：提交 apiKey:""，徽标回落「未设 Key」', () => {
    const body = lastPostBody('/api/prefs');
    if (body.llmVendor.apiKey !== '') throw new Error('body: ' + JSON.stringify(body));
    if (vendorRows()[0].querySelector('.sl-badge').textContent !== '未设 Key')
      throw new Error('徽标');
  });

  // —— 添加模型：详情层空白表单，厂商默认选中 ——
  document.querySelector('#addModelBtn').click();
  await sleep(80);
  t('添加模型：厂商默认选中、字段为空、不抢默认位', () => {
    if (!sheetEl()) throw new Error('未开层');
    if (document.querySelector('#modelVendor').value !== 'v1')
      throw new Error('厂商: ' + document.querySelector('#modelVendor').value);
    if (document.querySelector('#modelUpstream').value !== '') throw new Error('模型名应空白');
    if (document.querySelector('#modelIsDefault').checked) throw new Error('新模型默认不抢默认位');
  });
  setInput('#modelName', '便宜模型');
  setInput('#modelUpstream', 'cheap-1');
  document.querySelector('#modelSheetSave').click();
  await sleep(160);
  t('添加模型：POST 新建行，列表出现且可「设为默认」，四动作高级分配出现', () => {
    const body = lastPostBody('/api/prefs');
    if (body.llmModel.id) throw new Error('新建不该带 id');
    if (body.llmModel.name !== '便宜模型' || body.llmModel.model !== 'cheap-1')
      throw new Error('body: ' + JSON.stringify(body));
    if (modelRows().length !== 2) throw new Error('行数 ' + modelRows().length);
    const row = rowByName(modelRows(), '便宜模型');
    if (!row) throw new Error('新行不在列表');
    if (!row.querySelector('.sl-side button')) throw new Error('非默认模型应有「设为默认」');
    const adv = document.querySelector('[data-cap="entry_ai"] .ai-cap-actions-adv');
    if (!adv) throw new Error('两个模型后应出现按动作分配');
    if (adv.open) throw new Error('高级折叠应默认收起');
  });
  {
    const row = rowByName(modelRows(), '便宜模型');
    row.querySelector('.sl-side button').click();
    await sleep(160);
  }
  t('行内「设为默认」：POST isDefault，徽标转移', () => {
    const body = lastPostBody('/api/prefs');
    if (!body.llmModel || body.llmModel.isDefault !== true)
      throw new Error('body: ' + JSON.stringify(body));
    const def = modelRows().find((r) => {
      const b = r.querySelector('.sl-badge');
      return b && b.textContent === '默认';
    });
    if (!def || def.querySelector('.sl-name').textContent !== '便宜模型')
      throw new Error('默认徽标未转移');
  });

  // —— 运行状态：折叠区里的诊断信息 ——
  {
    const st = document.querySelector('[data-sec="llm-status"]');
    st.querySelector('summary').click();
    await sleep(60);
  }
  t('运行状态：状态徽标 / 默认模型 / 三格统计', () => {
    const st = document.querySelector('[data-sec="llm-status"]');
    if (!st.open) throw new Error('未展开');
    if (!st.querySelector('.ms-badge')) throw new Error('缺状态徽标');
    if (st.querySelector('.ms-model').textContent !== '便宜模型')
      throw new Error('默认模型名: ' + st.querySelector('.ms-model').textContent);
    if (st.querySelectorAll('.ms-stat').length !== 3) throw new Error('统计格数不对');
  });
  t('运行状态：历史逐条列出，失败行带原因', () => {
    const rows = [...document.querySelectorAll('#modelRequestList .ms-row')];
    if (rows.length !== aiRequestsPayload.requests.length) throw new Error('行数 ' + rows.length);
    if (rows[0].getAttribute('data-kind') !== 'entry_ai')
      throw new Error('首行功能: ' + rows[0].getAttribute('data-kind'));
    const fail = document.querySelector('#modelRequestList .ms-row.is-fail .ms-err');
    if (!fail || fail.textContent.indexOf('timed out') < 0) throw new Error('失败行缺原因');
  });
  t('运行状态：如实写出保留口径（200 条 / 30 天）', () => {
    const note = document.querySelector('.ms-list-note');
    if (!note || note.textContent.indexOf('200') < 0 || note.textContent.indexOf('30') < 0)
      throw new Error(note ? note.textContent : '缺说明');
  });
  t('AI 用量：三窗口与按功能明细齐备', () => {
    const sec = document.querySelector('[data-sec="llm-usage"]');
    if (!sec) throw new Error('缺 [data-sec="llm-usage"]');
    const cells = sec.querySelectorAll('.usage-cell');
    if (cells.length !== 3) throw new Error('窗口数 ' + cells.length);
    if (cells[0].textContent.indexOf('3') < 0)
      throw new Error('今日次数未渲染: ' + cells[0].textContent);
    if (cells[0].textContent.indexOf('1.5k') < 0)
      throw new Error('今日 token 未渲染: ' + cells[0].textContent);
    const rows = sec.querySelectorAll('.usage-list li');
    if (rows.length !== 2) throw new Error('功能明细行数 ' + rows.length);
    if (rows[0].textContent.indexOf('日报生成') < 0)
      throw new Error('明细文案: ' + rows[0].textContent);
  });
  document.querySelector('#testLlmBtn').click();
  await sleep(120);
  t('测试默认模型：不带 modelId，结果内联在运行状态区', () => {
    const body = lastPostBody('/api/digest/test-llm');
    if (body.modelId) throw new Error('默认测试不该带 modelId');
    const r = document.querySelector('#llmStatusResult');
    if (!r.classList.contains('ok')) throw new Error('结果: ' + r.textContent);
  });
  const usageGetsBefore = callsOf('apiFetch').filter(
    (c) => String(c[1]).indexOf('/api/ai-usage') === 0,
  ).length;
  const reqGetsBefore = callsOf('apiFetch').filter(
    (c) => String(c[1]).indexOf('/api/ai-requests') === 0,
  ).length;
  document.querySelector('#modelRefreshAll').click();
  await sleep(120);
  t('运行状态：一个刷新同时重拉用量与历史（读接口不记账）', () => {
    const after = callsOf('apiFetch').filter(
      (c) => String(c[1]).indexOf('/api/ai-usage') === 0,
    ).length;
    const reqAfter = callsOf('apiFetch').filter(
      (c) => String(c[1]).indexOf('/api/ai-requests') === 0,
    ).length;
    if (after !== usageGetsBefore + 1)
      throw new Error('用量 GET 次数 ' + usageGetsBefore + ' -> ' + after);
    if (reqAfter !== reqGetsBefore + 1)
      throw new Error('历史 GET 次数 ' + reqGetsBefore + ' -> ' + reqAfter);
  });

  // —— 任务分配：6 个能力行，拨动即落库，不需要保存 ——
  t('任务分配：6 个能力行，ai_tags 默认关，模型收成 chip', () => {
    const rows = document.querySelectorAll('[data-sec="llm-capabilities"] .ai-cap-row');
    if (rows.length !== 6) throw new Error('能力行数 ' + rows.length);
    const sw = document.querySelector('[data-cap="ai_tags"] input[type="checkbox"]');
    if (!sw || sw.checked !== false) throw new Error('ai_tags 默认应关闭');
    if (
      document.querySelector('[data-sec="llm-aitags"]') ||
      document.querySelector('#aiTagsEnable')
    ) {
      throw new Error('AI 标签不该有独立开关');
    }
    const tagsRow = document.querySelector('[data-cap="ai_tags"]');
    if (!tagsRow.classList.contains('is-off')) throw new Error('关闭的能力行应带 is-off');
    const tag = tagsRow.querySelector('.ai-cap-tag');
    if (!tag || tag.textContent !== '默认关闭') throw new Error('缺「默认关闭」徽标');
    const chip = tagsRow.querySelector('.ai-cap-chip.dd-trigger');
    if (!chip) throw new Error('缺模型 chip');
    if (chip.textContent.indexOf('默认模型') < 0) throw new Error('chip 文案: ' + chip.textContent);
    if (chip.getAttribute('data-custom') !== 'false') throw new Error('默认模型不该点亮自定义标记');
    if (!chip.disabled) throw new Error('能力关闭后 chip 应禁用');
    if (document.querySelector('[data-sec="llm-capabilities"] .ai-cap-row-head')) {
      throw new Error('旧的行头结构应退场');
    }
    const first = rows[0];
    if (!first.querySelector('.ai-cap-ico use')) throw new Error('能力行缺图标');
    if (!first.querySelector('.ai-cap-hint')) throw new Error('能力行缺一行说明');
    if (!first.querySelector('.ai-cap-ctl .ai-cap-sw input[type="checkbox"]'))
      throw new Error('开关应在行尾');
  });
  {
    const before = postsTo('/api/prefs').length;
    document.querySelector('[data-cap="ai_tags"] input[type="checkbox"]').click();
    await sleep(120);
    t('AI 标签开：POST llmRoutes.ai_tags.enabled=true 且开关翻开', () => {
      if (postsTo('/api/prefs').length !== before + 1) throw new Error('未 POST');
      const body = lastPostBody('/api/prefs');
      if (!body.llmRoutes || body.llmRoutes.ai_tags?.enabled !== true)
        throw new Error('body: ' + JSON.stringify(body));
      if (document.querySelector('[data-cap="ai_tags"] input[type="checkbox"]').checked !== true)
        throw new Error('开关未翻开');
      const row = document.querySelector('[data-cap="ai_tags"]');
      if (row.classList.contains('is-off')) throw new Error('开启后不该再带 is-off');
      if (row.querySelector('.ai-cap-chip.dd-trigger').disabled)
        throw new Error('开启后 chip 应可用');
      if (row.querySelector('.ai-cap-tag')) throw new Error('开启后不该再挂「默认关闭」');
    });
  }
  document.querySelector('[data-cap="ai_tags"] input[type="checkbox"]').click();
  await sleep(120);
  t('AI 标签关：POST enabled=false 且开关回位', () => {
    const body = lastPostBody('/api/prefs');
    if (!body.llmRoutes || body.llmRoutes.ai_tags?.enabled !== false)
      throw new Error('body: ' + JSON.stringify(body));
    if (document.querySelector('[data-cap="ai_tags"] input[type="checkbox"]').checked !== false)
      throw new Error('开关未回位');
  });
  {
    const sw = document.querySelector('[data-cap="explore"] input[type="checkbox"]');
    const before = postsTo('/api/prefs').length;
    sw.click();
    await sleep(120);
    t('能力开关：拨动即提交 llmRoutes.explore.enabled=false，无整页脏态', () => {
      if (postsTo('/api/prefs').length < before + 1) throw new Error('未 POST');
      const body = lastPostBody('/api/prefs');
      if (!body.llmRoutes || !body.llmRoutes.explore || body.llmRoutes.explore.enabled !== false) {
        throw new Error('body: ' + JSON.stringify(body));
      }
      if (document.querySelector('#saveLlmBtn')) throw new Error('不该出现整页保存按钮');
    });
    document.querySelector('[data-cap="explore"] input[type="checkbox"]').click();
    await sleep(120);
  }

  // —— 模型分配：点 chip 选模型即时落库；关闭能力只灰化、不清空分配 ——
  {
    const before = postsTo('/api/prefs').length;
    document.querySelector('#aiCapModel-digest').click();
    await sleep(40);
    const item = [...document.querySelectorAll('#aiCapModelDD-digest .dd-panel .dd-item')].find(
      (el) => el.textContent === '便宜模型',
    );
    if (!item) throw new Error('chip 下拉里没有「便宜模型」');
    item.click();
    await sleep(160);
    t('点 chip 选模型：POST llmRoutes.digest.providerId，chip 点亮自定义', () => {
      if (postsTo('/api/prefs').length !== before + 1) throw new Error('未 POST');
      const body = lastPostBody('/api/prefs');
      if (!body.llmRoutes || !body.llmRoutes.digest || !body.llmRoutes.digest.providerId) {
        throw new Error('body: ' + JSON.stringify(body));
      }
      const chip = document.querySelector('#aiCapModel-digest');
      if (chip.getAttribute('data-custom') !== 'true') throw new Error('chip 未标记自定义');
      if (chip.textContent.indexOf('便宜模型') < 0)
        throw new Error('chip 文案: ' + chip.textContent);
    });
  }
  document.querySelector('[data-cap="digest"] input[type="checkbox"]').click();
  await sleep(160);
  t('关闭能力：chip 禁用但保留已选模型，行变灰', () => {
    const row = document.querySelector('[data-cap="digest"]');
    if (!row.classList.contains('is-off')) throw new Error('缺 is-off');
    const chip = row.querySelector('.ai-cap-chip.dd-trigger');
    if (!chip.disabled) throw new Error('chip 未禁用');
    if (chip.textContent.indexOf('便宜模型') < 0)
      throw new Error('chip 丢了已选模型: ' + chip.textContent);
  });
  document.querySelector('[data-cap="digest"] input[type="checkbox"]').click();
  await sleep(160);
  {
    const before = postsTo('/api/prefs').length;
    const details = document.querySelector('[data-cap="entry_ai"] .ai-cap-actions-adv');
    details.open = true;
    await sleep(20);
    document.querySelector('#aiCapAction-summary').click();
    await sleep(40);
    const item = [...document.querySelectorAll('#aiCapActionDD-summary .dd-panel .dd-item')].find(
      (el) => el.textContent === '便宜模型',
    );
    if (!item) throw new Error('动作下拉里没有「便宜模型」');
    item.click();
    await sleep(160);
    t('高级分配：按动作指定模型 POST llmRoutes.entry_ai.actions.summary', () => {
      if (postsTo('/api/prefs').length !== before + 1) throw new Error('未 POST');
      const body = lastPostBody('/api/prefs');
      const act = body.llmRoutes && body.llmRoutes.entry_ai && body.llmRoutes.entry_ai.actions;
      if (!act || !act.summary) throw new Error('body: ' + JSON.stringify(body));
    });
  }

  // —— 添加厂商 / 删除模型 / 删除厂商 ——
  document.querySelector('#addVendorBtn').click();
  await sleep(80);
  setInput('#vendorName', '火山方舟');
  setInput('#vendorBaseUrl', 'https://ark.example.com/v1');
  setInput('#vendorKey', 'sk-ark');
  document.querySelector('#vendorSheetSave').click();
  await sleep(160);
  t('添加厂商：独立于模型，列表增至 2 个', () => {
    const body = lastPostBody('/api/prefs');
    if (body.llmVendor.id) throw new Error('新建不该带 id');
    if (vendorRows().length !== 2) throw new Error('行数 ' + vendorRows().length);
  });
  {
    const row = rowByName(modelRows(), '便宜模型');
    row.click();
    await sleep(80);
  }
  document.querySelector('#modelSheetDelete').click();
  await sleep(160);
  t('删除模型：危险确认 → POST llmModelDelete，行消失', () => {
    const c = lastCall('confirm');
    if (!c || !c[1] || c[1].danger !== true) throw new Error('未走危险确认');
    const body = lastPostBody('/api/prefs');
    if (!body.llmModelDelete) throw new Error('body: ' + JSON.stringify(body));
    if (modelRows().length !== 1) throw new Error('行数 ' + modelRows().length);
  });
  {
    const row = rowByName(vendorRows(), '火山方舟');
    row.querySelector('.sl-group-edit').click();
    await sleep(80);
  }
  document.querySelector('#vendorSheetDelete').click();
  await sleep(160);
  t('删除厂商：POST llmVendorDelete，列表回落 1 个', () => {
    const body = lastPostBody('/api/prefs');
    if (!body.llmVendorDelete) throw new Error('body: ' + JSON.stringify(body));
    if (vendorRows().length !== 1) throw new Error('行数 ' + vendorRows().length);
  });

  const getsBeforeReenter = callsOf('apiFetch').filter(
    (c) => c[1] === '/api/prefs' && !c[2],
  ).length;
  clickTab('数据源');
  await sleep(40);
  clickTab('模型');
  await sleep(120);
  t('模型二次进入重新拉取', () => {
    const n = callsOf('apiFetch').filter((c) => c[1] === '/api/prefs' && !c[2]).length;
    if (n <= getsBeforeReenter)
      throw new Error('GET 次数=' + n + '（二次进入前=' + getsBeforeReenter + '）');
  });
  t('重新进入后模型 / 厂商仍是列表态，不残留详情层', () => {
    if (sheetEl()) throw new Error('详情层未随面板卸载');
    if (modelRows().length !== 1 || vendorRows().length !== 1) throw new Error('列表行数异常');
  });

  // ============ 日报面板（整组按账号：开关 / 自动生成 / 范围 / 上限 / 风格） ============
  // 造一个「已关掉 + 写过要求 + 自定义范围」的账号态，一次覆盖回填、脏态、开关、保存、清空
  prefsDigestEnabled = false;
  prefsDigest = Object.assign({}, DIGEST_CFG_DEFAULT, {
    auto: true,
    time: '07:30',
    mode: 'custom',
    feeds: [3],
    style: '侧重新版影视，语气随意些。',
    lastAuto: '2026-10-25',
  });
  clickTab('日报');
  await sleep(80);
  t('日报页不再放 AI 标签开关（已挪去模型页）', () => {
    if (document.querySelector('[data-pane="digest"] #aiTagsEnable'))
      throw new Error('日报页仍有 AI 标签开关');
  });
  // 条数与保留 / 风格要求均为直接展示
  t('日报表单组无「修改」前置按钮', () => {
    for (const k of ['dig-limits', 'dig-style']) {
      if (document.querySelector(`[data-sec="${k}"] .ro-toggle`))
        throw new Error(k + ' 仍有「修改」按钮');
    }
  });
  await sleep(60);
  t('日报面板渲染', () => {
    if (!document.querySelector('.tab-pane[data-pane="digest"]')) throw new Error('无 digest 面板');
    for (const id of [
      '#digEnable',
      '#digAuto',
      '#digTime',
      '#digMode',
      '#digMaxPerFeed',
      '#digMaxTotal',
      '#digKeepDays',
      '#digPrompt',
    ]) {
      if (!document.querySelector(id)) throw new Error('无 ' + id);
    }
    // input 被 CSS 收成 0×0，能点的其实是包着它的 label；不包就变成「看得见点不着」
    for (const id of ['#digEnable', '#digAuto']) {
      const head = document.querySelector(id).closest('.form-row-head');
      if (!head || head.tagName !== 'LABEL') throw new Error(id + ' 开关行不是 label，整行点不动');
    }
  });
  t('日报面板分组：开关常开 / 条数与风格收起', () => {
    const basic = document.querySelector('[data-sec="dig-basic"]');
    const limits = document.querySelector('[data-sec="dig-limits"]');
    const style = document.querySelector('[data-sec="dig-style"]');
    if (!basic || !limits || !style) throw new Error('缺分组');
    if (!basic.open) throw new Error('开关组应默认展开');
    if (limits.open || style.open) throw new Error('条数 / 风格组应默认收起');
    if (!basic.contains(document.querySelector('#digAuto'))) throw new Error('自动生成不在开关组');
    if (!basic.contains(document.querySelector('#digMode'))) throw new Error('范围不在开关组');
    if (!limits.contains(document.querySelector('#digMaxTotal')))
      throw new Error('总条数不在条数组');
    if (!style.contains(document.querySelector('#digPrompt'))) throw new Error('风格不在风格组');
    if (basic.querySelector('.sec-sub').textContent !== '日报已关闭')
      throw new Error('开关组摘要: ' + basic.querySelector('.sec-sub').textContent);
    if (style.querySelector('.sec-sub').textContent !== '已写 13 字')
      throw new Error('风格摘要: ' + style.querySelector('.sec-sub').textContent);
  });
  t('进入即拉 /api/prefs 回填整组配置', () => {
    if (document.querySelector('#digEnable').checked !== false)
      throw new Error('使用日报应按账号偏好为关');
    if (document.querySelector('#digAuto').checked !== true) throw new Error('auto 未回填');
    if (document.querySelector('#digTime').value !== '07:30')
      throw new Error('time: ' + document.querySelector('#digTime').value);
    if (document.querySelector('#digMode').value !== 'custom')
      throw new Error('mode: ' + document.querySelector('#digMode').value);
    if (document.querySelector('#digMaxPerFeed').value !== '20')
      throw new Error('maxPerFeed: ' + document.querySelector('#digMaxPerFeed').value);
    if (document.querySelector('#digPrompt').value !== '侧重新版影视，语气随意些。')
      throw new Error('要求未回填: ' + document.querySelector('#digPrompt').value);
    const tip = document.querySelector('#digPrompt ~ .form-tip');
    if (!tip || tip.textContent.indexOf('13 / 2000 字') < 0)
      throw new Error('字数提示: ' + (tip && tip.textContent));
    // 自定义范围才展开频道勾选清单
    if (!document.querySelector('.feed-pick')) throw new Error('custom 模式未渲染频道清单');
  });
  t('未改动：保存禁用、清空风格可用（已存过要求）', () => {
    if (document.querySelector('#digSaveBtn').disabled !== true)
      throw new Error('无改动时保存不该可用');
    if (document.querySelector('#digResetBtn').disabled !== false)
      throw new Error('已有要求时清空该可用');
  });

  document.querySelector('#digEnable ~ .switch-slider').click();
  await sleep(40);
  t('点「使用日报」→ setDigestEnabled(true) + toast（顶栏入口随之回来）', () => {
    const c = lastCall('setDigestEnabled');
    if (!c || c[1] !== true) throw new Error('桥调用: ' + JSON.stringify(c));
    if (shellSnap.digestVisible !== true) throw new Error('顶栏快照未跟着开');
    const tc = lastCall('toast');
    if (!tc || tc[1].indexOf('已开启日报') < 0) throw new Error('toast: ' + JSON.stringify(tc));
  });
  t('开启后开关组摘要显示时间与范围', () => {
    const sub = document.querySelector('[data-sec="dig-basic"] .sec-sub').textContent;
    if (sub !== '每天 07:30 · 自定义 1 个频道') throw new Error('摘要: ' + sub);
  });

  // 频道清单是 A 方案的紧凑行：整行是 label（点名字就勾）、勾选框在左、标题旁带已选计数。
  // 行数随前面数据源用例增删过，按实际行数算，不写死。
  const pickRows = () => Array.prototype.slice.call(document.querySelectorAll('.feed-pick-row'));
  const pickCount = () => (document.querySelector('.feed-pick-count') || {}).textContent;
  t('日报频道清单：紧凑行 / 已选计数 / 工具行', () => {
    const pick = document.querySelector('.feed-pick');
    if (!pick) throw new Error('无频道清单');
    const rows = pickRows();
    if (rows.length < 3) throw new Error('行数: ' + rows.length);
    if (pickCount() !== `1 / ${rows.length} 已选`) throw new Error('计数: ' + pickCount());
    for (const row of rows) {
      if (row.tagName !== 'LABEL') throw new Error('行不是 label，整行点不动');
      if (!row.querySelector('input[type="checkbox"]')) throw new Error('行内缺勾选框');
      if (!row.querySelector('.feed-pick-name')) throw new Error('行内缺频道名');
    }
    const onRows = rows.filter((r) => r.classList.contains('on'));
    if (
      onRows.length !== 1 ||
      onRows[0].querySelector('.feed-pick-name').textContent !== '某人的博客'
    ) {
      throw new Error('已选高亮不对: ' + onRows.map((r) => r.textContent).join('|'));
    }
    if (!document.querySelector('#digFeedAllBtn') || !document.querySelector('#digFeedNoneBtn'))
      throw new Error('缺全选 / 清空');
    // 不到 8 个频道不该出现搜索框
    if (document.querySelector('.feed-pick-search')) throw new Error('短清单不该有搜索框');
  });

  // 点名字（不是勾选框）也应该命中：行本身是 label
  pickRows()[0].querySelector('.feed-pick-name').click();
  await sleep(30);
  t('点频道名（整行命中）勾选并更新计数', () => {
    const n = pickRows().length;
    if (pickCount() !== `2 / ${n} 已选`) throw new Error('计数: ' + pickCount());
    if (!pickRows()[0].classList.contains('on')) throw new Error('行未点亮');
  });

  t('有选中时清空可用', () => {
    if (document.querySelector('#digFeedNoneBtn').disabled !== false)
      throw new Error('清空按钮该可用');
  });
  document.querySelector('#digFeedAllBtn').click();
  await sleep(30);
  t('全选：整张清单全勾上', () => {
    const n = pickRows().length;
    if (pickCount() !== `${n} / ${n} 已选`) throw new Error('全选后: ' + pickCount());
    if (pickRows().some((r) => !r.classList.contains('on'))) throw new Error('有行没点亮');
  });
  document.querySelector('#digFeedNoneBtn').click();
  await sleep(30);
  t('清空：计数归零、清空禁用、保存解禁', () => {
    const n = pickRows().length;
    if (pickCount() !== `0 / ${n} 已选`) throw new Error('清空后: ' + pickCount());
    if (document.querySelector('#digFeedNoneBtn').disabled !== true)
      throw new Error('清空后按钮该禁用');
    if (document.querySelector('#digSaveBtn').disabled !== false)
      throw new Error('选择变化后保存该可用');
  });
  // 勾回原来那一条，后面的摘要与保存用例仍按 feeds=[3] 断言
  pickRows()
    .find((r) => r.querySelector('.feed-pick-name').textContent === '某人的博客')
    .querySelector('.feed-pick-name')
    .click();
  await sleep(30);
  t('重新勾回单条', () => {
    const n = pickRows().length;
    if (pickCount() !== `1 / ${n} 已选`) throw new Error('回勾后: ' + pickCount());
  });

  // 关掉自动生成 → 时间/范围行收起（这三项只在开自动时才有意义）
  document.querySelector('#digAuto ~ .switch-slider').click();
  await sleep(30);
  t('关掉自动生成：时间/范围行收起、保存解禁', () => {
    if (document.querySelector('#digTime').closest('.form-row').hidden !== true)
      throw new Error('时间行未收起');
    if (document.querySelector('#digMode').closest('.form-row').hidden !== true)
      throw new Error('范围行未收起');
    if (document.querySelector('.feed-pick')) throw new Error('清单未收起');
    if (document.querySelector('#digSaveBtn').disabled !== false)
      throw new Error('有改动时保存该可用');
    const sub = document.querySelector('[data-sec="dig-basic"] .sec-sub').textContent;
    if (sub !== '仅手动生成') throw new Error('开关组摘要: ' + sub);
  });
  document.querySelector('#digAuto ~ .switch-slider').click();
  await sleep(30);

  setArea('#digPrompt', '侧重新版影视，语气随意些。技术教程只挑有用的。');
  await sleep(30);
  t('改动后：字数提示与风格组摘要跟着涨', () => {
    const tip = document.querySelector('#digPrompt ~ .form-tip');
    if (tip.textContent.indexOf('23 / 2000 字') < 0)
      throw new Error('字数提示: ' + tip.textContent);
    const sub = document.querySelector('[data-sec="dig-style"] .sec-sub').textContent;
    if (sub !== '已写 23 字') throw new Error('风格组摘要: ' + sub);
  });
  setInput('#digMaxPerFeed', '25');
  await setSel('#digMode', 'all');
  await sleep(30);
  document.querySelector('#digSaveBtn').click();
  await sleep(80);
  t('保存：POST /api/prefs 只带 digest 整组', () => {
    const body = lastPostBody('/api/prefs');
    if (Object.keys(body).join() !== 'digest')
      throw new Error('只该带 digest: ' + Object.keys(body).join());
    if (body.digest.style !== '侧重新版影视，语气随意些。技术教程只挑有用的。')
      throw new Error('style: ' + JSON.stringify(body.digest.style));
    if (body.digest.maxPerFeed !== 25 || body.digest.mode !== 'all')
      throw new Error('body: ' + JSON.stringify(body.digest));
    // 切回 all 时不该把上一次的自定义频道留着
    if (body.digest.feeds.length !== 0)
      throw new Error('非 custom 仍带 feeds: ' + JSON.stringify(body.digest.feeds));
    const r = document.querySelector('#digResult');
    if (!r || !r.classList.contains('ok')) throw new Error('结果类名: ' + (r && r.className));
    if (r.textContent.indexOf('日报设置已保存') < 0) throw new Error('文案: ' + r.textContent);
    if (prefsDigest.style !== '侧重新版影视，语气随意些。技术教程只挑有用的。')
      throw new Error('桩未落库');
    if (prefsDigest.maxPerFeed !== 25 || prefsDigest.mode !== 'all')
      throw new Error('桩: ' + JSON.stringify(prefsDigest));
  });
  t('条数组摘要跟随保存后的值', () => {
    const sub = document.querySelector('[data-sec="dig-limits"] .sec-sub').textContent;
    if (sub !== '每频道 25 · 总 150 · 留 30 天') throw new Error('摘要: ' + sub);
  });
  t('lastAuto 是服务端独占字段：客户端提交不改它', () => {
    if (prefsDigest.lastAuto !== '2026-10-25') throw new Error('lastAuto: ' + prefsDigest.lastAuto);
  });
  t('保存后回到干净态（保存禁用）', () => {
    if (document.querySelector('#digSaveBtn').disabled !== true)
      throw new Error('保存后不该还算脏');
  });

  // 首尾空白不该存进去：服务端会 trim，前端提前 trim 才能让「保存后按钮禁用」成立
  setArea('#digPrompt', '  多给点音乐  ');
  await sleep(30);
  document.querySelector('#digSaveBtn').click();
  await sleep(80);
  t('保存去首尾空白（与服务端 trim 同口径）', () => {
    if (lastPostBody('/api/prefs').digest.style !== '多给点音乐')
      throw new Error('未 trim: ' + JSON.stringify(lastPostBody('/api/prefs').digest.style));
    if (document.querySelector('#digPrompt').value !== '多给点音乐')
      throw new Error('输入框未回写去空白后的值');
  });

  // 脏值夹回区间：服务端 clamp 后要用回包重建表单
  setInput('#digMaxPerFeed', '9999');
  await sleep(30);
  document.querySelector('#digSaveBtn').click();
  await sleep(80);
  t('越界值按服务端回包夹回（界面显示真正落库的值）', () => {
    if (prefsDigest.maxPerFeed !== 100) throw new Error('桩 clamp: ' + prefsDigest.maxPerFeed);
    if (document.querySelector('#digMaxPerFeed').value !== '100')
      throw new Error('界面: ' + document.querySelector('#digMaxPerFeed').value);
    if (document.querySelector('#digSaveBtn').disabled !== true)
      throw new Error('夹回后不该还算脏');
  });

  document.querySelector('#digResetBtn').click();
  await sleep(30);
  t('清空风格：只清这一项，落库要点保存', () => {
    if (document.querySelector('#digPrompt').value !== '') throw new Error('输入框未清空');
    if (document.querySelector('#digSaveBtn').disabled !== false) throw new Error('清空后该能保存');
  });
  document.querySelector('#digSaveBtn').click();
  await sleep(80);
  t('保存清空后的风格', () => {
    if (prefsDigest.style !== '') throw new Error('桩未清空');
    const r = document.querySelector('#digResult');
    if (r.textContent.indexOf('日报设置已保存') < 0) throw new Error('文案: ' + r.textContent);
  });
  t('默认态：两个按钮都禁用（没要求可清、没改动可存）', () => {
    if (document.querySelector('#digResetBtn').disabled !== true) throw new Error('清空不该可用');
    if (document.querySelector('#digSaveBtn').disabled !== true) throw new Error('保存不该可用');
  });

  prefsPostOk = false;
  setArea('#digPrompt', '写入失败试试');
  await sleep(30);
  document.querySelector('#digSaveBtn').click();
  await sleep(80);
  t('保存失败：err 横幅且不算已保存（保存仍可用）', () => {
    const r = document.querySelector('#digResult');
    if (!r.classList.contains('err')) throw new Error('类名: ' + r.className);
    if (r.textContent.indexOf('炸了') < 0) throw new Error('文案: ' + r.textContent);
    if (document.querySelector('#digSaveBtn').disabled !== false)
      throw new Error('失败后不该丢掉改动');
  });
  prefsPostOk = true;

  clickTab('外观');
  await sleep(40);
  prefsDigestEnabled = true;
  prefsDigest = Object.assign({}, DIGEST_CFG_DEFAULT);
  shellSnap.digestVisible = true;

  // ============ 外观面板 ============
  clickTab('外观');
  await sleep(60);
  t('外观面板渲染', () => {
    if (!document.querySelector('.appr')) throw new Error('无 .appr');
  });
  t('分段控件总数 31（新增段距 / 首行缩进各三档）', () => {
    if (document.querySelectorAll('.seg-btn').length !== 31)
      throw new Error('实际 ' + document.querySelectorAll('.seg-btn').length);
  });
  t('调板 6 色 + 预览 + 重置', () => {
    if (document.querySelectorAll('.swatch').length !== 6) throw new Error('swatch 数不符');
    if (!document.querySelector('.appr-preview-t')) throw new Error('无预览');
    if (!document.querySelector('#apprResetBtn')) throw new Error('无重置按钮');
  });
  t('选中态与偏好一致（auto/blue/m）', () => {
    const on = (sel) => document.querySelector(sel + '.active');
    if (!on('[data-theme-mode="auto"]')) throw new Error('auto 未选中');
    if (!on('.swatch[data-accent="blue"]')) throw new Error('blue 未选中');
    if (!on('[data-font-size="m"]')) throw new Error('m 未选中');
    if (document.querySelectorAll('.seg-btn.active').length !== 10)
      throw new Error(
        'active seg-btn 应为 10，实际 ' + document.querySelectorAll('.seg-btn.active').length,
      );
  });
  t('外观分组：主题与配色 / 界面 / 正文阅读', () => {
    const hs = [...document.querySelectorAll('.appr-group-h')].map((h) => h.textContent);
    if (hs.join(',') !== '主题与配色,界面,正文阅读') throw new Error('分组: ' + hs.join(','));
    const row = document.querySelector('[data-list-density="compact"]').closest('.appr-row');
    const group = row.closest('.appr-group');
    if (!group || group.querySelector('.appr-group-h').textContent !== '界面')
      throw new Error('文章密度不在「界面」组');
    if (!row.querySelector('.appr-label').textContent.includes('文章密度'))
      throw new Error('行名应为文章密度: ' + row.querySelector('.appr-label').textContent);
    if (!row.querySelector('.appr-label small').textContent.includes('紧凑'))
      throw new Error('文章密度缺档位说明');
  });
  t('文章密度默认紧凑：与卡片密度并排、同一套档位', () => {
    if (!document.querySelector('[data-list-density="compact"].active'))
      throw new Error('默认应为紧凑');
    const row = document.querySelector('[data-list-density="compact"]').closest('.appr-row');
    const prev = row.previousElementSibling;
    if (!prev || !prev.querySelector('[data-density="compact"].active'))
      throw new Error('文章密度应紧跟在卡片密度后面，且卡片密度默认也是紧凑');
  });
  document.querySelector('[data-list-density="cozy"]').click();
  await sleep(40);
  t('点舒适 → setAppearance(listDensity, cozy) 且事件回流', () => {
    const c = callsOf('setAppearance');
    if (!c.length || c[c.length - 1][1] !== 'listDensity' || c[c.length - 1][2] !== 'cozy')
      throw new Error(JSON.stringify(c));
    if (!document.querySelector('[data-list-density="cozy"].active'))
      throw new Error('cozy 未选中');
  });
  document.querySelector('[data-list-density="compact"]').click();
  await sleep(40);

  document.querySelector('[data-reader-width="full"]').click();
  await sleep(40);
  t('点阅读宽度 → setAppearance(readerWidth, full)', () => {
    const c = callsOf('setAppearance');
    if (!c.length || c[c.length - 1][1] !== 'readerWidth' || c[c.length - 1][2] !== 'full')
      throw new Error(JSON.stringify(c));
  });
  t('外部改动经事件回流（full 选中）', () => {
    if (!document.querySelector('[data-reader-width="full"].active'))
      throw new Error('full 未选中');
  });

  document.querySelector('[data-reader-fs="l"]').click();
  await sleep(40);
  t('点正文字号 → setAppearance(readerFs, l)', () => {
    const c = callsOf('setAppearance');
    if (!c.length || c[c.length - 1][1] !== 'readerFs' || c[c.length - 1][2] !== 'l')
      throw new Error(JSON.stringify(c));
  });
  t('外部改动经事件回流（l 选中）', () => {
    if (!document.querySelector('[data-reader-fs="l"].active')) throw new Error('l 未选中');
  });

  document.querySelector('[data-reader-fs="xl"]').click();
  await sleep(40);
  t('正文字号五档：xl 可选', () => {
    const c = callsOf('setAppearance');
    if (!c.length || c[c.length - 1][1] !== 'readerFs' || c[c.length - 1][2] !== 'xl')
      throw new Error(JSON.stringify(c));
    if (!document.querySelector('[data-reader-fs="xl"].active')) throw new Error('xl 未选中');
  });

  document.querySelector('[data-reader-gap="l"]').click();
  await sleep(40);
  t('点段距 → setAppearance(readerGap, l)', () => {
    const c = callsOf('setAppearance');
    if (!c.length || c[c.length - 1][1] !== 'readerGap' || c[c.length - 1][2] !== 'l')
      throw new Error(JSON.stringify(c));
    if (!document.querySelector('[data-reader-gap="l"].active')) throw new Error('l 未选中');
  });

  document.querySelector('[data-reader-indent="s"]').click();
  await sleep(40);
  t('点首行缩进 → setAppearance(readerIndent, s)', () => {
    const c = callsOf('setAppearance');
    if (!c.length || c[c.length - 1][1] !== 'readerIndent' || c[c.length - 1][2] !== 's')
      throw new Error(JSON.stringify(c));
    if (!document.querySelector('[data-reader-indent="s"].active')) throw new Error('s 未选中');
  });

  setNarrow(true);
  await sleep(40);
  t('窄屏禁用阅读宽度并说明', () => {
    const btn = document.querySelector('[data-reader-width="full"]');
    if (!btn || btn.disabled !== true) throw new Error('阅读宽度未禁用');
    if (btn.getAttribute('aria-disabled') !== 'true') throw new Error('缺 aria-disabled');
    const hint = btn.closest('.appr-row').querySelector('.appr-label small');
    if (!hint || hint.textContent.indexOf('窄屏') < 0)
      throw new Error('hint 未提示: ' + (hint && hint.textContent));
  });
  setNarrow(false);
  await sleep(40);
  t('宽屏恢复可调', () => {
    const btn = document.querySelector('[data-reader-width="full"]');
    if (!btn || btn.disabled !== false) throw new Error('未恢复');
  });

  document.querySelector('[data-theme-mode="github"]').click();
  await sleep(40);
  t('点 GitHub 主题 → applyTheme(github, true)', () => {
    const c = callsOf('applyTheme');
    if (!c.length || c[c.length - 1][1] !== 'github' || c[c.length - 1][2] !== true)
      throw new Error(JSON.stringify(c));
  });

  await sleep(20);
  t('github 下调板禁用+hint 切换', () => {
    const sw = document.querySelector('#apprAccent');
    if (!sw.classList.contains('disabled')) throw new Error('未加 disabled');
    const hint = document.querySelector('.appr-label small'); // 主色调行的 small
    if (!hint || hint.textContent.indexOf('主色固定为蓝色') < 0)
      throw new Error('hint 未切换: ' + (hint && hint.textContent));
    if (!document.querySelector('.swatch[aria-disabled="true"]'))
      throw new Error('swatch 未标 aria-disabled');
  });
  document.querySelector('.swatch[data-accent="teal"]').click();
  await sleep(40);
  t('github 下点调板不改 accent', () => {
    if (callsOf('setAppearance').some((c) => c[1] === 'accent')) throw new Error('accent 被修改');
  });

  document.querySelector('[data-theme-mode="light"]').click();
  await sleep(40);
  t('浅色下调板恢复', () => {
    if (document.querySelector('#apprAccent').classList.contains('disabled'))
      throw new Error('仍禁用');
  });

  document.querySelector('.swatch[data-accent="teal"]').click();
  await sleep(40);
  t('非 github 点调板生效', () => {
    const c = callsOf('setAppearance');
    const last = c[c.length - 1];
    if (last[1] !== 'accent' || last[2] !== 'teal') throw new Error(JSON.stringify(last));
    if (!document.querySelector('.swatch[data-accent="teal"].active'))
      throw new Error('teal 未选中');
    if (document.querySelector('.swatch[data-accent="blue"].active'))
      throw new Error('blue 仍选中');
  });

  document.querySelector('#apprResetBtn').click();
  await sleep(40);
  t('恢复默认 → resetAppearance 且选中态回落', () => {
    if (!callsOf('resetAppearance').length) throw new Error('resetAppearance 未调用');
    if (!document.querySelector('.swatch[data-accent="blue"].active'))
      throw new Error('未回落 blue');
    if (!document.querySelector('[data-theme-mode="auto"].active')) throw new Error('未回落 auto');
  });

  // ============ 关于面板 ============
  clickTab('关于');
  await sleep(80);
  t('关于面板渲染', () => {
    if (!document.querySelector('.about-body')) throw new Error('无 about-body');
  });
  t('版本号拉取并显示', () => {
    const dd = document.querySelector('#aboutVersion');
    if (dd.textContent !== 'v1.2.0') throw new Error('实际: ' + dd.textContent);
    if (!callsOf('apiFetch').some((c) => c[1] === '/api/version'))
      throw new Error('未请求 /api/version');
  });
  clickTab('数据源');
  await sleep(40);
  clickTab('关于');
  await sleep(80);
  t('关于二次进入重新拉取', () => {
    if (callsOf('apiFetch').filter((c) => c[1] === '/api/version').length !== 2)
      throw new Error(
        'fetch 次数=' + callsOf('apiFetch').filter((c) => c[1] === '/api/version').length,
      );
  });

  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  t('检查更新 POST 且 upd 态', () => {
    const c = callsOf('apiFetch').filter((x) => x[1] === '/api/version/check');
    if (!c.length || c[c.length - 1][2] !== 'POST') throw new Error('未 POST');
    const r = document.querySelector('.test-result');
    if (!r || !r.classList.contains('show') || !r.classList.contains('upd'))
      throw new Error('结果类名不符: ' + (r && r.className));
    if (r.textContent.indexOf('发现新版本') < 0 || r.textContent.indexOf('v1.3.0') < 0)
      throw new Error('文案: ' + r.textContent);
    const a = r.querySelector('a[href*="releases"]');
    if (!a) throw new Error('缺查看发布链接');
  });

  checkResponse = { ok: false, error: 'rate limited' };
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  t('检查失败 err 态', () => {
    const r = document.querySelector('.test-result');
    if (!r.classList.contains('err')) throw new Error('类名: ' + r.className);
    if (r.textContent.indexOf('检测失败') < 0) throw new Error('文案: ' + r.textContent);
  });

  checkResponse = { ok: true, hasUpdate: false, current: '1.2.0' };
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  t('已是最新 ok 态', () => {
    const r = document.querySelector('.test-result');
    if (!r.classList.contains('ok')) throw new Error('类名: ' + r.className);
    if (r.textContent.indexOf('已是最新版本') < 0) throw new Error('文案: ' + r.textContent);
  });

  // ---- 一键更新（v1.1.0）：仅管理员、upd 态出按钮 ----
  checkResponse = {
    ok: true,
    hasUpdate: true,
    current: '1.2.0',
    latest: '1.1.0',
    releaseUrl: 'https://github.com/chensnails/feedlore/releases/tag/v1.1.0',
  };
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  clickTab('数据源');
  await sleep(40);
  clickTab('关于');
  await sleep(80);
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  t('一键更新：upd 态出现按钮（管理员）', () => {
    if (!document.querySelector('#aboutUpdateBtn')) throw new Error('应有 #aboutUpdateBtn');
  });
  adminFlag = false;
  clickTab('数据源');
  await sleep(40);
  clickTab('关于');
  await sleep(80);
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  t('一键更新：非管理员无按钮', () => {
    if (document.querySelector('#aboutUpdateBtn')) throw new Error('非管理员不应出现按钮');
  });
  adminFlag = true;
  clickTab('数据源');
  await sleep(40);
  clickTab('关于');
  await sleep(80);
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  // 桩 confirm / location.reload / apiFetch（轮询到新版本即 reload）
  const confirmOrig = w.confirm;
  w.confirm = () => true;
  try {
    Object.defineProperty(w.location, 'reload', { value: () => {}, configurable: true });
  } catch (_) {}
  const apiFetchFull2 = w.feedlore.apiFetch;
  const updateCalls = [];
  w.feedlore.apiFetch = (url, opts) => {
    if (url === '/api/update') {
      updateCalls.push(opts && opts.method);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
    }
    if (url === '/api/version')
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ version: '1.1.0' }) });
    return apiFetchFull2(url, opts);
  };
  document.querySelector('#aboutUpdateBtn').click();
  await sleep(40);
  t('一键更新：POST /api/update + 更新中提示', () => {
    if (!updateCalls.length || updateCalls[updateCalls.length - 1] !== 'POST')
      throw new Error('update 调用: ' + JSON.stringify(updateCalls));
    const tips = [...document.querySelectorAll('.test-result.upd')];
    if (!tips.some((r) => r.textContent.indexOf('正在更新') >= 0))
      throw new Error('更新中提示缺失: ' + tips.map((r) => r.textContent.slice(0, 24)));
  });
  await sleep(5600); // 等第一轮轮询（3s）→ 版本变化 → toast + reload
  t('一键更新完成：版本变化 toast', () => {
    if (
      !callsOf('toast').some(
        (c) => typeof c[1] === 'string' && c[1].indexOf('已更新到 v1.1.0') >= 0,
      )
    ) {
      throw new Error('无完成 toast: ' + JSON.stringify(callsOf('toast').slice(-2)));
    }
  });
  w.confirm = confirmOrig;
  w.feedlore.apiFetch = apiFetchFull2;

  clickTab('数据源');
  await sleep(40);
  const apiFetchFull = w.feedlore.apiFetch; // 供关闭 / 角色过滤区恢复完整路由
  w.feedlore.apiFetch = (url) => {
    if (url === '/api/version') return Promise.reject(new Error('boom'));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(checkResponse) });
  };
  clickTab('关于');
  await sleep(80);
  t('版本读取失败兜底', () => {
    if (document.querySelector('#aboutVersion').textContent !== '读取失败')
      throw new Error('实际: ' + document.querySelector('#aboutVersion').textContent);
  });
  w.feedlore.apiFetch = apiFetchFull;

  // 未接入更新通道（默认部署，不含自动更新组件）：按钮不出现，改给手动升级命令
  versionResponse = { ok: true, version: '1.2.0', updateEnabled: false };
  clickTab('数据源');
  await sleep(40);
  clickTab('关于');
  await sleep(80);
  document.querySelector('#aboutCheckBtn').click();
  await sleep(80);
  t('未接入更新通道：无「一键更新」按钮 + 给出手动升级命令', () => {
    if (document.querySelector('#aboutUpdateBtn')) throw new Error('未接入通道不应出现更新按钮');
    const box = document.querySelector('.about-manual');
    if (!box) throw new Error('缺少手动升级说明');
    const cmd = box.querySelector('.about-cmd');
    if (!cmd || cmd.textContent.indexOf('docker compose up -d --remove-orphans') < 0)
      throw new Error(
        '缺少手动升级命令（需带 --remove-orphans）: ' + (cmd ? cmd.textContent : '无'),
      );
    if (cmd.textContent.indexOf('ghcr.io/chensnails/feedlore:') < 0)
      throw new Error('命令缺少镜像地址: ' + cmd.textContent);
  });
  versionResponse = { ok: true, version: '1.2.0', updateEnabled: true };

  // ============ 账号面板（P2d React 化） ============
  clickTab('账号');
  await sleep(80);
  t('账号面板渲染：登录信息默认只读', () => {
    if (!document.querySelector('.tab-pane[data-pane="account"]')) throw new Error('无账号面板');
    if (document.querySelector('#accUsername')) throw new Error('默认不应直接渲染账号输入框');
    const ro = document.querySelector('[data-sec="acc-login"] .ro-field-value');
    if (!ro || ro.textContent !== 'tester')
      throw new Error('用户名只读值: ' + (ro && ro.textContent));
    if (!document.querySelector('#accEditNameBtn') || !document.querySelector('#accEditPassBtn')) {
      throw new Error('缺修改用户名 / 修改密码入口');
    }
    const sub = document.querySelector('[data-sec="acc-login"] .sec-sub').textContent;
    if (sub !== '当前用户 tester') throw new Error('副标题: ' + sub);
  });
  document.querySelector('#accEditPassBtn').click();
  await sleep(40);
  t('点「修改密码」才展开表单并可回填', () => {
    if (
      !document.querySelector('#accUsername') ||
      document.querySelector('#accUsername').value !== 'tester'
    ) {
      throw new Error('用户名未回填');
    }
    if (document.querySelector('#accCurrent').value !== '') throw new Error('当前密码应留空');
    if (document.querySelector('#accNew').value !== '') throw new Error('新密码应留空');
    if (!document.querySelector('[data-sec="acc-login"] .ro-toggle[aria-expanded="true"]')) {
      throw new Error('缺「收起」入口');
    }
  });
  document.querySelector('[data-sec="acc-login"] .ro-toggle').click();
  await sleep(40);
  t('再点「收起」回到只读摘要', () => {
    if (document.querySelector('#accUsername')) throw new Error('收起后不该再有输入框');
    if (!document.querySelector('#accEditPassBtn')) throw new Error('收起后应回到修改入口');
  });
  t('管理员：用户管理区可见 + 拉取', () => {
    if (!document.querySelector('#accUsersSec')) throw new Error('用户管理区缺失');
    if (!countApi('/api/users')) throw new Error('未 GET /api/users');
  });
  t('用户列表：紧凑行 + 角色徽章 + 当前账号标记', () => {
    const rows = document.querySelectorAll('#userList .sl-row[data-uid]');
    if (rows.length !== 2) throw new Error('行数 ' + rows.length);
    const self = document.querySelector('#userList .sl-row[data-uid="1"]');
    if (!self.querySelector('.sl-ava')) throw new Error('缺头像');
    if (self.querySelector('.sl-sub').textContent.indexOf('当前账号') < 0)
      throw new Error('当前账号标记缺失: ' + self.querySelector('.sl-sub').textContent);
    if (!self.querySelector('.sl-badge')) throw new Error('缺角色徽章');
    const alice = document.querySelector('#userList .sl-row[data-uid="2"]');
    if (alice.querySelector('.sl-badge').textContent !== '普通')
      throw new Error('alice 徽章: ' + alice.querySelector('.sl-badge').textContent);
    if (!alice.querySelector('.feed-caret')) throw new Error('缺进入详情层的箭头');
    if (document.querySelector('#accUsersSec .sec-sub').textContent !== '共 2 个')
      throw new Error('计数: ' + document.querySelector('#accUsersSec .sec-sub').textContent);
  });
  document.querySelector('#userList .sl-row[data-uid="1"]').click();
  await sleep(60);
  t('当前账号详情层：不能改角色 / 不能删除', () => {
    if (!document.querySelector('.ds-sheet[role="dialog"]')) throw new Error('详情层未打开');
    if (document.querySelector('#dsUserRole')) throw new Error('自己不应有角色下拉');
    if (document.querySelector('#delUserBtn')) throw new Error('自己不应有删除按钮');
  });
  document.querySelector('.ds-close').click();
  await sleep(60);
  t('安装指引显示当前域名', () => {
    if (document.querySelector('#installHost').textContent !== 'localhost:3000')
      throw new Error(document.querySelector('#installHost').textContent);
  });

  // 登录设备（会话）：本机徽章、UA 归并、逐台退出 / 一键退出其它
  t('登录设备：紧凑行 + 本机徽章 + 浏览器/系统归并 + 地址', () => {
    const rows = document.querySelectorAll('[data-sec="acc-devices"] .sl-row[data-session-id]');
    if (rows.length !== 2) throw new Error('设备行数 ' + rows.length);
    const cur = document.querySelector('[data-sec="acc-devices"] .sl-row.is-current');
    if (!cur) throw new Error('缺本机行高亮');
    if (!cur.querySelector('.sl-badge')) throw new Error('缺「本机」徽章');
    const phone = Array.prototype.find.call(rows, (r) => !r.classList.contains('is-current'));
    const label = phone.querySelector('.sl-name').textContent;
    if (label.indexOf('Safari') < 0 || label.indexOf('iOS') < 0)
      throw new Error('UA 归并: ' + label);
    const meta = phone.querySelector('.sl-sub').textContent;
    if (meta.indexOf('192.0.2.44') < 0 || meta.indexOf('活跃') < 0)
      throw new Error('设备元信息: ' + meta);
    if (!document.querySelector('#revokeOtherSessionsBtn')) throw new Error('缺「退出其它设备」');
    if (document.querySelector('[data-sec="acc-devices"] .sec-sub').textContent !== '2 台') {
      throw new Error(
        '设备计数: ' + document.querySelector('[data-sec="acc-devices"] .sec-sub').textContent,
      );
    }
  });
  document.querySelector('[data-sec="acc-devices"] .sl-row:not(.is-current)').click();
  await sleep(60);
  t('设备详情层：点行打开，含退出按钮', () => {
    if (!document.querySelector('.ds-sheet[role="dialog"]')) throw new Error('详情层未打开');
    if (!document.querySelector('#revokeDeviceBtn')) throw new Error('缺「退出该设备」');
  });
  // 失败时错误必须写在层里：层还盖着，写回分组里的 Result 用户看不见
  sessionsDeleteFail = true;
  document.querySelector('#revokeDeviceBtn').click();
  await sleep(80);
  t('退出设备失败：错误就地显示在详情层，层不关闭', () => {
    const r = document.querySelector('#deviceSheetResult');
    if (!r || !r.classList.contains('err') || r.textContent.indexOf('退出失败') < 0)
      throw new Error('层内错误: ' + (r && r.className) + '/' + (r && r.textContent));
    if (!document.querySelector('.ds-sheet')) throw new Error('失败后详情层不应关闭');
    if (!document.querySelector('#revokeDeviceBtn')) throw new Error('失败后应能重试');
  });
  document.querySelector('#revokeDeviceBtn').click();
  await sleep(80);
  t('退出单台设备：DELETE /api/sessions/:id + 关层 + 列表刷新', () => {
    if (!deletesTo('/api/sessions/sess-phone').length) throw new Error('未 DELETE sess-phone');
    if (document.querySelector('.ds-sheet')) throw new Error('详情层应关闭');
    if (document.querySelectorAll('[data-sec="acc-devices"] .sl-row[data-session-id]').length !== 1)
      throw new Error('应只剩本机');
    if (document.querySelector('#revokeOtherSessionsBtn'))
      throw new Error('只剩本机时不应再显示「退出其它设备」');
    if (!callsOf('toast').length) throw new Error('缺 toast');
  });
  // 再放一台回来：重开面板会重新拉设备列表，然后测「退出其它设备」
  miniSessions.push({
    id: 'sess-tablet',
    current: false,
    ip: '192.0.2.77',
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
    createdAt: '2026-11-03T10:00:00.000Z',
    lastSeenAt: '2026-11-04T08:00:00.000Z',
    expiresAt: '2026-12-03T10:00:00.000Z',
  });
  clickTab('关于');
  await sleep(60);
  clickTab('账号');
  await sleep(80);
  t('重开账号面板：设备列表重新拉取', () => {
    if (document.querySelectorAll('[data-sec="acc-devices"] .sl-row[data-session-id]').length !== 2)
      throw new Error('设备行数未刷新');
  });
  document.querySelector('#revokeOtherSessionsBtn').click();
  await sleep(80);
  t('退出其它设备：POST revoke-others + 结果提示', () => {
    if (!postsTo('/api/sessions/revoke-others').length) throw new Error('未 POST revoke-others');
    if (document.querySelectorAll('[data-sec="acc-devices"] .sl-row[data-session-id]').length !== 1)
      throw new Error('应只剩本机');
    const r = document.querySelector('#devResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('已退出 1 台设备') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });

  // 数据导出 / 整站备份（账号面板，tar.gz 流式下载）
  t('数据导出：默认不含模型 Key，点击下载 /api/export', () => {
    if (!document.querySelector('[data-sec="acc-export"]')) throw new Error('缺数据导出分组');
    const llm = document.querySelector('#exportLlm');
    if (!llm || llm.checked) throw new Error('模型 Key 开关应默认关闭');
    document.querySelector('#exportBtn').click();
    const dl = lastCall('downloadUrl');
    if (!dl || dl[1] !== '/api/export') throw new Error('downloadUrl: ' + JSON.stringify(dl));
  });
  document.querySelector('#exportLlm').click();
  await sleep(40);
  t('数据导出：勾选模型 Key 后带上 llm=1', () => {
    if (!document.querySelector('#exportLlm').checked) throw new Error('开关未勾选');
    document.querySelector('#exportBtn').click();
    const dl = lastCall('downloadUrl');
    if (!dl || dl[1] !== '/api/export?llm=1') throw new Error('downloadUrl: ' + JSON.stringify(dl));
  });
  document.querySelector('#backupBtn').click();
  await sleep(40);
  t('整站备份：管理员可见，危险确认后下载 /api/backup', () => {
    const sec = document.querySelector('[data-sec="acc-backup"]');
    if (!sec) throw new Error('缺整站备份分组');
    if (!sec.textContent.includes('敏感文件')) throw new Error('缺敏感文件提示');
    const c = lastCall('confirm');
    if (!c || c[1].danger !== true) throw new Error('备份应走危险确认');
    const dl = lastCall('downloadUrl');
    if (!dl || dl[1] !== '/api/backup') throw new Error('downloadUrl: ' + JSON.stringify(dl));
  });

  // 数据导入 / 整站还原（tar.gz 原始请求体上传）
  const importInput = document.querySelector('#importFile');
  importInput.click = () => calls.push(['importFileClick']);
  clickEl('#importBtn');
  t('数据导入：按钮触发文件选择', () => {
    if (!document.querySelector('[data-sec="acc-import"]')) throw new Error('缺数据导入分组');
    if (!callsOf('importFileClick').length) throw new Error('未触发 #importFile');
  });
  Object.defineProperty(importInput, 'files', {
    value: [{ name: 'me.tar.gz' }],
    configurable: true,
  });
  importInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(80);
  t('数据导入：POST /api/import + 条数汇总 + 刷新频道', () => {
    const up = lastCall('uploadArchive');
    if (!up || up[1] !== '/api/import' || up[2] !== 'me.tar.gz')
      throw new Error('uploadArchive: ' + JSON.stringify(up));
    const c = lastCall('confirm');
    if (!c || !c[1].title.includes('导入到当前账号')) throw new Error('缺导入确认');
    const r = document.querySelector('#importResult');
    if (
      !r.classList.contains('ok') ||
      r.textContent.indexOf('新增 1 个频道（跳过 2 个）') < 0 ||
      r.textContent.indexOf('新增 3 篇文章（跳过 4 篇）') < 0 ||
      r.textContent.indexOf('已写入偏好设置') < 0 ||
      r.textContent.indexOf('已写入模型配置') < 0
    )
      throw new Error(r.className + '/' + r.textContent);
    if (!callsOf('loadFeeds').length) throw new Error('未刷新频道列表');
    if (importInput.value !== '') throw new Error('文件框应重置');
  });
  // 包内模型地址被判内网：只换服务端回显，界面要能自解释为什么没写入
  importLlmOutcome = 'url-blocked';
  Object.defineProperty(importInput, 'files', {
    value: [{ name: 'me2.tar.gz' }],
    configurable: true,
  });
  importInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(80);
  t('数据导入：模型地址指向内网时单独说明跳过原因', () => {
    const r = document.querySelector('#importResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('指向内网，已跳过') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });
  importLlmOutcome = 'applied';
  uploadFail = true;
  Object.defineProperty(importInput, 'files', {
    value: [{ name: 'bad.tar.gz' }],
    configurable: true,
  });
  importInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(80);
  t('数据导入失败：显示词典中文原因', () => {
    const r = document.querySelector('#importResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('不是有效的导出包') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });
  uploadFail = false;

  // 整站还原：两次危险确认、上传后跳登录页（会话被清空）
  const restoreInput = document.querySelector('#restoreFile');
  restoreInput.click = () => calls.push(['restoreFileClick']);
  clickEl('#restoreBtn');
  t('整站还原：按钮触发文件选择', () => {
    if (!document.querySelector('[data-sec="acc-restore"]')) throw new Error('缺整站还原分组');
    if (!callsOf('restoreFileClick').length) throw new Error('未触发 #restoreFile');
  });
  const confirmsBeforeRestore = callsOf('confirm').length;
  Object.defineProperty(restoreInput, 'files', {
    value: [{ name: 'site.tar.gz' }],
    configurable: true,
  });
  restoreInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(80);
  t('整站还原：两次危险确认后 POST /api/restore', () => {
    const cs = callsOf('confirm').slice(confirmsBeforeRestore);
    if (cs.length !== 2 || !cs[0][1].danger || !cs[1][1].danger)
      throw new Error('确认次数/危险标记不符: ' + cs.length);
    if (!cs[1][1].title.includes('清空并还原')) throw new Error('第二次确认文案不符');
    if (!String(cs[1][1].desc).includes('自动'))
      throw new Error('第二次确认应说明服务端会自动留底');
    const up = lastCall('uploadArchive');
    if (!up || up[1] !== '/api/restore' || up[2] !== 'site.tar.gz')
      throw new Error('uploadArchive: ' + JSON.stringify(up));
    if (!callsOf('toast').some((c) => String(c[1]).indexOf('整站还原完成') >= 0))
      throw new Error('缺完成 toast');
  });
  await sleep(900);
  t('整站还原成功：跳转登录页', () => {
    if (!callsOf('goLogin').length) throw new Error('未回登录页');
  });

  t('整站还原前自动留底：预检 → 备份 → 还原顺序固定，且与手工备份共锁', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
    const imp = read(path.join(root, '..', 'server', 'src', 'routes', 'import.ts'));
    const pre = imp.indexOf('precheckSiteArchive(dir)');
    const bak = imp.indexOf('createAutoSiteBackup(db)');
    const restore = imp.indexOf('restoreSiteArchive(db, dir)');
    if (!(pre > 0 && bak > pre && restore > bak))
      throw new Error('还原顺序错：必须先预检，再自动留底，最后才动库');
    const exp = read(path.join(root, '..', 'server', 'src', 'routes', 'export.ts'));
    if (!/tryAcquireBackupLock\(\)/.test(exp))
      throw new Error('手工整站备份未与还原前自动留底共锁');
    const backup = read(path.join(root, '..', 'server', 'src', 'lib', 'siteBackup.ts'));
    if (!/mode: 0o600/.test(backup) || !/KEEP = 3/.test(backup))
      throw new Error('自动留底文件权限或保留策略回潮');
  });

  // 规则面板（A 方案）：关注 / 屏蔽 + 入库前过滤都是「紧凑列表 + 详情层」
  clickTab('规则');
  await sleep(150);

  t('过滤规则列表：从 /api/prefs 回填摘要、徽标与开关', () => {
    const rows = document.querySelectorAll('[data-sec="watch-filters"] .sl-row[data-fid]');
    if (rows.length !== 2) throw new Error('行数 ' + rows.length);
    const r1 = rows[0];
    if (r1.querySelector('.sl-name').textContent !== '广告')
      throw new Error('r1 名称: ' + r1.querySelector('.sl-name').textContent);
    if (r1.querySelector('.sl-sub').textContent !== '丢弃 · 标题 · 关键词 · 全部频道')
      throw new Error('r1 摘要: ' + r1.querySelector('.sl-sub').textContent);
    if (!r1.querySelector('.switch input').checked) throw new Error('r1 应启用');
    if (r1.querySelector('.sl-badge').textContent !== '丢弃') throw new Error('r1 徽标');
    const r2 = rows[1];
    if (r2.querySelector('.sl-name').textContent !== 'sk-')
      throw new Error('r2 名称: ' + r2.querySelector('.sl-name').textContent);
    if (r2.querySelector('.sl-badge').textContent !== '只收') throw new Error('r2 徽标');
    const sub = document.querySelector('[data-sec="watch-filters"] .sec-sub').textContent;
    if (sub !== '2 条') throw new Error('sub: ' + sub);
  });

  t('关注规则列表：老规则显示全部频道，带 scope 的显示分组', () => {
    const rows = document.querySelectorAll('[data-sec="watch-rules"] .sl-row[data-rule-id]');
    if (rows.length !== 2) throw new Error('规则数 ' + rows.length);
    const r1 = rows[0];
    if (r1.querySelector('.sl-name').textContent !== 'AI 关注')
      throw new Error('r1 名称: ' + r1.querySelector('.sl-name').textContent);
    if (r1.querySelector('.sl-sub').textContent !== '关注 · 全部频道 · 1 个关键词')
      throw new Error('r1 摘要: ' + r1.querySelector('.sl-sub').textContent);
    if (r1.querySelector('.sl-badge').textContent !== '关注') throw new Error('r1 徽标');
    const r2 = rows[1];
    if (r2.querySelector('.sl-sub').textContent !== '屏蔽 · 1 个分组 · 1 个关键词')
      throw new Error('r2 摘要: ' + r2.querySelector('.sl-sub').textContent);
    if (!r2.querySelector('.sl-badge.block')) throw new Error('屏蔽徽标样式');
    if (!r2.querySelector('.sl-ava.danger')) throw new Error('屏蔽头像样式');
    if (!document.querySelector('#applyWatchBtn')) throw new Error('缺「应用到已有文章」入口');
  });

  document
    .querySelector('[data-sec="watch-rules"] .sl-row[data-rule-id="w1"] .switch input')
    .click();
  await sleep(80);
  t('行内开关即改即存：POST 整组规则 + 撤销 toast', () => {
    const body = lastPostBody('/api/prefs');
    if (!Array.isArray(body.watchRules)) throw new Error('未提交 watchRules');
    const w1 = body.watchRules.find((r) => r.id === 'w1');
    if (!w1 || w1.on !== false) throw new Error('w1 未停用: ' + JSON.stringify(w1));
    if (w1.scope.all !== true)
      throw new Error('老规则 scope 应提交为全部: ' + JSON.stringify(w1.scope));
    if (
      !document
        .querySelector('[data-sec="watch-rules"] .sl-row[data-rule-id="w1"]')
        .classList.contains('is-off')
    )
      throw new Error('行未进入 is-off');
    if (!undoToast('AI 关注 已停用')) throw new Error('缺撤销 toast');
  });
  await undoToast('AI 关注 已停用')[3].action();
  await sleep(80);
  t('撤销停用：重新提交并恢复开关', () => {
    const body = lastPostBody('/api/prefs');
    const w1 = body.watchRules.find((r) => r.id === 'w1');
    if (!w1 || w1.on !== true) throw new Error('撤销后 w1: ' + JSON.stringify(w1));
    if (
      document
        .querySelector('[data-sec="watch-rules"] .sl-row[data-rule-id="w1"]')
        .classList.contains('is-off')
    )
      throw new Error('撤销后仍是 is-off');
  });

  document.querySelector('#addWatchRuleBtn').click();
  await sleep(60);
  t('新增规则：打开空白详情层，未填关键词时保存禁用', () => {
    if (!document.querySelector('.ds-sheet')) throw new Error('详情层未打开');
    if (document.querySelector('.ds-title').textContent !== '新建规则') throw new Error('标题');
    if (document.querySelector('#ruleKeywords').value !== '') throw new Error('关键词应为空');
    if (!document.querySelector('#saveRuleBtn').disabled) throw new Error('空关键词时保存应禁用');
    if (!document.querySelector('.rule-scope-btn.is-empty')) throw new Error('范围应默认未选');
  });
  document.querySelector('.ds-sheet .rule-scope-btn').click();
  await sleep(50);
  let scopeGroup = '';
  t('详情层内的范围浮层：分组齐全，未选时提示不生效', () => {
    const pop = document.querySelector('.rule-scope-pop');
    if (!pop) throw new Error('浮层未打开');
    if (pop.querySelector('.rule-scope-all input').checked) throw new Error('全部频道不应勾选');
    if (!pop.querySelector('.rule-scope-warn')) throw new Error('缺未选提示');
    const names = Array.from(pop.querySelectorAll('.rule-scope-group-row .rule-scope-name')).map(
      (x) => x.textContent,
    );
    if (names.length < 2) throw new Error('分组过少: ' + names.join(','));
    scopeGroup = names[0] === '未分组' ? '' : names[0];
  });
  document
    .querySelectorAll('.rule-scope-pop .rule-scope-group-row input[type="checkbox"]')[0]
    .click();
  await sleep(50);
  t('勾选分组：摘要 1 个分组，组内频道整组已选', () => {
    const value = document.querySelector('.ds-sheet .rule-scope-btn-value').textContent;
    if (value !== '1 个分组') throw new Error('摘要: ' + value);
    if (document.querySelector('.rule-scope-pop .rule-scope-warn'))
      throw new Error('已选后不应警示');
    document.querySelectorAll('.rule-scope-pop .rule-scope-caret')[0].click();
  });
  await sleep(50);
  t('分组展开：组内频道勾选并禁用（整组已选）', () => {
    const first = document.querySelectorAll('.rule-scope-pop .rule-scope-group')[0];
    const feeds = first.querySelectorAll('.rule-scope-feed input');
    const count = Number(first.querySelector('.rule-scope-count').textContent);
    if (!feeds.length || feeds.length !== count)
      throw new Error('组内频道数 ' + feeds.length + '/' + count);
    for (const el of feeds) {
      if (!el.checked) throw new Error('组内频道应勾选');
      if (!el.disabled) throw new Error('组内频道应禁用');
    }
  });
  document.querySelectorAll('.rule-scope-pop .rule-scope-caret')[1].click();
  await sleep(50);
  document
    .querySelectorAll('.rule-scope-pop .rule-scope-group')[1]
    .querySelector('.rule-scope-feed input')
    .click();
  await sleep(50);
  t('分组 + 单频道：摘要 1 个分组 · 1 个频道', () => {
    const value = document.querySelector('.ds-sheet .rule-scope-btn-value').textContent;
    if (value !== '1 个分组 · 1 个频道') throw new Error('摘要: ' + value);
    document.querySelector('.rule-scope-pop .rule-scope-foot .btn-primary').click();
  });
  await sleep(50);
  setAreaEl(document.querySelector('#ruleKeywords'), '测试关键词');
  await sleep(40);
  document.querySelector('#saveRuleBtn').click();
  await sleep(80);
  t('保存新规则：scope 随规则提交，列表多一行', () => {
    const body = lastPostBody('/api/prefs');
    const mine = (body.watchRules || []).find((r) => String(r.keywords).indexOf('测试关键词') >= 0);
    if (!mine) throw new Error('未提交新规则: ' + JSON.stringify(body.watchRules));
    if (!mine.scope || mine.scope.all !== false)
      throw new Error('新规则 all: ' + JSON.stringify(mine.scope));
    if (mine.scope.groups.join(',') !== scopeGroup || mine.scope.feeds.length !== 1)
      throw new Error('新规则范围: ' + JSON.stringify(mine.scope));
    if (document.querySelector('.ds-sheet')) throw new Error('保存后详情层应关闭');
    const rows = document.querySelectorAll('[data-sec="watch-rules"] .sl-row[data-rule-id]');
    if (rows.length !== 3) throw new Error('列表行数 ' + rows.length);
    const last = rows[2];
    if (last.querySelector('.sl-name').textContent !== '测试关键词')
      throw new Error('默认名: ' + last.querySelector('.sl-name').textContent);
    if (last.querySelector('.sl-sub').textContent.indexOf('1 个频道') < 0)
      throw new Error('摘要未回填: ' + last.querySelector('.sl-sub').textContent);
    if (!undoToast('规则已添加，只对之后新抓取的文章生效')) throw new Error('缺撤销 toast');
  });
  await undoToast('规则已添加，只对之后新抓取的文章生效')[3].action();
  await sleep(80);
  t('撤销新增规则：列表回到 2 行', () => {
    if (document.querySelectorAll('[data-sec="watch-rules"] .sl-row[data-rule-id]').length !== 2)
      throw new Error('撤销后行数');
  });
  document.querySelector('[data-sec="watch-rules"] .sl-row[data-rule-id="w1"]').click();
  await sleep(60);
  t('点行打开详情层：带回名称 / 关键词 / 动作', () => {
    if (!document.querySelector('.ds-sheet')) throw new Error('未打开');
    if (document.querySelector('#ruleName').value !== 'AI 关注') throw new Error('名称未回填');
    if (document.querySelector('#ruleKeywords').value !== 'OpenAI')
      throw new Error('关键词未回填: ' + document.querySelector('#ruleKeywords').value);
    if (!document.querySelector('.ds-sheet .seg-btn.active')) throw new Error('动作未回填');
  });
  setAreaEl(document.querySelector('#ruleKeywords'), 'OpenAI\nClaude');
  await sleep(40);
  document.querySelector('.ds-close').click();
  await sleep(80);
  t('关层自动保存：详情层改动直接落库', () => {
    const body = lastPostBody('/api/prefs');
    const w1 = body.watchRules.find((r) => r.id === 'w1');
    if (!w1 || w1.keywords.length !== 2) throw new Error('未保存新关键词: ' + JSON.stringify(w1));
    if (document.querySelector('.ds-sheet')) throw new Error('层未关闭');
    const row = document.querySelector('[data-sec="watch-rules"] .sl-row[data-rule-id="w1"]');
    if (row.querySelector('.sl-sub').textContent.indexOf('2 个关键词') < 0)
      throw new Error('摘要未更新: ' + row.querySelector('.sl-sub').textContent);
    if (!undoToast('规则已保存，只对之后新抓取的文章生效')) throw new Error('缺撤销 toast');
  });

  document.querySelector('[data-sec="watch-filters"] .sl-row[data-fid="f1"]').click();
  await sleep(60);
  t('过滤详情层：带回动作 / 范围 / 方式 / 模式', () => {
    if (document.querySelector('#filterAct').value !== 'block') throw new Error('act');
    if (document.querySelector('#filterField').value !== 'title') throw new Error('field');
    if (document.querySelector('#filterKind').value !== 'kw') throw new Error('kind');
    if (document.querySelector('#filterPattern').value !== '广告') throw new Error('pattern');
  });
  const confirmsBeforeFilterDel = callsOf('confirm').length;
  document.querySelector('#delFilterBtn').click();
  await sleep(80);
  t('删除过滤规则：危险确认 + POST + 撤销 toast', () => {
    const cs = callsOf('confirm').slice(confirmsBeforeFilterDel);
    if (cs.length !== 1 || !cs[0][1].danger) throw new Error('确认次数/危险标记不符: ' + cs.length);
    const body = lastPostBody('/api/prefs');
    if (!Array.isArray(body.filters) || body.filters.length !== 1)
      throw new Error('提交条数 ' + (body.filters || []).length);
    if (document.querySelector('.ds-sheet')) throw new Error('删除后应关层');
    if (document.querySelectorAll('[data-sec="watch-filters"] .sl-row[data-fid]').length !== 1)
      throw new Error('行数未减少');
    if (!undoToast('过滤规则已删除')) throw new Error('缺撤销 toast');
  });
  await undoToast('过滤规则已删除')[3].action();
  await sleep(80);
  t('撤销删除：过滤规则恢复', () => {
    if (document.querySelectorAll('[data-sec="watch-filters"] .sl-row[data-fid]').length !== 2)
      throw new Error('撤销后行数');
  });
  document.querySelector('#addFilterBtn').click();
  await sleep(60);
  t('新增过滤：默认丢弃 / 标题 / 关键词，空模式保存禁用', () => {
    if (document.querySelector('.ds-title').textContent !== '新建过滤规则') throw new Error('标题');
    if (!document.querySelector('#saveFilterBtn').disabled) throw new Error('空模式应禁用保存');
    if (document.querySelector('#filterAct').value !== 'block') throw new Error('默认 act');
    if (document.querySelector('#filterField').value !== 'title') throw new Error('默认 field');
    if (document.querySelector('#filterKind').value !== 'kw') throw new Error('默认 kind');
    if (!document.querySelector('.rule-scope-btn.is-empty')) throw new Error('默认范围应未选');
  });
  await setSelEl(document.querySelector('#filterAct'), 'allow');
  await setSelEl(document.querySelector('#filterField'), 'content');
  await setSelEl(document.querySelector('#filterKind'), 're');
  setVal(document.querySelector('#filterPattern'), 'vd+');
  await sleep(50);
  t('改字段：动作 / 范围 / 方式 / 模式都走受控更新', () => {
    if (document.querySelector('#filterAct').value !== 'allow') throw new Error('act');
    if (document.querySelector('#filterField').value !== 'content') throw new Error('field');
    if (document.querySelector('#filterKind').value !== 're') throw new Error('kind');
    if (document.querySelector('#filterPattern').value !== 'vd+') throw new Error('pattern');
  });
  document.querySelector('#saveFilterBtn').click();
  await sleep(80);
  t('保存过滤规则：scope 默认未选随规则提交，列表多一行', () => {
    const body = lastPostBody('/api/prefs');
    const saved = (body.filters || []).find((f) => f.pattern === 'vd+');
    if (!saved) throw new Error('未提交新规则: ' + JSON.stringify(body.filters));
    if (saved.act !== 'allow' || saved.field !== 'content' || saved.kind !== 're')
      throw new Error('内容: ' + JSON.stringify(saved));
    if (
      !saved.scope ||
      saved.scope.all !== false ||
      saved.scope.groups.length ||
      saved.scope.feeds.length
    )
      throw new Error('scope: ' + JSON.stringify(saved.scope));
    const rows = document.querySelectorAll('[data-sec="watch-filters"] .sl-row[data-fid]');
    if (rows.length !== 3) throw new Error('行数 ' + rows.length);
    if (rows[2].querySelector('.sl-name').textContent !== 'vd+')
      throw new Error('名称: ' + rows[2].querySelector('.sl-name').textContent);
    if (!undoToast('过滤规则已添加，对之后新抓取的文章生效')) throw new Error('缺撤销 toast');
  });
  await undoToast('过滤规则已添加，对之后新抓取的文章生效')[3].action();
  await sleep(80);
  t('撤销新增过滤：回到 2 行', () => {
    if (document.querySelectorAll('[data-sec="watch-filters"] .sl-row[data-fid]').length !== 2)
      throw new Error('撤销后行数');
  });
  // 通知与保留直接展示，无需展开
  t('通知与保留无「修改」前置按钮', () => {
    if (document.querySelector('[data-sec="watch-notify"] .ro-toggle'))
      throw new Error('仍有「修改」按钮');
  });
  await sleep(40);
  t('通知与保留：webhook 回填空、保留天数 90', () => {
    if (document.querySelector('#watchWebhook').value !== '')
      throw new Error('webhook 回填: ' + document.querySelector('#watchWebhook').value);
    if (document.querySelector('#watchExpireDays').value !== '90')
      throw new Error('天数 ' + document.querySelector('#watchExpireDays').value);
    const sub = document.querySelector('[data-sec="watch-notify"] .sec-sub').textContent;
    if (sub.indexOf('未配置 Webhook') < 0 || sub.indexOf('90 天') < 0)
      throw new Error('摘要: ' + sub);
  });
  setVal(document.querySelector('#watchWebhook'), 'https://hooks.example.com/feed');
  await sleep(30);
  pressEnter('#watchWebhook');
  await sleep(80);
  t('webhook 失焦即存：只提交 webhookUrl + 撤销 toast', () => {
    const body = lastPostBody('/api/prefs');
    if (body.webhookUrl !== 'https://hooks.example.com/feed')
      throw new Error('提交: ' + JSON.stringify(body));
    if (body.watchRules || body.filters)
      throw new Error('不应顺带提交其它键: ' + JSON.stringify(body));
    if (!undoToast('Webhook 已保存，关注规则命中的新文章会推送到这个地址'))
      throw new Error('缺撤销 toast');
  });
  await undoToast('Webhook 已保存，关注规则命中的新文章会推送到这个地址')[3].action();
  await sleep(80);
  t('撤销 webhook：地址回空', () => {
    if (miniWebhook !== '') throw new Error('mock 地址 ' + miniWebhook);
    if (document.querySelector('#watchWebhook').value !== '')
      throw new Error('仍是 ' + document.querySelector('#watchWebhook').value);
  });

  setVal(document.querySelector('#watchExpireDays'), '30');
  await sleep(30);
  pressEnter('#watchExpireDays');
  await sleep(80);
  t('保留天数失焦即存：POST 30 并回填', () => {
    const body = lastPostBody('/api/prefs');
    if (body.watchExpireDays !== 30) throw new Error('提交天数: ' + body.watchExpireDays);
    if (document.querySelector('#watchExpireDays').value !== '30')
      throw new Error('回填: ' + document.querySelector('#watchExpireDays').value);
    if (!undoToast('关注保留 30 天')) throw new Error('缺撤销 toast');
  });
  await undoToast('关注保留 30 天')[3].action();
  await sleep(80);
  t('撤销保留天数：回到 90 天', () => {
    if (miniWatchExpireDays !== 90) throw new Error('mock 天数 ' + miniWatchExpireDays);
    if (document.querySelector('#watchExpireDays').value !== '90')
      throw new Error('回填 ' + document.querySelector('#watchExpireDays').value);
  });

  const confirmsBeforeApply = callsOf('confirm').length;
  document.querySelector('#applyWatchBtn').click();
  await sleep(80);
  t('应用到已有文章：确认后 POST /api/watch/apply 并回显计数', () => {
    const cs = callsOf('confirm').slice(confirmsBeforeApply);
    if (cs.length !== 1) throw new Error('确认次数 ' + cs.length);
    if (!postsTo('/api/watch/apply').length) throw new Error('未 POST apply');
    const r = document.querySelector('#watchResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('关注命中 5 篇') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });

  setNarrow(true);
  await sleep(60);
  document.querySelector('[data-sec="watch-rules"] .sl-row[data-rule-id="w1"]').click();
  await sleep(60);
  t('窄屏：详情层仍以 dialog 弹出，可正常关闭', () => {
    const sheet = document.querySelector('.ds-sheet');
    if (!sheet) throw new Error('未打开');
    if (sheet.getAttribute('role') !== 'dialog') throw new Error('缺 dialog 语义');
    if (sheet.querySelector('.ds-head[data-sheet-grip]'))
      throw new Error('下滑关闭已下线，不该再有抓取区');
    if (!sheet.querySelector('#ruleKeywords')) throw new Error('层内缺编辑控件');
    document.querySelector('.ds-close').click();
  });
  await sleep(60);
  setNarrow(false);
  await sleep(60);
  // 回到账号面板继续后面的账号保存用例
  clickTab('账号');
  await sleep(60);

  // 保存账号（改用户名 + 密码）：先点「修改密码」展开表单
  document.querySelector('#accEditPassBtn').click();
  await sleep(40);
  setInput('#accUsername', 'tester2');
  setInput('#accCurrent', 'oldpass');
  setInput('#accNew', 'newpass1');
  await sleep(30);
  document.querySelector('#saveAccBtn').click();
  await sleep(80);
  t('保存账号：POST /api/account + ok + 清空密码 + 同步 state', () => {
    if (!postsTo('/api/account').length) throw new Error('未 POST');
    const body = lastPostBody('/api/account');
    if (
      body.currentPassword !== 'oldpass' ||
      body.newPassword !== 'newpass1' ||
      body.username !== 'tester2'
    )
      throw new Error(JSON.stringify(body));
    const r = document.querySelector('#accResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('账号已更新') < 0)
      throw new Error(r.className + '/' + r.textContent);
    if (document.querySelector('#accCurrent') || document.querySelector('#accNew'))
      throw new Error('保存后应收起表单');
    if (w.feedlore.state.username !== 'tester2')
      throw new Error('state.username 未同步: ' + w.feedlore.state.username);
    if (!callsOf('toast').length) throw new Error('toast 未调用');
  });

  // 保存账号失败（保存成功后回到干净态，按钮禁用；先填当前密码制造改动）
  accountPostOk = false;
  t('账号未改动时保存按钮禁用', () => {
    if (document.querySelector('#saveAccBtn').disabled !== true) throw new Error('应禁用');
  });
  document.querySelector('#accEditPassBtn').click();
  await sleep(40);
  setInput('#accCurrent', 'wrongpass');
  await sleep(30);
  document.querySelector('#saveAccBtn').click();
  await sleep(80);
  t('保存账号失败：err 提示', () => {
    const r = document.querySelector('#accResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('当前密码不正确') < 0)
      throw new Error(r.className + '/' + r.textContent);
  });
  accountPostOk = true;

  // 添加用户：工具栏按钮打开详情层，提交后关层
  document.querySelector('#addUserBtn').click();
  await sleep(60);
  document.querySelector('#newUserRole').click();
  await sleep(40);
  t('添加用户：详情层打开 + 角色下拉含只读', () => {
    if (!document.querySelector('.ds-sheet[role="dialog"]')) throw new Error('详情层未打开');
    const hasReadonly = [...document.querySelectorAll('#newUserRoleDD .dd-item')].some(
      (it) => it.getAttribute('data-value') === 'readonly',
    );
    if (!hasReadonly) throw new Error('角色下拉缺少只读');
  });
  document.querySelector('#newUserRole').click(); // 收起
  await sleep(30);
  setInput('#newUserName', 'bob');
  setInput('#newUserPass', 'bobpass');
  await sleep(30);
  document.querySelector('#createUserBtn').click();
  await sleep(80);
  t('添加用户：POST /api/users + ok + 关层 + 重拉列表', () => {
    if (!postsTo('/api/users').length) throw new Error('未 POST');
    const body = lastPostBody('/api/users');
    if (body.username !== 'bob' || body.password !== 'bobpass' || body.role !== 'user')
      throw new Error(JSON.stringify(body));
    const r = document.querySelector('#userResult');
    if (!r.classList.contains('ok') || r.textContent.indexOf('已创建用户 bob') < 0)
      throw new Error(r.className + '/' + r.textContent);
    if (document.querySelector('.ds-sheet')) throw new Error('创建成功后详情层应关闭');
    if (document.querySelectorAll('#userList .sl-row[data-uid]').length !== 3)
      throw new Error('未重拉列表');
  });

  // 添加用户校验：空用户名不发请求
  document.querySelector('#addUserBtn').click();
  await sleep(60);
  const postsBefore = postsTo('/api/users').length;
  document.querySelector('#createUserBtn').click();
  await sleep(40);
  t('添加用户校验：空用户名不发请求 + 层内 err + 字段级定位', () => {
    if (postsTo('/api/users').length !== postsBefore) throw new Error('不应 POST');
    const r = document.querySelector('#userSheetResult');
    if (!r.classList.contains('err') || r.textContent.indexOf('请填写用户名') < 0)
      throw new Error(r.className + '/' + r.textContent);
    const field = document.querySelector('#newUserNameErr');
    if (!field || field.textContent.indexOf('请填写用户名') < 0)
      throw new Error('用户名旁应有字段级错误');
    const input = document.querySelector('#newUserName');
    if (
      input.getAttribute('aria-invalid') !== 'true' ||
      (input.getAttribute('aria-describedby') || '').indexOf('newUserNameErr') < 0
    )
      throw new Error('用户名输入框应指向字段级错误');
  });
  // 填好用户名但密码太短：错误要落到密码字段，输入后即时清除。
  setInput('#newUserName', 'bob');
  clickEl('#createUserBtn');
  await sleep(40);
  t('添加用户校验：短密码落到密码字段，改输入即清除', () => {
    if (postsTo('/api/users').length !== postsBefore) throw new Error('不应 POST');
    const field = document.querySelector('#newUserPassErr');
    if (!field || field.textContent.indexOf('密码至少 4 位') < 0)
      throw new Error('密码旁应有字段级错误');
    setInput('#newUserPass', 'bobpass');
    if (document.querySelector('#newUserNameErr')) throw new Error('用户名错误应在输入后清除');
  });
  document.querySelector('.ds-close').click();
  await sleep(40);

  // 改角色（alice → 只读 → admin）：详情层下拉即改即存
  document.querySelector('#userList .sl-row[data-uid="2"]').click();
  await sleep(60);
  await setSelEl(document.querySelector('#dsUserRole'), 'readonly');
  await sleep(80);
  t('改角色：PATCH /api/users/2 {role:readonly} + 徽章更新', () => {
    const p = patchesTo('/api/users/2');
    if (!p.length) throw new Error('未 PATCH');
    if (JSON.parse(p[p.length - 1][3]).role !== 'readonly') throw new Error('body 不符');
    if (
      document
        .querySelector('#userList .sl-row[data-uid="2"] .sl-badge')
        .textContent.indexOf('只读') < 0
    )
      throw new Error('徽章未更新为只读');
    if (!document.querySelector('.ds-sheet')) throw new Error('改角色后详情层应保持打开');
    if (document.querySelector('#dsUserRole').value !== 'readonly')
      throw new Error('下拉未回显新角色');
  });
  await setSelEl(document.querySelector('#dsUserRole'), 'admin');
  await sleep(80);
  t('改角色：PATCH /api/users/2 {role:admin}', () => {
    if (JSON.parse(patchesTo('/api/users/2').pop()[3]).role !== 'admin')
      throw new Error('body 不符');
    const badge = document.querySelector('#userList .sl-row[data-uid="2"] .sl-badge').textContent;
    if (badge !== '管理员') throw new Error('徽章仍为' + badge);
  });
  document.querySelector('.ds-close').click();
  await sleep(40);

  // 改密码（bob）：详情层输入框代替浏览器 prompt
  document.querySelector('#userList .sl-row[data-uid="102"]').click();
  await sleep(60);
  setInput('#dsUserPass', 'bobpass2');
  await sleep(30);
  document.querySelector('#setUserPassBtn').click();
  await sleep(80);
  t('改密码：详情层输入 + PATCH password', () => {
    const p = patchesTo('/api/users/102');
    if (!p.length) throw new Error('未 PATCH');
    if (JSON.parse(p[p.length - 1][3]).password !== 'bobpass2')
      throw new Error('body: ' + p[p.length - 1][3]);
    if (document.querySelector('#dsUserPass').value !== '') throw new Error('密码框未清空');
  });
  document.querySelector('.ds-close').click();
  await sleep(40);

  // 删除用户（alice）：详情层危险动作
  document.querySelector('#userList .sl-row[data-uid="2"]').click();
  await sleep(60);
  document.querySelector('#delUserBtn').click();
  await sleep(80);
  t('删除用户：确认 + DELETE + 关层 + 列表刷新', () => {
    if (!deletesTo('/api/users/2').length) throw new Error('未 DELETE');
    if (document.querySelector('#userList .sl-row[data-uid="2"]')) throw new Error('用户仍在');
    if (document.querySelector('.ds-sheet')) throw new Error('删除后详情层应关闭');
  });

  // 一键安装
  document.querySelector('.install-trigger').click();
  await sleep(40);
  t('一键安装：promptInstall=false → 提示手动安装', () => {
    if (!callsOf('promptInstall').length) throw new Error('未调用 promptInstall');
    const t0 = callsOf('toast');
    if (!t0.length || t0[t0.length - 1][1].indexOf('安装应用') < 0)
      throw new Error('toast: ' + JSON.stringify(t0[t0.length - 1] || null));
  });
  const toastN = callsOf('toast').length;
  promptInstallResult = true;
  document.querySelector('.install-trigger').click();
  await sleep(40);
  t('一键安装：promptInstall=true → 不再提示', () => {
    if (callsOf('toast').length !== toastN) throw new Error('不应新增 toast');
  });
  promptInstallResult = false;

  // ============ MCP 面板（A 方案：令牌紧凑列表 + 详情层） ============
  clickTab('MCP 接口');
  await sleep(100);
  t('MCP 面板：令牌紧凑行 + 前缀 / 最近使用 + 计数', () => {
    if (!document.querySelector('.tab-pane[data-pane="mcp"]')) throw new Error('无 MCP 面板');
    const rows = document.querySelectorAll('#mcpTokenList .sl-row[data-token-id]');
    if (rows.length !== 1) throw new Error('行数 ' + rows.length);
    if (rows[0].querySelector('.sl-name').textContent !== '我的 Claude') throw new Error('名称');
    const sub = rows[0].querySelector('.sl-sub').textContent;
    if (sub.indexOf('flm_abc…') < 0 || sub.indexOf('从未使用') < 0)
      throw new Error('副标题: ' + sub);
    if (!document.querySelector('#newMcpTokenBtn')) throw new Error('缺创建入口');
    if (document.querySelector('[data-sec="mcp-tokens"] .sec-sub').textContent !== '1 枚')
      throw new Error('计数');
  });
  document.querySelector('#mcpTokenList .sl-row[data-token-id]').click();
  await sleep(60);
  t('令牌详情层：点行打开 + 含权限说明与吊销按钮', () => {
    if (!document.querySelector('.ds-sheet[role="dialog"]')) throw new Error('详情层未打开');
    if (!document.querySelector('#revokeTokenBtn')) throw new Error('缺吊销按钮');
    if (document.querySelector('.ds-body').textContent.indexOf('只读权限') < 0)
      throw new Error('缺权限说明');
  });
  tokenDeleteFail = true;
  document.querySelector('#revokeTokenBtn').click();
  await sleep(80);
  t('吊销令牌失败：错误就地显示在详情层，层不关闭', () => {
    const r = document.querySelector('#tokenSheetResult');
    if (!r || !r.classList.contains('err') || r.textContent.indexOf('吊销失败') < 0)
      throw new Error('层内错误: ' + (r && r.className) + '/' + (r && r.textContent));
    if (!document.querySelector('.ds-sheet')) throw new Error('失败后详情层不应关闭');
  });
  document.querySelector('#revokeTokenBtn').click();
  await sleep(80);
  t('吊销令牌：DELETE + 关层 + 列表刷新到空态', () => {
    if (!deletesTo('/api/mcp-tokens/t1').length) throw new Error('未 DELETE');
    if (document.querySelector('.ds-sheet')) throw new Error('详情层应关闭');
    if (document.querySelectorAll('#mcpTokenList .sl-row[data-token-id]').length !== 0)
      throw new Error('列表未刷新');
    if (!document.querySelector('[data-sec="mcp-tokens"] .sl-empty')) throw new Error('缺空态提示');
  });
  document.querySelector('#newMcpTokenBtn').click();
  await sleep(60);
  t('新建令牌：详情层 + 名称输入', () => {
    if (!document.querySelector('#newTokenName')) throw new Error('缺名称输入');
    if (!document.querySelector('#createTokenBtn')) throw new Error('缺创建按钮');
  });
  setInput('#newTokenName', '我的 Cherry');
  document.querySelector('#createTokenBtn').click();
  await sleep(80);
  t('新建令牌：POST + 同层展示明文 + 列表刷新', () => {
    const body = lastPostBody('/api/mcp-tokens');
    if (!body || body.name !== '我的 Cherry' || body.scope !== 'read')
      throw new Error('body: ' + JSON.stringify(body));
    const secret = document.querySelector('#freshTokenSecret');
    if (!secret || secret.textContent !== 'flm_new_S3CR3T') throw new Error('明文未展示');
    if (!document.querySelector('#copyTokenBtn')) throw new Error('缺复制按钮');
    if (document.querySelector('#newTokenName')) throw new Error('创建后不应再显示名称输入');
    if (document.querySelectorAll('#mcpTokenList .sl-row[data-token-id]').length !== 1)
      throw new Error('列表未刷新');
  });
  document.querySelector('.ds-close').click();
  await sleep(40);
  t('关闭创建层：明文随层消失', () => {
    if (document.querySelector('.ds-sheet')) throw new Error('创建层未关闭');
    if (document.querySelector('#freshTokenSecret')) throw new Error('明文不应再可见');
  });

  // ============ 状态面板（P2d React 化） ============
  clickTab('状态');
  await sleep(120);
  t('状态面板渲染：健康条 + 四个分组 + 卡片', () => {
    if (!document.querySelector('.tab-pane[data-pane="status"]')) throw new Error('无状态面板');
    if (!countApi('/api/status')) throw new Error('未 GET /api/status');
    if (!document.querySelector('.stat-health')) throw new Error('无健康条');
    const secs = [...document.querySelectorAll('[data-pane="status"] details.sec')].map((d) =>
      d.getAttribute('data-sec'),
    );
    ['st-runtime', 'st-collect', 'st-problems', 'st-digest'].forEach((k) => {
      if (secs.indexOf(k) < 0) throw new Error('缺分组 ' + k);
    });
    if (document.querySelectorAll('[data-pane="status"] .stat-card').length !== 9)
      throw new Error(
        '卡片数 ' + document.querySelectorAll('[data-pane="status"] .stat-card').length,
      );
  });
  t('运行时长渲染（>1h 显示「小时」）', () => {
    const up = document.querySelector('#statUptime');
    if (!up || up.textContent.indexOf('小时') < 0)
      throw new Error('uptime: ' + (up && up.textContent));
  });
  t('健康文案与 warn 态', () => {
    const msg = document.querySelector('.stat-health-msg');
    if (msg.textContent !== '1 个频道抓取失败') throw new Error(msg.textContent);
    if (!msg.classList.contains('warn')) throw new Error('应 warn');
  });
  t('异常频道重试按钮', () => {
    if (!document.querySelector('[data-retry="2"]')) throw new Error('无重试按钮');
  });
  t('数据库体积卡片（v2.5.0）', () => {
    const cards = [...document.querySelectorAll('[data-pane="status"] .stat-card')];
    const card = cards.find(
      (c) =>
        c.querySelector('.stat-label') &&
        c.querySelector('.stat-label').textContent === '数据库体积',
    );
    if (!card) throw new Error('无数据库体积卡片');
    const v = card.querySelector('.stat-value').textContent;
    if (v !== '50.0 MB') throw new Error('体积: ' + v);
  });
  t('自动停用徽标 + 重试并恢复文案（v2.5.0）', () => {
    const badge = document.querySelector('.stat-problem-off');
    if (!badge || badge.textContent.indexOf('已自动停用') < 0) throw new Error('无自动停用徽标');
    const btn = document.querySelector('[data-retry="2"]');
    if (btn.textContent.indexOf('重试并恢复') < 0) throw new Error('按钮: ' + btn.textContent);
  });
  t('自动停用计数与阈值行（v2.5.0）', () => {
    const warn = document.querySelector('.stat-warn');
    if (!warn || warn.textContent.indexOf('自动停用 1') < 0) throw new Error('无自动停用计数');
    const rows = [...document.querySelectorAll('[data-sec="st-collect"] .stat-row')];
    const row = rows.find(
      (r) => r.querySelector('.stat-k') && r.querySelector('.stat-k').textContent === '自动停用',
    );
    if (!row) throw new Error('无自动停用阈值行');
    if (row.textContent.indexOf('连续失败 ≥ 5 次') < 0) throw new Error('阈值: ' + row.textContent);
  });
  t('分组默认展开态（异常开、运行收）', () => {
    if (!document.querySelector('[data-sec="st-problems"]').open)
      throw new Error('异常分组应默认展开');
    if (document.querySelector('[data-sec="st-runtime"]').open)
      throw new Error('运行分组应默认收起');
  });
  t('bindSections 已绑定状态分组', () => {
    if (document.querySelector('[data-sec="st-collect"]').dataset.secBound !== '1')
      throw new Error('未绑定');
  });

  // 异常频道重试
  document.querySelector('[data-retry="2"]').click();
  await sleep(120);
  t('重试：POST :id/refresh + toast + loadFeeds + 重拉状态', () => {
    if (!postsTo('/api/feeds/2/refresh').length) throw new Error('未 POST');
    if (!callsOf('loadFeeds').length) throw new Error('未 loadFeeds');
    const t0 = callsOf('toast');
    if (!t0.length || t0[t0.length - 1][1].indexOf('抓取成功') < 0)
      throw new Error('toast: ' + JSON.stringify(t0[t0.length - 1] || null));
  });

  // 复制诊断
  clipboardWrites.length = 0;
  document.querySelector('#statusCopyBtn').click();
  await sleep(80);
  t('复制诊断：写入剪贴板 + toast', () => {
    if (!clipboardWrites.length) throw new Error('未写剪贴板');
    const text = clipboardWrites[clipboardWrites.length - 1];
    if (
      text.indexOf('笺川（FeedLore）诊断信息') < 0 ||
      text.indexOf('[RSS]') < 0 ||
      text.indexOf('[数据库]') < 0
    )
      throw new Error('内容不符: ' + text.slice(0, 60));
    if (
      text.indexOf('数据库体积: 50.0 MB') < 0 ||
      text.indexOf('自动停用阈值: 连续失败 5 次') < 0 ||
      text.indexOf('上次结果: 新增 5 | 失败 1 | 自动停用 1') < 0
    )
      throw new Error('v2.5.0 诊断字段缺失: ' + text.slice(0, 400));
    const t0 = callsOf('toast');
    if (!t0.length || t0[t0.length - 1][1].indexOf('诊断信息已复制') < 0)
      throw new Error('toast 不符');
  });

  // 刷新按钮
  const stGetsBefore = countApi('/api/status');
  document.querySelector('#statusRefreshBtn').click();
  await sleep(80);
  t('刷新按钮：重新 GET /api/status', () => {
    if (countApi('/api/status') !== stGetsBefore + 1)
      throw new Error('GET ' + countApi('/api/status'));
  });

  // 状态读取失败
  clickTab('数据源');
  await sleep(40);
  statusFailNext = true;
  clickTab('状态');
  await sleep(120);
  t('状态读取失败：err 文案 + hint', () => {
    const err = document.querySelector('.stat-error');
    if (!err || err.textContent.indexOf('读取失败') < 0) throw new Error(err && err.textContent);
    if (document.querySelector('#statusHint').textContent.indexOf('读取失败') < 0)
      throw new Error('hint: ' + document.querySelector('#statusHint').textContent);
  });

  // ============ 关闭 / 角色过滤 ============
  clickTab('数据源');
  await sleep(40);
  t('关闭前 source 为 React 面板', () => {
    if (!document.querySelector('.tab-pane[data-pane="source"]')) throw new Error('React 面板不在');
  });
  document.querySelector('#settingsClose').click();
  await sleep(60);
  t('关闭按钮关闭', () => {
    if (mask().hidden !== true) throw new Error('未关闭');
    if (w.__settingsOpen !== false) throw new Error('__settingsOpen 未同步');
  });
  t('解锁滚动', () => {
    if (!callsOf('unlockPageScroll').length) throw new Error('unlockPageScroll 未调用');
  });

  const cfgGetsBeforeUser = countApi('/api/config');
  adminFlag = false;
  w.__settingsHost.open('status');
  await waitFor(
    () =>
      tabBtn('数据源')?.classList.contains('active') &&
      !!document.querySelector('.tab-pane[data-pane="source"]'),
    2000,
  );
  t('普通用户 open(status) 回落 source', () => {
    if (!tabBtn('数据源').classList.contains('active')) throw new Error('未回落 source');
  });
  t('普通用户无状态 tab', () => {
    if (tabBtn('状态')) throw new Error('状态 tab 仍渲染');
    if (document.querySelectorAll('.tabs .tab').length !== 8)
      throw new Error('tab 数 ' + document.querySelectorAll('.tabs .tab').length);
  });
  t('普通用户：无采集参数区 + 保存按钮隐藏', () => {
    if (document.querySelector('[data-sec="src-params"]')) throw new Error('采集参数区不应渲染');
    if (document.querySelector('#saveSourceBtn').hidden !== true) throw new Error('保存按钮应隐藏');
  });
  t('普通用户：频道列表仍可见但不拉 /api/config', () => {
    if (!document.querySelectorAll('.feed-row').length) throw new Error('无频道行');
    if (countApi('/api/config') !== cfgGetsBeforeUser) throw new Error('不应 GET /api/config');
  });

  // 普通用户：账号面板无用户管理区、也不拉 /api/users
  const usersGetsBeforeUser = countApi('/api/users');
  clickTab('账号');
  await sleep(60);
  t('普通用户：账号面板无用户管理且不拉 /api/users', () => {
    if (!document.querySelector('.tab-pane[data-pane="account"]')) throw new Error('无账号面板');
    if (document.querySelector('#accUsersSec')) throw new Error('不应渲染用户管理区');
    if (document.querySelector('[data-sec="acc-backup"]'))
      throw new Error('普通用户不应看到整站备份');
    if (document.querySelector('[data-sec="acc-restore"]'))
      throw new Error('普通用户不应看到整站还原');
    if (!document.querySelector('[data-sec="acc-import"]'))
      throw new Error('普通用户应能导入自己的数据');
    if (countApi('/api/users') !== usersGetsBeforeUser) throw new Error('不应 GET /api/users');
  });

  // 只读账户：只保留阅读类权限；配置分区、账号凭据、过滤规则全部不可用
  w.feedlore.state.role = 'readonly';
  w.__settingsHost.setRoleFlag('readonly');
  w.__settingsHost.open('source');
  await sleep(80);
  t('只读账户：open(source) 回落外观，只剩 3 个阅读相关 tab', () => {
    if (document.querySelectorAll('.tabs .tab').length !== 3)
      throw new Error('tab 数 ' + document.querySelectorAll('.tabs .tab').length);
    if (!tabBtn('外观') || !tabBtn('账号') || !tabBtn('关于')) throw new Error('缺少阅读相关 tab');
    if (tabBtn('数据源') || tabBtn('规则') || tabBtn('模型') || tabBtn('日报') || tabBtn('状态'))
      throw new Error('配置 tab 仍渲染');
    if (!tabBtn('外观').classList.contains('active')) throw new Error('未回落外观');
    if (document.querySelector('.tab-pane[data-pane="source"]'))
      throw new Error('数据源面板仍渲染');
  });
  clickTab('账号');
  await sleep(60);
  t('只读账户：用户名只读、无密码输入与保存按钮、无过滤规则', () => {
    const ro = document.querySelector('[data-sec="acc-login"] .ro-field-value');
    if (!ro || !ro.textContent) throw new Error('只读账户应展示用户名文本');
    if (
      document.querySelector('#accUsername') ||
      document.querySelector('#accCurrent') ||
      document.querySelector('#accNew')
    ) {
      throw new Error('只读账户不应渲染任何账号输入框');
    }
    if (document.querySelector('#accEditPassBtn')) throw new Error('只读账户不应有修改密码入口');
    if (document.querySelector('#saveAccBtn')) throw new Error('不应渲染保存按钮');
    if (document.querySelector('[data-sec="watch-filters"]'))
      throw new Error('过滤规则配置不应渲染');
    if (!document.querySelector('[data-sec="acc-login"] .hint')) throw new Error('缺少只读说明');
    if (document.querySelector('#exportLlm')) throw new Error('只读账户不应看到模型 Key 开关');
    if (!document.querySelector('#exportBtn')) throw new Error('只读账户仍应能导出自己的数据');
    if (document.querySelector('[data-sec="acc-import"]'))
      throw new Error('只读账户不应看到数据导入');
    if (document.querySelector('[data-sec="acc-restore"]'))
      throw new Error('只读账户不应看到整站还原');
    if (!document.querySelector('#logoutBtn')) throw new Error('仍应能退出登录');
  });
  w.feedlore.state.role = 'admin';
  w.__settingsHost.setRoleFlag('admin');
  clickTab('外观');
  await sleep(40);

  w.__settingsHost.setAdminFlag(true);
  await sleep(80);
  t('setAdminFlag(true) 恢复 9 tab', () => {
    if (document.querySelectorAll('.tabs .tab').length !== 9)
      throw new Error('tab 数 ' + document.querySelectorAll('.tabs .tab').length);
  });
  // 切回数据源会挂载新的 SourcePane，/api/config 由挂载副作用异步发起，轮询等它落地
  clickTab('数据源');
  await waitFor(
    () =>
      countApi('/api/config') > cfgGetsBeforeUser &&
      !!document.querySelector('[data-sec="src-params"]'),
  );
  t('恢复管理员：采集参数区出现并拉配置', () => {
    if (!document.querySelector('[data-sec="src-params"]')) throw new Error('采集参数区未出现');
    if (document.querySelector('#saveSourceBtn').hidden !== false)
      throw new Error('保存按钮应可见');
    if (countApi('/api/config') <= cfgGetsBeforeUser) throw new Error('应补拉 /api/config');
  });

  // 脏状态：徽标 + 切分区拦截（确认 / 取消两条路）
  clickTab('账号');
  await sleep(60);
  document.querySelector('#accEditPassBtn').click();
  await sleep(40);
  setInput('#accCurrent', 'dirty-show');
  await sleep(40);
  t('有未保存改动：标题旁与 tab 上都有标记', () => {
    if (!document.querySelector('.settings-dirty')) throw new Error('缺「未保存」徽标');
    if (!tabBtn('账号').querySelector('.tab-dirty')) throw new Error('缺 tab 脏点');
    if (document.querySelector('#saveAccBtn').disabled !== false)
      throw new Error('有改动时保存应可用');
  });
  const confirmStub = w.feedlore.confirm;
  w.feedlore.confirm = () => Promise.resolve(false);
  clickTab('关于');
  await sleep(60);
  t('放弃确认选「继续编辑」：留在原分区', () => {
    if (!tabBtn('账号').classList.contains('active')) throw new Error('不应切走');
    if (!document.querySelector('.settings-dirty')) throw new Error('脏标记应保留');
  });
  w.feedlore.confirm = confirmStub;
  clickTab('关于');
  await sleep(60);
  t('放弃确认选「放弃更改」：切走且脏标记清除', () => {
    if (!tabBtn('关于').classList.contains('active')) throw new Error('未切换');
    if (document.querySelector('.settings-dirty')) throw new Error('脏标记应清除');
    const last = callsOf('confirm').slice(-1)[0];
    if (!last || !last[1] || last[1].title !== '放弃未保存的更改？')
      throw new Error('确认文案: ' + JSON.stringify(last && last[1]));
  });

  // 窄屏（≤820）：分区列表 → 分区内容 两级下钻
  // 桌面态下已经停在某分区，变窄后保留该分区（有返回键）——先退回列表再验下钻
  setNarrow(true);
  await sleep(60);
  if (document.querySelector('.settings-back')) {
    document.querySelector('.settings-back').click();
    await sleep(60);
  }
  t('窄屏：退化为分区列表并显示描述', () => {
    const modal = document.querySelector('.settings-modal');
    if (!modal.classList.contains('mobile-home')) throw new Error('class: ' + modal.className);
    const descs = [...document.querySelectorAll('.tabs .tab .tab-desc')].map((x) => x.textContent);
    if (descs.length !== 9) throw new Error('描述数 ' + descs.length);
    if (descs[0].indexOf('订阅') < 0) throw new Error('首项描述: ' + descs[0]);
  });
  clickTab('数据源');
  await sleep(60);
  t('窄屏下钻：标题换成分区名，出现返回键', () => {
    const modal = document.querySelector('.settings-modal');
    if (!modal.classList.contains('mobile-pane')) throw new Error('class: ' + modal.className);
    if (document.querySelector('#settingsTitle').textContent !== '数据源')
      throw new Error('标题: ' + document.querySelector('#settingsTitle').textContent);
    if (document.querySelector('.modal-sub').textContent.indexOf('订阅') < 0)
      throw new Error('副标题: ' + document.querySelector('.modal-sub').textContent);
    if (!document.querySelector('.settings-back')) throw new Error('缺返回键');
  });
  document.querySelector('.settings-back').click();
  await sleep(60);
  t('返回键：回到分区列表且标题复位', () => {
    const modal = document.querySelector('.settings-modal');
    if (!modal.classList.contains('mobile-home')) throw new Error('class: ' + modal.className);
    if (document.querySelector('#settingsTitle').textContent !== '设置')
      throw new Error('标题未复位');
  });
  setNarrow(false);
  await sleep(60);

  document.querySelector('.modal-mask').click();
  await sleep(60);
  t('点遮罩关闭', () => {
    if (mask().hidden !== true) throw new Error('未关闭');
  });

  // ============ AI 视图（P3a React 化） ============
  adminFlag = true;
  w.feedlore.state.tab = 'ai';
  const aiEl = w.document.createElement('div');
  w.document.body.appendChild(aiEl);
  const aiRoot1 = __mountAi(aiEl);
  await sleep(80);
  w.dispatchEvent(new w.CustomEvent('__viewChanged', { detail: 'ai' }));
  await sleep(150);
  const Q = (sel) => aiEl.querySelector(sel);
  const QA = (sel) => [...aiEl.querySelectorAll(sel)];

  t('探索视图：标题改为探索、默认问答页、日报 tab 与日报子页保留', () => {
    if (!Q('.ai-head')) throw new Error('无 ai-head');
    if (!/探索/.test(Q('.ai-head h2').textContent)) throw new Error('标题未改成探索');
    if (QA('#aiNav .ainav-btn').length !== 0) throw new Error('二级导航应已删除');
    if (!Q('[data-ai-pane="explore"]')) throw new Error('无问答子页（默认）');
    if (Q('[data-ai-pane="explore"]').hidden) throw new Error('问答应为默认显示');
    if (!Q('[data-ai-pane="digest"]')) throw new Error('日报子页应保留');
    if (!Q('[data-ai-pane="digest"]').hidden) throw new Error('日报默认应隐藏（放 tab 后）');
    if (!Q('#exploreTabAsk') || !Q('#exploreTabDigest')) throw new Error('缺问答/日报 tab');
    if (Q('#exploreTabAsk').getAttribute('aria-selected') !== 'true')
      throw new Error('问答 tab 未选中');
    if (!Q('#exploreInput') || !Q('#exploreCompose')) throw new Error('缺提问输入框');
    if (QA('.ex-suggest-btn').length < 2) throw new Error('缺预设问题');
  });
  t('探索重构：限宽容器 ex-wrap 包住二级 tab 与问答面板，空态有说明行', () => {
    const wrap = Q('.ex-wrap');
    if (!wrap) throw new Error('缺限宽容器 .ex-wrap');
    if (!wrap.contains(Q('.ai-tabs'))) throw new Error('二级 tab 不在限宽容器内');
    if (!wrap.contains(Q('[data-ai-pane="explore"]'))) throw new Error('问答面板不在限宽容器内');
    if (!Q('#exploreSub')) throw new Error('空态缺说明行');
    const css = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const wrapRule = css.slice(css.indexOf('.ex-wrap {'), css.indexOf('.ex-wrap {') + 400);
    if (!/max-width:\s*var\(--reader-width\)/.test(wrapRule))
      throw new Error('限宽未用 --reader-width 刻度');
    if (!/margin:\s*0 auto/.test(wrapRule)) throw new Error('限宽列未居中');
  });
  t('探索着陆页：大标题 + 领域标签 + 大输入框 + 4 条纵向预设问题', () => {
    if (!Q('.ex-landing.is-landing, .ex-landing')) throw new Error('无空态着陆页 .ex-landing');
    if (
      !Q('.ex-landing-title') ||
      Q('.ex-landing-title').textContent.indexOf('想从订阅里找点什么') < 0
    ) {
      throw new Error('无居中大标题');
    }
    if (QA('.ex-domain').length < 5)
      throw new Error('领域快捷标签不足 5 个：' + QA('.ex-domain').length);
    if (!Q('.ex-landing-compose') || !Q('#exploreInput') || !Q('#exploreCompose'))
      throw new Error('大输入框缺 ID/结构');
    if (!Q('.ex-landing-send')) throw new Error('缺圆形发送按钮');
    if (Q('.ex-landing-plus') || Q('.ex-compose-plus'))
      throw new Error('输入区不再放同义「+」，新对话只保留顶栏入口');
    if (Q('#exploreNewBtn')) throw new Error('空态着陆页不应显示顶栏「新对话」');
    if (QA('.ex-landing-suggest .ex-suggest-btn').length !== 4)
      throw new Error('预设问题不是 4 条');
    // 对话态的 IM 面板此时不该出现在 DOM
    if (Q('.ex-shell')) throw new Error('空态不应渲染对话面板 ex-shell');
  });
  t('AI 视图渲染：单页（无二级导航）', () => {
    if (!Q('.ai-head')) throw new Error('无 ai-head');
    if (QA('#aiNav .ainav-btn').length !== 0) throw new Error('二级导航应已删除');
    if (!Q('[data-ai-pane="digest"]')) throw new Error('无日报子页');
    if (Q('[data-ai-pane="settings"]')) throw new Error('日报设置子页应已搬走');
    if (!countApi('/api/digests')) throw new Error('未 GET /api/digests');
    if (!callsOf('apiFetch').some((c) => c[1].indexOf('/api/digest?') === 0))
      throw new Error('未 GET /api/digest');
  });
  t('日报副标题含范围/频道数（范围读本账号 prefs.digest）', () => {
    const sub = Q('#digestSub').textContent;
    if (sub.indexOf('把「采集」开启的频道过去') < 0) throw new Error('subtitle: ' + sub);
    if (sub.indexOf('个频道，采集开启') < 0) throw new Error('subtitle 频道数: ' + sub);
    if (!callsOf('apiFetch').some((c) => c[1] === '/api/prefs' && !c[2]))
      throw new Error('未 GET /api/prefs 取范围');
  });
  Q('#digestDate').click();
  await sleep(40);
  const dateOpts = QA('#digestDateDD .dd-item').map((o) => o.getAttribute('data-value'));
  Q('#digestDate').click(); // 收起
  await sleep(30);
  t('日期选择：今天置顶 + 历史日期', () => {
    if (dateOpts[0] !== todayStr()) throw new Error('首项应为今天: ' + dateOpts[0]);
    if (dateOpts.indexOf('2026-10-15') < 0) throw new Error('缺历史日期');
  });
  t('默认空态（今天无摘要）', () => {
    const e = Q('#digestBody .dg-empty');
    if (!e || e.textContent.indexOf(todayStr()) < 0)
      throw new Error('空态: ' + (e && e.textContent));
  });

  // 切换日期 → 有数据
  await setSelEl(Q('#digestDate'), '2026-10-15');
  await sleep(120);
  t('切日期 → 渲染概览/元信息/亮点/条目', () => {
    const b = Q('#digestBody');
    if (
      !b.querySelector('.dg-overview') ||
      b.querySelector('.dg-overview').textContent.indexOf('今日概览') < 0
    )
      throw new Error('无概览');
    if (!b.querySelector('.dg-hl')) throw new Error('无亮点');
    if (!b.querySelector('.dg-section-title')) throw new Error('无分组标题');
    if (b.querySelectorAll('.dg-item').length !== 1)
      throw new Error('条目数 ' + b.querySelectorAll('.dg-item').length);
    const meta = b.querySelector('.dg-meta').textContent;
    if (meta.indexOf('Qwen/Qwen3-8B') < 0 || meta.indexOf('精选 12 条') < 0)
      throw new Error('meta: ' + meta);
  });

  t('条目缩略图走 /api/img 代理并带 w=320（有图才渲染 img，无图画兜底图标）', () => {
    const b = Q('#digestBody');
    const img = b.querySelector('.dg-item .dg-item-thumb');
    if (!img) throw new Error('有 image 却没渲染缩略图');
    if (img.getAttribute('src').indexOf('/api/img?u=') !== 0)
      throw new Error('缩略图未走代理: ' + img.getAttribute('src'));
    if (img.getAttribute('src').indexOf('&w=320') < 0)
      throw new Error('缩略图未按 320 档取图: ' + img.getAttribute('src'));
    if (img.getAttribute('alt') !== '') throw new Error('缩略图应是装饰图（alt 为空）');
  });

  clipboardWrites.length = 0;
  Q('#digestBody .icon-btn').click();
  await sleep(60);
  t('条目复制按钮：写剪贴板 + toast', () => {
    if (!clipboardWrites.length) throw new Error('未写剪贴板');
    if (clipboardWrites[clipboardWrites.length - 1] !== 'https://example.com/x')
      throw new Error('复制内容: ' + clipboardWrites[clipboardWrites.length - 1]);
    const tn = callsOf('toast');
    if (!tn.length || tn[tn.length - 1][1].indexOf('已复制') < 0)
      throw new Error('toast: ' + JSON.stringify(tn[tn.length - 1] || null));
  });

  // 生成摘要
  Q('#genDigestBtn').click();
  await sleep(150);
  t('生成摘要：提交异步任务 + 轮询 + toast + 渲染结果', () => {
    const posts = postsTo('/api/ai/jobs');
    if (!posts.length) throw new Error('未 POST /api/ai/jobs');
    if (JSON.parse(posts[posts.length - 1][3]).kind !== 'digest')
      throw new Error('任务类型不是 digest');
    if (!callsOf('apiFetch').some((c) => String(c[1]).indexOf('/api/ai/jobs/') === 0))
      throw new Error('未轮询任务状态');
    if (!Q('#digestBody .dg-overview')) throw new Error('未渲染生成结果');
    const tn = callsOf('toast');
    if (!tn.length || tn[tn.length - 1][1].indexOf('摘要生成完成') < 0)
      throw new Error('toast: ' + JSON.stringify(tn[tn.length - 1] || null));
  });
  Q('#digestDate').click();
  await sleep(40);
  const dateOptsAfter = QA('#digestDateDD .dd-item').map((o) => o.getAttribute('data-value'));
  Q('#digestDate').click();
  await sleep(30);
  t('生成后日期选项今天置顶', () => {
    if (dateOptsAfter[0] !== todayStr()) throw new Error('今天未置顶: ' + dateOptsAfter[0]);
  });

  // 探索问答：点预设问题 → 提交 explore 任务 → 轮询 → 答案 + 引用卡 + 跳文章
  Q('#exploreTabAsk').click();
  await sleep(30);
  Q('.ex-suggest-btn').click();
  await sleep(200);
  t('探索重构：进入对话后说明行收起、面板带 is-chatting 态', () => {
    if (Q('#exploreSub')) throw new Error('对话中说明行未收起（层级未压缩）');
    const pane = Q('[data-ai-pane="explore"]');
    if (!pane.classList.contains('is-chatting')) throw new Error('面板未进入 is-chatting 态');
  });
  t('探索问答：提交 explore 任务并渲染 IM 气泡/答案/引用卡', () => {
    const posts = postsTo('/api/ai/jobs');
    const last = JSON.parse(posts[posts.length - 1][3]);
    if (last.kind !== 'explore' || !last.question)
      throw new Error('未提交 explore + question：' + JSON.stringify(last));
    if (!callsOf('apiFetch').some((c) => String(c[1]).indexOf('/api/ai/jobs/') === 0))
      throw new Error('未轮询任务');
    if (!Q('.ex-row-me .ex-bubble-me')) throw new Error('缺用户气泡（IM 形态）');
    if (!Q('.ex-avatar') || !Q('.ex-row-ai .ex-bubble-ai'))
      throw new Error('缺 AI 头像/气泡（IM 形态）');
    if (!Q('.ex-time')) throw new Error('缺消息时间戳');
    if (!Q('.ex-answer') || Q('.ex-answer').textContent.indexOf('最近值得看') < 0)
      throw new Error('未渲染答案');
    if (!Q('.ex-ref') || Q('.ex-ref-name').textContent.indexOf('好剧') < 0)
      throw new Error('未渲染引用卡');
    if (!Q('.ex-ref-go')) throw new Error('引用卡缺「读文章」');
  });
  // 多轮追问：输入第二问，断言提交时带上第一轮历史（全部轮次）
  {
    const inp = Q('#exploreInput');
    // React 受控输入：用原生 setter 写入，绕过 React 的 value tracker 才会触发 onChange
    const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, '那第二部呢？');
    inp.dispatchEvent(new w.Event('input', { bubbles: true }));
  }
  await sleep(30);
  Q('#exploreCompose').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(200);
  t('探索多轮：追问时提交全部历史（question/answer/refs）', () => {
    const posts = postsTo('/api/ai/jobs');
    const last = JSON.parse(posts[posts.length - 1][3]);
    if (last.question !== '那第二部呢？') throw new Error('第二问未提交：' + JSON.stringify(last));
    if (!Array.isArray(last.history) || last.history.length !== 1)
      throw new Error('未带第一轮历史：' + JSON.stringify(last.history));
    const h = last.history[0];
    if (!h.question || h.question.indexOf('好剧') < 0) throw new Error('历史缺问题');
    if (!h.answer || h.answer.indexOf('最近值得看') < 0) throw new Error('历史缺答案');
    if (!Array.isArray(h.refs) || !h.refs[0] || !h.refs[0].name)
      throw new Error('历史缺引用条目名（服务端据此替换编号）');
  });

  // 切到日报 tab：问答隐藏、日报显示（DOM 都在，靠 hidden 切换）
  Q('#exploreTabDigest').click();
  await sleep(30);
  t('探索页 tab 切换：问答/日报互斥显示', () => {
    const askPane = Q('[data-ai-pane="explore"]');
    if (askPane && !askPane.hidden) throw new Error('切日报后问答未隐藏');
    const dgPane = Q('[data-ai-pane="digest"]');
    if (!dgPane || dgPane.hidden) throw new Error('日报未显示');
    if (Q('#exploreTabDigest').getAttribute('aria-selected') !== 'true')
      throw new Error('日报 tab 未选中');
  });
  // tablist 键盘语义：→/← 在可见 tab 间移动并立即切换（焦点跟随）
  {
    const key = (el, k) =>
      el.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    Q('#exploreTabAsk').focus();
    key(Q('#exploreTabAsk'), 'ArrowRight');
    await sleep(30);
    t('探索 tab：→ 切到日报并带走焦点（roving tabindex）', () => {
      if (Q('#exploreTabDigest').getAttribute('aria-selected') !== 'true')
        throw new Error('→ 未激活日报');
      if (w.document.activeElement !== Q('#exploreTabDigest')) throw new Error('焦点未跟到日报');
      if (Q('#exploreTabAsk').getAttribute('tabindex') !== '-1')
        throw new Error('问答 tab 未退出 Tab 序列');
      if (Q('#exploreTabDigest').getAttribute('tabindex') !== '0')
        throw new Error('日报 tab 未进入 Tab 序列');
    });
    key(Q('#exploreTabDigest'), 'Home');
    await sleep(30);
    t('探索 tab：Home 回到首个可见 tab', () => {
      if (Q('#exploreTabAsk').getAttribute('aria-selected') !== 'true')
        throw new Error('Home 未回到问答');
      if (w.document.activeElement !== Q('#exploreTabAsk')) throw new Error('焦点未回到问答');
    });
    t('探索 tab：tab/panel 语义闭合（aria-controls / role=tabpanel）', () => {
      if (Q('#exploreTabAsk').getAttribute('aria-controls') !== 'exploreAskPanel')
        throw new Error('问答 tab 缺 aria-controls');
      if (Q('#exploreTabDigest').getAttribute('aria-controls') !== 'exploreDigestPanel')
        throw new Error('日报 tab 缺 aria-controls');
      const askPane = Q('#exploreAskPanel');
      if (!askPane || askPane.getAttribute('role') !== 'tabpanel')
        throw new Error('问答面板缺 role=tabpanel');
      if (askPane.getAttribute('aria-labelledby') !== 'exploreTabAsk')
        throw new Error('问答面板未关联 tab');
      const dgPane = Q('#exploreDigestPanel');
      if (!dgPane || dgPane.getAttribute('role') !== 'tabpanel')
        throw new Error('日报面板缺 role=tabpanel');
    });
  }
  // 切回问答：tab 只 hidden 不卸载，会话应原样保留
  Q('#exploreTabAsk').click();
  await sleep(30);
  t('探索页 tab 切换：问答会话在切去日报后原样保留', () => {
    const askPane = Q('[data-ai-pane="explore"]');
    if (!askPane || askPane.hidden) throw new Error('切回问答后面板未显示');
    if (!Q('.ex-row-me') || !Q('.ex-answer')) throw new Error('切回后会话历史丢了');
    if (Q('.ex-suggest-btn')) throw new Error('不该回到空态着陆页');
  });
  const detailBefore = callsOf('apiFetch').filter((c) => c[1] === '/api/entries/e1').length;
  const jumpBefore = callsOf('jumpToFeed').length;
  const refGo = QA('.ex-ref-go');
  if (!refGo.length) throw new Error('切换后未保留引用卡');
  refGo[refGo.length - 1].click();
  const bodyReady = await waitReady('.modal-mask [role="dialog"] .art-inner', 3000);
  t('探索问答：引用卡「读文章」按 id 取详情并开正文弹层（不依赖文章页列表）', () => {
    const got = callsOf('apiFetch').filter((c) => c[1] === '/api/entries/e1').length;
    if (got <= detailBefore) throw new Error('未按 id 拉详情');
    if (callsOf('jumpToFeed').length > jumpBefore)
      throw new Error('不该再跳文章页（列表按时间分页，深度目标定位不到）');
    if (!document.querySelector('.modal-mask [role="dialog"]')) throw new Error('未打开正文弹层');
    if (!bodyReady)
      throw new Error(
        '弹层没有正文：' +
          (document.querySelector('.modal-mask [role="dialog"]')?.innerHTML || '').slice(0, 160),
      );
  });
  // 关掉弹层，后面的 tab 切换 / 容器结构断言在干净 DOM 上跑
  document.querySelector('.ex-pane [aria-label="关闭详情"]')?.click();
  // 只认探索面板里这一个弹层：别处可能还挂着隐藏的遮罩（设置弹层常驻挂载）
  if (!(await waitGone('.ex-pane .cd-modal')))
    throw new Error('正文弹层关闭后未卸载（会干扰后续用例）');
  t('探索移动端协调：引用卡日期走 fmtDate 不再露 ISO 原值', () => {
    const src = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'ai', 'ExplorePane.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/ex-ref-meta[\s\S]{0,300}fmtDate\(hit\.date\)/.test(src))
      throw new Error('引用卡日期未用 fmtDate');
    if (/\{hit\.date\}\s*<\/div>/.test(src)) throw new Error('引用卡仍直接渲染 ISO 日期');
  });
  t('探索对话容器：消息区/输入栏/免责同处 ex-shell 面板', () => {
    const src = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'ai', 'ExplorePane.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');
    const shellStart = src.indexOf('<div className="ex-shell">');
    // 空态分支已提前 return，第一个 </section> 在 shell 之前——要从 shell 之后找闭合
    const shell = src.slice(shellStart, src.indexOf('</section>', shellStart));
    if (shell.indexOf('className="ex-thread"') < 0) throw new Error('shell 内缺消息区');
    if (shell.indexOf('id="exploreCompose"') < 0) throw new Error('输入栏不在 shell 内');
    if (shell.indexOf('className="foot"') < 0) throw new Error('免责声明不在 shell 内');
    const css = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const shellRule = css.slice(
      css.indexOf('.ex-shell {'),
      css.indexOf('.ex-thread {', css.indexOf('.ex-shell {')),
    );
    if (!/background:/.test(shellRule) || !/border:/.test(shellRule))
      throw new Error('面板外观未挂到 .ex-shell');
  });
  t('计时提示：每秒跳动的秒数不进 live region（读屏不每秒播报）', () => {
    const root = path.join(__dirname, '..', '..');
    const src = fs
      .readFileSync(path.join(root, 'src', 'ai', 'ExplorePane.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (/ex-typing[^>]*role="status"/.test(src))
      throw new Error('ex-typing 仍是 role=status，秒数每秒会被播报');
    if (!/aria-hidden="true">[\s\S]{0,160}已等待/.test(src))
      throw new Error('探索秒数未 aria-hidden');
    if (!/<span className="sr-only" role="status">[\s\S]{0,160}检索你的订阅/.test(src))
      throw new Error('探索缺静态读屏状态');
    const bar = fs
      .readFileSync(path.join(root, 'src', 'ui', 'EntryAiBar.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (/entry-ai-wait" role="status"/.test(bar)) throw new Error('单篇 AI 等待条仍是 live 秒数');
    if (!/aria-hidden="true">[\s\S]{0,160}执行/.test(bar))
      throw new Error('单篇 AI 秒数未 aria-hidden');
    if (!/className="entry-ai-wait">[\s\S]{0,300}className="sr-only" role="status"/.test(bar))
      throw new Error('单篇 AI 缺静态读屏状态');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (!/\.sr-only\s*\{[\s\S]{0,300}clip:\s*rect\(0 0 0 0\)/.test(css))
      throw new Error('缺 .sr-only 工具类');
  });
  const hasNewBtn = !!Q('#exploreNewBtn');
  if (hasNewBtn) Q('#exploreNewBtn').click(); // 点新对话：历史清空回空态
  await sleep(60);
  const afterReset = { suggest: !!Q('.ex-suggest-btn'), answer: !!Q('.ex-answer') };
  t('探索移动端协调：有对话时顶栏有「新对话」按钮，点击重置会话', () => {
    if (!hasNewBtn) throw new Error('缺新对话按钮');
    if (Q('#exploreNewBtn')) throw new Error('回到空态后顶栏「新对话」应收起');
    if (!afterReset.suggest || afterReset.answer)
      throw new Error('新对话未清空历史回空态：' + JSON.stringify(afterReset));
  });
  // 点领域快捷词重新提问：既验证「点标签即提问」入口，也保持后续测试的对话态
  const postsBeforeDomain = postsTo('/api/ai/jobs').length;
  if (!Q('.ex-domain')) throw new Error('新对话后无领域标签');
  Q('.ex-domain').click();
  await sleep(180);
  t('探索着陆页：点领域快捷词以完整问句提交 explore 任务', () => {
    const posts = postsTo('/api/ai/jobs');
    if (posts.length <= postsBeforeDomain) throw new Error('领域标签未触发提问');
    const last = JSON.parse(posts[posts.length - 1][3]);
    if (last.kind !== 'explore' || !last.question || last.question.indexOf('好剧') < 0) {
      throw new Error('领域标签未转成完整问句：' + JSON.stringify(last));
    }
  });

  // 对话态只保留顶栏「新对话」一个入口：点它开新一轮对话，回到空态后按钮收起
  if (Q('.ex-compose-plus') || Q('.ex-landing-plus'))
    throw new Error('输入区不应再有同义「+」按钮');
  const newBtnChat = Q('#exploreNewBtn');
  if (!newBtnChat) throw new Error('对话态缺顶栏「新对话」按钮');
  if (newBtnChat.textContent.indexOf('新对话') < 0)
    throw new Error('顶栏按钮未显示「新对话」文案: ' + newBtnChat.textContent);
  newBtnChat.click();
  await sleep(60);
  t('探索顶栏「新对话」：清空会话回空态，且空态隐藏按钮', () => {
    if (Q('.ex-row-me') || Q('.ex-answer')) throw new Error('新对话只清了草稿，会话没重置');
    if (!Q('.ex-suggest-btn')) throw new Error('未回到着陆页');
    if (Q('#exploreNewBtn')) throw new Error('空态着陆页顶栏不应显示「新对话」');
  });

  // 生成失败
  genFailNext = true;
  Q('#genDigestBtn').click();
  await sleep(150);
  t('生成失败：genError 文案 + 模型提示', () => {
    const err = Q('#digestBody .dg-error');
    if (!err || err.textContent.indexOf('生成失败') < 0) throw new Error(err && err.textContent);
    if (err.textContent.indexOf('检查模型地址') < 0) throw new Error('缺模型提示');
  });

  // 普通用户与管理员看到的是同一页（日报配置已在「设置 → 日报」，不再分角色）
  aiRoot1.unmount();
  await sleep(30);
  aiEl.innerHTML = '';
  adminFlag = false;
  // 之前 SourcePane 拉过 /api/config，这里只比本次挂载新增的请求
  const cfgCallsBefore = callsOf('apiFetch').filter((c) => c[1] === '/api/config' && !c[2]).length;
  __mountAi(aiEl);
  await sleep(80);
  w.dispatchEvent(new w.CustomEvent('__viewChanged', { detail: 'ai' }));
  await sleep(140);
  t('普通用户：同样只有日报一页，无 /api/config 请求', () => {
    if (Q('[data-ai="settings"]')) throw new Error('不应有日报设置入口');
    if (!Q('[data-ai-pane="digest"]')) throw new Error('无日报子页');
    if (!Q('#genDigestBtn')) throw new Error('无生成按钮');
    const now = callsOf('apiFetch').filter((c) => c[1] === '/api/config' && !c[2]).length;
    if (now !== cfgCallsBefore) throw new Error('AI 页不该再读站点级配置');
  });

  adminFlag = true;

  // ============ 卡片视图（P3b React 化） ============
  w.feedlore.state.tab = 'cards';
  w.feedlore.state.feedList = [
    {
      id: '1',
      title: '例子星球',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 12,
      unreadCount: 5,
      groupName: '科技',
    },
    {
      id: '2',
      title: 'demo',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 4,
      unreadCount: 2,
      groupName: '',
    },
  ];
  w.feedlore.state.feedMeta = { total: 2, enabled: 2, cardEnabled: 2 };
  w.feedlore.state.groupOrder = ['科技'];
  const cardsEl = w.document.createElement('div');
  w.document.body.appendChild(cardsEl);
  __mountCards(cardsEl);
  await cardsLoad(true);
  await sleep(60);
  const C = (sel) => cardsEl.querySelector(sel);
  /* 卡片 ⋯ 菜单以 Portal 挂在 body，不能从 cardsEl 内查 */
  const CM = (sel) => w.document.querySelector(sel);
  const CA = (sel) => [...cardsEl.querySelectorAll(sel)];
  const cardIds = () => CA('#grid .card').map((el) => el.getAttribute('data-id'));

  t('卡片视图渲染：工具栏 + 卡片', () => {
    if (!C('#searchInput')) throw new Error('无搜索框');
    if (!C('#feedSelect')) throw new Error('无频道下拉');
    if (C('#feedSelect .dd-label').textContent.indexOf('全部频道') < 0)
      throw new Error('频道触发器文案: ' + C('#feedSelect .dd-label').textContent);
    if (cardIds().join(',') !== 'e1,e2') throw new Error('卡片 ' + cardIds().join(','));
    // v1.6.0：页面顶部标签栏整体移除；视图切换（网格/列表）在右侧 ⋮ 菜单
    if (C('#tagBar')) throw new Error('标签栏应已移除');
    if (!C('.overflow-btn')) throw new Error('缺 ⋮ 菜单入口');
  });

  // v1.7.0（P0 #1）：常驻视图导航。卡片范围分段（全部/收藏）已按用户决定移除——卡片页不需要收藏。
  t('常驻视图导航：卡片工具条内 .viewnav 三视图入口，当前卡片页高亮', () => {
    const nav = C('.view-toolbar .viewnav');
    if (!nav) throw new Error('卡片工具条缺常驻 .viewnav');
    if (CA('.viewnav .viewnav-btn').length !== 3) throw new Error('视图入口应为 3 个');
    const on = CA('.viewnav .viewnav-btn').find((b) => b.classList.contains('active'));
    if (!on || on.getAttribute('data-view') !== 'cards') throw new Error('当前视图未高亮 cards');
    if (
      CA('.overflow-menu .overflow-item').some(
        (b) => ['文章', '卡片', '日报'].indexOf(b.textContent.trim()) >= 0,
      )
    )
      throw new Error('⋮ 菜单不应再含视图项');
    if (document.querySelector('.cards-scope'))
      throw new Error('.cards-scope 应已移除（卡片页不需要收藏）');
  });

  // 频道下拉（v1.1.9 自定义弹层替代原生 select 的系统弹窗）
  C('#feedSelect').click();
  await sleep(20);
  t('频道下拉：自定义弹层 3 项 + 分组标题 + 选中勾', () => {
    if (CA('#feedDD .dd-item').length !== 3)
      throw new Error('频道选项 ' + CA('#feedDD .dd-item').length);
    if (CA('#feedDD .dd-group').length !== 1)
      throw new Error('分组标题 ' + CA('#feedDD .dd-group').length);
    if (!C('#feedDD .dd-item.active')) throw new Error('当前项未高亮');
  });
  CA('#feedDD .dd-item')
    .find((el) => el.textContent.indexOf('例子星球') >= 0)
    .click();
  await sleep(40);
  t('频道下拉：选中频道 → 带 feeds 重拉 + 触发器文案更新 + 弹层收起', () => {
    if (
      !callsOf('apiFetch').some(
        (c) => c[1].indexOf('/api/entries?') === 0 && c[1].indexOf('feeds=') >= 0,
      )
    )
      throw new Error('未带 feeds 重拉');
    if (C('#feedSelect .dd-label').textContent.indexOf('例子星球') < 0)
      throw new Error('触发器文案未更新: ' + C('#feedSelect .dd-label').textContent);
    if (C('#feedDD .dd-panel')) throw new Error('弹层未收起');
  });
  // 还原为「全部频道」，避免影响后续用例
  C('#feedSelect').click();
  await sleep(20);
  CA('#feedDD .dd-item')[0].click();
  await sleep(40);

  // 频道筛选里的分组折叠（与文章页侧栏共用同一份偏好 layout.rdCollapsedGroups）
  C('#feedSelect').click();
  await sleep(20);
  t('频道下拉：分组标题是整行折叠开关（箭头 + aria-expanded）', () => {
    const g = C('#feedDD .dd-group');
    if (g.tagName !== 'BUTTON') throw new Error('组头应为按钮，实际 ' + g.tagName);
    if (!g.classList.contains('dd-group-fold')) throw new Error('缺 dd-group-fold');
    if (g.getAttribute('aria-expanded') !== 'true')
      throw new Error('展开态 aria-expanded=' + g.getAttribute('aria-expanded'));
    if (!g.querySelector('.dd-group-caret')) throw new Error('无折叠箭头');
    if (g.querySelector('.dd-group-n')) throw new Error('展开态不该报频道数');
    if (g.textContent.indexOf('科技') < 0) throw new Error('组名: ' + g.textContent);
  });
  C('#feedDD .dd-group').click();
  await sleep(40);
  t('点组头收起：该组频道不再入列，组头改报频道数并写进偏好', () => {
    if (CA('#feedDD .dd-item').length !== 2)
      throw new Error('收起后选项 ' + CA('#feedDD .dd-item').length);
    const g = C('#feedDD .dd-group');
    if (!g.classList.contains('is-collapsed')) throw new Error('组头未标记收起');
    if (g.getAttribute('aria-expanded') !== 'false')
      throw new Error('aria-expanded=' + g.getAttribute('aria-expanded'));
    if (g.querySelector('.dd-group-n').textContent !== '1')
      throw new Error('频道数 ' + g.querySelector('.dd-group-n').textContent);
    if (CA('#feedDD .dd-item').some((el) => el.textContent.indexOf('例子星球') >= 0))
      throw new Error('收起的组里频道还在');
    if (!w.feedlore.readerCollapsedGroups().has('科技'))
      throw new Error('偏好未写入 rdCollapsedGroups');
  });
  const dk = (k) =>
    C('#feedDD').dispatchEvent(
      new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
    );
  dk('ArrowUp');
  await sleep(20);
  t('键盘 ↑↓ 只在可见频道里走，组头不进遍历', () => {
    const hi = CA('#feedDD .dd-item.hi');
    if (hi.length !== 1) throw new Error('高亮项 ' + hi.length);
    if (hi[0].textContent.indexOf('全部频道') < 0)
      throw new Error('高亮落在: ' + hi[0].textContent);
    if (C('#feedDD .dd-group.hi')) throw new Error('组头不该进键盘遍历');
  });
  dk('Enter');
  await sleep(40);
  t('Enter 选中高亮频道：弹层收起且筛选没跳走', () => {
    if (C('#feedDD .dd-panel')) throw new Error('Enter 后弹层未收起');
    if (C('#feedSelect .dd-label').textContent.indexOf('全部频道') < 0)
      throw new Error('触发器文案: ' + C('#feedSelect .dd-label').textContent);
  });
  C('#feedSelect').click();
  await sleep(20);
  C('#feedDD .dd-group').click();
  await sleep(40);
  t('再点组头展开：频道回到 3 项、收起标记与偏好一起清掉', () => {
    if (CA('#feedDD .dd-item').length !== 3)
      throw new Error('展开后选项 ' + CA('#feedDD .dd-item').length);
    if (C('#feedDD .dd-group').classList.contains('is-collapsed'))
      throw new Error('组头仍标记收起');
    if (w.feedlore.readerCollapsedGroups().size !== 0)
      throw new Error('偏好未清空: ' + Array.from(w.feedlore.readerCollapsedGroups()).join(','));
  });
  // 收起的组里藏着当前筛选中的频道 → 那一条得留着，否则触发按钮还写着名字、选项却找不到
  CA('#feedDD .dd-item')
    .find((el) => el.textContent.indexOf('例子星球') >= 0)
    .click();
  await sleep(40);
  C('#feedSelect').click();
  await sleep(20);
  C('#feedDD .dd-group').click();
  await sleep(40);
  t('收起的组里正看着其中一条：那一条不随组收起，且仍高亮', () => {
    const items = CA('#feedDD .dd-item');
    if (!C('#feedDD .dd-group').classList.contains('is-collapsed'))
      throw new Error('组头未标记收起');
    if (items.length !== 3) throw new Error('应保留当前项，实际 ' + items.length);
    const act = C('#feedDD .dd-item.active');
    if (!act || act.textContent.indexOf('例子星球') < 0)
      throw new Error('高亮项: ' + (act ? act.textContent : '无'));
  });
  // 还原：展开分组 + 回到全部频道，避免影响后续用例
  C('#feedDD .dd-group').click();
  await sleep(20);
  CA('#feedDD .dd-item')[0].click();
  await sleep(40);
  t('还原：折叠偏好与频道筛选均归零', () => {
    if (w.feedlore.readerCollapsedGroups().size !== 0) throw new Error('折叠偏好未清空');
    if (w.feedlore.state.feedFilter != null)
      throw new Error('筛选未还原: ' + w.feedlore.state.feedFilter);
    if (C('#feedDD .dd-panel')) throw new Error('弹层未收起');
  });
  // 同一份偏好被两处 UI 共读：侧栏（这里直接走核心的收起动作）改了，下拉不能只在打开时读一次
  C('#feedSelect').click();
  await sleep(20);
  w.feedlore.readerToggleGroupCollapse('科技');
  await sleep(40);
  t('别处改了折叠态：卡片页下拉跟着收起（靠 __cardsTick 重绘，不是打开时读一次）', () => {
    if (CA('#feedDD .dd-item').length !== 2)
      throw new Error('选项 ' + CA('#feedDD .dd-item').length);
    if (!C('#feedDD .dd-group').classList.contains('is-collapsed')) throw new Error('组头未跟随');
  });
  C('#feedDD .dd-group').click();
  await sleep(20);
  CA('#feedDD .dd-item')[0].click();
  await sleep(40);

  // ---- 卡片页「只看这组」：与文章页同一套交互（频道栏漏斗 + 桌面下拉组头漏斗） ----
  const cardFunnel = (g) => C(`#cardsChannels .rd-ch-filter[data-group-filter="${g}"]`);
  const lastEntriesUrl = () =>
    callsOf('apiFetch')
      .filter((c) => c[1].indexOf('/api/entries?') === 0)
      .pop()[1];
  t('卡片页频道栏：分组行带「只看这组」漏斗（与文章页一致）', () => {
    if (!cardFunnel('科技')) throw new Error('缺漏斗');
    if (!cardFunnel('')) throw new Error('未分组也应有漏斗');
    if (CA('#cardsChannels .rd-ch-filter').length !== 2)
      throw new Error('漏斗数 ' + CA('#cardsChannels .rd-ch-filter').length);
  });
  cardFunnel('科技').click();
  await sleep(80);
  t('点漏斗：只取该组频道 + 标题/触发器写分组 + 全部频道不再高亮', () => {
    if (!callsOf('cardsFilterGroup').some((c) => c[1] === '科技')) throw new Error('未调用桥');
    if (w.feedlore.state.cardGroup !== '科技')
      throw new Error('cardGroup: ' + w.feedlore.state.cardGroup);
    if (lastEntriesUrl().indexOf('feeds=1') < 0)
      throw new Error('请求未带分组频道: ' + lastEntriesUrl());
    if (cardIds().join(',') !== 'e1') throw new Error('卡片 ' + cardIds().join(','));
    if (C('.cards-title').textContent.indexOf('分组 · 科技') < 0)
      throw new Error('标题: ' + C('.cards-title').textContent);
    if (C('#feedSelect .dd-label').textContent.indexOf('分组 · 科技') < 0)
      throw new Error('触发器: ' + C('#feedSelect .dd-label').textContent);
    if (C('#cardsChannels .rd-ch[data-feed=""]').classList.contains('active'))
      throw new Error('全部频道不该高亮');
    if (!C('#cardsChannels .rd-ch-group-row.is-filtered')) throw new Error('组行缺 is-filtered');
    if (cardFunnel('科技').getAttribute('aria-pressed') !== 'true')
      throw new Error('aria-pressed 未跟上');
  });
  cardFunnel('科技').click();
  await sleep(80);
  t('再点同一个漏斗：取消分组筛选，回到全部频道', () => {
    if (w.feedlore.state.cardGroup !== null)
      throw new Error('仍锁在 ' + w.feedlore.state.cardGroup);
    if (cardIds().join(',') !== 'e1,e2') throw new Error('卡片 ' + cardIds().join(','));
    if (C('.cards-title').textContent.indexOf('全部频道') < 0)
      throw new Error('标题: ' + C('.cards-title').textContent);
    if (C('#feedSelect .dd-label').textContent.indexOf('全部频道') < 0)
      throw new Error('触发器: ' + C('#feedSelect .dd-label').textContent);
    if (!C('#cardsChannels .rd-ch[data-feed=""]').classList.contains('active'))
      throw new Error('全部频道未恢复高亮');
  });

  // 桌面下拉的组头同样带漏斗（宽屏没有抽屉，分组阅读只能从这里进）
  C('#feedSelect').click();
  await sleep(20);
  t('桌面下拉：组头也有「只看这组」漏斗', () => {
    const f = C('#feedDD .dd-group-row .dd-group-filter');
    if (!f) throw new Error('缺漏斗');
    if (f.getAttribute('data-group-filter') !== '科技')
      throw new Error('漏斗组名: ' + f.getAttribute('data-group-filter'));
  });
  C('#feedDD .dd-group-row .dd-group-filter').click();
  await sleep(80);
  t('下拉漏斗：筛选该组并收起弹层，触发器显示分组', () => {
    if (w.feedlore.state.cardGroup !== '科技')
      throw new Error('cardGroup: ' + w.feedlore.state.cardGroup);
    if (C('#feedDD .dd-panel')) throw new Error('弹层未收起');
    if (C('#feedSelect .dd-label').textContent.indexOf('分组 · 科技') < 0)
      throw new Error('触发器: ' + C('#feedSelect .dd-label').textContent);
  });
  C('#feedSelect').click();
  await sleep(20);
  t('分组筛选时下拉没有选中项（分组不是频道选项）', () => {
    if (C('#feedDD .dd-item.active')) throw new Error('不该有选中项');
    if (!CA('#feedDD .dd-item').some((el) => el.textContent.indexOf('全部频道') >= 0))
      throw new Error('缺「全部频道」出口');
  });
  CA('#feedDD .dd-item')[0].click();
  await sleep(80);
  t('选「全部频道」：清掉分组筛选', () => {
    if (w.feedlore.state.cardGroup !== null)
      throw new Error('cardGroup 未清: ' + w.feedlore.state.cardGroup);
    if (cardIds().join(',') !== 'e1,e2') throw new Error('卡片 ' + cardIds().join(','));
    if (C('#feedSelect .dd-label').textContent.indexOf('全部频道') < 0)
      throw new Error('触发器: ' + C('#feedSelect .dd-label').textContent);
  });

  // 空分组：feeds= 空串（不是「不过滤」），空态给出回全部的出路
  w.feedlore.state.feedList = w.feedlore.state.feedList.concat([
    {
      id: '3',
      title: '空组频道',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 0,
      groupName: '空组',
    },
  ]);
  cardsTick();
  await sleep(40);
  t('空分组也会出现在频道栏（卡片开关开着）', () => {
    if (!cardFunnel('空组')) throw new Error('缺空组漏斗');
  });
  cardFunnel('空组').click();
  await sleep(80);
  t('空分组：按组内频道取数（没有内容就是空列表）+ 空态文案 + 一键回全部', () => {
    const u = lastEntriesUrl();
    if (u.indexOf('feeds=3') < 0) throw new Error('未按分组频道取数: ' + u);
    if (cardIds().length) throw new Error('空分组不该有卡片: ' + cardIds().join(','));
    if (C('#empty').hidden) throw new Error('空态未显示');
    if (C('#empty').textContent.indexOf('该分组暂无内容') < 0)
      throw new Error('空态文案: ' + C('#empty').textContent);
    if (!C('#empty .empty-action')) throw new Error('空态缺出路');
  });
  C('#empty .empty-action').click();
  await sleep(80);
  t('空态按钮：回到全部频道', () => {
    if (w.feedlore.state.cardGroup !== null) throw new Error('cardGroup 未清');
    if (cardIds().join(',') !== 'e1,e2') throw new Error('卡片 ' + cardIds().join(','));
  });
  w.feedlore.state.feedList = w.feedlore.state.feedList.filter((f) => String(f.id) !== '3');
  cardsTick();
  await sleep(20);

  // 移动端（≤720px）：频道下拉改为底部弹窗（v1.1.10）
  const realMM = w.matchMedia;
  w.matchMedia = (q) => ({
    matches: String(q).indexOf('max-width: 720px') >= 0,
    media: String(q),
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  // 合成触摸轨迹：下滑关闭 v2.5.3 下线，这里只用来确认「拖了也不动」。
  const tt = (el, type, y) => {
    const ev = new w.Event(type, { bubbles: true, cancelable: true });
    ev.touches = y === null ? [] : [{ clientY: y }];
    el.dispatchEvent(ev);
  };
  const swipe = (el, from, ys) => {
    tt(el, 'touchstart', from);
    for (let i = 0; i < ys.length; i++) tt(el, 'touchmove', ys[i]);
    tt(el, 'touchend', null);
  };
  C('#feedSelect').click();
  await sleep(20);
  t('频道下拉（移动端）：整屏形态（无遮罩留白 / 标题栏 / 大选项 / 无手势条）', () => {
    if (!C('#feedDD .dd-mask')) throw new Error('无遮罩');
    if (!C('#feedDD .dd-sheet')) throw new Error('频道选项多，移动端应整屏铺开');
    if (C('#feedDD .dd-sheet-grip')) throw new Error('下滑关闭已下线，不该再有手势条');
    if (!C('#feedDD .dd-sheet-head .dd-sheet-title')) throw new Error('无标题栏');
    if (CA('#feedDD .dd-sheet .dd-item').length !== 3)
      throw new Error('弹窗选项 ' + CA('#feedDD .dd-sheet .dd-item').length);
    if (!C('#feedDD .dd-sheet .dd-item.active')) throw new Error('当前项未高亮');
  });
  t('频道下拉（移动端）：打开即把焦点送进弹层，Tab 在弹层内循环', () => {
    const close = C('#feedDD .dd-sheet-close');
    if (w.document.activeElement !== close) {
      throw new Error(
        '焦点没进弹层：' + (w.document.activeElement && w.document.activeElement.className),
      );
    }
    const items = CA('#feedDD .dd-sheet .dd-item');
    const last = items[items.length - 1];
    last.focus();
    last.dispatchEvent(
      new w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    if (w.document.activeElement !== close) throw new Error('末项 Tab 应绕回关闭键');
    const back = new w.KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    close.dispatchEvent(back);
    if (w.document.activeElement !== last) throw new Error('关闭键 Shift+Tab 应绕到末项');
  });
  t('整屏弹层不再响应下滑：拖到底也不关闭，面板位置不变', () => {
    const sheet = C('#feedDD .dd-sheet');
    swipe(sheet, 100, [180, 300, 420]);
    if (sheet.style.transform !== '')
      throw new Error('下滑不该再带动面板: ' + sheet.style.transform);
    if (!C('#feedDD .dd-mask')) throw new Error('下滑不该关闭弹窗');
    if (C('#feedSelect .dd-label').textContent.indexOf('全部频道') < 0)
      throw new Error('拖拽不该改筛选');
  });
  C('#feedDD .dd-sheet-close').click();
  await sleep(20);
  t('频道下拉（移动端）：点关闭收起弹窗', () => {
    if (C('#feedDD .dd-mask')) throw new Error('弹窗未收起');
  });
  // v1.6.0：排序与视图切换已移入右侧 ⋮ 菜单（OverflowMenu），不再走独立下拉 ——
  // 这里删掉原「排序下拉（移动端）」整段；排序/视图切换改由下方 OverflowMenu 断言覆盖。
  // 移动端：整屏弹窗里组头同样是折叠开关，且收起态与文章页侧栏一致（偏好共用一份）
  w.feedlore.readerToggleGroupCollapse('科技');
  await sleep(20);
  C('#feedSelect').click();
  await sleep(20);
  t('频道下拉（移动端）：整屏弹窗延续收起态，少一屏滚动', () => {
    const g = C('#feedDD .dd-sheet-body .dd-group');
    if (!g || g.tagName !== 'BUTTON') throw new Error('组头应是按钮');
    if (!g.classList.contains('is-collapsed')) throw new Error('未延续 rdCollapsedGroups 的收起态');
    if (CA('#feedDD .dd-sheet .dd-item').length !== 2)
      throw new Error('收起后弹窗选项 ' + CA('#feedDD .dd-sheet .dd-item').length);
  });
  // 点组头展开后弹窗不该顺手关闭（折叠不是选择）
  C('#feedDD .dd-sheet-body .dd-group').click();
  await sleep(20);
  t('频道下拉（移动端）：点组头展开 —— 选项回 3 项且弹窗仍开着', () => {
    if (CA('#feedDD .dd-sheet .dd-item').length !== 3)
      throw new Error('展开后弹窗选项 ' + CA('#feedDD .dd-sheet .dd-item').length);
    if (!C('#feedDD .dd-mask')) throw new Error('折叠不该关闭弹窗');
    if (w.feedlore.readerCollapsedGroups().size !== 0) throw new Error('偏好未清空');
  });
  C('#feedDD .dd-sheet-close').click();
  await sleep(20);
  w.matchMedia = realMM;
  t('卡片内容：顶栏「频道名 + 时间 ⋯ 融合胶囊」/ 封面 / 标题 / 摘要（卡片不放体积标签）', () => {
    const c1 = C('#grid .card[data-id="e1"]');
    if (c1.querySelector('.card-title').textContent !== '条目一') throw new Error('标题');
    // 封面只留「图」，不叠角标与浮层动作
    if (c1.querySelector('.badge-source') || c1.querySelector('.badge-size'))
      throw new Error('封面不应再叠来源 / 体积角标');
    if (c1.querySelector('.card-media .btn-copy') || c1.querySelector('.card-media .btn-open'))
      throw new Error('封面不应再压浮层动作按钮');
    if (c1.querySelector('.card-date')) throw new Error('旧 .card-date 应已收进 .card-meta');
    const src = c1.querySelector('.card-head .card-src');
    if (!src || src.textContent !== '例子星球')
      throw new Error('来源短名: ' + (src && src.textContent));
    if (c1.querySelector('.card-meta .src-pill') || c1.querySelector('.card-meta .meta-sep'))
      throw new Error('顶栏胶囊不应再挤来源与分隔点');
    // 体积 / 大小标签从卡片移除（列表视图仍保留），封面不叠未读点
    if (c1.querySelector('.card .meta-size')) throw new Error('卡片不应再展示体积 / 大小标签');
    if (c1.querySelector('.card-media .card-dot'))
      throw new Error('未读圆点应统一放进顶栏行首，封面不叠角标');
    // v1.6.0：卡面标签移除 —— .mini-tag 只应出现在文章正文 .art-tags 内
    if (c1.querySelector('.mini-tag') || c1.querySelector('.card-tags'))
      throw new Error('卡面不应再有标签');
    if (c1.querySelector('.badge-idx')) throw new Error('日期角标应移出封面图');
    const date = c1.querySelector('.card-meta .meta-date');
    if (!date || date.textContent !== '2026-10-15')
      throw new Error('日期: ' + (date && date.textContent));
    const act = c1.querySelector('.card-meta.card-act-btn[aria-haspopup="menu"]');
    if (!act || act.querySelector('.meta-date') !== date)
      throw new Error('时间与 ⋯ 应融合为同一枚菜单触发器');
    // 卡片顺序：顶栏（● 频道名 + 时间 ⋯）→ 封面 → 正文（标题 + 摘要），无置底署名行
    const top = [...c1.children].map((x) => x.className.split(' ')[0]);
    if (top[0] !== 'card-head' || top[1] !== 'card-media' || top[2] !== 'card-body')
      throw new Error('卡片结构应为 顶栏 → 封面 → 正文：' + top.join(','));
    const headKids = [...c1.querySelector('.card-head').children].map(
      (x) => x.className.split(' ')[0],
    );
    if (headKids[0] !== 'card-src-line' || headKids[1] !== 'card-meta')
      throw new Error('顶栏顺序应为 频道名 → 时间 ⋯ 胶囊：' + headKids.join(','));
    const bodyKids = [...c1.querySelector('.card-body').children].map(
      (x) => x.className.split(' ')[0],
    );
    if (bodyKids[0] !== 'card-title' || bodyKids[1] !== 'card-desc' || bodyKids.length !== 2)
      throw new Error('正文顺序应为 标题 → 摘要（无置底署名行）：' + bodyKids.join(','));
  });
  t('卡面标记：收藏强调条 + 未读圆点（已读只藏圆点，卡面不变淡）', () => {
    const c1 = C('#grid .card[data-id="e1"]');
    const c2 = C('#grid .card[data-id="e2"]');
    if (!c1.querySelector('.card-head .card-dot:not(.is-read)'))
      throw new Error('未读有图卡缺圆点（应统一在顶栏行首）');
    if (c1.querySelector('.card-media .card-dot')) throw new Error('封面不该再叠未读圆点');
    if (!c2.querySelector('.card-head .card-dot.is-read')) throw new Error('已读无图卡应藏掉圆点');
    if (c2.classList.contains('is-read') || c2.classList.contains('is-unread'))
      throw new Error('卡片本身不该带已读 / 未读态');
    if (!c2.classList.contains('is-fav')) throw new Error('缺 is-fav');
    if (c1.querySelector('.title-btn').getAttribute('aria-label').indexOf('未读，') !== 0)
      throw new Error(
        '未读卡未在 aria-label 播报：' + c1.querySelector('.title-btn').getAttribute('aria-label'),
      );
    if (c2.querySelector('.title-btn').getAttribute('aria-label').indexOf('未读') === 0)
      throw new Error('已读卡不该播报未读');
    if (!c1.querySelector('.title-btn')) throw new Error('标题应是可聚焦按钮');
    /* 卡片外层不再冒充按钮：里面已经有真按钮与链接，ARIA 不允许嵌套交互控件。
       未读信息与「打开」入口都由标题按钮承担。 */
    if (c1.getAttribute('role') || c1.hasAttribute('tabindex'))
      throw new Error('卡片不应再声明 role/tabindex');
    /* e2 没有任何链接：动作触发器不渲染（两页统一为「没有链接就不渲染」，
       之前卡片页会画一个置灰的复制图标），时间以只读胶囊留在顶栏。 */
    if (c2.querySelector('.btn-copy') || c2.querySelector('.btn-open'))
      throw new Error('无链接卡片不该渲染复制 / 打开按钮');
    if (c2.querySelector('.card-act-btn') || c2.querySelector('.card-foot'))
      throw new Error('没有动作时不该留空的触发器或操作条');
    if (!c2.querySelector('.card-meta.is-static .meta-date'))
      throw new Error('无链接卡片应在顶栏保留只读时间胶囊');
    // 有链接卡片的时间与 ⋯ 融合为同一枚触发器（封面不再有浮层动作）
    const act = C('#grid .card[data-id="e1"] .card-head .card-meta.card-act-btn');
    if (!act) throw new Error('有链接的卡片应在顶栏渲染「时间 ⋯」融合胶囊');
    if (C('#grid .card[data-id="e1"] .card-media-actions'))
      throw new Error('封面浮层动作 .card-media-actions 应已移除');
    if (
      act.getAttribute('aria-label') !== '更多操作' ||
      act.getAttribute('aria-expanded') !== 'false'
    )
      throw new Error('⋯ 触发器缺无障碍标签或初始展开态不对');
  });
  const actBtn = C('#grid .card[data-id="e1"] .card-act-btn');
  actBtn.click();
  await sleep(30);
  t('卡片 ⋯ 菜单：点开弹出「复制链接 / 打开原文」，不再挤占频道名', () => {
    const menu = CM('.card-action-menu[role="menu"]');
    if (!menu) throw new Error('点 ⋯ 后应在 body 浮层渲染动作菜单');
    const items = [...menu.querySelectorAll('.card-action-item')].map((x) => x.textContent.trim());
    if (items.join('|') !== '复制链接|打开原文')
      throw new Error('菜单项应为 复制链接 / 打开原文：' + items.join('|'));
    if (actBtn.getAttribute('aria-expanded') !== 'true')
      throw new Error('触发器未同步 aria-expanded');
  });
  C('#grid .card[data-id="e1"] .card-act-btn').dispatchEvent(
    new w.MouseEvent('mousedown', { bubbles: true }),
  );
  // Esc 关闭并把焦点还给触发器（菜单监听挂在 document 捕获阶段）
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(30);
  t('卡片 ⋯ 菜单：Esc 关闭并复原 aria-expanded', () => {
    if (CM('.card-action-menu')) throw new Error('Esc 未关闭动作菜单');
    if (actBtn.getAttribute('aria-expanded') !== 'false')
      throw new Error('关闭后 aria-expanded 未复原');
  });
  t('统一卡高：有图卡带 card-has-media，无图卡不带', () => {
    if (!C('#grid .card[data-id="e1"]').classList.contains('card-has-media'))
      throw new Error('有图卡缺 card-has-media');
    if (C('#grid .card[data-id="e2"]').classList.contains('card-has-media'))
      throw new Error('无图卡不该带 card-has-media');
  });
  // 弱网：封面按屏宽取 320/640/960 档，别让手机先下 1280 再缩
  t('卡片封面：srcset 带宽度变体，src 保持原图回落', () => {
    const img = C('#grid .card[data-id="e1"] .card-media img');
    const set = img.getAttribute('srcset') || '';
    if (!/w=320 320w/.test(set) || !/w=640 640w/.test(set) || !/w=960 960w/.test(set)) {
      throw new Error('srcset 缺宽度档位: ' + set);
    }
    if (!img.getAttribute('sizes')) throw new Error('srcset 必须配 sizes');
    if (img.getAttribute('src') !== 'https://img.example/1.png')
      throw new Error('src 应保留原图回落: ' + img.getAttribute('src'));
  });
  // 图片两次都失败后应降级成纯文字卡：不把一整块灰占位留在卡顶
  const brokenImg = C('#grid .card[data-id="e1"] .card-media img');
  brokenImg.dispatchEvent(new w.Event('error'));
  brokenImg.dispatchEvent(new w.Event('error'));
  await sleep(40);
  t('图片彻底失败 → 降级为纯文字卡（媒体区移除、顶栏与融合胶囊保留、圆点不丢）', () => {
    const c1 = C('#grid .card[data-id="e1"]');
    if (c1.querySelector('.card-media')) throw new Error('失败图仍占着媒体区');
    if (c1.classList.contains('card-has-media')) throw new Error('降级后不该再算有图卡');
    if (!c1.querySelector('.card-src')) throw new Error('降级后应保留顶栏的频道名');
    if (!c1.querySelector('.card-head .card-dot:not(.is-read)'))
      throw new Error('降级后未读圆点应留在顶栏');
    if (!c1.querySelector('.card-head .card-meta.card-act-btn'))
      throw new Error('降级后「时间 ⋯」融合胶囊应留在顶栏');
    const kids = [...c1.children].map((x) => x.className.split(' ')[0]);
    if (kids[0] !== 'card-head' || kids[1] !== 'card-body')
      throw new Error('无图卡应直接从顶栏进入标题 + 摘要：' + kids.join(','));
  });

  // 卡片详情弹窗（桌面形态：居中模态）
  // 两页同步：先摆一条同 id 的文章页条目 + 未读计数，打开详情后两边都应变已读且只减一次
  const rdBefore = { id: 'e1', name: '条目一', feedId: '1', isRead: false, isFavorite: false };
  w.feedlore.state.rdEntries = [rdBefore];
  w.feedlore.state.rdFlags = { total: 1, unread: 1, favorite: 0 };
  w.feedlore.state.feedList = w.feedlore.state.feedList.map((f) =>
    f.id === '1' ? Object.assign({}, f, { unreadCount: 1 }) : f,
  );
  /* 本次点击前的已读记账条数：探索页那条用例也会按 id 打开一次详情，
     绝对计数不能再当成「只记了一次」，这里改成增量口径。 */
  const readsBeforeCardOpen = callsOf('cardsDetailRead').length;
  C('#grid .card[data-id="e1"] .card-desc').dispatchEvent(
    new w.MouseEvent('click', { bubbles: true }),
  );
  await waitReady('.modal .art-actions .btn-fav');
  t('点卡片空白处 → 打开详情弹窗 + 拉正文 + 记为已读（两页同步、计数只减一次）', () => {
    const dlg = C('.modal-mask [role="dialog"][aria-modal="true"]');
    if (!dlg) throw new Error('未弹出模态');
    if (dlg.getAttribute('aria-label') !== '条目一')
      throw new Error('弹窗缺可读名称：' + dlg.getAttribute('aria-label'));
    if (!callsOf('apiFetch').some((c) => c[1] === '/api/entries/e1'))
      throw new Error('未按 id 拉正文');
    if (!callsOf('cardsDetailRead').some((c) => c[1] === 'e1')) throw new Error('未记已读');
    const st = w.feedlore.state;
    const card = st.entries.find((x) => x.id === 'e1');
    if (!card || !card.isRead) throw new Error('卡片列表未落已读');
    if (!st.rdEntries[0].isRead || st.rdEntries[0] === rdBefore)
      throw new Error('文章页列表未同步已读（或原地改对象）');
    if (st.rdFlags.unread !== 0) throw new Error('未读角标应减 1：' + st.rdFlags.unread);
    if (Number(st.feedList.find((f) => f.id === '1').unreadCount) !== 0)
      throw new Error('频道未读数应减 1');
    if (!C('#grid .card[data-id="e1"] .card-dot.is-read'))
      throw new Error('已读后卡片圆点应藏起来');
    if (C('#grid .card[data-id="e1"] .title-btn').getAttribute('aria-label').indexOf('未读') === 0)
      throw new Error('已读后 aria-label 仍在播报未读');
    if (C('.cd-meta') || C('.cd-pwd'))
      throw new Error('弹窗顶部不该再重复列频道 / 大小 / 日期 / 提取码');
    if (!C('.art-inner')) throw new Error('有正文时应渲染正文区');
    if (!C('.modal-close')) throw new Error('无关闭按钮');
  });
  t('弹窗只剩正文：标题栏与底栏都撤掉，四个动作并到正文底部一行', () => {
    if (C('.modal .modal-head')) throw new Error('标题栏没撤干净');
    if (C('.modal .cd-foot')) throw new Error('底栏没撤干净');
    if (CA('.modal .art-actions > *').length !== 4)
      throw new Error(
        '动作行应有复制 / 打开 / 收藏 / 跳文章页四个：' + CA('.modal .art-actions > *').length,
      );
    if (!C('.modal .art-actions .btn-copy') || !C('.modal .art-actions .btn-open'))
      throw new Error('复制 / 打开不在动作行里');
    if (!C('.modal .art-actions .btn-fav') || !C('.modal .art-actions .btn-jump'))
      throw new Error('收藏 / 在文章页查看没并进动作行');
    if (CA('.modal .art-actions .ico').length !== 4)
      throw new Error('动作行四个按钮都该是 SVG 图标');
    if (C('.modal .art-actions .btn-fav').textContent.trim())
      throw new Error('纯图标按钮不该再带文字');
    if (C('.modal .art-actions .btn-jump').textContent.trim())
      throw new Error('纯图标按钮不该再带文字');
  });
  await clickReady('.modal .art-actions .btn-fav');
  await sleep(40);
  t('动作行里的收藏按钮：切收藏态但不关弹窗', () => {
    if (!C('.modal .art-actions .btn-fav.is-fav')) throw new Error('未切到已收藏');
    if (!C('.modal-mask')) throw new Error('点收藏不该关闭弹窗');
  });
  await clickReady('.modal .art-actions .btn-fav');
  await sleep(40);
  t('再点一次取消收藏（回到初始态，不影响后续用例）', () => {
    if (C('.modal .art-actions .btn-fav.is-fav')) throw new Error('未取消收藏');
  });
  // 先关掉上一条用例打开的 ⋯ 菜单，再验证卡内触发器不冒泡到详情弹窗
  C('#grid .card[data-id="e1"] .card-act-btn').click();
  await sleep(30);
  C('#grid .card[data-id="e1"] .card-act-btn').click();
  await sleep(30);
  t('点卡内 ⋯ 触发器不应再触发弹窗', () => {
    const reads = callsOf('cardsDetailRead').length - readsBeforeCardOpen;
    if (reads !== 1) throw new Error('卡内按钮被劫持：本次多记了 ' + reads + ' 次');
  });
  C('#grid .card[data-id="e1"] .card-act-btn').click();
  await sleep(30);
  const detailGets = () => callsOf('apiFetch').filter((c) => c[1] === '/api/entries/e1').length;
  const getsBefore = detailGets();
  cardsTick();
  await sleep(40);
  t('列表重绘不应让弹窗重复拉正文 / 重复记已读', () => {
    if (detailGets() !== getsBefore) throw new Error('重复拉正文');
    if (callsOf('cardsDetailRead').length - readsBeforeCardOpen !== 1)
      throw new Error('重复记已读');
  });
  await clickReady('.modal .art-actions .btn-jump');
  await sleep(40);
  t('「在文章页查看」→ jumpToFeed(频道, 条目) 且弹窗关闭', () => {
    if (C('.modal-mask')) throw new Error('弹窗未关闭');
    const hit = callsOf('jumpToFeed').find((c) => c[1] === '1');
    if (!hit) throw new Error('未跳到该频道');
    if (hit[2] !== 'e1') throw new Error('没带上要高亮的那条 id：' + hit[2]);
  });
  C('#grid .card[data-id="e2"] .title-btn').click();
  await waitReady('.modal .cd-none');
  t('无正文条目：正文区收起，只留摘要 / 链接动作', () => {
    if (!C('.modal-mask [role="dialog"]')) throw new Error('未弹出');
    if (C('.art-inner')) throw new Error('无正文时不应渲染正文区');
    if (!C('.cd-none')) throw new Error('无兜底区');
    if (!C('.cd-none .art-actions')) throw new Error('兜底区缺复制 / 打开动作');
    if (!C('.cd-none .art-actions .btn-fav') || !C('.cd-none .art-actions .btn-jump'))
      throw new Error('无正文时收藏 / 跳文章页也要在动作行里');
    if (C('.cd-foot') || C('.modal-head')) throw new Error('无正文分支也不该出现底栏 / 标题栏');
    if (C('.cd-meta') || C('.cd-pwd')) throw new Error('顶部信息条 / 提取码行不该再渲染');
  });
  document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(40);
  t('Esc 关闭详情弹窗', () => {
    if (C('.modal-mask')) throw new Error('未关闭');
  });

  // 摘要与正文同源（rss.js 里 desc 就是 content 压平换行），正文有文字时再列摘要等于同一段话摆两遍
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitReady('.art-inner .art-text');
  t('正文有文字 → 不再另列摘要行', () => {
    if (C('.cd-desc')) throw new Error('正文已含文字，不该再列一行摘要');
    if (!C('.art-inner .art-text')) throw new Error('正文没渲染出来');
  });
  C('.modal-close').click();
  await waitGone('.modal-mask');
  detailBodyMode = 'rich';
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitReady('.cd-art .art-rich .art-h3');
  t('v2 正文有文字 → 不再列摘要，标题 / 图片块都渲染', () => {
    if (C('.cd-desc')) throw new Error('v2 正文已含文字，不该再列一行摘要');
    if (!C('.cd-art .art-rich .art-h3')) throw new Error('v2 标题块未渲染');
    if (!C('.cd-art .art-rich .art-img')) throw new Error('v2 图片块未渲染');
  });
  C('.modal-close').click();
  await waitGone('.modal-mask');
  detailBodyMode = 'images';
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitFor(() => {
    const d = document.querySelector('.cd-desc');
    return !!d && d.textContent === '描述一' && !!document.querySelector('.art-inner .art-img');
  });
  t('正文只有图片 → 摘要仍单独列一行（此时它是唯一的文字）', () => {
    if (!C('.cd-desc') || C('.cd-desc').textContent !== '描述一')
      throw new Error('纯图正文缺少摘要行');
    if (!C('.art-inner .art-img')) throw new Error('正文图没渲染');
  });
  C('.modal-close').click();
  await waitGone('.modal-mask');
  detailBodyMode = 'no-text';
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitReady('.art-inner .art-text');
  t('老数据没有正文文字 → desc 只出现一次（当正文渲染，不再重复列摘要）', () => {
    if (C('.cd-desc')) throw new Error('回退路径已把 desc 当正文，不该再列摘要');
    const txt = C('.art-inner .art-text');
    if (!txt || txt.textContent !== '描述一')
      throw new Error('desc 未作为正文渲染：' + (txt ? txt.textContent : 'null'));
  });
  C('.modal-close').click();
  await sleep(40);
  detailBodyMode = 'text';

  /* 长文详情一次铺开（v2.5.2 起不再折叠）：读完全文不需要先点一次「展开全文」，
     出口是右上角 ×、Esc、手势 —— 这三条在任何滚动位置都可用。 */
  detailBodyMode = 'long';
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitReady('.cd-art .art-inner .art-text');
  t('长文详情一次铺开：没有折叠容器，也没有多余的「展开全文」', () => {
    if (!C('.cd-art')) throw new Error('正文没渲染');
    if (C('.cd-art .art-clip')) throw new Error('还在折叠');
    if (C('.cd-art .art-more-btn')) throw new Error('不该再出现展开按钮');
    if (!C('.cd-art .art-inner .art-text')) throw new Error('正文缺失');
  });
  t('动作行回到正文末尾，四个按钮齐备（与文章页同一套 ArtBody）', () => {
    const acts = C('.cd-art .art-actions');
    if (!acts) throw new Error('缺动作行');
    if (!acts.closest('.art-inner')) throw new Error('动作行应在 .art-inner 内，两页 DOM 一致');
    if (!acts.querySelector('.btn-copy') || !acts.querySelector('.btn-open'))
      throw new Error('动作行缺复制 / 打开');
    if (CA('.cd-art .art-actions > *').length !== 4)
      throw new Error('动作行应有复制 / 打开 / 收藏 / 跳文章页四个');
  });
  t('× 是常驻出口：长文铺满时仍在，不需要先收起正文', () => {
    const btn = C('.cd-modal .cd-close');
    if (!btn) throw new Error('缺关闭按钮');
    if (btn.getAttribute('aria-label') !== '关闭详情') throw new Error('关闭按钮语义变了');
  });
  C('.modal-close').click();
  await sleep(40);
  detailBodyMode = 'text';
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitReady('.cd-art .art-actions');
  t('短正文同样一次铺开：两页对正文长度没有分支', () => {
    if (C('.cd-art .art-clip') || C('.cd-art .art-more-btn')) throw new Error('不该有任何折叠残留');
    if (!C('.cd-art .art-actions')) throw new Error('动作行缺失');
  });
  C('.modal-close').click();
  await sleep(40);

  // 移动端形态：同一组件切整屏弹层
  const realMM2 = w.matchMedia;
  w.matchMedia = (q) => ({
    matches: /max-width:\s*720px/.test(q),
    addEventListener() {},
    removeEventListener() {},
  });
  C('#grid .card[data-id="e1"] .title-btn').click();
  await waitReady('.dd-mask > .dd-sheet[role="dialog"] .art-actions');
  t('移动端形态：详情整屏铺开（.dd-mask > .dd-sheet），无手势条 / 标题栏 / 底栏', () => {
    if (!C('.dd-mask > .dd-sheet[role="dialog"]')) throw new Error('未整屏弹出');
    if (C('.modal-mask')) throw new Error('移动端不应再用居中模态');
    if (C('.dd-sheet-grip')) throw new Error('下滑关闭已下线，不该再有手势条');
    if (C('.dd-sheet .dd-sheet-head') || C('.dd-sheet .cd-foot'))
      throw new Error('整屏同样不再有标题栏 / 底栏');
    if (!C('.dd-sheet .cd-close')) throw new Error('整屏没有「点遮罩关闭」，右上角 × 是指针出口');
    if (!C('.dd-sheet .art-actions .btn-fav') || !C('.dd-sheet .art-actions .btn-jump'))
      throw new Error('动作行缺收藏 / 跳文章页');
  });
  t('整屏详情不再响应下滑：拖到底也不关闭', () => {
    const sheet = C('.dd-sheet');
    swipe(sheet, 60, [200, 300, 420]);
    if (sheet.style.transform !== '')
      throw new Error('下滑不该再带动面板: ' + sheet.style.transform);
    if (!C('.dd-mask')) throw new Error('下滑不该关闭详情');
  });
  C('.dd-sheet .cd-close').click();
  await sleep(40);
  t('移动端：抽屉关闭按钮收起弹窗', () => {
    if (C('.dd-mask')) throw new Error('未关闭');
  });
  w.matchMedia = realMM2;

  // 搜索（去抖）
  setVal(C('#searchInput'), '条目一');
  await sleep(520);
  t('搜索：去抖后带 q 重拉 + 过滤', () => {
    const hits = callsOf('apiFetch').filter(
      (c) => c[1].indexOf('/api/entries?') === 0 && c[1].indexOf('q=') >= 0,
    );
    if (!hits.length) throw new Error('未带 q 重拉');
    if (cardIds().join(',') !== 'e1') throw new Error('过滤后 ' + cardIds().join(','));
  });
  t('搜索命中高亮 + 相关度标注：高亮只切文本节点，不覆盖原 title', () => {
    const marks = CA('#grid .card-title mark.hl');
    if (marks.length !== 1 || marks[0].textContent !== '条目一')
      throw new Error('命中高亮 ' + marks.map((m) => m.textContent).join(','));
    if (C('#grid .card-title').getAttribute('title') !== '条目一')
      throw new Error('aria/title 应保持原文');
    if (!CA('.list-count .count-chip').some((n) => n.textContent.indexOf('按相关度排序') >= 0))
      throw new Error('搜索态没标出相关度排序');
  });
  C('#cardsSavedSearchAdd').click();
  await sleep(30);
  t('保存搜索：当前词变成可回用的本机 chip', () => {
    const chip = C('.saved-search-chip .saved-search-apply');
    if (!chip || chip.textContent !== '条目一') throw new Error('未落 chip');
  });
  setVal(C('#searchInput'), '');
  await sleep(520);
  t('清除搜索后 chip 仍在（本机保存，不随筛选清空）', () => {
    if (!C('.saved-search-chip .saved-search-apply')) throw new Error('chip 被清掉了');
  });
  C('.saved-search-chip .saved-search-apply').click();
  await sleep(40);
  t('点 chip 回用：搜索框与列表一起回到该词', () => {
    if (C('#searchInput').value !== '条目一') throw new Error('输入框没回填');
    if (cardIds().join(',') !== 'e1') throw new Error('列表没按 chip 重拉');
  });
  C('#searchClear').click();
  await sleep(40);
  C('.saved-search-chip .saved-search-remove').click();
  await sleep(30);
  t('删除保存词：chip 消失且不影响当前列表', () => {
    if (C('.saved-search-chip')) throw new Error('删除没生效');
  });

  setVal(C('#searchInput'), '条目一');
  C('#searchInput').focus();
  keydown(C('#searchInput'), 'Escape');
  await sleep(60);
  t('桌面搜索 Esc：清空搜索并保持输入框焦点', () => {
    if (C('#searchInput').value !== '') throw new Error('搜索词未清空');
    if (w.document.activeElement !== C('#searchInput')) throw new Error('焦点离开桌面搜索框');
  });

  const searchMatchMedia = w.matchMedia;
  w.matchMedia = (q) => ({
    matches: /max-width:\s*720px/.test(q),
    addEventListener() {},
    removeEventListener() {},
  });
  if (!C('.cards-head .page-search').classList.contains('is-open')) {
    C('#cardsSearchToggle').click();
    await sleep(40);
  }
  C('#searchInput').focus();
  keydown(C('#searchInput'), 'Escape');
  await sleep(80);
  t('移动搜索 Esc：收起搜索并把焦点还给放大镜', () => {
    if (C('.cards-head .page-search').classList.contains('is-open'))
      throw new Error('移动搜索未收起');
    if (w.document.activeElement !== C('#cardsSearchToggle')) throw new Error('焦点未回到放大镜');
  });
  w.matchMedia = searchMatchMedia;

  // v1.6.0：顶部标签栏已移除，标签筛选入口下线（标签内容仅保留在文章正文）。

  // 列表行同样有未读圆点：e1 设为已读、e2 留未读用于对照（清搜索框会重新拉列表，读态得在这里重摆）
  w.feedlore.state.entries = w.feedlore.state.entries.map((x) =>
    Object.assign({}, x, { isRead: String(x.id) === 'e1' }),
  );
  cardsTick();
  await sleep(40);

  // 视图切换（v1.6.0：从右侧 ⋮ 菜单切换，网格/列表不再是工具栏上的并排按钮）
  C('.overflow-btn').click();
  await sleep(30);
  t('⋯ 菜单：含视图切换项（网格态下显示「列表视图」）', () => {
    const items = CA('.overflow-menu .overflow-item');
    if (!items.some((b) => b.textContent.indexOf('列表视图') >= 0))
      throw new Error('⋮ 菜单缺「列表视图」项');
  });
  CA('.overflow-menu .overflow-item')
    .find((b) => b.textContent.indexOf('列表视图') >= 0)
    .click();
  await sleep(40);
  t('列表视图切换：行渲染 + 未读圆点只在未读行可见', () => {
    if (!C('#grid').classList.contains('list-mode')) throw new Error('未 list-mode');
    if (CA('#grid .row-item').length !== 2) throw new Error('行数 ' + CA('#grid .row-item').length);
    const r1 = C('#grid .row-item[data-id="e1"]');
    const r2 = C('#grid .row-item[data-id="e2"]');
    if (!r1.querySelector('.row-thumb .row-dot.is-read')) throw new Error('已读行圆点应藏起来');
    if (!r2.querySelector('.row-thumb .row-dot:not(.is-read)')) throw new Error('未读行缺圆点');
    if (r2.querySelector('.title-btn').getAttribute('aria-label').indexOf('未读，') !== 0)
      throw new Error(
        '未读行未在 aria-label 播报：' + r2.querySelector('.title-btn').getAttribute('aria-label'),
      );
    if (r2.classList.contains('is-read') || r2.classList.contains('is-unread'))
      throw new Error('行本身不该带已读 / 未读态');
    if (r2.getAttribute('role') || r2.hasAttribute('tabindex'))
      throw new Error('行不应再声明 role/tabindex');
  });
  // v1.7.0：列表行的宽度与按钮尺寸（列表视图溢出的两道防线）
  t('列表视图：行不超出容器 + 复制/打开按钮是同尺寸方块', () => {
    const row = C('#grid .row-item');
    const grid = C('#grid');
    const gridRect = grid.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.right > gridRect.right + 1) {
      throw new Error(
        '列表行超出容器：row.right=' +
          Math.round(rowRect.right) +
          ' > grid.right=' +
          Math.round(gridRect.right),
      );
    }
    const copy = row.querySelector('.row-actions .btn-copy');
    const open = row.querySelector('.row-actions .btn-open');
    if (!copy) throw new Error('列表行缺复制按钮');
    const cw = copy.getBoundingClientRect().width;
    const ch = copy.getBoundingClientRect().height;
    if (cw > 40 || ch > 40)
      throw new Error('复制按钮不是紧凑方块：' + Math.round(cw) + '×' + Math.round(ch));
    if (open) {
      const ow = open.getBoundingClientRect().width;
      if (Math.abs(ow - cw) > 1)
        throw new Error('复制与打开按钮尺寸不一致：' + Math.round(cw) + ' vs ' + Math.round(ow));
    }
  });
  C('.overflow-btn').click();
  await sleep(30);
  const gridItem = CA('.overflow-menu .overflow-item').find(
    (b) => b.textContent.indexOf('网格视图') >= 0,
  );
  if (gridItem) gridItem.click();
  await sleep(40);

  // 复制（先点 ⋯ 展开菜单，再点「复制链接」；多条走选择菜单）
  clipboardWrites.length = 0;
  C('#grid .card[data-id="e1"] .card-act-btn').click();
  await sleep(30);
  CM('.card-action-menu .card-action-item:first-child').click();
  await sleep(40);
  t('复制：多条走选择菜单 + 写入剪贴板 + toast', () => {
    const menu = callsOf('openLinkMenu');
    if (!menu.length || menu[menu.length - 1][1] !== 2)
      throw new Error('未弹菜单或条数不符: ' + JSON.stringify(menu.slice(-1)));
    if (clipboardWrites[clipboardWrites.length - 1] !== 'https://pan.baidu.com/s/xyz')
      throw new Error('复制内容: ' + clipboardWrites[clipboardWrites.length - 1]);
    if (!callsOf('toast').some((c) => String(c[1]).indexOf('已复制') >= 0))
      throw new Error('无 toast');
  });

  // 收藏标记经桥（等价 app.js cardSetFlag → tick）
  await w.feedlore.cardsSetFlag('e2', { isFavorite: false });
  await sleep(40);
  t('收藏标记：改共享 state 后卡片取消 is-fav', () => {
    if (C('#grid .card[data-id="e2"]').classList.contains('is-fav')) throw new Error('仍标记收藏');
  });

  // 自动加载（v1.6.0-test5）：「加载更多」按钮已整体移除，只剩滚动哨兵与加载圆点
  w.feedlore.state.hasMore = true;
  cardsTick();
  await sleep(30);
  t('自动加载：无手动按钮、哨兵存在', () => {
    if (C('#loadMoreBtn')) throw new Error('「加载更多」按钮残留');
    if (!C('#cardsSentinel')) throw new Error('缺滚动哨兵 #cardsSentinel');
    if (!C('.loadmore-wrap #loadingMore')) throw new Error('缺加载圆点');
  });
  // 隐藏视图里哨兵几何全为 0，会被误判成「到底」而把整个列表后台拉完
  t('源码守卫：卡片页隐藏时不后台自动翻页，切回可见时补一次判定', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'views', 'CardsView.tsx'),
      'utf8',
    );
    if (!/getElementById\('cardsView'\)[\s\S]{0,80}hidden/.test(src))
      throw new Error('自动加载未检查 #cardsView 是否隐藏');
    if (!/EVENT\.VIEW/.test(src))
      throw new Error('切回卡片页没有订阅内核的 EVENT.VIEW，隐藏期间跳过后会一直不加载');
  });
  /* 换列表回顶 + 自动翻页手势闸门（2026-11「切换频道后列表自己一直往下滚」）：
     重置后旧位置被浏览器夹到新列表底部，底部哨兵一直可见；滚动锚定又把续拉的
     内容「垫」回视口，哨兵再度可见 → 无限续拉。回顶断掉触发条件，闸门兜住其它
     重置路径（后台重拉 / 恢复旧位置）。 */
  t('源码守卫：卡片页换频道/分组/搜索瞬时回顶，自动续拉需真实滚动输入', () => {
    const root = path.join(__dirname, '..', '..');
    const idx = fs.readFileSync(path.join(root, 'src', 'core', 'index.ts'), 'utf8');
    for (const name of ['cardsSearch', 'cardsFilterFeed', 'cardsFilterGroup']) {
      const start = idx.indexOf(name + ':');
      if (start < 0) throw new Error('core/index.js 缺 ' + name);
      const body = idx.slice(start, idx.indexOf('},', start) + 2);
      if (!/scrollActiveTop\('auto'\)/.test(body)) {
        throw new Error(name + ' 换列表没有回顶：新列表会被夹到底部并触发续拉连环');
      }
    }
    const feeds = fs.readFileSync(path.join(root, 'src', 'core', 'feeds.ts'), 'utf8');
    if (!/state\.listEpoch = \(Number\(state\.listEpoch\) \|\| 0\) \+ 1/.test(feeds)) {
      throw new Error('重置列表没有递增 listEpoch，卡片页的闸门收不回去');
    }
    if (!/forgetViewScroll\('cards'\)/.test(feeds)) {
      throw new Error('重置列表没丢掉卡片页旧滚动记忆：切回视图会夹到底部');
    }
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    if (!/autoLoadArmed\.current = false/.test(cards) || !/\[st\.listEpoch\]/.test(cards)) {
      throw new Error('列表重置后没有重新收闸');
    }
    if (!/!autoLoadArmed\.current && !shortList/.test(cards))
      throw new Error('自动续拉没有经过手势闸门');
    if (!/touchmove[\s\S]{0,200}wheel/.test(cards)) throw new Error('闸门没有监听真实滚动输入');
    if (!/scrollHeight - scroller\.clientHeight <= 480/.test(cards)) {
      throw new Error('首屏不满一屏的自动补页被闸门挡住了');
    }
  });

  // ============ 2026-11 全面审查改进项（P1–P3）逐项守门 ============
  t('P1 排序/标签服务端化：loadPage 带 sort/tag，applyFilters 只透传不再前端筛排', () => {
    const root = path.join(__dirname, '..', '..');
    const feeds = fs
      .readFileSync(path.join(root, 'src', 'core', 'feeds.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/qs\.set\('sort', state\.sort \|\| 'new'\)/.test(feeds))
      throw new Error('loadPage 没把排序交给服务端');
    if (!/if \(state\.tag\) qs\.set\('tag', state\.tag\)/.test(feeds))
      throw new Error('loadPage 没把标签筛选交给服务端');
    // 前端再筛/再排会把服务端分页好的顺序打乱、漏掉后续页命中的条目
    if (!/export function applyFilters\(\) \{\s*return state\.entries;\s*\}/.test(feeds)) {
      throw new Error('applyFilters 应只透传 state.entries（排序/筛选已在服务端）');
    }
  });
  t('P1 首屏批量 firstPageSize：窄屏≤20、桌面整批，loadPage 与骨架同源', () => {
    const root = path.join(__dirname, '..', '..');
    const feeds = fs
      .readFileSync(path.join(root, 'src', 'core', 'feeds.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/export function firstPageSize\(\)/.test(feeds)) throw new Error('缺 firstPageSize');
    if (
      !/window\.innerWidth <= 720/.test(feeds) ||
      !/Math\.min\(state\.pageSize, 20\)/.test(feeds)
    ) {
      throw new Error('firstPageSize 窄屏阈值/批量不对（720px、≤20）');
    }
    if (!/const want = firstPageSize\(\)/.test(feeds))
      throw new Error('loadPage 首屏 limit 没用 firstPageSize');
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    if (!/s\.firstPageSize \? s\.firstPageSize\(\) : 8/.test(cards))
      throw new Error('骨架张数没跟 firstPageSize 同源');
    if (/const SKELETON_N = 8/.test(cards)) throw new Error('骨架仍写死 8 张');
  });
  t('P1 排序/标签切换=换列表：重置重载 + 瞬时回顶 + 同值不重拉', () => {
    const root = path.join(__dirname, '..', '..');
    const idx = fs.readFileSync(path.join(root, 'src', 'core', 'index.ts'), 'utf8');
    const sortBody = idx.slice(
      idx.indexOf('cardsSort:'),
      idx.indexOf('},', idx.indexOf('cardsSort:')) + 2,
    );
    if (!/F\.loadPage\(true\)/.test(sortBody)) throw new Error('cardsSort 改筛选没有重置重载');
    if (!/if \(S\.state\.sort === v\) return;/.test(sortBody))
      throw new Error('cardsSort 同值仍重拉');
    // 标签筛选逻辑收进 cardsTagFilter：全库检索，结果仍留在卡片页（不再回落文章页）
    const fb = idx.slice(idx.indexOf('function cardsTagFilter'), idx.indexOf('export const core'));
    if (!/F\.loadPage\(true\)/.test(fb)) throw new Error('cardsTagFilter 改筛选没有重置重载');
    if (!/scrollActiveTop\('auto'\)/.test(fb)) throw new Error('cardsTagFilter 换列表没有瞬时回顶');
    if (!/S\.state\[field\] === next && S\.state\[other\] == null/.test(fb))
      throw new Error('cardsTagFilter 缺同值短路');
    if (!/S\.state\[field\] = next/.test(fb) || !/S\.state\[other\] = null/.test(fb)) {
      throw new Error('cardsTagFilter 未做手动/AI 标签互斥');
    }
    // 标签是全库检索：频道 / 分组让位，且不再因为 0 命中跳到文章页
    if (!/if \(next\) \{\s*S\.state\.feedFilter = null;\s*S\.state\.cardGroup = null;/.test(fb)) {
      throw new Error('cardsTagFilter 挂着标签时没清掉频道/分组筛选');
    }
    if (/UI\.switchView|R\.loadReader|rdTag/.test(fb)) {
      throw new Error('卡片页标签筛选不该再回落到文章页');
    }
    // V3.1 checkJs + V4.1 TS：允许 @param 注解与 :any 参数标注
    if (
      !/cardsTag: (?:\/\*[\s\S]*?\*\/\s*)?\(t(?::[^)]*)?\) => cardsTagFilter\(t, false\)/.test(idx)
    )
      throw new Error('cardsTag 未走统一筛选');
    if (
      !/cardsAiTag: (?:\/\*[\s\S]*?\*\/\s*)?\(t(?::[^)]*)?\) => cardsTagFilter\(t, true\)/.test(idx)
    )
      throw new Error('cardsAiTag 未走统一筛选');
    const fd = fs
      .readFileSync(path.join(root, 'src', 'core', 'feeds.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/if \(state\.aiTag\) qs\.set\('aiTag', state\.aiTag\)/.test(fd))
      throw new Error('loadPage 丢了 aiTag 参数');
    // 范围统一走 applyCardScope：挂标签 → scope=all（不受频道/分组/卡片开关收窄）
    if (
      !/export function applyCardScope\(params(?::[^)]*)?\) \{\s*if \(state\.tag \|\| state\.aiTag\) \{\s*params\.set\('scope', 'all'\);\s*return;\s*\}/.test(
        fd,
      )
    ) {
      throw new Error('卡片页标签筛选没改成全库检索（scope=all）');
    }
    if (
      !/else if \(state\.feedFilter\) params\.set\('feeds', String\(state\.feedFilter\)\)/.test(fd)
    ) {
      throw new Error('applyCardScope 丢了频道筛选');
    }
  });
  t('P1 后台重拉与首屏同口径：fetchHead 带 tag/sort，applyFresh 收闸 + 清错误文案', () => {
    const root = path.join(__dirname, '..', '..');
    const ar = fs
      .readFileSync(path.join(root, 'src', 'core', 'autorefresh.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/if \(state\.tag\) params\.set\('tag', state\.tag\)/.test(ar))
      throw new Error('后台重拉丢了标签筛选');
    if (!/if \(state\.aiTag\) params\.set\('aiTag', state\.aiTag\)/.test(ar))
      throw new Error('后台重拉丢了 AI 标签筛选');
    if (!/params\.set\('sort', state\.sort \|\| 'new'\)/.test(ar))
      throw new Error('后台重拉丢了排序');
    if (!/applyCardScope\(params\)/.test(ar))
      throw new Error('后台重拉没走 applyCardScope（标签下会按错误范围计数）');
    if (!/state\.listEpoch = \(Number\(state\.listEpoch\) \|\| 0\) \+ 1/.test(ar))
      throw new Error('后台重拉没递增 listEpoch 收闸');
    if (!/state\.loadMoreErrMsg = ''/.test(ar)) throw new Error('后台重拉没清掉旧的错误文案');
    if (!/forgetViewScroll\('cards'\)/.test(ar)) throw new Error('后台重拉没丢卡片页旧滚动记忆');
    // V5：state 初始化值真源迁至 store/app.ts（Zustand），core/state.ts re-export 同一 Proxy
    const st = fs.readFileSync(path.join(root, 'src', 'store', 'app.ts'), 'utf8');
    if (!/loadMoreErrMsg: ''/.test(st)) throw new Error('state 缺 loadMoreErrMsg 初始值');
    if (!/listEpoch: 0/.test(st)) throw new Error('state 缺 listEpoch 初始值');
  });
  t('P2 搜索/频道同值守卫：词没变 / 再点同一频道不白闪骨架', () => {
    const root = path.join(__dirname, '..', '..');
    const idx = fs.readFileSync(path.join(root, 'src', 'core', 'index.ts'), 'utf8');
    const search = idx.slice(
      idx.indexOf('cardsSearch:'),
      idx.indexOf('},', idx.indexOf('cardsSearch:')) + 2,
    );
    if (
      !/if \(v === S\.state\.q && S\.state\.tag == null && S\.state\.aiTag == null\) return;/.test(
        search,
      )
    )
      throw new Error('cardsSearch 同值仍重拉');
    const feed = idx.slice(
      idx.indexOf('cardsFilterFeed:'),
      idx.indexOf('},', idx.indexOf('cardsFilterFeed:')) + 2,
    );
    if (!/String\(next\) === String\(S\.state\.feedFilter\)/.test(feed))
      throw new Error('频道 id 未按串比（number/string 两来源）');
    if (!/if \(same && S\.state\.cardGroup == null\) return;/.test(feed))
      throw new Error('cardsFilterFeed 再点同一频道仍重拉');
  });
  t('P2 标签筛选计数 chip：标签名 + 总数 + 一键清除，搜索态不重复计数', () => {
    const root = path.join(__dirname, '..', '..');
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.parts.tsx'), 'utf8');
    if (!/\(st\.q \|\| st\.tag \|\| st\.aiTag\) && !showSkeleton && !showEmpty/.test(cards))
      throw new Error('计数行显示条件不对');
    if (cards.indexOf('className="count-chip"') < 0) throw new Error('缺标签 chip');
    if (cards.indexOf('className="count-clear"') < 0) throw new Error('缺清除按钮');
    if (!/onClick=\{\(\) => s\.cardsTag\(null\)\}/.test(cards))
      throw new Error('清除按钮没接 cardsTag(null)');
    if (!/!st\.q \? <span className="count-chip-n">\{st\.total\} 条<\/span>/.test(cards))
      throw new Error('搜索态不应再重复显示总数');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/\.count-chip \{/.test(css) || !/\.count-clear \{/.test(css))
      throw new Error('缺 chip / 清除按钮样式');
    if (!/\.list-count \{[^}]*display: flex/.test(css)) throw new Error('计数行应 flex 换行排布');
  });
  t('P2 链接安全兜底 safeHref：只放行 http(s)/mailto，三处共用一份', () => {
    const root = path.join(__dirname, '..', '..');
    const ea = fs.readFileSync(path.join(root, 'src', 'ui', 'EntryActions.tsx'), 'utf8');
    if (!/export function safeHref\(h(?::[^)]*)?\)/.test(ea)) throw new Error('缺 safeHref 导出');
    if (!/\/\^\(https\?:\|mailto:\)\/i\.test\(s\)/.test(ea))
      throw new Error('safeHref 白名单不对（http(s)/mailto）');
    if (!/safeHref\(e\.sourceUrl\) \|\| safeHref\(e\.link\)/.test(ea))
      throw new Error('OpenButton 没过 safeHref');
    const rv =
      fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8') +
      fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.body.tsx'), 'utf8');
    if (!/import \{ ArtActions \} from '\.\.\/ui\/EntryActions(?:\.tsx)?'/.test(rv))
      throw new Error('阅读页应复用 safeHref');
    if (!/import \{ safeHref \} from '\.\.\/ui\/EntryActions(?:\.tsx)?'/.test(rv))
      throw new Error('正文渲染层应复用 safeHref');
    if (/function safeHref\(/.test(rv)) throw new Error('阅读页不该再各写一份 safeHref');
    if (!/safeHref\(n\.href\)/.test(rv)) throw new Error('正文链接没过 safeHref');
    const ai = fs.readFileSync(path.join(root, 'src', 'ai', 'AiView.parts.tsx'), 'utf8');
    if (!/import \{ CopyIconButton, safeHref \} from '\.\.\/ui\/EntryActions(?:\.tsx)?'/.test(ai))
      throw new Error('日报应复用 safeHref');
    if (!/safeHref\(e\.link\) \? \(?[\s\S]{0,20}?<a/.test(ai))
      throw new Error('日报「打开」链接没过 safeHref 兜底');
  });
  t('P2 输入上限与注入面：feeds 串≤4000，搜索 ILIKE 转义 \\\\ % _', () => {
    const root = path.join(__dirname, '..', '..');
    const c = fs.readFileSync(
      path.join(root, '..', '..', 'packages', 'contract', 'src', 'endpoints.ts'),
      'utf8',
    );
    if (!/feeds: z\.string\(\)\.max\(4000\)\.optional\(\)/.test(c))
      throw new Error('feeds 串缺上限（超长 URL 打爆服务端）');
    const eq = fs.readFileSync(
      path.join(root, '..', 'server', 'src', 'lib', 'entriesQuery.ts'),
      'utf8',
    );
    if (!/kw\.replace\(\/\[\\\\%_\]\/g, \(c\) => '\\\\' \+ c\)/.test(eq))
      throw new Error('搜索词没转义 ILIKE 通配符（\\ % _）');
    if (!/const pat = `%\$\{esc\}%`/.test(eq)) throw new Error('ILIKE 模式应基于转义后的词构造');
  });
  t('P3 闸门不误开：输入框/文本域/可编辑区里敲滚动键不算滚列表', () => {
    const root = path.join(__dirname, '..', '..');
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    if (
      !/t\.tagName === 'INPUT' \|\| t\.tagName === 'TEXTAREA' \|\| t\.isContentEditable/.test(cards)
    ) {
      throw new Error('手势闸门没跳过可编辑目标（在搜索框敲空格会误开闸）');
    }
  });
  t('P3 错误态说人话：错误空态 / 底部重试条都显示具体原因', () => {
    const root = path.join(__dirname, '..', '..');
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.parts.tsx'), 'utf8');
    if (!/st\.loadMoreErrMsg\s*\?\s*`数据加载失败：\$\{st\.loadMoreErrMsg\}`/.test(cards))
      throw new Error('错误空态没带具体原因');
    if (!/加载失败\{st\.loadMoreErrMsg \? `：\$\{st\.loadMoreErrMsg\}`/.test(cards))
      throw new Error('底部重试条没带具体原因');
    const feeds = fs.readFileSync(path.join(root, 'src', 'core', 'feeds.ts'), 'utf8');
    if (!/state\.loadMoreErrMsg = errText\(err\)/.test(feeds))
      throw new Error('失败时没记下译好的中文原因');
  });
  t('P3 文案收尾：搜索占位符说清范围、页脚品牌名统一', () => {
    const root = path.join(__dirname, '..', '..');
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    if (cards.indexOf('搜索名称、描述或正文…') < 0) throw new Error('卡片页搜索占位符未更新');
    if (cards.indexOf('笺川 · FeedLore') < 0) throw new Error('卡片页页脚品牌名未统一');
    const rv = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    if (rv.indexOf('搜索标题、描述或正文…') < 0) throw new Error('文章页搜索占位符未更新');
  });

  // 骨架态
  w.feedlore.state.loading = true;
  w.feedlore.state.entries = [];
  cardsTick();
  await sleep(30);
  t('骨架态：骨架张数与首屏批量 firstPageSize 一致（不再固定 8 张）', () => {
    if (!C('#skeleton')) throw new Error('无骨架');
    const want = w.feedlore.firstPageSize();
    if (CA('#skeleton .sk-card').length !== want)
      throw new Error('骨架数 ' + CA('#skeleton .sk-card').length + '，期望 ' + want);
  });
  w.feedlore.state.loading = false;
  w.feedlore.state.entries = miniEntriesAll();
  cardsTick();
  await sleep(30);

  // 空态
  w.feedlore.state.feedList = [];
  w.feedlore.state.entries = [];
  cardsTick();
  await sleep(30);
  t('空态：无订阅源提示 + 直达数据源的按钮', () => {
    if (!C('#empty')) throw new Error('无空态');
    if (C('#empty').textContent.indexOf('还没有订阅源') < 0)
      throw new Error('文案: ' + C('#empty').textContent);
    const btn = C('#empty .empty-action');
    if (!btn) throw new Error('空态缺动作按钮');
    if (btn.textContent.trim() !== '添加订阅源') throw new Error('按钮文案: ' + btn.textContent);
  });
  // 翻页失败：列表底部留住错误与重试，而不是只闪一下 toast
  w.feedlore.state.loadMoreErr = true;
  cardsTick();
  await sleep(30);
  t('翻页失败：列表底部出现重试', () => {
    const box = C('.loadmore-wrap .load-retry');
    if (!box) throw new Error('缺重试块');
    if (!box.querySelector('button')) throw new Error('缺重试按钮');
  });
  w.feedlore.state.loadMoreErr = false;
  cardsTick();
  await sleep(30);

  // ---- 窄屏频道抽屉（v1.3.10）：卡片页改成与文章页同一套「标题栏 + 抽屉」----
  w.feedlore.state.feedList = [
    {
      id: '1',
      title: '例子星球',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 12,
      unreadCount: 5,
      groupName: '科技',
    },
    {
      id: '2',
      title: 'demo',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 4,
      unreadCount: 2,
      groupName: '',
    },
  ];
  w.feedlore.state.feedMeta = { total: 2, enabled: 2, cardEnabled: 2 };
  w.feedlore.state.feedFilter = null;
  w.feedlore.state.entries = miniEntriesAll();
  cardsTick();
  await sleep(40);

  t('标题栏：频道开关 / 标题 / 放大镜三件套齐全', () => {
    if (!C('#cardsMenuBtn')) throw new Error('缺「频道」开关');
    if (!C('#cardsSearchToggle')) throw new Error('缺放大镜');
    if (!C('.cards-title')) throw new Error('缺标题');
    if (!C('.cards-head').contains(C('#cardsMenuBtn'))) throw new Error('「频道」不在标题栏里');
  });

  t('频道抽屉：默认收起，点「频道」打开、再点收起', () => {
    if (!C('#cardsSide')) throw new Error('缺抽屉容器');
    if (w.document.body.classList.contains('cards-drawer-open')) throw new Error('默认就打开了');
    C('#cardsMenuBtn').click();
    if (!w.document.body.classList.contains('cards-drawer-open')) throw new Error('点了没打开');
    C('#cardsMenuBtn').click();
    if (w.document.body.classList.contains('cards-drawer-open')) throw new Error('再点没收起');
  });

  t('频道抽屉：计数按未读口径（全部 / 频道 / 分组），总量留在悬停提示', () => {
    const rows = CA('#cardsChannels .rd-ch');
    // 全部 + 2 个启用卡片的频道
    if (rows.length !== 3)
      throw new Error(
        '行数 ' + rows.length + '：' + rows.map((r) => r.getAttribute('data-feed')).join(','),
      );
    const all = rows.find((r) => r.getAttribute('data-feed') === '');
    if (!all || all.textContent.indexOf('全部频道') < 0) throw new Error('缺「全部频道」入口');
    if (!all.classList.contains('active')) throw new Error('未选中时「全部频道」应高亮');
    const allN = all.querySelector('.rd-ch-n');
    if (!allN || allN.textContent !== '7')
      throw new Error('「全部频道」应显示未读总数 7：' + all.textContent);
    if (allN.getAttribute('title') !== '7 条未读 / 共 16 条资源')
      throw new Error('总量提示: ' + allN.getAttribute('title'));
    const f1 = rows.find((r) => r.getAttribute('data-feed') === '1');
    if (!f1) throw new Error('缺频道 1');
    const f1N = f1.querySelector('.rd-ch-n');
    if (!f1N || f1N.textContent !== '5') throw new Error('频道行应显示未读 5：' + f1.textContent);
    if (f1N.getAttribute('title') !== '5 条未读 / 共 12 条')
      throw new Error('频道总量提示: ' + f1N.getAttribute('title'));
    const g = CA('#cardsChannels .rd-ch-group').find(
      (el) => el.getAttribute('data-group') === '科技',
    );
    const gN = g && g.querySelector('.rd-ch-n.hot');
    if (!gN || gN.textContent !== '5') throw new Error('分组应显示未读汇总 5');
    if (!CA('#cardsChannels .rd-ch-group').length) throw new Error('有分组时应画组头');
  });

  t('频道抽屉：点频道 → 按该频道过滤并收起抽屉', () => {
    C('#cardsMenuBtn').click();
    CA('#cardsChannels .rd-ch')
      .find((r) => r.getAttribute('data-feed') === '1')
      .click();
    const fed = w.feedlore.state.feedFilter;
    if (String(fed) !== '1') throw new Error('未按频道过滤：' + fed);
    if (w.document.body.classList.contains('cards-drawer-open')) throw new Error('选完应自动收起');
  });
  await sleep(40);
  w.feedlore.state.feedFilter = null;
  w.feedlore.state.entries = miniEntriesAll();
  cardsTick();
  await sleep(30);

  t('频道抽屉：关闭按钮与遮罩都能收起', () => {
    C('#cardsMenuBtn').click();
    C('#cardsSideClose').click();
    if (w.document.body.classList.contains('cards-drawer-open')) throw new Error('关闭按钮没生效');
    C('#cardsMenuBtn').click();
    C('#cardsMask').click();
    if (w.document.body.classList.contains('cards-drawer-open')) throw new Error('点遮罩没生效');
  });

  t('频道抽屉：添加频道 → 收起并打开数据源设置', () => {
    const before = callsOf('readerOpenSource').length;
    C('#cardsMenuBtn').click();
    C('#cardsChannels .rd-ch-add').click();
    if (w.document.body.classList.contains('cards-drawer-open')) throw new Error('没收起');
    if (callsOf('readerOpenSource').length === before) throw new Error('未打开数据源设置');
  });

  // ============ 阅读页（P3c React 化） ============
  adminFlag = true;
  w.feedlore.state.tab = 'reader';
  w.feedlore.state.feedList = [
    {
      id: '1',
      title: '例子星球',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 12,
      unreadCount: 3,
      groupName: '科技',
    },
    {
      id: '2',
      title: 'demo',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 4,
      unreadCount: 0,
      groupName: '',
    },
  ];
  w.feedlore.state.groupOrder = ['科技'];
  w.feedlore.state.rdFlags = { total: 2, unread: 1, favorite: 1 };
  const readerEl = w.document.createElement('div');
  w.document.body.appendChild(readerEl);
  __mountReader(readerEl);
  readerSetEntries(READER_ENTRIES());
  await sleep(60);
  const R = (sel) => readerEl.querySelector(sel);
  const RA = (sel) => [...readerEl.querySelectorAll(sel)];

  t('阅读页渲染：侧栏 + 头部 + 列表 + 条目', () => {
    if (!R('#readerChannels')) throw new Error('无频道侧栏');
    if (RA('#readerChannels .rd-ch').length !== 7)
      throw new Error('频道项 ' + RA('#readerChannels .rd-ch').length); // 3 范围 + 关注 + 屏蔽 + 2 频道
    if (RA('#readerChannels .rd-ch-group').length !== 2)
      throw new Error('分组行 ' + RA('#readerChannels .rd-ch-group').length); // 科技 + 未分组
    if (!R('#readerChannels .rd-ch-sep')) throw new Error('无分隔');
    if (!R('#readerChannels .rd-ch-add')) throw new Error('无添加频道');
    if (RA('#readerList .art-item').length !== 2)
      throw new Error('条目 ' + RA('#readerList .art-item').length);
    if (R('#readerSideN').textContent !== '2 个')
      throw new Error('sideN: ' + R('#readerSideN').textContent);
  });

  // 频道内搜索回归：groupsView 曾引用下方才声明的 titleOf（const 箭头函数 → 暂时性死区），
  // 搜索词一非空就抛 ReferenceError；引入错误边界前 React 会卸掉整个 ReaderView 根（白屏），
  // 现在降级为 fallback。断言过滤结果本身 —— 无论白屏还是 fallback，这里都必然红。
  setInput('#readerChannels .rd-ch-search-input', '例子');
  await waitFor(() => RA('#readerChannels .rd-ch[data-feed]').length === 1, 800);
  t('频道搜索：按名过滤频道、隐藏空分组，不再抛 TDZ', () => {
    const feeds = RA('#readerChannels .rd-ch[data-feed]');
    if (feeds.length !== 1) throw new Error('命中频道数 ' + feeds.length);
    if (feeds[0].getAttribute('data-feed') !== '1')
      throw new Error('命中频道 id ' + feeds[0].getAttribute('data-feed'));
    if (RA('#readerChannels .rd-ch-group').length !== 1)
      throw new Error('空分组未隐藏: ' + RA('#readerChannels .rd-ch-group').length);
    if (R('#readerChannels .rd-ch-empty')) throw new Error('有结果时不该显示空态');
    if (RA('#readerChannels .rd-ch[data-scope]').length !== 3) throw new Error('范围行被搜索误删');
    if (!R('#readerChannels .rd-ch[data-watch="block"]')) throw new Error('屏蔽行被搜索误删');
  });
  setInput('#readerChannels .rd-ch-search-input', 'zzz');
  await waitFor(() => !!R('#readerChannels .rd-ch-empty'), 800);
  t('频道搜索：无命中显示空态且频道行全清', () => {
    if (RA('#readerChannels .rd-ch[data-feed]').length !== 0) throw new Error('仍有频道行');
    if (!R('#readerChannels .rd-ch-empty')) throw new Error('无空态');
  });
  setInput('#readerChannels .rd-ch-search-input', '');
  await waitFor(() => RA('#readerChannels .rd-ch[data-feed]').length === 2, 800);
  t('频道搜索：清空后恢复全部频道与分组', () => {
    if (RA('#readerChannels .rd-ch[data-feed]').length !== 2) throw new Error('频道未恢复');
    if (RA('#readerChannels .rd-ch-group').length !== 2)
      throw new Error('分组未恢复: ' + RA('#readerChannels .rd-ch-group').length);
    if (R('#readerChannels .rd-ch-empty')) throw new Error('空态未清除');
  });
  t('标题与工具按钮显隐', () => {
    if (R('#readerTitle').textContent !== '全部文章')
      throw new Error('title: ' + R('#readerTitle').textContent);
    if (R('#readerAccLabel').textContent !== '单篇')
      throw new Error('accLabel: ' + R('#readerAccLabel').textContent);
    if (R('#readerReadAllBtn').hidden) throw new Error('有未读，应显示「全部已读」');
    if (!R('#readerCollapseAll').hidden) throw new Error('未展开时「全部收起」应隐藏');
  });
  t('键盘光标已移除：条目不再渲染 .kbd-cursor 高亮，state 无 rdCursor', () => {
    readerTick();
    if (R('.art-item.kbd-cursor')) throw new Error('不应再有 .kbd-cursor 高亮');
    if (w.feedlore.state.rdCursor !== undefined) throw new Error('state 不应再有 rdCursor');
  });
  t('列表项内容与状态类', () => {
    const it1 = R('#readerList .art-item[data-id="r1"]');
    if (!it1.classList.contains('is-unread')) throw new Error('r1 应未读');
    if (it1.querySelector('.art-title').textContent !== '文章一') throw new Error('标题');
    if (it1.querySelector('.src-pill').textContent !== '例子星球')
      throw new Error('来源短名: ' + it1.querySelector('.src-pill').textContent);
    const it2 = R('#readerList .art-item[data-id="r2"]');
    if (!it2.classList.contains('is-read') || !it2.classList.contains('is-fav'))
      throw new Error('r2 状态类不符');
  });
  t('条目行首带展开箭头（sprite #i-chevron-right）', () => {
    for (const it of RA('#readerList .art-item')) {
      const caret = it.querySelector('.art-caret use');
      if (!caret || caret.getAttribute('href') !== '#i-chevron-right')
        throw new Error((it.dataset.id || '?') + ' 缺展开箭头');
    }
  });
  // 两套密度默认都是紧凑：文章列表一开始就是单行卡，不渲染摘要 / 缩略图
  t('默认紧凑：文章列表初始为单行卡片，不渲染摘要与缩略图', () => {
    const items = RA('#readerList .art-item');
    if (!items.length) throw new Error('列表为空');
    for (const it of items) {
      if (!it.classList.contains('is-line'))
        throw new Error((it.dataset.id || '?') + ' 默认未收成单行');
      if (it.querySelector('.art-thumb, .art-sum'))
        throw new Error((it.dataset.id || '?') + ' 默认紧凑不该有图或摘要');
    }
  });
  w.feedlore.setAppearance('listDensity', 'cozy');
  // 改密度会整列重绘；并行跑全仓测试时 40ms 可能赶在 React 提交前到期，等条件而非等时间。
  await waitFor(
    () =>
      !!R('#readerList .art-item[data-id="r1"] .art-thumb img') &&
      !!R('#readerList .art-item[data-id="r1"] .art-sum'),
    2000,
  );
  // 缩略图（v2.5.0 行式重构）：列表接口本来就带 image，有图才渲染，没有就不留灰框
  t('缩略图：只在条目带 image 时渲染，走代理地址与宽度变体', () => {
    const it1 = R('#readerList .art-item[data-id="r1"]');
    const img = it1.querySelector('.art-thumb img');
    if (!img) throw new Error('有 image 的条目缺缩略图');
    if (img.getAttribute('src') !== READER_ENTRIES()[0].image)
      throw new Error('src 不是条目给的 image');
    if (!img.getAttribute('srcset')) throw new Error('缩略图缺 srcset（应走 200/400 宽度变体）');
    if (!img.getAttribute('loading')) throw new Error('缩略图应懒加载');
    if (it1.className.indexOf('has-thumb') < 0)
      throw new Error('缺 has-thumb：动作按钮会直接压在亮图上');
    const it2 = R('#readerList .art-item[data-id="r2"]');
    if (it2.querySelector('.art-thumb')) throw new Error('没有 image 的条目不该出现空图框');
    if (it2.className.indexOf('has-thumb') >= 0) throw new Error('无图条目不该带 has-thumb');
  });

  // 外观 → 文章密度：改的是 DOM 结构，不是纯 CSS
  t('舒适密度：条目带 desc 就渲染摘要，带 image 就渲染缩略图', () => {
    const it1 = R('#readerList .art-item[data-id="r1"]');
    const sum = it1.querySelector('.art-sum');
    if (!sum) throw new Error('舒适密度缺摘要');
    if (sum.textContent !== READER_ENTRIES()[0].desc)
      throw new Error('摘要文案: ' + sum.textContent);
    if (!it1.classList.contains('has-sum')) throw new Error('缺 has-sum（标题要收到两行）');
    if (!it1.querySelector('.art-thumb')) throw new Error('舒适密度缺缩略图');
    if (R('#readerList .art-item[data-id="r2"] .art-sum'))
      throw new Error('无 desc 的条目不该有摘要');
  });
  w.feedlore.setAppearance('listDensity', 'compact');
  await sleep(40);
  t('紧凑密度 → 条目收成单行，不渲染缩略图与摘要', () => {
    const items = RA('#readerList .art-item');
    if (!items.length) throw new Error('列表为空');
    for (const it of items) {
      if (!it.classList.contains('is-line')) throw new Error(it.dataset.id + ' 未收成单行');
      if (!it.querySelector('.art-meta')) throw new Error(it.dataset.id + ' 单行模式丢了来源/时间');
      if (it.querySelector('.art-thumb, .art-sum'))
        throw new Error(it.dataset.id + ' 紧凑模式不该有图或摘要');
      if (it.classList.contains('has-thumb') || it.classList.contains('has-sum'))
        throw new Error(it.dataset.id + ' 紧凑模式不该带 has-thumb / has-sum');
    }
    if (R('#readerList .art-item[data-id="r1"] .art-title').textContent !== '文章一')
      throw new Error('标题被单行模式弄丢');
  });
  w.feedlore.setAppearance('listDensity', 'cozy');
  // 改密度会整列重绘；并行跑全仓测试时 40ms 可能赶在 React 提交前到期，等条件而非等时间。
  await waitFor(
    () =>
      !!R('#readerList .art-item[data-id="r1"] .art-thumb img') &&
      !!R('#readerList .art-item[data-id="r1"] .art-sum'),
    2000,
  );
  t('切回舒适：单行模式退出，缩略图与摘要回来', () => {
    const it1 = R('#readerList .art-item[data-id="r1"]');
    if (it1.classList.contains('is-line')) throw new Error('还有条目停在单行模式');
    if (!it1.querySelector('.art-thumb')) throw new Error('缩略图未回来');
    if (!it1.querySelector('.art-sum')) throw new Error('摘要未回来');
  });

  // 横滑频道条已移除：手机端的频道树只在抽屉里，头部不再铺标签带
  t('频道条已移除：文章页头部不再渲染 .chan-tabs', () => {
    if (R('.chan-tabs')) throw new Error('文章页仍渲染横滑频道条');
  });
  t('频道条已移除：卡片页头部也不再渲染 .chan-tabs', () => {
    if (document.querySelectorAll('.chan-tabs').length !== 0) throw new Error('仍有横滑频道条残留');
  });

  // 已读回退：只有已读条目出现「标为未读」，未读条目不重复给入口
  t('标为未读入口只出现在已读条目', () => {
    if (!R('#readerList .art-item[data-id="r2"] .art-unread'))
      throw new Error('已读条目缺「标为未读」');
    if (R('#readerList .art-item[data-id="r1"] .art-unread'))
      throw new Error('未读条目不该有「标为未读」');
  });

  // 卡片页跳过来的那条：高亮类只跟着 state.rdFlashId 走（React 每帧重写 className）
  t('默认无高亮：列表里没有 is-flash', () => {
    if (document.querySelectorAll('#readerList .art-item.is-flash').length !== 0)
      throw new Error('不该有高亮');
  });
  w.feedlore.state.rdFlashId = 'r1';
  readerTick();
  await sleep(40);
  t('rdFlashId 只点亮对应文章框', () => {
    const on = [...document.querySelectorAll('#readerList .art-item.is-flash')];
    if (on.length !== 1) throw new Error('高亮项数 ' + on.length);
    if (on[0].getAttribute('data-id') !== 'r1')
      throw new Error('高亮了 ' + on[0].getAttribute('data-id'));
  });
  w.feedlore.state.rdFlashId = null;
  readerTick();
  await sleep(40);
  t('rdFlashId 清空后高亮消失', () => {
    if (document.querySelectorAll('#readerList .art-item.is-flash').length !== 0)
      throw new Error('高亮未清除');
  });

  // 搜索框非受控：外部（jumpToFeed 跳过来时）改 rdQ 必须把框刷回去，否则旧关键词还挂在框上
  w.feedlore.state.rdQ = '旧关键词';
  readerTick();
  await sleep(40);
  t('外部改 rdQ → 搜索框跟随、清除键出现', () => {
    if (R('#readerSearch').value !== '旧关键词')
      throw new Error('框里还是 ' + JSON.stringify(R('#readerSearch').value));
    if (R('.reader-search-clear').hidden) throw new Error('清除键应显示');
  });
  w.feedlore.state.rdQ = '';
  readerTick();
  await sleep(40);
  t('外部清空 rdQ → 搜索框一起清空（跳转过来的路径靠这条）', () => {
    if (R('#readerSearch').value !== '')
      throw new Error('框里残留 ' + JSON.stringify(R('#readerSearch').value));
    if (!R('.reader-search-clear').hidden) throw new Error('清除键应隐藏');
  });

  // 展开 → 正文
  R('#readerList .art-item[data-id="r1"] .art-head').click();
  await sleep(40);
  t('展开：readerToggleArt + 正文段落/标签/操作', () => {
    if (!callsOf('readerToggleArt').some((c) => c[1] === 'r1'))
      throw new Error('未调用 readerToggleArt');
    const it1 = R('#readerList .art-item[data-id="r1"]');
    if (!it1.classList.contains('open')) throw new Error('未加 open');
    const body = it1.querySelector('.art-body');
    if (body.hidden) throw new Error('正文应显示');
    if (!body.querySelector('.art-inner')) throw new Error('无 art-inner');
    if (body.querySelectorAll('.art-text p').length !== 2)
      throw new Error('段落数 ' + body.querySelectorAll('.art-text p').length);
    if (!body.querySelector('.art-tags .mini-tag')) throw new Error('无标签');
    if (!body.querySelector('.art-actions .btn-open')) throw new Error('无打开按钮');
    if (!body.querySelector('.art-actions .btn-copy')) throw new Error('无复制按钮');
    // 展开后正文自己会出图：列表缩略图让位，不重复占位
    if (it1.querySelector('.art-thumb')) throw new Error('展开态不该再显示列表缩略图');
    // 短正文（10 字）不该折叠：折叠只对「一屏放不下」的文章有意义
    if (body.querySelector('.art-clip')) throw new Error('短正文不该折叠');
  });
  t('展开后「全部收起」出现', () => {
    if (R('#readerCollapseAll').hidden) throw new Error('应显示');
  });

  // 前后篇导航已移除（v1.7.1）：键盘 j/k 是唯一的「上一篇 / 下一篇」通道
  t('前后篇导航已移除：正文底部不再有 .art-nav', () => {
    if (R('#readerList .art-item .art-nav')) throw new Error('不应再有 .art-nav');
    if (CA('#readerList .art-nav-btn').length) throw new Error('不应再有 .art-nav-btn');
  });

  // 正文标签 → 文章页就地筛选（不再跳卡片页）
  R('#readerList .art-item[data-id="r1"] .art-tags .mini-tag').click();
  await sleep(30);
  t('正文标签 → readerSetTag(tag, false) 就地筛', () => {
    if (!callsOf('readerSetTag').some((c) => c[1] === '标签A' && c[2] === false))
      throw new Error('未触发或带了 AI 标记');
  });

  // AI 标签组 → 必须带 ai=true，不能和手动标签共用一条筛选链路
  R('#readerList .art-item[data-id="r1"] .art-tags-ai .mini-tag-ai').click();
  await sleep(30);
  t('AI 标签 → readerSetTag(tag, true) 独立筛选', () => {
    if (!callsOf('readerSetTag').some((c) => c[1] === 'AI标签A' && c[2] === true))
      throw new Error('AI 标签未带 ai=true');
  });
  t('文章页点标签就地重拉、不跳卡片页', () => {
    const root = path.join(__dirname, '..', '..');
    const rd = fs
      .readFileSync(path.join(root, 'src', 'core', 'reader.view.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    const body = rd.slice(
      rd.indexOf('export function readerSetTag'),
      rd.indexOf('/* ---------- 图片灯箱'),
    );
    if (!/loadReader\(\{ reset: true \}\)/.test(body))
      throw new Error('点标签没触发 loadReader(reset)');
    if (!/state\.rdTag = ai \? null : next/.test(body)) throw new Error('未区分 AI 标签');
    if (
      !/if \(next\) \{[\s\S]*?state\.rdScope = 'all'[\s\S]*?state\.rdFeedId = null[\s\S]*?state\.rdGroup = null[\s\S]*?state\.rdWatch = null/.test(
        body,
      )
    ) {
      throw new Error('点标签没让频道 / 分组 / 关注视图 / 未读·收藏范围让位');
    }
    if (/switchView\(/.test(body)) throw new Error('文章页点标签不应跳卡片页');
  });

  // 收藏
  R('#readerList .art-item[data-id="r1"] .art-star[data-fav]').click();
  await sleep(30);
  t('收藏按钮 → readerToggleFav + 卡片加 is-fav', () => {
    if (!callsOf('readerToggleFav').some((c) => c[1] === 'r1')) throw new Error('未触发');
    if (!R('#readerList .art-item[data-id="r1"]').classList.contains('is-fav'))
      throw new Error('未标记收藏');
  });

  // 收起
  R('#readerList .art-item[data-id="r1"] .art-head').click();
  await sleep(30);
  t('再点收起：open 移除 + 正文隐藏 + 缩略图回来', () => {
    const it1 = R('#readerList .art-item[data-id="r1"]');
    if (it1.classList.contains('open')) throw new Error('仍 open');
    if (!it1.querySelector('.art-body').hidden) throw new Error('正文应隐藏');
    if (!it1.querySelector('.art-thumb')) throw new Error('收起后缩略图应回来');
  });

  /* 长文（v2.5.2 起不再折叠）：一次铺开全文，退出靠标题行吸顶的「收起这篇」——
     不再要求先点一次「展开全文」才能读完。 */
  readerBodyMode = 'long';
  w.feedlore.state.rdBody.delete('r1');
  R('#readerList .art-item[data-id="r1"] .art-head').click();
  await sleep(40);
  t('长文一次铺开：没有折叠容器，也没有「展开全文」这一步', () => {
    const it1 = R('#readerList .art-item[data-id="r1"]');
    if (it1.querySelector('.art-clip') || it1.querySelector('.art-more-btn'))
      throw new Error('还在折叠');
    if (it1.querySelectorAll('.art-text p').length !== 30)
      throw new Error('段落数 ' + it1.querySelectorAll('.art-text p').length);
  });
  t('长文：标题行有「收起这篇」，滚几屏后仍然够得着', () => {
    const btn = R('#readerList .art-item[data-id="r1"] .art-collapse');
    if (!btn) throw new Error('缺收起按钮');
    if (btn.getAttribute('aria-label') !== '收起这篇') throw new Error('可访问名缺失');
  });
  const toggleBefore = callsOf('readerToggleArt').length;
  R('#readerList .art-item[data-id="r1"] .art-collapse').click();
  await sleep(40);
  t('「收起这篇」→ readerToggleArt 整条收起，正文不再占高', () => {
    if (callsOf('readerToggleArt').length !== toggleBefore + 1) throw new Error('未触发收起');
    if (w.feedlore.state.rdExpanded.has('r1')) throw new Error('仍展开');
    const it1 = R('#readerList .art-item[data-id="r1"]');
    if (it1.classList.contains('open')) throw new Error('仍 open');
    if (!it1.querySelector('.art-body').hidden) throw new Error('正文应隐藏');
  });
  readerBodyMode = 'v1';
  w.feedlore.state.rdBody.delete('r1');
  // bodyVersion 2：结构化正文（标题 / 链接 / 列表 / 引用 / 代码 / 图片）
  readerBodyMode = 'rich';
  w.feedlore.state.rdBody.delete('r1');
  R('#readerList .art-item[data-id="r1"] .art-head').click();
  await sleep(40);
  t('v2 正文：标题 / 链接 / 列表 / 引用 / 代码 / 图片都按语义渲染', () => {
    const body = R('#readerList .art-item[data-id="r1"] .art-body');
    if (!body.querySelector('.art-rich')) throw new Error('未走 v2 渲染路径');
    const h2 = body.querySelector('.art-rich .art-h2');
    if (!h2 || h2.textContent !== '小节标题') throw new Error('标题未渲染');
    const a = body.querySelector('.art-link');
    if (!a || a.getAttribute('href') !== 'https://example.com/x') throw new Error('正文链接未渲染');
    if (a.getAttribute('target') !== '_blank' || !a.getAttribute('rel').includes('noopener'))
      throw new Error('正文链接缺新窗口 / rel');
    if (!body.querySelector('.art-rich ul.art-list > li')) throw new Error('列表未渲染');
    const quote = body.querySelector('.art-rich blockquote.art-quote');
    if (!quote || quote.textContent !== '引用') throw new Error('引用未渲染');
    const code = body.querySelector('.art-rich pre.art-pre code');
    if (!code || code.textContent !== 'const a = 1;') throw new Error('代码块未渲染');
    const img = body.querySelector('.art-rich .art-img');
    if (
      !img ||
      img.getAttribute('src') !== '/api/img?u=' + encodeURIComponent('https://img.example/b.png')
    )
      throw new Error('图片未走代理');
    const th = body.querySelector('.art-rich .art-table-wrap table.art-table thead th');
    if (!th || th.textContent !== '名称') throw new Error('表格表头未渲染');
    if (!body.querySelector('.art-rich .art-table tbody td')) throw new Error('表格数据行未渲染');
    const fig = body.querySelector('.art-rich figure.art-figure');
    if (!fig) throw new Error('图注块未渲染');
    const figImg = fig.querySelector('.art-img');
    if (
      !figImg ||
      figImg.getAttribute('src') !==
        '/api/img?u=' + encodeURIComponent('https://img.example/fig.png')
    )
      throw new Error('图注图片未走代理');
    if (!fig.querySelector('figcaption.art-caption') || !fig.textContent.includes('图注文字'))
      throw new Error('图注文字未渲染');
    if (body.querySelector('.art-rich script, .art-rich iframe'))
      throw new Error('不应出现 HTML 注入节点');
  });
  R('#readerList .art-item[data-id="r1"] .art-head').click();
  await sleep(30);
  readerBodyMode = 'v1';
  w.feedlore.state.rdBody.delete('r1');

  // 范围切换
  RA('#readerChannels .rd-ch')[1].click();
  await sleep(30);
  t('范围切换 → readerSetScope(unread) + 高亮', () => {
    if (!callsOf('readerSetScope').some((c) => c[1] === 'unread')) throw new Error('未触发');
    if (!RA('#readerChannels .rd-ch')[1].classList.contains('active')) throw new Error('未高亮');
  });

  // v1.6.0-test5：关注 / 屏蔽虚拟视图行 —— 关注与范围行同排，屏蔽置底（最后一个 .rd-ch）
  t('频道栏：关注 / 屏蔽虚拟视图行', () => {
    const watchRow = R('#readerChannels .rd-ch[data-watch="watch"]');
    const blockRow = R('#readerChannels .rd-ch[data-watch="block"]');
    if (!watchRow || !blockRow) throw new Error('缺关注/屏蔽行');
    const all = RA('#readerChannels .rd-ch');
    if (all[all.length - 1] !== blockRow) throw new Error('屏蔽行不在底部');
    if (all.indexOf(watchRow) !== 3) throw new Error('关注行应紧跟三个范围行');
  });
  R('#readerChannels .rd-ch[data-watch="watch"]').click();
  await sleep(30);
  t('关注行 → readerSetWatch(watch) + 高亮', () => {
    if (!callsOf('readerSetWatch').some((c) => c[1] === 'watch')) throw new Error('未触发');
    if (!R('#readerChannels .rd-ch[data-watch="watch"]').classList.contains('active'))
      throw new Error('未高亮');
    if (R('#readerTitle').textContent !== '关注')
      throw new Error('标题: ' + R('#readerTitle').textContent);
  });
  t('标注：关注视图下范围行不再跟着高亮', () => {
    if (RA('#readerChannels .rd-ch[data-scope]').some((x) => x.classList.contains('active'))) {
      throw new Error('关注视图下范围行仍高亮（两行同时 active 会误导）');
    }
  });
  t('关注视图强制忽略未读范围（rdScope → all）', () => {
    if (w.feedlore.state.rdScope !== 'all') throw new Error('rdScope: ' + w.feedlore.state.rdScope);
  });
  R('#readerChannels .rd-ch[data-watch="watch"]').click();
  await sleep(30);
  t('再点关注行 → 退出聚合视图并还原进入前的未读范围', () => {
    if (R('#readerChannels .rd-ch[data-watch="watch"]').classList.contains('active'))
      throw new Error('仍高亮');
    if (w.feedlore.state.rdScope !== 'unread')
      throw new Error('rdScope 未还原: ' + w.feedlore.state.rdScope);
  });

  // 计数单位：不封顶，k / w 压缩（超过 1 万走 w）；tooltip 保留精确值
  {
    const st = w.feedlore.state;
    const oldFlags = st.rdFlags;
    const oldFeeds = st.feedList;
    st.rdFlags = { total: 12000, unread: 12000, favorite: 0, watching: 12000, blocked: 12000 };
    st.feedList = [
      {
        id: 9001,
        title: '大频道',
        groupName: '',
        unreadCount: 1200,
        entryCount: 1500,
        enabled: true,
      },
      {
        id: 9002,
        title: '超载频道',
        groupName: '大组',
        unreadCount: 12000,
        entryCount: 12000,
        enabled: true,
      },
    ];
    readerTick();
    await sleep(30);
    t('侧栏计数按单位压缩（12000 → 1.2w，1200 → 1.2k），tooltip 精确', () => {
      const txt = (sel) => {
        const el = R(sel);
        return el ? el.textContent : null;
      };
      if (txt('#readerChannels .rd-ch[data-scope="all"] .rd-ch-n') !== '1.2w')
        throw new Error('全部文章: ' + txt('#readerChannels .rd-ch[data-scope="all"] .rd-ch-n'));
      if (txt('#readerChannels .rd-ch[data-watch="watch"] .rd-ch-n') !== '1.2w')
        throw new Error('关注: ' + txt('#readerChannels .rd-ch[data-watch="watch"] .rd-ch-n'));
      if (txt('#readerChannels .rd-ch[data-watch="block"] .rd-ch-n') !== '1.2w')
        throw new Error('屏蔽: ' + txt('#readerChannels .rd-ch[data-watch="block"] .rd-ch-n'));
      if (txt('#readerChannels .rd-ch-group[data-group="大组"] .rd-ch-n.hot') !== '1.2w')
        throw new Error(
          '分组: ' + txt('#readerChannels .rd-ch-group[data-group="大组"] .rd-ch-n.hot'),
        );
      const feedBadge = R('#readerChannels .rd-ch[data-feed="9001"] .rd-ch-n');
      if (!feedBadge || feedBadge.textContent !== '1.2k')
        throw new Error('频道: ' + (feedBadge && feedBadge.textContent));
      if (!(feedBadge.getAttribute('title') || '').includes('1200'))
        throw new Error('频道 tooltip 丢失精确值');
    });
    st.rdFlags = oldFlags;
    st.feedList = oldFeeds;
    readerTick();
    await sleep(30);
  }

  // 频道切换（按 data-feed 选真频道：前面插了「关注」虚拟行，索引会漂）
  R('#readerChannels .rd-ch[data-feed]').click();
  await sleep(30);
  t('频道切换 → readerSetFeed + 标题更新', () => {
    if (!callsOf('readerSetFeed').length) throw new Error('未触发');
    if (R('#readerTitle').textContent !== '例子星球')
      throw new Error('title: ' + R('#readerTitle').textContent);
  });

  // 搜索（去抖）
  setVal(R('#readerSearch'), '关键词');
  t('搜索清除按钮随输入即时出现（不等防抖返回）', () => {
    if (R('#readerSearchClear').hidden) throw new Error('应立刻显示');
  });
  await sleep(360);
  t('搜索：去抖后 readerSearch(q)', () => {
    if (!callsOf('readerSearch').some((c) => c[1] === '关键词'))
      throw new Error('未触发: ' + JSON.stringify(callsOf('readerSearch')));
  });
  t('搜索清除按钮出现（q 生效后）', () => {
    if (R('#readerSearchClear').hidden) throw new Error('应显示');
  });
  R('#readerSearchClear').click();
  await sleep(40);
  t('清除 → readerSearch("")', () => {
    if (!callsOf('readerSearch').some((c) => c[1] === '')) throw new Error('未触发');
  });

  // 高亮与相关度：搜索词命中条目标题时只包文本节点，aria-label 仍读原文
  setVal(R('#readerSearch'), '文章一');
  await sleep(360);
  t('阅读页搜索：命中高亮 + 相关度标注，aria-label 不被富文本污染', () => {
    const marks = RA('#readerList .art-title mark.hl');
    if (marks.length !== 1 || marks[0].textContent !== '文章一')
      throw new Error('高亮 ' + marks.map((m) => m.textContent).join(','));
    const head = R('#readerList .art-head');
    if (!head || head.getAttribute('aria-label').indexOf('文章一') < 0)
      throw new Error('aria-label 丢了原文');
    if (!RA('.list-count .count-chip').some((n) => n.textContent.indexOf('按相关度排序') >= 0))
      throw new Error('阅读页没标出相关度排序');
  });
  R('#readerSearchClear').click();
  await sleep(40);

  // 空态（未读）
  w.feedlore.state.rdScope = 'unread';
  w.feedlore.state.rdFeedId = null;
  w.feedlore.state.rdGroup = null;
  w.feedlore.state.rdWatch = null;
  w.feedlore.state.rdQ = '';
  readerSetEntries([]);
  await sleep(30);
  t('空态文案（未读）', () => {
    if (R('#readerEmpty').hidden) throw new Error('空态应显示');
    if (!R('#readerEmpty').classList.contains('state-block'))
      throw new Error('空态应收口到 StateBlock 外壳');
    if (R('#readerEmpty').textContent.indexOf('没有未读文章了') < 0)
      throw new Error(R('#readerEmpty').textContent);
  });
  // 空态（读取失败）
  w.feedlore.state.rdReadError = true;
  w.feedlore.state.rdReadErrorMsg = '加载失败：HTTP 500';
  readerSetEntries([]);
  await sleep(30);
  t('空态文案（读取失败）+ 重试按钮', () => {
    if (R('#readerEmpty').textContent.indexOf('加载失败：HTTP 500') < 0)
      throw new Error(R('#readerEmpty').textContent);
    const btn = R('#readerEmpty .empty-action');
    if (!btn) throw new Error('错误空态缺重试按钮');
    if (btn.textContent.trim() !== '重试') throw new Error('按钮文案: ' + btn.textContent);
  });
  w.feedlore.state.rdReadError = false;

  // 切频道 / 分组时列表先清空、请求还在路上：不能把空态（含「加载失败 · 重试」）提前端出来
  w.feedlore.state.rdLoading = true;
  readerSetEntries([]);
  await sleep(30);
  t('加载中不出空态提示（等请求落地再判空）', () => {
    if (!R('#readerEmpty').hidden)
      throw new Error('加载中就显示了空态: ' + R('#readerEmpty').textContent);
    if (R('#readerMore').hidden) throw new Error('加载中应显示加载指示');
  });
  w.feedlore.state.rdLoading = false;
  readerSetEntries([]);
  await sleep(30);
  t('加载结束仍为空才提示空态', () => {
    if (R('#readerEmpty').hidden) throw new Error('加载完的空列表应显示空态');
  });

  // ============ 阅读页频道栏：分组折叠 + 拖宽（v1.4.0-test） ============
  w.feedlore.state.rdQ = '';
  w.feedlore.state.rdFeedId = null;
  w.feedlore.state.rdGroup = null;
  w.feedlore.state.rdCollapsedGroups = [];
  w.feedlore.state.readerSideWidth = 232;
  w.feedlore.state.feedList = [
    {
      id: '1',
      title: '例子星球',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 12,
      unreadCount: 3,
      groupName: '科技',
    },
    {
      id: '3',
      title: '科技二手',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 5,
      unreadCount: 2,
      groupName: '科技',
    },
    {
      id: '2',
      title: 'demo',
      customTitle: null,
      cardEnabled: true,
      enabled: true,
      entryCount: 4,
      unreadCount: 0,
      groupName: '',
    },
  ];
  w.feedlore.state.rdEntries = READER_ENTRIES();
  readerTick();
  await sleep(50);
  const feedRows = () => RA('#readerChannels .rd-ch[data-feed]');
  // 整行就是折叠开关（.rd-ch-group 带 data-group-fold），筛选让位给右端那枚漏斗
  const foldBtn = (g) => R(`#readerChannels .rd-ch-group[data-group-fold="${g}"]`);
  const filterBtn = (g) => R(`#readerChannels .rd-ch-filter[data-group-filter="${g}"]`);

  t('频道栏基线：两个分组 3 个频道全展开', () => {
    if (feedRows().length !== 3) throw new Error('频道行 ' + feedRows().length);
    if (RA('#readerChannels .rd-ch-group').length !== 2)
      throw new Error('组行 ' + RA('#readerChannels .rd-ch-group').length);
    if (RA('#readerChannels .rd-ch-filter').length !== 2)
      throw new Error('漏斗 ' + RA('#readerChannels .rd-ch-filter').length);
  });

  foldBtn('科技').click();
  await sleep(40);
  t('点组头整行：只收起该组的频道行，且不触发筛选', () => {
    if (!callsOf('readerToggleGroupCollapse').some((c) => c[1] === '科技'))
      throw new Error('未调用桥');
    if (callsOf('readerSetGroup').length) throw new Error('点组名连带触发了筛选');
    const ids = feedRows().map((el) => el.getAttribute('data-feed'));
    if (ids.join(',') !== '2') throw new Error('剩余频道行: ' + ids.join(','));
    if (!R('#readerChannels .rd-ch-group-row.is-collapsed')) throw new Error('组行缺 is-collapsed');
    if (foldBtn('科技').getAttribute('aria-expanded') !== 'false')
      throw new Error('aria-expanded 未跟上');
  });
  t('折叠态组头仍汇总未读数（收起不等于没新东西）', () => {
    const badge = R('#readerChannels .rd-ch-group[data-group="科技"] .rd-ch-n.hot');
    if (!badge) throw new Error('折叠后未读徽标消失');
    if (badge.textContent !== '5') throw new Error('未读汇总: ' + badge.textContent);
  });
  foldBtn('科技').click();
  await sleep(40);
  t('再点折叠键：该组频道行回来', () => {
    if (feedRows().length !== 3) throw new Error('频道行 ' + feedRows().length);
    if (R('#readerChannels .rd-ch-group-row.is-collapsed')) throw new Error('仍是折叠态');
  });

  // 全已读的组收起后，徽标位改报频道数（没有未读可报时也要有信息）
  w.feedlore.state.rdCollapsedGroups = [''];
  readerTick();
  await sleep(40);
  t('全已读组折叠时显示组内频道数', () => {
    const n = R('#readerChannels .rd-ch-group[data-group=""] .rd-ch-group-n');
    if (!n) throw new Error('无 .rd-ch-group-n');
    if (n.textContent !== '1') throw new Error('频道数: ' + n.textContent);
  });
  w.feedlore.state.rdCollapsedGroups = [];
  readerTick();
  await sleep(40);

  R('#readerFoldAll').click();
  await sleep(40);
  t('「收起全部分组」：频道行全消失 + 按钮换成展开态图标', () => {
    if (!callsOf('readerToggleAllGroups').length) throw new Error('未调用桥');
    if (feedRows().length !== 0) throw new Error('仍有 ' + feedRows().length + ' 行');
    const b = R('#readerFoldAll');
    if (b.title !== '展开全部分组') throw new Error('title: ' + b.title);
    if (b.querySelector('use').getAttribute('href') !== '#i-chevrons-down')
      throw new Error('图标未切换');
  });
  R('#readerFoldAll').click();
  await sleep(40);
  t('再点「展开全部分组」：频道行全回来', () => {
    if (feedRows().length !== 3) throw new Error('频道行 ' + feedRows().length);
    if (R('#readerFoldAll').querySelector('use').getAttribute('href') !== '#i-chevrons-up')
      throw new Error('图标未回切');
  });

  // 筛选让位给右端漏斗：点漏斗才筛选，两者互不牵连
  filterBtn('科技').click();
  await sleep(40);
  t('点漏斗：只看该组，且频道行不因筛选而收起', () => {
    if (!callsOf('readerSetGroup').some((c) => c[1] === '科技')) throw new Error('未调用筛选桥');
    if (w.feedlore.state.rdGroup !== '科技')
      throw new Error('rdGroup: ' + w.feedlore.state.rdGroup);
    if (!R('#readerChannels .rd-ch-group-row.is-filtered')) throw new Error('组行缺 is-filtered');
    if (filterBtn('科技').getAttribute('aria-pressed') !== 'true')
      throw new Error('aria-pressed 未跟上');
    if (feedRows().length !== 3) throw new Error('筛选把频道行收掉了: ' + feedRows().length);
  });
  filterBtn('科技').click();
  await sleep(40);
  t('再点同一个漏斗：取消筛选（漏斗是开关，不是单向）', () => {
    if (w.feedlore.state.rdGroup !== null) throw new Error('仍锁在 ' + w.feedlore.state.rdGroup);
    if (R('#readerChannels .rd-ch-group-row.is-filtered')) throw new Error('仍挂着 is-filtered');
    if (filterBtn('科技').getAttribute('aria-pressed') !== 'false')
      throw new Error('aria-pressed 未回到 false');
  });

  // 收起的组里若正看着其中一条，那一条必须还在（否则「我在读哪个频道」从界面上消失）
  w.feedlore.state.rdFeedId = 1;
  w.feedlore.state.rdCollapsedGroups = ['科技'];
  readerTick();
  await sleep(40);
  t('折叠组含当前频道：只留那一条，同组其它仍收起', () => {
    const ids = feedRows().map((el) => el.getAttribute('data-feed'));
    // 科技组收起后只露出正在看的 1；同组的 3 仍隐藏；未折叠的 '' 组照常显示 2
    if (ids.join(',') !== '1,2') throw new Error('频道行: ' + ids.join(','));
    if (!R('#readerChannels .rd-ch[data-feed="1"].active')) throw new Error('当前频道未高亮');
  });
  w.feedlore.state.rdFeedId = null;
  w.feedlore.state.rdCollapsedGroups = [];
  readerTick();
  await sleep(40);

  // ---- 拖宽分隔条 ----
  const side = R('#readerSide');
  side.getBoundingClientRect = () => ({
    width: 232,
    height: 300,
    top: 0,
    left: 0,
    right: 232,
    bottom: 300,
    x: 0,
    y: 0,
  });
  const rail = R('#readerResize');
  t('分隔条存在且可聚焦（键盘也能调宽）', () => {
    if (!rail) throw new Error('无 #readerResize');
    if (rail.getAttribute('role') !== 'separator')
      throw new Error('role: ' + rail.getAttribute('role'));
    if (rail.getAttribute('tabindex') !== '0') throw new Error('不可聚焦');
  });
  rail.dispatchEvent(
    new w.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 240, clientY: 100 }),
  );
  w.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 266, clientY: 100 }));
  t('拖拽跟手：CSS 变量随移动实时更新（不走 React 重渲染）', () => {
    // 起始宽度 232（测得）+ dx (266-240) = 258
    if (document.documentElement.style.getPropertyValue('--reader-side-w') !== '258px') {
      throw new Error(
        '当前值: ' + document.documentElement.style.getPropertyValue('--reader-side-w'),
      );
    }
  });
  t('拖拽中不落偏好：只有松手才写一次', () => {
    if (callsOf('setReaderSideWidth').length) throw new Error('拖拽途中就落了宽度');
  });
  w.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 290, clientY: 100 }));
  w.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, clientX: 290, clientY: 100 }));
  await sleep(40);
  t('松手才落一次宽度：232 + 50 = 282', () => {
    const set = callsOf('setReaderSideWidth');
    if (!set.length) throw new Error('未落宽度');
    if (set[set.length - 1][1] !== 282) throw new Error('值: ' + set[set.length - 1][1]);
  });
  rail.dispatchEvent(
    new w.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0, clientY: 100 }),
  );
  w.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 4000, clientY: 100 }));
  w.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, clientX: 4000, clientY: 100 }));
  await sleep(40);
  t('往右拖过头：收到自适应上限（40vw 与 400px 取小）', () => {
    const want = Math.max(180, Math.min(400, Math.floor((w.innerWidth || 1024) * 0.4)));
    const got = document.documentElement.style.getPropertyValue('--reader-side-w');
    if (got !== want + 'px') throw new Error('实际 ' + got + '，期望 ' + want + 'px');
  });
  rail.dispatchEvent(
    new w.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 900, clientY: 100 }),
  );
  w.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: -900, clientY: 100 }));
  w.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, clientX: -900, clientY: 100 }));
  await sleep(40);
  t('往左拖过头：收在下限 180px，不会把频道名挤没', () => {
    if (document.documentElement.style.getPropertyValue('--reader-side-w') !== '180px') {
      throw new Error('实际 ' + document.documentElement.style.getPropertyValue('--reader-side-w'));
    }
  });
  rail.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  await sleep(40);
  t('双击分隔条：复位默认 232 并提示', () => {
    const set = callsOf('setReaderSideWidth');
    if (set[set.length - 1][1] !== 232) throw new Error('值: ' + set[set.length - 1][1]);
    if (document.documentElement.style.getPropertyValue('--reader-side-w') !== '232px')
      throw new Error('CSS 变量未复位');
    if (!callsOf('toast').some((c) => String(c[1]).indexOf('频道栏宽度已恢复默认') === 0))
      throw new Error('无 toast');
  });
  rail.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
  await sleep(40);
  t('方向键调宽：→ 加一档 16px', () => {
    const set = callsOf('setReaderSideWidth');
    if (set[set.length - 1][1] !== 248) throw new Error('值: ' + set[set.length - 1][1]);
  });
  rail.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'Home' }));
  await sleep(40);
  t('Home 键回到默认宽度', () => {
    const set = callsOf('setReaderSideWidth');
    if (set[set.length - 1][1] !== 232) throw new Error('值: ' + set[set.length - 1][1]);
  });

  // ---- 性能改动的静态守卫（改了实现就要保住这些约束） ----
  t('源码守卫：列表项全部 memo 化，回调不再是行内箭头函数', () => {
    const root = path.join(__dirname, '..', '..');
    const rv = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    if (rv.indexOf('const ArtItem = memo(') < 0) throw new Error('ArtItem 未 memo');
    if (/onToggle=\{\(id\)/.test(rv) || /onFav=\{\(id\)/.test(rv))
      throw new Error('条目回调仍是行内函数，memo 会失效');
    // V3.1 checkJs + V4.1 TS：回调参数前置 @param JSDoc、参数带 :any 标注，均允许
    if (!/useCallback\(\s*(?:\/\*[\s\S]*?\*\/\s*)?\(id(?::[^)]*)?\)/.test(rv))
      throw new Error('回调未 useCallback 化');
    const cv = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    if (cv.indexOf('const Card = memo(') < 0 || cv.indexOf('const Row = memo(') < 0)
      throw new Error('卡片 / 行未 memo');
    if (/onOpen=\{\(x\)/.test(cv)) throw new Error('卡片回调仍是行内函数');
  });
  t('源码守卫：条目状态一律换新对象（原地改字段会让 memo 漏掉更新）', () => {
    const root = path.join(__dirname, '..', '..');
    const rd = fs.readFileSync(path.join(root, 'src', 'core', 'reader.articles.ts'), 'utf8');
    const fn = rd.match(/function applyEntryFlag\([\s\S]*?\n\}/);
    if (!fn) throw new Error('找不到 applyEntryFlag');
    if (/e\.isRead = |e\.isFavorite = /.test(fn[0]))
      throw new Error('applyEntryFlag 仍在原地改条目字段');
    if (rd.indexOf('state.rdEntries = replaceEntry(') < 0) throw new Error('阅读页条目未换新对象');
    // 两页共享同一状态：文章列表与卡片列表必须一起换新对象，计数只动一次
    if (!/function findEntry\(/.test(rd)) throw new Error('缺跨两页列表的 findEntry');
    if (fn[0].indexOf('state.entries = replaceEntry(state.entries') < 0)
      throw new Error('卡片列表未随文章页一起换新对象');
    const ui = fs.readFileSync(path.join(root, 'src', 'core', 'ui.ts'), 'utf8');
    if (ui.indexOf('Object.assign(e, patch)') >= 0) throw new Error('卡片条目仍在原地改对象');
    const detail = ui.match(/export function cardDetailRead\([\s\S]*?\n\}/);
    if (!detail || detail[0].indexOf('markEntryRead(') < 0)
      throw new Error('卡片详情未走 markEntryRead，两页计数会不同步');
  });
  // 两套 sanitizer 必须同构：漏一边的键，刷新后会被另一边的默认值悄悄抹掉
  // （digestEnabled 就是这样——服务端不认这个键，关一次等于没关）
  t('源码守卫：布局偏好默认键服务端与前端一致', () => {
    const root = path.join(__dirname, '..', '..');
    const keysOf = (file, marker) => {
      const src = fs.readFileSync(path.join(root, file), 'utf8');
      // V4.1 TS：客户端默认值带 : Record<...> 类型标注，用正则锚定声明起点
      const m = new RegExp(marker.replace(/ = \{$/, '') + '(?:\\s*:[^=]*)? = \\{').exec(src);
      if (!m) throw new Error(file + ' 找不到 ' + marker);
      const at = m.index + m[0].length - 1;
      const body = src.slice(at, src.indexOf('};', at));
      return [...body.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)]
        .map((m) => m[1])
        .sort()
        .join();
    };
    // v2 的服务端默认值在 apps/server/src/lib/prefs.ts（单一来源）
    const server = keysOf(
      path.join('..', 'server', 'src', 'lib', 'prefs.ts'),
      'LAYOUT_DEFAULTS = {',
    );
    const client = keysOf(path.join('src', 'core', 'state.layout.ts'), 'LAYOUT_DEFAULTS = {');
    if (server !== client) throw new Error('服务端 ' + server + ' / 前端 ' + client);
    if (server.indexOf('digestEnabled') < 0) throw new Error('两边都缺 digestEnabled？');
  });
  t('style.css：栏宽走 --reader-side-w，列表行不复用 content-visibility', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const m = css.match(/\.reader\s*>\s*#readerRoot\s*\{([^}]*)\}/);
    if (!m) throw new Error('缺 .reader > #readerRoot 规则');
    if (m[1].indexOf('var(--reader-side-w)') < 0)
      throw new Error('#readerRoot 未引用栏宽变量：' + m[1].trim());
    if (/grid-template-columns:\s*232px/.test(css)) throw new Error('仍有写死的 232px 列宽');
    if (!/^\s*--reader-side-w:/m.test(css)) throw new Error(':root 缺 --reader-side-w 初值');
    // content-visibility 曾用于「视口外跳过渲染」，实测在网格/列表里反而是负收益：
    // 滚动期间每次「变相关」都要重算布局，卡片页掉帧 12.6% → 0.8% 全靠移除它。
    // 断言前先剥掉注释：上面几条注释本身就写着 content-visibility（给后来人看的原因）
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const row = bare.match(/\.row-item\s*\{([^}]*)\}/);
    if (!row) throw new Error('缺 .row-item 规则');
    if (row[1].indexOf('content-visibility') >= 0)
      throw new Error('.row-item 不要用 content-visibility（滚动期重算布局，见 perf 实测）');
    const resize = css.match(/\.reader-resize\s*\{([^}]*)\}/);
    if (!resize) throw new Error('缺 .reader-resize 规则');
    if (resize[1].indexOf('col-resize') < 0) throw new Error('分隔条应有 col-resize 光标');
  });
  // 移动端卡片网格最少两栏：一栏 = 一张卡占满整屏，读起来像详情页。
  // 用 min(宽度, 50% - 半格) 把单栏下限压到半宽，320px 也能并排两张；
  // 紧凑密度的基础规则（216px）特异度更高，必须同断点按同一口径覆盖。
  t('响应式：≤720px 卡片网格最少两栏（含紧凑密度）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (
      !/\.grid \{ grid-template-columns: repeat\(auto-fill, minmax\(min\(160px, calc\(50% - var\(--sp-2\)\)\), 1fr\)\); gap: var\(--sp-3\); \}/.test(
        css,
      )
    ) {
      throw new Error('≤720px 卡片网格要用 min(160px, 50% - 半格) 保证最少两栏');
    }
    if (
      !/:root\[data-density="compact"\] \.grid \{\s*grid-template-columns: repeat\(auto-fill, minmax\(min\(140px, calc\(50% - var\(--sp-2\)\)\), 1fr\)\);\s*gap: var\(--sp-3\);\s*\}/.test(
        css,
      )
    ) {
      throw new Error('紧凑密度的移动端网格同样要保证最少两栏（间距同收到 12px）');
    }
    if (/\.grid \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(css)) {
      throw new Error('卡片网格不要再写死两栏（宽屏应自适应更多栏）');
    }
  });
  // v3.0.14 封面底缘与文字分离版：桌面卡高 252，标题底距封面底缘 ≥8px、
  // 摘要顶距底缘 ≥8px，摘要按两行标题的最坏可用高度锁整数行，绝不裁末行。
  t('style.css：卡片等高矩阵（182/204/224/244/252）、铺顶封面联动、顶栏固定', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    if (!/--card-h:\s*252px/.test(bare)) throw new Error('桌面卡高应为 252px');
    if (!/--card-media-h:\s*152px/.test(bare)) throw new Error('桌面铺顶封面高应为 152px');
    if (!/--card-body-top:\s*77px/.test(bare)) throw new Error('桌面正文顶部偏移应为 77px');
    if (!/--card-desc-lines:\s*8/.test(bare)) throw new Error('桌面无图摘要应为 8 行');
    if (!/--card-media-desc-lines:\s*4/.test(bare)) throw new Error('桌面带图摘要应为 4 行');
    for (const [bp, h, m, bt, l, ml] of [
      ['1024px', '244px', '144px', '69px', '8', '4'],
      ['720px', '224px', '132px', '61px', '7', '4'],
      ['480px', '204px', '116px', '45px', '6', '4'],
      ['360px', '182px', '104px', '33px', '5', '3'],
    ]) {
      const seg = [
        ...bare.matchAll(
          new RegExp('@media \\(max-width: ' + bp + '\\) \\{([\\s\\S]*?)\\n\\}', 'g'),
        ),
      ]
        .map((x) => x[1])
        .join('\n');
      if (
        !seg.includes('--card-h: ' + h) ||
        !seg.includes('--card-media-h: ' + m) ||
        !seg.includes('--card-body-top: ' + bt) ||
        !seg.includes('--card-desc-lines: ' + l) ||
        !seg.includes('--card-media-desc-lines: ' + ml)
      )
        throw new Error('缺 ' + bp + ' 卡高 / 铺顶封面 / 正文偏移 / 摘要联动变量');
    }
    const card = bare.match(/^\.card \{([^}]*)\}/m);
    if (!card || !/height:\s*var\(--card-h\)/.test(card[1]))
      throw new Error('.card 应用断点卡高变量');
    if (!/flex-direction:\s*column/.test(card[1])) throw new Error('.card 应是纵向 flex 容器');
    const media = bare.match(/^\.card-media \{([^}]*)\}/m);
    if (
      !media ||
      !/position:\s*absolute;\s*top:\s*0/.test(media[1]) ||
      !/height:\s*var\(--card-media-h\)/.test(media[1])
    )
      throw new Error('封面应从卡片最顶部铺开并与断点联动');
    const veil = bare.match(/^\.card-media::after \{([^}]*)\}/m);
    if (!veil || !/color-mix\(in srgb, var\(--card-veil-title\)/.test(veil[1]))
      throw new Error('封面遮罩应引用亮暗主题令牌 --card-veil-title');
    if (
      !/--card-veil-top:\s*rgba\(0, 0, 0/.test(bare) ||
      !/--card-veil-title:\s*rgba\(255, 255, 255/.test(bare)
    )
      throw new Error('缺亮 / 暗主题的封面遮罩令牌定义');
    if (!/^\.card-has-media \.card-body \{[^}]*padding-top:\s*var\(--card-body-top\)/m.test(bare))
      throw new Error('有图卡正文顶部偏移应把标题推到封面遮罩区');
    const head = bare.match(/^\.card-head \{([^}]*)\}/m);
    if (
      !head ||
      !/position:\s*relative/.test(head[1]) ||
      !/flex:\s*0 0 28px/.test(head[1]) ||
      !/height:\s*28px/.test(head[1])
    )
      throw new Error('顶栏应叠在封面上、固定 28px 且不被压缩');
    if (!/^\.card-meta \{[^}]*height:\s*24px/m.test(bare))
      throw new Error('「时间 ⋯」融合胶囊视觉槽应为 24px');
    const title = bare.match(/^\.card-title \{([^}]*)\}/m);
    if (
      !title ||
      !/flex:\s*0 0 auto/.test(title[1]) ||
      !/max-height:\s*calc\(1\.3em \* 2\)/.test(title[1])
    )
      throw new Error('标题最多两行、自然高度且不被压缩（不留固定两行空档）');
    /* 有图卡标题区需固定两行高，否则单行标题的摘要会上移骑在封面底框上；
       无图卡保持自然高度与顶部对齐。 */
    const mediaTitle = bare.match(/^\.card-has-media \.card-title \{([^}]*)\}/m);
    if (
      !mediaTitle ||
      !/min-height:\s*calc\(1\.3em \* 2\)/.test(mediaTitle[1]) ||
      !/align-items:\s*flex-start/.test(mediaTitle[1])
    )
      throw new Error('有图卡标题区应固定两行高且首行顶部对齐，保证摘要不骑封面底缘');
    /* 摘要必须整数行定高：flex:1 1 auto 拉伸 -webkit-box 会覆盖 line-clamp，
       多渲染 1~3 行后被盒高硬裁成半行（用户截图反馈的底框截断）。 */
    const desc = bare.match(/^\.card-desc \{([^}]*)\}/m);
    if (!desc || !/flex:\s*0 0 auto/.test(desc[1]) || /flex:\s*1 1 auto/.test(desc[1]))
      throw new Error('摘要应整数行定高，不得 flex 拉伸');
    if (!/max-height:\s*calc\(var\(--card-desc-lines\) \* 1\.55em\)/.test(desc[1]))
      throw new Error('摘要盒高应锁为整数行高 1.55em，末行完整显示');
    const mediaDesc = bare.match(/^\.card-has-media \.card-desc \{([^}]*)\}/m);
    if (
      !mediaDesc ||
      !/-webkit-line-clamp:\s*var\(--card-media-desc-lines\)/.test(mediaDesc[1]) ||
      !/max-height:\s*calc\(var\(--card-media-desc-lines\) \* 1\.55em\)/.test(mediaDesc[1]) ||
      !/margin-top:\s*var\(--sp-4\)/.test(mediaDesc[1])
    )
      throw new Error('带图卡摘要应退 16px 与封面底缘分离，且行数与整数行盒高联动');
    if (/\.card:not\(\.card-has-media\) \.card-body[^}]*justify-content:\s*center/.test(bare))
      throw new Error('无图卡正文应顶部对齐，不得垂直居中');
    if (/\.card:not\(\.card-has-media\) \.card-desc[^}]*font-size:/.test(bare))
      throw new Error('无图卡摘要应与有图卡共用 --fs-sm 字号与间距');
    if (/^\.card \{[^}]*content-visibility/m.test(bare))
      throw new Error('.card 不要用 content-visibility（滚动期重算网格轨道，见 ui-lab/perf.mjs）');
    if (/^\.card-meta \{[^}]*margin-top:\s*auto/m.test(bare))
      throw new Error('底栏署名行已撤掉，.card-meta 不应再贴卡片最底部');
    /* 封面底缘必须落在标题与摘要之间的留白带内：两行标题不跨底缘、摘要首行也不跨底缘，
       且摘要末行完整留在卡内，杜绝「文字骑在图片底框上」（v3.0.14 回归）。 */
    for (const [bp, h, m, bt, , ml] of [
      ['1440px', 252, 152, 77, 8, 4],
      ['1024px', 244, 144, 69, 8, 4],
      ['720px', 224, 132, 61, 7, 4],
      ['480px', 204, 116, 45, 6, 4],
      ['360px', 182, 104, 33, 5, 3],
    ]) {
      const narrow = Number.parseInt(bp, 10) <= 720;
      const titleH = narrow ? 13 * 1.35 * 2 : 15 * 1.3 * 2;
      const descLineH = 12 * (narrow ? 1.5 : 1.55);
      /* 顶栏 .card-head 固定 28px 占位，正文 padding-top 在其之后生效。 */
      const titleBottom = 28 + bt + titleH;
      const descTop = titleBottom + 16;
      const descBottom = descTop + descLineH * ml;
      if (titleBottom > m - 7 || descTop < m + 7 || descBottom > h - 7)
        throw new Error(
          `${bp} 封面底缘与文字未分离：titleBottom=${titleBottom.toFixed(1)}, mediaH=${m}, descTop=${descTop.toFixed(1)}, descBottom=${descBottom.toFixed(1)}, cardH=${h}`,
        );
    }
  });
  // v3.0.14 自适应标题色：采样封面标题带亮度后写 data-tone，遮罩与文字色成对切换。
  t('style.css：标题色按封面亮度自适应（data-tone 成对切换遮罩与文字色）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    if (
      !/--card-title-on-light:\s*#1b1b1b/.test(bare) ||
      !/--card-title-on-dark:\s*#f5f5f5/.test(bare)
    )
      throw new Error('缺亮 / 暗封面上的标题文字色令牌');
    const light = bare.match(/^\.card-has-media\[data-tone="light"\] \{([^}]*)\}/m);
    const dark = bare.match(/^\.card-has-media\[data-tone="dark"\] \{([^}]*)\}/m);
    if (
      !light ||
      !/rgba\(255, 255, 255/.test(light[1]) ||
      !/var\(--card-title-on-light\)/.test(light[1])
    )
      throw new Error('亮封面应配白罩 + 深色标题');
    if (!dark || !/rgba\(0, 0, 0/.test(dark[1]) || !/var\(--card-title-on-dark\)/.test(dark[1]))
      throw new Error('暗封面应配黑罩 + 浅色标题');
    if (
      !/\.card-has-media\[data-tone\] \.card-title \{ color: var\(--card-tone-text\); \}/.test(bare)
    )
      throw new Error('标题文字色应随 data-tone 切换');
    if (
      !/\.card-has-media\[data-tone\] \.card-src \{ color: var\(--card-tone-text\); opacity: \.82; \}/.test(
        bare,
      )
    )
      throw new Error('频道名应与标题同色阶、保持次要层级');
    const parts = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'views', 'CardsView.parts.tsx'),
      'utf8',
    );
    if (!/detectCardTone\(img\)/.test(parts) || !/data-tone=\{showMedia/.test(parts))
      throw new Error('卡片应在图片加载后采样亮度并写 data-tone');
  });
  // 窄屏（≤720）沿用同一套卡片结构，只收字号 / 内边距 / 信息量。
  t('style.css：窄屏卡片同结构收字号与信息量（带图卡摘要联动、日期前缀让位）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const segs = [...css.matchAll(/@media \(max-width: 720px\) \{([\s\S]*?)\n\}/g)].map(
      (x) => x[1],
    );
    const block = segs.find((b) => /\.card-title \{ font-size: var\(--fs-md\);/.test(b));
    if (!block) throw new Error('缺窄屏卡片适配段（720）');
    if (!/\.card-body \{ padding: var\(--sp-2\) var\(--sp-3\) var\(--sp-2\); \}/.test(block))
      throw new Error('窄屏卡内边距应收紧到 8px 上下 / 12px 左右');
    if (!/\.meta-date-day \{ display: none; \}/.test(block))
      throw new Error('窄卡上日期前缀应让位给频道名');
    if (
      !/\.card-desc \{ line-height: 1\.5; max-height: calc\(var\(--card-desc-lines\) \* 1\.5em\); \}/.test(
        block,
      )
    )
      throw new Error('窄屏摘要行高收到 1.5 时，整数行盒高必须同步收紧');
    if (
      !/\.card-has-media \.card-desc \{ max-height: calc\(var\(--card-media-desc-lines\) \* 1\.5em\); \}/.test(
        block,
      )
    )
      throw new Error('窄屏带图卡摘要盒高应同步按 1.5em 锁定');
    if (!/\.card-has-media \.card-title \{ min-height: calc\(1\.35em \* 2\); \}/.test(block))
      throw new Error('窄屏有图卡标题区应同步固定两行高');
    if (!/--card-media-desc-lines:\s*4/.test(segs.join('\n')))
      throw new Error('窄屏带图卡摘要行数仍应由断点变量联动');
  });
  // v3.0.11 顶栏融合版：频道名 + 「时间 ⋯」融合胶囊占一条 28px 顶栏，触屏常显、无按钮组。
  t('style.css：顶栏频道名 + 时间 ⋯ 融合胶囊（不压缩频道名、触屏常显、无底栏）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const src = bare.match(/^\.card-src \{([^}]*)\}/m);
    if (!src) throw new Error('缺 .card-src 频道名规则');
    if (!/overflow:\s*hidden;\s*text-overflow:\s*ellipsis/.test(src[1]))
      throw new Error('频道名应单行省略号');
    if (!/font-size:\s*var\(--fs-xs\)/.test(src[1])) throw new Error('频道名应为次要小字');
    if (!/^\.card-src-line \{[^}]*flex:\s*1 1 auto/m.test(bare))
      throw new Error('频道名应占顶栏剩余宽度');
    const meta = bare.match(/^\.card-meta \{([^}]*)\}/m);
    if (!meta) throw new Error('缺 .card-meta 融合胶囊规则');
    if (
      !/display:\s*inline-flex/.test(meta[1]) ||
      !/border-radius:\s*var\(--radius-pill\)/.test(meta[1])
    )
      throw new Error('时间与 ⋯ 应融合为同一枚胶囊');
    if (!/background:\s*var\(--chip-bg\)/.test(meta[1]))
      throw new Error('融合胶囊应有安静的中性底色');
    const btnBase = bare.match(/^\.card-meta\.card-act-btn \{([^}]*)\}/m)?.[1] || '';
    if (/opacity:\s*0|pointer-events:\s*none/.test(btnBase))
      throw new Error('桌面未悬浮时融合胶囊应全部显示');
    const btn = bare.match(/^\.card-meta\.card-act-btn \{([^}]*)\}/m);
    if (!btn || !/border:\s*0/.test(btn[1]) || !/cursor:\s*pointer/.test(btn[1]))
      throw new Error('融合胶囊应是无框可点按钮');
    if (!/color:\s*var\(--text-faint\)/.test(meta[1]))
      throw new Error('静止色应降到 --text-faint，与元信息同族');
    const menu = bare.match(/^\.card-action-menu \{([^}]*)\}/m);
    if (!menu || !/position:\s*fixed/.test(menu[1]) || !/z-index:\s*var\(--z-menu\)/.test(menu[1]))
      throw new Error('动作菜单应挂在 body 的 fixed 浮层，避开卡片 overflow 裁切');
    if (!/^\.card-action-item \{[^}]*min-height:\s*36px/m.test(bare))
      throw new Error('菜单项应有充足点击高度');
    if (
      !/@media \(hover: none\), \(pointer: coarse\), \(max-width: 720px\) \{[^}]*\.card-meta\.card-act-btn \{ opacity:\s*1; pointer-events: auto; \}/.test(
        bare,
      )
    )
      throw new Error('无悬停能力的设备上融合胶囊必须常显');
    if (/\.card-foot/.test(bare)) throw new Error('置底署名行 .card-foot 应已彻底移除');
    if (/\.card:hover \.card-meta \.src-pill/.test(bare))
      throw new Error('频道名已上移，不该再保留悬停压缩来源规则');
    if (/\.card-foot \.btn-copy|\.card-foot \.btn-open/.test(bare))
      throw new Error('卡片不应再并排渲染复制 / 打开两枚图标');
    if (/\.card-foot::before/.test(bare)) throw new Error('置底内联动作不应再压面板色渐变遮罩');
    if (/\.card-foot \.meta-size/.test(bare)) throw new Error('卡片底部体积标签样式应已移除');
  });
  // 顶栏融合胶囊中性化：不再做主色徽记带，不铺负边距
  t('视觉：卡片顶栏元信息中性化（时间 + ⋯ 融合，不再做整条主色徽记带）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const metas = [...css.matchAll(/\.card-meta \{([^}]*)\}/g)].map((m) => m[1]);
    if (!metas.length) throw new Error('缺 .card-meta 基础规则');
    for (const body of metas) {
      if (/background:\s*var\(--accent-soft\)/.test(body))
        throw new Error('胶囊静止态不应再带主色背景');
      if (/margin:\s*calc\(-1 \* var\(--sp-/.test(body))
        throw new Error('元信息行不应再用负边距铺齐卡边');
    }
    const base = metas.find((body) => /display:\s*inline-flex/.test(body));
    if (!base || !/gap:\s*var\(--sp-1\)/.test(base))
      throw new Error('融合胶囊应是「时间 + ⋯」的紧凑 inline-flex 行');
    if (/\.card-meta \.src-pill \{/.test(css))
      throw new Error('频道名已上移到 .card-src，胶囊内不应再留 .src-pill 规则');
  });
  // v3.0.10：复制 / 打开按钮的视觉分层、文案变体、命中区与详情吸底
  t('视觉：复制 / 打开按钮分层（打开=主色浅底、复制=中性描边，成功转成功色）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const copy = css.match(/^\.btn-copy \{([^}]*)\}/m);
    if (!copy) throw new Error('缺 .btn-copy 基础规则');
    if (!/background:\s*transparent/.test(copy[1]))
      throw new Error('复制按钮静止态应为透明底（不再实心主色）');
    if (!/border:\s*1px solid var\(--border-strong\)/.test(copy[1]))
      throw new Error('复制按钮静止态应为中性描边');
    if (
      !/\.btn-copy\.copied \{[^}]*background:\s*var\(--ok-bg\)[^}]*color:\s*var\(--ok-text\)/.test(
        css,
      )
    )
      throw new Error('复制成功态应切到成功色令牌（--ok-bg / --ok-text）');
    if (
      !/\.btn-open\.is-labeled \{[^}]*background:\s*var\(--accent-soft\)[^}]*color:\s*var\(--accent-text\)/.test(
        css,
      )
    )
      throw new Error('带文案的打开原文应为「主色浅底 + 主色文字」');
    if (
      !/\.btn-copy\.is-labeled,\s*\.btn-open\.is-labeled \{[^}]*width:\s*auto;\s*height:\s*36px/.test(
        css,
      )
    )
      throw new Error('带文案变体应为 36px 高、宽度自适应');
    if (/transition:\s*all/.test(copy[1])) throw new Error('.btn-copy 不该用 transition: all');
    const open = css.match(/^\.btn-open \{([^}]*)\}/m);
    if (!open || /transition:\s*all/.test(open[1]))
      throw new Error('.btn-open 不该用 transition: all');
    const actions = css.match(/^\.art-actions \.btn-copy,\s*\.art-actions \.btn-open \{([^}]*)\}/m);
    if (!actions || !/width:\s*auto/.test(actions[1]))
      throw new Error('正文底部带文案按钮宽度应自适应（不再被拉成整行）');
    if (/\.art-actions \.btn-label \{ display:\s*none/.test(css))
      throw new Error('正文底部按钮应保留文案，不应隐藏 .btn-label');
    const idx = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    if (idx.indexOf('id="i-arrow-up-right"') < 0)
      throw new Error('缺「打开原文」右上箭头图标 i-arrow-up-right');
    const ea = fs.readFileSync(path.join(root, 'src', 'ui', 'EntryActions.tsx'), 'utf8');
    if (!/n="arrow-up-right"/.test(ea)) throw new Error('OpenButton 应使用 arrow-up-right 图标');
    if (/n="link"/.test(ea)) throw new Error('复制按钮不应再用 link 图标');
    if (!/aria-label="打开原文（在新标签页打开）"/.test(ea))
      throw new Error('打开原文 aria-label 应说明新标签页行为');
    if (!/role="status"/.test(ea)) throw new Error('图标版复制按钮应有 sr-only 状态播报');
  });
  t('视觉：图标按钮提示气泡（hover/focus-visible 延迟 0.4s）与扩展命中区', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const blocks = [
      ...css.matchAll(/@media \(hover: hover\) and \(pointer: fine\) \{([\s\S]*?)\n\}/g),
    ].map((m) => m[1]);
    const tip = blocks.find((b) => b.indexOf('[data-tip]') >= 0);
    if (!tip) throw new Error('缺 hover 能力查询下的 [data-tip] 提示气泡');
    if (!/content:\s*attr\(data-tip\)/.test(tip)) throw new Error('提示气泡应读 data-tip');
    if (!/:hover::after[\s\S]{0,120}?:focus-visible::after/.test(tip))
      throw new Error('提示气泡需同时照顾 :focus-visible');
    if (!/transition-delay:\s*\.4s/.test(tip))
      throw new Error('提示气泡应有 0.4s 延迟，避免扫过就弹');
    if (!/\.row-actions \.btn-copy::before[\s\S]{0,200}inset:\s*-6px/.test(tip))
      throw new Error('列表行 32px 图标按钮命中区应扩到 44px（inset: -6px）');
    if (/\.card-foot \.btn-copy::before[\s\S]{0,120}inset:\s*-6px/.test(tip))
      throw new Error('卡片复合胶囊半区已是实盒，不该再叠命中伪元素越过细线');
    if (/\.card-media-actions/.test(css)) throw new Error('.card-media-actions 旧浮层样式应已清理');
  });
  t('视觉：正文底部 / 详情弹窗 / 探索页的细节收口', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (!/\.cd-modal \.art-actions \{[^}]*position:\s*sticky;\s*bottom:\s*0/.test(css))
      throw new Error('卡片详情弹窗动作行应吸底');
    if (!/\.art-tags \.mini-tag \{[^}]*background:\s*transparent/.test(css))
      throw new Error('文章标签应去胶囊化（纯文字 + hover 下划线）');
    if (
      !/\.entry-ai-actions \.btn \{[^}]*background:\s*var\(--panel\)[^}]*border-color:\s*var\(--border-strong\)/.test(
        css,
      )
    )
      throw new Error('AI 动作条按钮应与纯文字标签拉开层次（浅底实边）');
    if (
      !/\.ex-landing-suggest \{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/.test(
        css,
      )
    )
      throw new Error('探索页预设问题应为 2 列网格');
    if (!/\.ex-landing \{[^}]*justify-content:\s*safe center/.test(css))
      throw new Error('探索页落地区应 safe 居中（内容超屏不裁头）');
    if (!/\.dg-item-foot \.icon-btn\.ok \{[^}]*border-color:\s*var\(--ok-border\)/.test(css))
      throw new Error('日报复制成功态应使用成功色令牌');
  });
  t('布局结构：设置详情层宽屏并列、≤820px 贴底弹层', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const wide = css.match(/@media \(min-width: 1100px\) \{([\s\S]*?)\n\}/);
    if (!wide || !/pointer-events:\s*none/.test(wide[1]) || !/width:\s*min\(52%/.test(wide[1]))
      throw new Error('≥1100px 详情遮罩应透传指针、详情抽屉加宽实现并列');
    const tablet = [
      ...css.matchAll(
        /@media \(max-width: 820px\)(?:, \(max-height: 500px\) and \(pointer: coarse\))? \{([\s\S]*?)\n\}/g,
      ),
    ].find((m) => /\.ds-mask \{ align-items: flex-end/.test(m[1]));
    if (!tablet || !/\.ds-sheet \{[\s\S]*?width:\s*100%/.test(tablet[1]))
      throw new Error('紧凑视口（≤820px 或粗指针矮屏）详情层应贴底并铺满设置内容区');
    const phone = [...css.matchAll(/@media \(max-width: 720px\) \{([\s\S]*?)\n\}/g)];
    if (phone.some((m) => /\.ds-mask|\.ds-sheet/.test(m[1])))
      throw new Error('详情层不应再挂在 720px 导航断点上');
    const detail = fs.readFileSync(path.join(root, 'src', 'settings', 'DetailSheet.tsx'), 'utf8');
    if (!/hasLayerAbove\(root\)/.test(detail) || /querySelector\('\.confirm-mask'\)/.test(detail))
      throw new Error('详情层 Esc 必须走可见层真源，不能被隐藏确认框挡住');
  });
  t('布局结构：顶栏右簇在桌面有语义分隔，命中区不变', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const wide = css.match(
      /@media \(min-width: 821px\) \{([\s\S]*?)\.page-head > \.page-tools[\s\S]*?border-left:\s*var\(--divider-w\)/,
    );
    if (!wide) throw new Error('桌面顶栏右簇缺左侧语义分隔');
    if (!/\.view-toolbar > \.reader-head-tools/.test(css))
      throw new Error('文章页顶栏右簇未纳入同一分层');
  });
  // v3.0.1 P1：三档字阶 / 阅读态降噪 / AI 写入动作分组
  t('操作流程：三档字阶拉开标题与元信息梯度，不动颜色', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (!/\.art-meta \.art-date \{ font-size: var\(--fs-2xs\)/.test(css))
      throw new Error('文章行时间未降到第三档字阶');
    if (!/\.art-meta \{[\s\S]{0,160}font-size:\s*var\(--fs-sm\)/.test(css))
      throw new Error('元信息第二档字阶丢失');
  });
  t('响应式：横滑频道条样式已彻底移除', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (/\.chan-tab(?:s|-)/.test(css)) throw new Error('style.css 仍残留横滑频道条样式');
  });
  t('操作流程：AI 写入型动作（标签）与只读生成分组', () => {
    const comp = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'ui', 'EntryAiBar.tsx'),
      'utf8',
    );
    if (!/className="btn btn-ghost btn-sm entry-ai-write"/.test(comp))
      throw new Error('AI 标签按钮未标出写入型 class');
    if (!/aria-label="AI 标签（会保存标签到本文）"/.test(comp))
      throw new Error('AI 标签缺少写入语义的可访问名');
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (!/\.entry-ai-write \{[^}]*border-left: 1px solid var\(--line\)/.test(css))
      throw new Error('写入型动作缺视觉分隔');
  });
  // v3.0.1 P2：网格宽度上限 / ⌘K 可发现 / 批量撤销量化
  t('布局结构：卡片网格有超宽屏可读上限并居中', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const grid = css.match(/\.grid \{[\s\S]*?\n\}/);
    if (!grid || !/max-width:\s*1440px/.test(grid[0]) || !/margin-inline:\s*auto/.test(grid[0]))
      throw new Error('卡片网格缺超宽屏上限或居中');
    // 两栏 / 密度守卫生效的前提：minmax 与 --card-h 不能被这版改动替换
    if (!/minmax\(268px, 1fr\)/.test(grid[0])) throw new Error('桌面自适应列定义被改');
  });
  t('操作流程：两页搜索框可发现命令面板 ⌘K', () => {
    for (const f of ['CardsView.tsx', 'ReaderView.tsx']) {
      const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'views', f), 'utf8');
      if (!/title="搜索当前列表 · ⌘K \/ Ctrl K 打开命令面板"/.test(src))
        throw new Error(f + ' 搜索框缺 ⌘K 提示');
    }
  });
  t('反馈机制：批量撤销成功也量化条数', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'settings', 'SourcePane.bulk.ts'),
      'utf8',
    );
    if (!/s\.toast\(`\$\{okText\} · \$\{total\} 项`\)/.test(src))
      throw new Error('批量撤销成功文案未补量化条数');
    // 失败汇总的量化不能被回退
    if (!/已撤销 \$\{total - failed\} 项，\$\{failed\} 项未成功/.test(src))
      throw new Error('失败汇总量化丢失');
  });
  // 触屏上卡片「时间 ⋯」胶囊视觉高 28px + ::before(-8px) 命中 44×44（视觉与落点解耦），
  // 菜单项 44px 实盒，列表行仍是两枚 44×44 实盒。
  t('style.css：触屏融合胶囊 28px 视觉槽 + 44×44 命中 + 44px 菜单项', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const block = css.match(/@media \(pointer: coarse\), \(max-width: 720px\) \{([\s\S]*?)\n\}/);
    if (!block) throw new Error('缺触屏命中区媒体段');
    if (!/\.card-meta \{ height: 28px; \}/.test(block[1]))
      throw new Error('触屏卡片融合胶囊视觉槽应收紧到 28px');
    if (!/\.card-meta\.card-act-btn \{ padding: 0 var\(--sp-1\) 0 var\(--sp-2\); \}/.test(block[1]))
      throw new Error('触屏融合胶囊内距应收紧');
    if (!/\.card-meta\.card-act-btn::before \{ inset: -8px; \}/.test(block[1]))
      throw new Error('融合胶囊命中区应外扩到 44×44（28 + 2×8）');
    if (!/\.card-action-item \{ min-height: 44px; font-size: var\(--fs-md\); \}/.test(block[1]))
      throw new Error('动作菜单项触屏应抬到 44px 高');
    if (
      !/\.row-actions \.btn-copy,\s*\.row-actions \.btn-open \{ width: 44px; height: 44px; \}/.test(
        block[1],
      )
    )
      throw new Error('列表行触屏操作按钮实盒未抬到 44px');
  });
  // 目录树层级：组头贴左，频道行缩进到组名起线（折叠键 18 + 间隙 4 = 22px）。
  // 层级只靠这条起线表达，所以组名左侧那条 3px 色块不能长回来，
  // 且缩进只能落在 data-feed 上 —— 顶部三个固定入口不属于任何分组。
  t('style.css：频道栏目录树层级（组头贴左 + 频道缩进 22px）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const feed = css.match(/\.rd-ch\[data-feed\]\s*\{([^}]*)\}/);
    if (!feed) throw new Error('缺 .rd-ch[data-feed] 缩进规则');
    if (!/padding-left:\s*22px/.test(feed[1]))
      throw new Error('频道未缩进 22px：' + feed[1].trim());
    const grp = css.match(/\.rd-ch-group\s*\{([^}]*)\}/);
    if (!grp) throw new Error('缺 .rd-ch-group 规则');
    if (/padding:\s*var\(--sp-3\)\s+var\(--sp-2\)/.test(grp[1]))
      throw new Error('组头仍有左内边距，没贴左');
    if (/\.rd-ch-group::before/.test(css))
      throw new Error('组名左侧的 3px 色块又长回来了（层级已由缩进表达）');
    if (/has-unread/.test(css)) throw new Error('.has-unread 已无样式，别再留在 CSS 里');
    const jsx = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    if (/has-unread/.test(jsx)) throw new Error('ReaderView 仍渲染死类 has-unread');
  });
  // 折叠的命中区是整行，漏斗只在悬停 / 键盘聚焦时现身；触屏没有 hover，必须常显。
  // 这三条都是「看不见就等于坏掉」的规则，写死在测试里防止后续改动悄悄退化。
  t('style.css：整行折叠 + 悬停浮现漏斗（触屏常显）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (/\.rd-ch-fold\b/.test(css)) throw new Error('.rd-ch-fold 已被整行折叠取代，别再留死类');
    const row = css.match(/\.rd-ch-group-row\s*\{([^}]*)\}/);
    if (!row || row[1].indexOf('position: relative') < 0)
      throw new Error('组行要 relative，漏斗才有定位父');
    if (!/\.rd-ch-group-row:hover\s*\{[^}]*var\(--hover\)/.test(css))
      throw new Error('整行悬停没有底色，看不出可点');
    const f = css.match(/\.rd-ch-filter\s*\{([^}]*)\}/);
    if (!f) throw new Error('缺 .rd-ch-filter 规则');
    if (f[1].indexOf('opacity: 0') < 0) throw new Error('漏斗默认应隐身，别常年占着右端');
    if (
      !/\.rd-ch-group-row:is\(:hover, :focus-within\)\s*\.rd-ch-filter\s*\{[^}]*opacity: 1/.test(
        css,
      )
    ) {
      throw new Error('悬停 / 键盘聚焦没让漏斗现身（键盘用户点不到「只看这组」）');
    }
    if (!/@media \(hover: none\)[\s\S]*?\.rd-ch-filter\s*\{[^}]*opacity: 1/.test(css)) {
      throw new Error('触屏没有 hover，漏斗必须常显');
    }
  });

  // 吸顶与动作行对齐都是「一眼看得出没对上，但代码改回去没人会发现」的规则，
  // 所以钉在这里：吸顶必须在基础规则里（桌面也要吸顶，只剩移动端那份等于没做），
  // 动作行右对齐必须带一份窄屏回退（移动端复制键独占一行，右对齐反而更别扭）。
  t('style.css：阅读页头部整条吸顶写在基础规则里（桌面也生效）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const head = css.match(/\.reader-head\s*\{([^}]*)\}/);
    if (!head) throw new Error('缺 .reader-head 基础规则');
    if (head[1].indexOf('position: sticky') < 0)
      throw new Error('头部基础规则没吸顶（桌面端标题会跟着文章滚走）');
    // v1.6.0：合并后这一行就是最顶层吸顶条，贴 top:0（自身高度写进 --topbar-h 供 Row2 用）
    if (!/top:\s*0/.test(head[1])) throw new Error('合并后头部应自己贴顶（top:0）');
    if (head[1].indexOf('background: var(--bg)') < 0)
      throw new Error('吸顶底色必须不透明，否则文章从头部底下透出来');
    const dup = [...css.matchAll(/\.reader-head\s*\{([^}]*)\}/g)];
    if (dup.length > 1 && dup.slice(1).some((m) => /position:\s*sticky/.test(m[1]))) {
      throw new Error('.reader-head 的吸顶在别处又写了一份（基础规则已负责，两处会漂）');
    }
    if (dup.length < 2) throw new Error('窄屏那份 .reader-head 内边距覆盖不见了');
  });

  t('style.css：正文动作行靠右下（桌面与窄屏同一套）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const acts = css.match(/\.art-actions\s*\{([^}]*)\}/);
    if (!acts) throw new Error('缺 .art-actions 基础规则');
    if (acts[1].indexOf('justify-content: flex-end') < 0)
      throw new Error('动作键没靠右（读完正文视线落在末尾，按钮应在落点）');
    // 窄屏不再回退靠左：移动端读正文一样是「读完 → 视线落在末尾」
    if (/\.art-actions\s*\{[^}]*justify-content: flex-start/.test(css)) {
      throw new Error('窄屏把动作键拉回靠左了（移动端也要靠右下）');
    }
    // 卡片详情复用同一族 .art-* 样式：不该再另造一个动作行类名
    const cd = fs.readFileSync(path.join(root, 'src', 'views', 'CardDetail.tsx'), 'utf8');
    if (cd.indexOf('ArtActions') < 0)
      throw new Error('卡片详情没复用 ArtActions，两处动作行会各改一半');
    if (/className="art-actions"/.test(cd))
      throw new Error('卡片详情又手写了一行 .art-actions，应与文章页共用 ArtActions');
    // 正文也不再有两套长度分支：卡片详情直接用同一个 ArtBody，不许再造折叠容器
    if (!/ArtBody/.test(cd)) throw new Error('卡片详情没复用文章页的 ArtBody');
    if (/art-clip|art-more/.test(cd)) throw new Error('卡片详情又引入了折叠容器，两页表现会分叉');
  });

  // ============ 覆盖层：toast / 新内容浮标 / 灯箱（v2.1.0 React 化） ============
  __mountOverlays(document.getElementById('overlaysRoot'));
  await sleep(30);
  const O = (sel) => document.querySelector('#overlaysRoot ' + sel);

  t('toast：初始为空且不显示', () => {
    const el = O('.toast');
    if (!el) throw new Error('无 .toast');
    if (el.className !== 'toast') throw new Error('class: ' + el.className);
  });
  overlayState.toast = { msg: '订阅已添加', ok: true, show: true };
  overlaysTick();
  // 等条件而不是等时间：jsdom + React 19 偶尔 20ms 还没提交完
  await waitFor(() => O('.toast').className === 'toast show ok');
  t('toast：show + ok + 文案', () => {
    const el = O('.toast');
    if (el.className !== 'toast show ok') throw new Error('class: ' + el.className);
    if (el.textContent !== '订阅已添加') throw new Error('text: ' + el.textContent);
  });
  overlayState.toast = { msg: '操作失败', ok: false, show: true };
  overlaysTick();
  await waitFor(() => O('.toast').className === 'toast show err');
  t('toast：失败态带 .err 且无 .ok', () => {
    const el = O('.toast');
    if (el.className !== 'toast show err') throw new Error('class: ' + el.className);
    if (!O('.toast .toast-ico.err')) throw new Error('失败态应换成警示图标');
    if (el.getAttribute('role') !== 'alert' || el.getAttribute('aria-live') !== 'assertive') {
      throw new Error('失败态应 assertive 播报（role=alert），不能排在其它消息后面');
    }
  });

  t('浮标：默认隐藏', () => {
    if (!O('.new-pill') || O('.new-pill').hidden !== true) throw new Error('应隐藏');
  });
  overlayState.pill = { show: true, text: '3 条新内容' };
  overlaysTick();
  await sleep(20);
  t('浮标：显示 + 文案', () => {
    const el = O('.new-pill');
    if (el.hidden) throw new Error('应显示');
    if (el.textContent.indexOf('3 条新内容') < 0) throw new Error(el.textContent);
  });
  O('.new-pill').click();
  await sleep(10);
  t('点浮标 → applyPendingFresh', () => {
    if (!callsOf('applyPendingFresh').length) throw new Error('未触发');
  });

  t('灯箱：默认不渲染', () => {
    if (O('.lightbox')) throw new Error('不应存在');
  });
  overlayState.box = { src: 'https://example.com/a.png', show: true };
  overlaysTick();
  await sleep(20);
  t('灯箱：显示 + 图片 src', () => {
    const el = O('.lightbox');
    if (!el) throw new Error('无 .lightbox');
    if (el.getAttribute('role') !== 'dialog') throw new Error('role 不对');
    const img = O('.lightbox-img');
    if (!img || img.getAttribute('src') !== 'https://example.com/a.png')
      throw new Error('src 不对');
    if (!O('.lightbox-hint')) throw new Error('无提示');
  });
  O('.lightbox').click();
  await sleep(10);
  t('点灯箱 → closeLightbox', () => {
    if (!callsOf('closeLightbox').length) throw new Error('未触发');
  });

  // 原图工具：正文图（含图片型 RSS 的图块）走压缩代理，灯箱里须给出真原图出口
  const rawU = encodeURIComponent('https://example.com/a.png');
  // 真浏览器里 currentSrc 是绝对地址，工具必须认得出来
  const proxied = 'http://localhost/api/img?u=' + rawU + '&w=960&r=1';
  overlayState.box = { src: proxied, show: true, list: [proxied], index: 0 };
  overlaysTick();
  await sleep(20);
  t('灯箱：原图工具给出新标签页打开与下载两个出口', () => {
    const tools = Array.from(w.document.querySelectorAll('.lightbox-tool'));
    if (tools.length !== 2) throw new Error('工具数不对：' + tools.length);
    const open = tools.find((el) => el.getAttribute('aria-label') === '在新标签页打开原图');
    const dl = tools.find((el) => el.getAttribute('aria-label') === '下载原图');
    if (!open || !dl) throw new Error('缺原图工具');
    if (open.getAttribute('href') !== '/api/img/raw?u=' + rawU) throw new Error('原图地址未去档位');
    if (open.getAttribute('target') !== '_blank') throw new Error('原图未在新标签页打开');
    if (dl.getAttribute('href') !== '/api/img/raw?u=' + rawU + '&dl=1')
      throw new Error('下载未带 dl=1');
  });
  const closeBeforeTool = callsOf('closeLightbox').length;
  const openTool = w.document.querySelector('.lightbox-tool');
  openTool.addEventListener('click', (ev) => ev.preventDefault()); // jsdom 不实现导航
  openTool.click();
  await sleep(10);
  t('灯箱：点原图工具不会关闭预览', () => {
    if (callsOf('closeLightbox').length !== closeBeforeTool) throw new Error('点工具把灯箱关掉了');
  });

  // v1.6.0-test4：同一篇正文多图时给 ← → 与序号；点翻页不能把灯箱关掉（stopPropagation）
  overlayState.box = {
    src: 'https://example.com/b.png',
    show: true,
    list: ['https://example.com/a.png', 'https://example.com/b.png', 'https://example.com/c.png'],
    index: 1,
  };
  overlaysTick();
  await sleep(20);
  t('灯箱：多图渲染翻页控件与序号', () => {
    const prev = O('.lightbox-nav.is-prev');
    const next = O('.lightbox-nav.is-next');
    if (!prev || !next) throw new Error('缺翻页按钮');
    if ((prev.getAttribute('aria-label') || '') !== '上一张')
      throw new Error('上一张 aria-label 不对');
    const cnt = O('.lightbox-count');
    if (!cnt || cnt.textContent.replace(/\s+/g, '') !== '2/3')
      throw new Error('序号不对：' + (cnt && cnt.textContent));
    if (O('.lightbox').getAttribute('aria-label').indexOf('第 2 张') < 0)
      throw new Error('对话框名未带序号');
  });
  const closeBeforeStep = callsOf('closeLightbox').length;
  O('.lightbox-nav.is-next').click();
  await sleep(10);
  t('灯箱：点翻页触发 stepLightbox(1) 且不关闭', () => {
    const st = callsOf('stepLightbox');
    if (!st.length || st[st.length - 1][1] !== 1) throw new Error('未触发 stepLightbox(1)');
    if (callsOf('closeLightbox').length !== closeBeforeStep)
      throw new Error('翻页把灯箱关掉了（缺 stopPropagation）');
  });
  overlayState.box = {
    src: 'https://example.com/a.png',
    show: true,
    list: ['https://example.com/a.png'],
    index: 0,
  };
  overlaysTick();
  await sleep(20);
  t('灯箱：单图不渲染翻页控件', () => {
    if (O('.lightbox-nav')) throw new Error('单图不该有翻页');
  });

  // 回顶钮（v2.5.0）：滚过一屏才出现，挂在视图之外
  const scrollTopEl = w.document.createElement('div');
  w.document.body.appendChild(scrollTopEl);
  __mountScrollTop(scrollTopEl);
  await sleep(20);
  t('回顶钮：顶部不出现（短列表不摆一个没用的钮）', () => {
    if (scrollTopEl.querySelector('.scroll-top')) throw new Error('顶部不该出现回顶钮');
  });
  w.feedlore.__setScrollTop(900);
  w.document.dispatchEvent(new w.Event('scroll'));
  await waitFor(() => scrollTopEl.querySelector('.scroll-top'));
  t('回顶钮：滚过一屏出现，点击走 core.scrollTop', () => {
    const btn = scrollTopEl.querySelector('.scroll-top');
    if (!btn) throw new Error('滚过 600px 后未出现');
    if (btn.getAttribute('aria-label') !== '回到顶部') throw new Error('缺可访问名');
    btn.click();
    if (!callsOf('scrollTop').length) throw new Error('没调到 core.scrollTop');
  });
  w.feedlore.__setScrollTop(0);
  w.dispatchEvent(new w.Event('__viewChanged'));
  await waitFor(() => !scrollTopEl.querySelector('.scroll-top'));
  t('回顶钮：切视图后按新容器重判并收起', () => {
    if (scrollTopEl.querySelector('.scroll-top')) throw new Error('换到顶部视图后应收起');
  });

  // 统一确认框（v1.3.8-test2：替代原生 confirm / prompt）
  t('确认框：默认不渲染', () => {
    if (O('.confirm')) throw new Error('不应存在');
  });
  overlayState.confirm = {
    open: true,
    title: '删除订阅「例子」？',
    desc: '该频道已抓取的条目会一并删除。',
    confirmText: '删除订阅',
    cancelText: '取消',
    danger: true,
    input: null,
  };
  overlaysTick();
  await sleep(20);
  t('确认框：alertdialog + 危险样式 + 文案', () => {
    const box = O('.confirm');
    if (!box) throw new Error('无 .confirm');
    if (box.getAttribute('role') !== 'alertdialog') throw new Error('role 不对');
    if (box.className.indexOf('is-danger') < 0) throw new Error('class: ' + box.className);
    const title = O('#confirmTitle');
    if (!title || title.textContent !== '删除订阅「例子」？') throw new Error('标题不符');
    if (!O('#confirmDesc')) throw new Error('缺说明');
    const btns = [...box.querySelectorAll('.confirm-foot button')].map((b) => b.textContent);
    if (btns.join('|') !== '取消|删除订阅') throw new Error('按钮: ' + btns.join('|'));
    if (!O('.confirm-foot .btn-danger-solid')) throw new Error('确认按钮应是实心危险色');
  });
  O('.confirm-foot .btn-danger-solid').click();
  await sleep(20);
  t('确认框：确认 → settleConfirm(true)', () => {
    const c = callsOf('settleConfirm');
    if (!c.length || c[c.length - 1][1] !== true) throw new Error('未结算');
  });

  overlayState.confirm = {
    open: true,
    title: '设置新密码',
    desc: '',
    confirmText: '设置密码',
    cancelText: '取消',
    danger: false,
    input: { label: '新密码', type: 'password', required: true },
  };
  overlaysTick();
  await sleep(20);
  t('确认框：输入模式渲染密码框', () => {
    const i = O('#confirmInput');
    if (!i) throw new Error('无输入框');
    if (i.type !== 'password') throw new Error('type: ' + i.type);
  });
  {
    const inp = O('#confirmInput');
    const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'abc123');
    inp.dispatchEvent(new w.Event('input', { bubbles: true }));
    await sleep(20);
    O('.confirm-foot .btn-primary').click();
    await sleep(20);
    t('确认框：输入值随确认返回', () => {
      const c = callsOf('settleConfirm');
      if (c[c.length - 1][2] !== 'abc123') throw new Error('值: ' + c[c.length - 1][2]);
    });
  }
  overlayState.confirm = Object.assign({}, overlayState.confirm, { open: false });
  overlaysTick();
  await sleep(10);

  // ============ 冒烟：真实核心模块（src/core/index.js）顶层加载无异常 ============
  // 背景：v1.9.0 曾因桥里引用了不存在的标识符，顶层抛 ReferenceError → 整页 JS 中断
  // （node --check 查不出）。本用例在 jsdom 里真实执行核心模块的顶层代码 + init()。
  {
    const vc2 = new VirtualConsole();
    const errs = [];
    vc2.on('jsdomError', (e) => {
      const d = e.detail;
      const m = d ? d.message || String(d) : e.message;
      if (!/Not implemented: Window's scrollTo/.test(m)) errs.push(m);
    });
    let smokeHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
    const coreIife = fs
      .readFileSync(path.join(__dirname, '.build', 'core-iife.js'), 'utf8')
      .replace(/<\/script/gi, '<\\/script');
    smokeHtml = smokeHtml.replace(
      /<script type="module"[^>]*><\/script>/,
      () => '<script>' + coreIife + '</script>',
    );
    const fetchCalls = [];
    const dom2 = new JSDOM(smokeHtml, {
      url: 'http://localhost:3000/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      virtualConsole: vc2,
      beforeParse(win) {
        win.fetch = (url, opts) => {
          fetchCalls.push([String(url), opts]);
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ authenticated: true, username: 'tester', role: 'admin' }),
          });
        };
        win.matchMedia = () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
        });
        win.IntersectionObserver = class {
          observe() {}
          unobserve() {}
          disconnect() {}
        };
        win.ResizeObserver = class {
          observe() {}
          unobserve() {}
          disconnect() {}
        };
      },
    });
    const sw = dom2.window;
    await sleep(80);
    t('冒烟：核心模块顶层加载无异常 + core 已导出', () => {
      if (errs.length) throw new Error(errs[0]);
      if (!sw.__coreForTest) throw new Error('core 未导出');
    });
    t('冒烟：core 的视图 / 卡片 / AI / 外壳接口齐全', () => {
      const c2 = sw.__coreForTest;
      const need = [
        'state',
        'switchView',
        'loadFeeds',
        'loadPage',
        'refresh',
        'cycleTheme',
        'getShell',
        'readerSetScope',
        'readerSetFeed',
        'readerSetGroup',
        'readerSetWatch',
        'readerOpenSource',
        'readerSearch',
        'readerToggleArt',
        'readerCollapseAll',
        'readerReadAll',
        'readerToggleFav',
        'readerSetTag',
        'readerTagToCards',
        'readerToggleAccordion',
        'readerAccordionOn',
        'readerToggleDrawer',
        'readerCloseDrawer',
        'fmtFull',
        'fmtBadge',
        'readerCollapsedGroups',
        'readerToggleGroupCollapse',
        'readerToggleAllGroups',
        'getReaderSideWidth',
        'setReaderSideWidth',
        'applyReaderSideWidth',
        'readerSideCap',
        'cardsSearch',
        'cardsFilterFeed',
        'cardsFilterGroup',
        'cardsSort',
        'cardsView',
        'cardsTag',
        'cardsLoadMore',
        'cardsSetFlag',
        'cardsDetailRead',
        'pushOverlay',
        'releaseOverlay',
        'filterEntries',
        'firstPageSize',
        'promptInstall',
        'cardsToggleDrawer',
        'cardsCloseDrawer',
        'openSettings',
        'toast',
        'apiFetch',
        'isAdmin',
        'isReadonly',
        'isWritable',
        'exportOpml',
        'bindSections',
        'groupFeeds',
        'getToastState',
        'getNewPillState',
        'getLightboxState',
        'applyPendingFresh',
        'getConfirmState',
        'confirm',
        'settleConfirm',
        'cancelConfirm',
        'closeLightbox',
        'digestIsEnabled',
        'setDigestEnabled',
      ];
      for (const k of need) if (c2[k] === undefined) throw new Error('core 缺 ' + k);
    });
    t('移动端返回手势：浮层开时借历史，popstate 从栈顶往下关', () => {
      const c2 = sw.__coreForTest;
      const prevMq = sw.matchMedia;
      // 只在触屏上压历史：桌面后退必须还是「回上一页」
      sw.matchMedia = (q) => ({
        matches: /pointer:\s*coarse/.test(String(q)),
        media: '(pointer: coarse)',
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
      });
      const closed = [];
      try {
        // 桌面（matchMedia 缺失 / matches=false）不压历史
        sw.matchMedia = () => ({
          matches: false,
          media: '',
          addListener() {},
          removeListener() {},
        });
        const desktopToken = c2.pushOverlay(() => closed.push('desktop'));
        const lenDesktop = sw.history.length;
        c2.releaseOverlay(desktopToken);
        if (sw.history.length !== lenDesktop) throw new Error('桌面不该压历史');

        sw.matchMedia = (q) => ({
          matches: /pointer:\s*coarse/.test(String(q)),
          media: '(pointer: coarse)',
          addListener() {},
          removeListener() {},
          addEventListener() {},
          removeEventListener() {},
        });
        const before = sw.history.length;
        const a = c2.pushOverlay(() => closed.push('a'));
        const b = c2.pushOverlay(() => closed.push('b'));
        if (b <= a) throw new Error('浮层 token 必须递增');
        if (sw.history.length !== before + 2) throw new Error('每层浮层要借一条历史');
        // 手势返回：一次只关一层，且从最上面开始
        sw.dispatchEvent(new sw.Event('popstate'));
        if (closed.join(',') !== 'b')
          throw new Error('第一次返回应只关最上层：' + closed.join(','));
        sw.dispatchEvent(new sw.Event('popstate'));
        if (closed.join(',') !== 'b,a')
          throw new Error('第二次返回应关下一层：' + closed.join(','));
        // 再次返回：栈已空，交给浏览器（离开页面），不能乱关
        sw.dispatchEvent(new sw.Event('popstate'));
        if (closed.length !== 2) throw new Error('空栈时不该再关任何东西');

        // UI 主动关闭（× / 遮罩 / Esc）：还历史但不能回头再关别的层
        const c = c2.pushOverlay(() => closed.push('c'));
        c2.releaseOverlay(c);
        if (closed.includes('c')) throw new Error('主动关闭不该再触发 close');
      } finally {
        sw.matchMedia = prevMq;
      }
    });
    /* 关掉浮层与「马上又打开」常只隔几十毫秒（切频道后立刻开抽屉、关设置又点详情）。
     * history.back() 是异步的：它还没落地就 pushState 压新条目，back 会把新条目弹掉并多关一层。
     * 所以 back 未落地时把 push 排队到那发 popstate 之后，保证「先退后进」。
     * ⚠️ jsdom 的 history.length 不会因 back 收缩，这里只认「当前条目指向哪一层」与「有没有误关」。 */
    ta('移动端返回手势：关掉后立刻重开，先还历史再压，不错位也不误关', async () => {
      const c2 = sw.__coreForTest;
      const prevMq = sw.matchMedia;
      sw.matchMedia = (q) => ({
        matches: /pointer:\s*coarse/.test(String(q)),
        media: '(pointer: coarse)',
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
      });
      const closed = [];
      try {
        // 上一条用例主动关闭时发出的 back 可能还在路上：先让它落地，基线才干净
        await new Promise((r) => setTimeout(r, 40));
        const a = c2.pushOverlay(() => closed.push('a'));
        await new Promise((r) => setTimeout(r, 20));
        if (c2.overlayLayerCount() !== 1)
          throw new Error('打开浮层后栈里应有一层：' + c2.overlayLayerCount());
        c2.releaseOverlay(a);
        const b = c2.pushOverlay(() => closed.push('b'));
        await new Promise((r) => setTimeout(r, 120));
        if (closed.length)
          throw new Error('关掉后立刻重开不该 back 出任何一层：' + closed.join(','));
        if (c2.overlayLayerCount() !== 1)
          throw new Error('重开后栈里应还只有一层：' + c2.overlayLayerCount());
        c2.releaseOverlay(b); // 收尾：这一层还掉，别把历史条目留给后面的用例
        await new Promise((r) => setTimeout(r, 40));
        if (c2.overlayLayerCount() !== 0)
          throw new Error('收尾后栈应清空：' + c2.overlayLayerCount());
      } finally {
        sw.matchMedia = prevMq;
      }
    });
    t('冒烟：fmtBadge 用 k / w 单位压缩，不封顶、不带 +', () => {
      const f = sw.__coreForTest.fmtBadge;
      const cases = [
        [0, '0'],
        [999, '999'],
        [1000, '1k'],
        [1234, '1.2k'],
        [9999, '10k'],
        [12000, '1.2w'],
        [123456, '12w'],
      ];
      for (const [n, want] of cases) {
        const got = f(n);
        if (got !== want) throw new Error(`fmtBadge(${n}) = ${got}，期望 ${want}`);
      }
    });
    t('冒烟：撤销提示不被后来的普通提示挤掉（排队到撤销窗口结束）', () => {
      const c2 = sw.__coreForTest;
      let undone = 0;
      c2.toast('已标为已读 3 篇', true, {
        action: () => {
          undone += 1;
        },
        ms: 60000,
      });
      c2.toast('已更新 2 条新内容', true, { ms: 20 });
      const vis = c2.getToastState();
      if (!vis.show || vis.msg !== '已标为已读 3 篇' || typeof vis.action !== 'function') {
        throw new Error(
          '普通提示把撤销条挤掉了：' +
            JSON.stringify({ msg: vis.msg, hasAction: typeof vis.action }),
        );
      }
      c2.runToastAction();
      const after = c2.getToastState();
      if (undone !== 1) throw new Error('撤销动作未执行');
      if (after.msg !== '已更新 2 条新内容' || !after.show || after.action) {
        throw new Error('排队提示未在撤销后接上：' + JSON.stringify(after));
      }
    });
    t('冒烟：失败提示不被撤销窗口压住（立即出现）', () => {
      const c2 = sw.__coreForTest;
      c2.toast('已标为已读 3 篇', true, { action: () => {}, ms: 60000 });
      c2.toast('刷新失败：网络错误', false);
      const vis = c2.getToastState();
      if (vis.msg !== '刷新失败：网络错误' || vis.ok !== false || !vis.show) {
        throw new Error('失败提示被排队了：' + JSON.stringify(vis));
      }
      c2.toast('清理', true, { ms: 10 }); // 收掉长驻提示，别影响后续用例
    });
    t('冒烟：toast 多槽队列 —— 稳定 id / 叠放三条 / 失败插队 / 撤销不被覆盖', () => {
      const c2 = sw.__coreForTest;
      const q = () => c2.getToastQueue();
      // 失败插队会清空旧队列，保证这几条从干净状态开始
      c2.toast('重置', false, { ms: 1 });
      c2.toast('甲', true, { ms: 60000 });
      c2.toast('乙', true, { ms: 60000 });
      c2.toast('丙', true, { ms: 60000 });
      const ids = q().map((x) => x.id);
      if (ids.length !== 3 || new Set(ids).size !== 3)
        throw new Error('队列不是三条稳定 id：' + ids);
      if (q()[0].msg !== '甲' || q()[2].msg !== '丙')
        throw new Error('叠放顺序错：' + q().map((x) => x.msg));
      c2.toast('第四条', true, { ms: 60000 });
      if (q().length !== 3 || q()[0].msg !== '乙') throw new Error('超限没淘汰最早一条');
      if (c2.getToastState().msg !== '乙') throw new Error('主提示没跟着队首走');
      c2.toast('失败插队', false, { ms: 60000 });
      if (q()[0].msg !== '失败插队' || q().length !== 1) throw new Error('失败没有插队并清旧队列');
      c2.toast('撤销条', true, { action: () => {}, ms: 60000 });
      c2.toast('普通成功', true, { ms: 60000 });
      if (c2.getToastState().msg !== '撤销条') throw new Error('普通成功挤掉了撤销条');
      if (q().length !== 2) throw new Error('普通成功没进队列');
      c2.runToastAction();
      if (c2.getToastState().msg !== '普通成功') throw new Error('撤销后排队项没接上');
      // 动作自己弹新提示时放弃原排队项
      c2.toast('第二撤销', true, {
        action: () => c2.toast('动作新提示', true, { ms: 20 }),
        ms: 60000,
      });
      c2.toast('待放弃', true, { ms: 60000 });
      c2.runToastAction();
      if (q().length !== 1 || q()[0].msg !== '动作新提示') throw new Error('未放弃原排队项');
      c2.toast('清理', true, { ms: 1 });
    });
    t('冒烟：toast 渲染取队列，role/aria-live 分级逐条保留', () => {
      const ov = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'ui', 'Overlays.tsx'),
        'utf8',
      );
      if (!/getToastQueue/.test(ov)) throw new Error('Overlays 未读队列');
      if (!/toasts\.map\(/.test(ov)) throw new Error('未逐条渲染');
      if (!/role=\{toast\.ok \? 'status' : 'alert'\}/.test(ov)) throw new Error('失败态 role 丢了');
      if (!/aria-live=\{toast\.ok \? 'polite' : 'assertive'\}/.test(ov))
        throw new Error('分级播报丢了');
    });
    t('外观：默认全「中」、两套密度默认紧凑，首屏属性一致，且初始不写本机', () => {
      const got = sw.__coreForTest.getAppearance();
      const want = {
        theme: 'auto',
        accent: 'blue',
        fontSize: 'm',
        density: 'compact',
        listDensity: 'compact',
        readerFont: 'sans',
        readerLh: 'm',
        readerGap: 'm',
        readerIndent: 'm',
        readerFs: 'm',
        readerWidth: 'm',
      };
      for (const k of Object.keys(want)) if (got[k] !== want[k]) throw new Error(`${k}=${got[k]}`);
      if (sw.localStorage.getItem('feedlore.appearance.v2') !== null)
        throw new Error('初始就写了 localStorage');
      const el = sw.document.documentElement;
      const attrs = [
        ['data-font-size', 'm'],
        ['data-density', 'compact'],
        ['data-list-density', 'compact'],
        ['data-reader-font', 'sans'],
        ['data-reader-lh', 'm'],
        ['data-reader-gap', 'm'],
        ['data-reader-indent', 'm'],
        ['data-reader-fs', 'm'],
        ['data-reader-width', 'm'],
      ];
      for (const [a, v] of attrs)
        if (el.getAttribute(a) !== v) throw new Error(`${a}=${el.getAttribute(a)}`);
    });
    t('外观：setAppearance 只写本机 feedlore.appearance.v2 并即时生效', () => {
      const c2 = sw.__coreForTest;
      c2.setAppearance('readerFs', 'xl');
      const saved = JSON.parse(sw.localStorage.getItem('feedlore.appearance.v2') || 'null');
      if (!saved || saved.readerFs !== 'xl') throw new Error('未写入 readerFs');
      if (saved.fontSize !== 'm' || saved.theme !== 'auto')
        throw new Error('其余键被冲掉：' + JSON.stringify(saved));
      if (sw.document.documentElement.getAttribute('data-reader-fs') !== 'xl')
        throw new Error('data-reader-fs 未更新');
      const posts = fetchCalls.filter(
        ([u, o]) => u.includes('/api/prefs') && o && o.method === 'POST',
      );
      if (posts.length) throw new Error('外观改动不该 POST /api/prefs');
    });
    sw.__coreForTest.setLayout('sort', 'old');
    await sleep(250);
    t('布局：仍按账号 POST /api/prefs，请求体只有 layout', () => {
      const posts = fetchCalls.filter(
        ([u, o]) => u.includes('/api/prefs') && o && o.method === 'POST',
      );
      if (!posts.length) throw new Error('布局改动未 POST');
      const body = JSON.parse(posts[posts.length - 1][1].body);
      if (!body.layout || body.layout.sort !== 'old') throw new Error(JSON.stringify(body));
      if ('appearance' in body) throw new Error('请求体仍带 appearance');
    });
    // 关掉日报后，所有入口都靠 switchView 这一道守卫回落（#digest 深链、命令面板遗留项
    // 走的都是它）；假 core 桩测的是组件，这里验真实 core 的判定本身。
    // 旧快捷键已移除：j/k/o/s/u/? 不触发任何行为；`/` 是唯一保留的页面级快捷键（聚焦搜索），
    // 单独在下面一条里验。
    t('冒烟：旧快捷键已移除 —— j/k/o/s/u/? 不触发任何行为', () => {
      const c2 = sw.__coreForTest;
      c2.state.rdEntries = [
        { id: 'a1', isRead: false, isFavorite: false },
        { id: 'a2', isRead: false, isFavorite: false },
      ];
      c2.state.rdExpanded = new Set();
      const press = (key) => {
        const ev = new sw.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        sw.document.dispatchEvent(ev);
        return ev.defaultPrevented; // 被拦截 = 仍被当成快捷键
      };
      for (const k of ['j', 'k', 'o', 's', 'u', '?']) {
        if (press(k)) throw new Error(`按键 "${k}" 仍被当作快捷键拦截（preventDefault）`);
      }
      if (c2.state.rdExpanded.size !== 0)
        throw new Error('按键不应展开任何条目：' + c2.state.rdExpanded.size);
      if ('rdCursor' in c2.state) throw new Error('state 不应再有 rdCursor 字段');
      if (c2.getKbdHelpState !== undefined) throw new Error('core 不应再导出 getKbdHelpState');
      if (c2.toggleKbdHelp !== undefined) throw new Error('core 不应再导出 toggleKbdHelp');
    });
    t('冒烟：`/` 聚焦搜索（命令面板里一直写着这个提示）', () => {
      // 设置弹层常驻挂载、关着时只是 hidden —— 隐藏遮罩不能把「/」吃掉
      const hiddenMask = sw.document.createElement('div');
      hiddenMask.className = 'modal-mask';
      hiddenMask.hidden = true;
      sw.document.body.appendChild(hiddenMask);
      const ev = new sw.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      sw.document.dispatchEvent(ev);
      hiddenMask.remove();
      if (!ev.defaultPrevented)
        throw new Error(
          '`/` 未被拦截，浏览器会往页面里打一个斜杠（可能被隐藏的 .modal-mask 挡住）',
        );
      // 输入框里打字时不能抢：在 input 上派发同一个键，不应被拦截
      const input = sw.document.createElement('input');
      sw.document.body.appendChild(input);
      const ev2 = new sw.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      input.dispatchEvent(ev2);
      input.remove();
      if (ev2.defaultPrevented) throw new Error('输入框里的 `/` 被全局快捷键抢走了');
    });
    t('冒烟：打开卡片详情 → 文章 / 卡片两页列表同时已读，计数只减一次', () => {
      const c2 = sw.__coreForTest;
      const rdOld = { id: 'sync1', name: '同步一', feedId: '1', isRead: false, isFavorite: false };
      c2.state.entries = [
        { id: 'sync1', name: '同步一', feedId: '1', isRead: false, isFavorite: false },
      ];
      c2.state.rdEntries = [rdOld];
      c2.state.feedList = [{ id: '1', entryCount: 10, unreadCount: 4 }];
      c2.state.rdFlags = { total: 10, unread: 4, favorite: 0, watching: 0, blocked: 0 };
      c2.state.tab = 'cards';
      c2.cardsDetailRead('sync1');
      if (!c2.state.entries[0].isRead) throw new Error('卡片列表未落已读');
      if (!c2.state.rdEntries[0].isRead) throw new Error('文章页列表未同步已读');
      if (c2.state.rdEntries[0] === rdOld) throw new Error('条目对象被原地修改，memo 不会重绘');
      if (c2.state.rdFlags.unread !== 3) throw new Error('未读角标: ' + c2.state.rdFlags.unread);
      if (Number(c2.state.feedList[0].unreadCount) !== 3)
        throw new Error('频道未读数: ' + c2.state.feedList[0].unreadCount);
      // 同一条已读后再打开：不重复扣减（markEntryRead 提前返回）
      c2.cardsDetailRead('sync1');
      if (c2.state.rdFlags.unread !== 3 || Number(c2.state.feedList[0].unreadCount) !== 3)
        throw new Error('重复打开又扣了一次');
    });
    t('冒烟：文章页「标为未读」→ 卡片列表同步回未读并加回计数', () => {
      const c2 = sw.__coreForTest;
      c2.readerMarkUnread('sync1');
      if (c2.state.entries[0].isRead) throw new Error('卡片列表没同步回未读');
      if (c2.state.rdEntries[0].isRead) throw new Error('文章页列表没标回未读');
      if (c2.state.rdFlags.unread !== 4) throw new Error('未读角标: ' + c2.state.rdFlags.unread);
      if (Number(c2.state.feedList[0].unreadCount) !== 4)
        throw new Error('频道未读数: ' + c2.state.feedList[0].unreadCount);
    });
    t('冒烟：⌘K 保留 —— 命令面板仍监听 ⌘K / Ctrl+K（源码级）', () => {
      // 命令面板没有其它入口（无按钮可点），⌘K / Ctrl+K 是它唯一的开关，按用户要求保留。
      // 冒烟场景没挂载 CommandPalette 组件，所以验源码而不是派发事件。
      const root = path.join(__dirname, '..', '..');
      const p = fs.readFileSync(path.join(root, 'src', 'cmdk', 'CommandPalette.tsx'), 'utf8');
      if (!/ev\.key === 'k' \|\| ev\.key === 'K'/.test(p))
        throw new Error('CommandPalette 不再监听 ⌘K / Ctrl+K');
      if (!/ev\.metaKey \|\| ev\.ctrlKey/.test(p))
        throw new Error('⌘K 应同时接受 metaKey(mac) 与 ctrlKey(win)');
      if (!/在文章中搜索/.test(p) || !/readerSearch/.test(p))
        throw new Error('命令面板丢了「输入词转全文搜索」');
    });
    t('冒烟：滚动判断落到当前视图容器（App Shell 下 window.scrollY 恒为 0）', () => {
      const root = path.join(__dirname, '..', '..');
      const ar = fs.readFileSync(path.join(root, 'src', 'core', 'autorefresh.ts'), 'utf8');
      const st = fs.readFileSync(path.join(root, 'src', 'core', 'state.ts'), 'utf8');
      if (/window\.scrollY\s*<\s*300/.test(ar))
        throw new Error('自动刷新又按 window.scrollY 判顶了');
      if (!/activeScrollTop/.test(ar)) throw new Error('自动刷新没用当前容器的高度');
      if (!/export function activeScrollEl/.test(st))
        throw new Error('state 缺 activeScrollEl 滚动桥');
      if (!/export function scrollActiveTop/.test(st))
        throw new Error('state 缺 scrollActiveTop 滚动桥');
      // 自动刷新后频道计数要重读一遍；阅读页只认 __readerTick，loadFeeds 那一次不够。
      // 这里必须清缓存重取（force: true）—— 30s staleTime 内复用缓存会拿回旧计数。
      if (!/loadFeeds\(\{\s*force:\s*true\s*\}\)[\s\S]{0,200}renderReader\(\)/.test(ar))
        throw new Error('自动刷新后阅读页侧栏计数不会刷新');
    });
    t('冒烟：探索页常驻——关掉日报 switchView(ai) 仍可进入（日报只影响页内 tab）', () => {
      const c2 = sw.__coreForTest;
      c2.setLayout('digestEnabled', false);
      if (c2.digestIsEnabled() !== false) throw new Error('digestIsEnabled 未反映关闭态');
      c2.switchView('ai');
      if (c2.state.tab !== 'ai') throw new Error('探索页不该被日报开关挡住：' + c2.state.tab);
      c2.setLayout('digestEnabled', true);
      c2.switchView('reader');
    });
    t('冒烟：setDigestEnabled(false) 关掉日报不把人带离探索页', () => {
      const c2 = sw.__coreForTest;
      c2.setDigestEnabled(false);
      if (c2.digestIsEnabled() !== false) throw new Error('关掉日报未生效');
      c2.switchView('ai');
      if (c2.state.tab !== 'ai') throw new Error('关掉日报后仍应能进探索页：' + c2.state.tab);
      c2.setDigestEnabled(true);
      if (c2.digestIsEnabled() !== true) throw new Error('未能重新开启');
      c2.switchView('reader');
    });
    // 底部标签栏（v2.4.0）的行为契约：视图导航切回来停在离开时的位置，其它入口照旧回顶。
    // jsdom 没有布局，滚动容器要一个可读写的槽（scrollTo 也接管，走的是真实分支）。
    // 每次切走后再把容器手动挪到一个第三个值：不这样做的话「恢复」和「没恢复」看起来一样
    // —— 容器在 jsdom 里不会自己归零，而真实页面重绘列表时就是会归零。
    t('冒烟：切走记位置 → 视图导航切回来恢复；默认入口与再点当前页仍回顶', () => {
      const c2 = sw.__coreForTest;
      const doc = sw.document;
      const readerView = doc.getElementById('readerView');
      if (!readerView.querySelector('.reader-main')) {
        readerView.insertAdjacentHTML('beforeend', '<section class="reader-main"></section>');
      }
      // 真实浏览器走 scrollTo({top, behavior})，jsdom 没有布局：把 scrollTop 换成一个可读写
      // 的槽，并把 behavior 记下来 —— 「再点当前页平滑回顶」与「别的入口硬切回顶」才有区别可断言。
      const slot = (el) => {
        let top = 0;
        const rec = {
          behavior: null,
          get: () => top,
          set: (v) => {
            top = Math.max(0, Number(v) || 0);
          },
        };
        Object.defineProperty(el, 'scrollTop', {
          configurable: true,
          get: () => top,
          set: (v) => {
            top = Math.max(0, Number(v) || 0);
          },
        });
        el.scrollTo = (o) => {
          top = Math.max(0, (o && Number(o.top)) || 0);
          rec.behavior = (o && o.behavior) || null;
        };
        return rec;
      };
      const rd = slot(doc.querySelector('#readerView .reader-main'));
      const ai = slot(doc.getElementById('aiView'));
      c2.switchView('reader');
      // ① 文章页翻到 240 → 切日报（记下 240）→ 列表重绘（回 0）→ 从底部栏切回来（恢复 240）
      rd.set(240);
      c2.switchView('ai');
      if (c2.state.tab !== 'ai') throw new Error('未切到日报：' + c2.state.tab);
      rd.set(0);
      c2.switchView('reader', { restoreScroll: true, retap: true });
      if (rd.get() !== 240) throw new Error('视图导航切回来没恢复位置：' + rd.get());
      // ② 再点一次当前视图 → 平滑回顶（不是硬切，也不维持原位）
      c2.switchView('reader', { restoreScroll: true, retap: true });
      if (rd.get() !== 0) throw new Error('再点当前视图应回顶：' + rd.get());
      if (rd.behavior !== 'smooth')
        throw new Error('再点当前视图应平滑滚回顶部，实际 behavior=' + rd.behavior);
      // ③ 不带 opts 的入口（筛选 / 深链 / 命令面板）：既不恢复旧位置，也不停在中间
      rd.set(180);
      c2.switchView('ai');
      rd.set(77);
      c2.switchView('reader');
      if (rd.get() !== 0) throw new Error('默认入口应回顶，实际停在：' + rd.get());
      if (rd.behavior !== 'auto')
        throw new Error('默认入口应硬切回顶（切页动画已经接管过渡），实际 behavior=' + rd.behavior);
      // ④ 记的是「离开的那一页」：在日报翻到 90 → 切走 → 列表重绘 → 切回来还是 90
      c2.switchView('ai', { restoreScroll: true, retap: true });
      ai.set(90);
      c2.switchView('reader');
      ai.set(0);
      c2.switchView('ai', { restoreScroll: true, retap: true });
      if (ai.get() !== 90) throw new Error('日报页离开时的位置没记住：' + ai.get());
      ai.set(0);
      rd.set(0);
      c2.switchView('reader');
    });
    // 侧滑手势已抽到 drawer.js（v1.3.10）：文章页 / 卡片页共用一套。
    // 这里在真实 core 上验「按 state.tab 选对抽屉」——选错的表现是右滑什么都拉不出来。
    t('冒烟：卡片页右滑拉出频道抽屉（手势按当前页面选抽屉）', () => {
      const c2 = sw.__coreForTest;
      const doc = sw.document;
      for (const id of ['cardsSide', 'cardsMask']) {
        const el = doc.createElement('aside');
        el.id = id;
        doc.body.appendChild(el);
      }
      Object.defineProperty(sw, 'innerWidth', { value: 390, configurable: true });
      c2.state.tab = 'cards';
      doc.body.classList.remove('cards-drawer-open');
      const touch = (type, x, y) => {
        const ev = new sw.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', {
          value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }],
        });
        if (type === 'touchend')
          Object.defineProperty(ev, 'changedTouches', { value: [{ clientX: x, clientY: y }] });
        doc.dispatchEvent(ev);
      };
      touch('touchstart', 40, 400);
      touch('touchmove', 110, 402);
      touch('touchmove', 200, 404);
      const side = doc.getElementById('cardsSide');
      if (!side.style.transform || side.style.transform === 'translateX(-104%)') {
        throw new Error('跟手阶段抽屉没位移：' + (side.style.transform || '(空)'));
      }
      touch('touchend', 260, 404);
      if (!doc.body.classList.contains('cards-drawer-open')) throw new Error('右滑够距应打开抽屉');
      c2.cardsCloseDrawer();
      if (doc.body.classList.contains('cards-drawer-open')) throw new Error('卡片页抽屉关不上');

      // 任意模态打开时，右滑应完全让位，不能把弹窗背后的频道抽屉拉出来。
      const modal = doc.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      doc.body.appendChild(modal);
      doc.body.classList.remove('cards-drawer-open');
      touch('touchstart', 40, 400);
      touch('touchmove', 110, 402);
      touch('touchmove', 200, 404);
      touch('touchend', 260, 404);
      if (doc.body.classList.contains('cards-drawer-open'))
        throw new Error('模态弹层打开时右滑仍拉出了抽屉');
      modal.remove();

      // 焦点契约（收起态的 visibility:hidden 由 CSS 守）：打开进抽屉、关闭回开关
      const mkBtn = (id, parent) => {
        const el = doc.createElement('button');
        el.id = id;
        parent.appendChild(el);
        return el;
      };
      const cMenu = mkBtn('cardsMenuBtn', doc.body);
      const cClose = mkBtn('cardsSideClose', doc.getElementById('cardsSide'));
      c2.cardsToggleDrawer();
      if (doc.activeElement !== cClose) throw new Error('打开卡片抽屉应把焦点移到关闭键');
      c2.cardsCloseDrawer();
      if (doc.activeElement !== cMenu) throw new Error('关闭卡片抽屉应把焦点还给「频道」开关');

      // 文章页没有被这次右滑误开（同一套手势，各归各的类）
      if (doc.body.classList.contains('reader-drawer-open')) throw new Error('误开了文章页抽屉');

      // 换到文章页，同一套手势应作用于它自己的抽屉（重构后不能只顾新页面）
      for (const id of ['readerSide', 'readerMask']) {
        const el = doc.createElement('aside');
        el.id = id;
        doc.body.appendChild(el);
      }
      doc.body.removeAttribute('style');
      doc.body.classList.remove('reader-drawer-open');
      c2.state.tab = 'reader';
      touch('touchstart', 40, 400);
      touch('touchmove', 110, 402);
      touch('touchmove', 200, 404);
      touch('touchend', 260, 404);
      if (!doc.body.classList.contains('reader-drawer-open')) throw new Error('文章页抽屉没拉出来');
      if (doc.body.classList.contains('cards-drawer-open'))
        throw new Error('文章页也开了卡片页抽屉');
      c2.readerCloseDrawer();

      // 文章页同一套焦点契约
      const rMenu = mkBtn('readerMenuBtn', doc.body);
      const rClose = mkBtn('readerSideClose', doc.getElementById('readerSide'));
      c2.readerToggleDrawer();
      if (doc.activeElement !== rClose) throw new Error('打开文章页抽屉应把焦点移到关闭键');
      c2.readerCloseDrawer();
      if (doc.activeElement !== rMenu) throw new Error('关闭文章页抽屉应把焦点还给「频道」开关');
    });

    t('抽屉手势：任意模态打开时让位（不误拉弹窗背后的频道抽屉）', () => {
      const root = path.join(__dirname, '..', '..');
      const src = fs
        .readFileSync(path.join(root, 'src/core/drawer.ts'), 'utf8')
        .replace(/\r\n/g, '\n');
      const start = src.indexOf("'touchstart'");
      const move = src.indexOf("'touchmove'");
      const seg = start >= 0 && move > start ? src.slice(start, move) : '';
      if (!/anyModalOpen\(\)/.test(seg)) throw new Error('touchstart 未调用 anyModalOpen 守卫');
      if (!/aria-modal/.test(src)) throw new Error('模态判定不能只靠三个桥状态');
      if (!/closest\('\[hidden\]'\)/.test(src)) throw new Error('未排除关闭态仍挂载的隐藏弹层');
      if (/isOn\('settingsOpen'\)\s*\|\|\s*isOn\('cmdkOpen'\)\)\s*return/.test(seg))
        throw new Error('旧的仅设置/命令面板守卫回潮');
    });

    // ---- 「再次点击同一频道 → 回到该频道最新信息」 ----
    // 背景：卡片页一直是这个行为（cardsFilterFeed 每次都 loadPage(true)），
    // 文章页此前对同一频道直接 return，点第二下毫无反应 —— 两页行为不一致。
    // 这里在真实 core 上验：再点同一频道必须重新拉列表 + 滚回顶部，且不能早退。
    ta('冒烟：文章页再次点击同一频道 → 重载该频道最新列表（不再早退）', async () => {
      const c2 = sw.__coreForTest;
      const _doc = sw.document;
      // 装一个可控的 fetch：记录 /api/entries 的调用次数与参数
      const calls = [];
      const origFetch = sw.fetch;
      sw.fetch = (url, opts) => {
        calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ entries: [], hasMore: false, total: 0 }),
        });
      };
      try {
        c2.state.tab = 'reader';
        c2.state.feedList = [{ id: 7, groupName: '科技' }];
        c2.state.rdScope = 'all';
        c2.state.rdGroup = null;
        c2.state.rdFeedId = 7;
        c2.state.rdEntries = [];
        await sleep(0);

        // 第一次点：重新拉取
        c2.readerSetFeed(7);
        await sleep(60);
        const first = calls.filter((c) => c.url.indexOf('/api/entries?') === 0);
        if (first.length !== 1) throw new Error('首次点击未触发列表拉取：' + first.length);

        // 第二次点同一频道：必须再拉一次（此前是直接 return，点了没反应）
        calls.length = 0;
        c2.readerSetFeed(7);
        await sleep(60);
        const second = calls.filter((c) => c.url.indexOf('/api/entries?') === 0);
        if (second.length !== 1) {
          throw new Error(
            '再次点击同一频道没有重新拉取（应与卡片页一致）：' +
              second.length +
              ' 次 / 本轮请求：' +
              JSON.stringify(calls.map((c) => c.url)) +
              ' / loading=' +
              c2.state.rdLoading,
          );
        }
        // 再点一次必须仍然带着同一个频道的筛选条件
        if (second[0].url.indexOf('feeds=7') < 0)
          throw new Error('重载丢了频道筛选：' + second[0].url);
      } finally {
        sw.fetch = origFetch;
      }
    });

    ta('冒烟：文章页再点同一频道时保持频道筛选（不清掉分组条件）', async () => {
      const c2 = sw.__coreForTest;
      // 处于分组筛选状态时，再点一个频道 —— 走的是「切换」分支，必须切到该频道
      c2.state.rdGroup = '科技';
      c2.state.rdFeedId = null;
      c2.state.feedList = [{ id: 7, groupName: '科技' }];
      c2.readerSetFeed(7);
      await sleep(20);
      if (c2.state.rdFeedId !== 7) throw new Error('未切到该频道');
      if (c2.state.rdGroup !== null) throw new Error('切频道时应清掉分组筛选');
      // 此时 rdFeedId===7 且 rdGroup===null —— 再点一次应走「重载」分支，
      // 保持 rdFeedId 不变，而不是把它清成 null
      c2.readerSetFeed(7);
      await sleep(20);
      if (c2.state.rdFeedId !== 7)
        throw new Error('再点同一频道后频道被清掉了：' + c2.state.rdFeedId);
    });

    // ---- 弱网守门：请求悬挂时「重试」必须真的生效，且旧慢响应不能覆盖新列表 ----
    ta('弱网：错误态下重试能打断悬挂请求，旧响应不覆盖新列表', async () => {
      const c2 = sw.__coreForTest;
      const st = c2.state;
      const origFetch = sw.fetch;
      const pending = [];
      let n = 0;
      sw.fetch = (url, opts) => {
        /* 只接管卡片列表请求：上一条用例切频道后可能还有一次懒加载在飞，
           混进计数就会变成「重试发了 3 次」的假警报。其余请求立刻给空响应。 */
        if (!String(url).includes('scope=cards')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ entries: [], hasMore: false, total: 0, tags: [] }),
          });
        }
        return new Promise((resolve, reject) => {
          const k = ++n;
          const sig = opts && opts.signal;
          if (sig)
            sig.addEventListener(
              'abort',
              () => {
                const e = new Error('Aborted');
                e.name = 'AbortError';
                reject(e);
              },
              { once: true },
            );
          pending.push({ k, resolve });
        });
      };
      const ok = (id) => ({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ entries: [{ id, name: id }], hasMore: false, total: 1, tags: [] }),
      });
      try {
        st.entries = [];
        st.offset = 0;
        st.hasMore = true;
        st.loading = false;
        st.loadError = false;
        st.loadMoreErr = false;
        const p1 = c2.loadPage(true); // 第一次挂在半路
        await sleep(10);
        st.loadError = true; // 模拟已判失败后的错误空态
        const p2 = c2.loadPage(true); // 用户点「重试」
        await sleep(10);
        if (n !== 2) throw new Error('重试没有发出新请求，n=' + n);
        pending.find((x) => x.k === 2).resolve(ok('new-2'));
        await p2;
        pending.find((x) => x.k === 1).resolve(ok('old-1')); // 旧响应即便晚到
        await p1;
        await sleep(20);
        if (st.entries.length !== 1 || st.entries[0].id !== 'new-2') {
          throw new Error('旧响应覆盖了新列表：' + JSON.stringify(st.entries.map((e) => e.id)));
        }
        if (st.loadError) throw new Error('重试成功后错误态没清掉');
      } finally {
        sw.fetch = origFetch;
        st.entries = [];
        st.offset = 0;
        st.hasMore = true;
        st.loading = false;
        st.loadError = false;
        st.loadMoreErr = false;
      }
    });

    ta('弱网：首屏失败后自动翻页不会无限重拉', async () => {
      const c2 = sw.__coreForTest;
      const st = c2.state;
      const origFetch = sw.fetch;
      let calls = 0;
      sw.fetch = () => {
        calls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ entries: [], hasMore: false, total: 0, tags: [] }),
        });
      };
      try {
        st.entries = [];
        st.loading = false;
        st.loadError = true;
        st.loadMoreErr = false;
        st.hasMore = true;
        await c2.cardsLoadMore();
        if (calls !== 0) throw new Error('错误态下仍自动发出了翻页请求（骨架会一直转）');
      } finally {
        sw.fetch = origFetch;
        st.entries = [];
        st.loading = false;
        st.loadError = false;
        st.loadMoreErr = false;
        st.hasMore = true;
      }
    });

    ta('弱网：GET 5xx 自动重试一次，写操作绝不重试', async () => {
      const c2 = sw.__coreForTest;
      const origFetch = sw.fetch;
      const calls = [];
      sw.fetch = (_url, opts) => {
        const method = (opts && opts.method) || 'GET';
        calls.push(method);
        const gets = calls.filter((x) => x === 'GET').length;
        return Promise.resolve(
          method === 'POST' || gets === 1
            ? { ok: false, status: 503, json: () => Promise.resolve({}) }
            : { ok: true, status: 200, json: () => Promise.resolve({ ok: true }) },
        );
      };
      try {
        const res = await c2.apiFetch('/api/weaknet-get');
        if (!res.ok) throw new Error('GET 重试后仍未成功');
        const post = await c2.apiFetch('/api/weaknet-post', { method: 'POST' });
        if (post.status !== 503) throw new Error('POST 响应异常');
        if (calls.filter((x) => x === 'GET').length !== 2) throw new Error('GET 应恰好两次');
        if (calls.filter((x) => x === 'POST').length !== 1) throw new Error('POST 被自动重试了');
      } finally {
        sw.fetch = origFetch;
      }
    });

    // 阅读页顶栏常驻（与卡片页一致）：任何滚动都不该给 .reader-main 挂 head-tucked。
    // 模块在 core 顶层加载，这里派发真实 scroll 事件确认没有残留的收展监听器。
    {
      const c2 = sw.__coreForTest;
      const doc = sw.document;
      const prevTab = c2.state.tab;
      c2.state.tab = 'reader';
      doc.dispatchEvent(new sw.Event('wheel')); // 清掉可能残留的置顶
      const el = doc.createElement('div');
      el.className = 'reader-main';
      Object.defineProperty(el, 'scrollHeight', { value: 5000, configurable: true });
      Object.defineProperty(el, 'clientHeight', { value: 800, configurable: true });
      Object.defineProperty(el, 'scrollTop', { value: 0, writable: true, configurable: true });
      doc.body.appendChild(el);
      const seen = [];
      const scroll = (top) => {
        el.scrollTop = top;
        el.dispatchEvent(new sw.Event('scroll'));
        seen.push(el.classList.contains('head-tucked'));
      };
      try {
        // 保留原有节奏：后面的用例依赖这里让旧的收起冷却 / 置顶定时器自然收口。
        await sleep(140);
        scroll(100);
        scroll(140);
        scroll(4200);
        scroll(3000);
        await sleep(140);
        scroll(3030);
        scroll(3035);
        scroll(3029);
        await sleep(140);
        scroll(3105);
        sw.dispatchEvent(new sw.Event('resize'));
      } finally {
        el.remove();
        c2.state.tab = prevTab;
      }
      t('阅读页顶栏常驻：下滚 / 贴底 / 跨屏都不隐藏', () => {
        if (seen.some(Boolean)) throw new Error('顶栏仍在滚动时收起');
      });
    }

    // 全部已读撤销（v2.5.0）：真实 core 走一遍「确认 → read-all → 提示条撤销 → undo」。
    {
      const c2 = sw.__coreForTest;
      const st = c2.state;
      const calls = [];
      const res = (body) =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      const origFetch = sw.fetch;
      sw.fetch = (url, opts) => {
        const u = String(url);
        calls.push({
          url: u,
          method: (opts && opts.method) || 'GET',
          body: opts && opts.body ? String(opts.body) : '',
        });
        if (u.indexOf('/api/entries/read-all/undo') === 0) return res({ ok: true, reverted: 2 });
        if (u.indexOf('/api/entries/read-all') === 0)
          return res({ ok: true, updated: 2, undo: { at: '2026-11-12T08:00:00.000Z' } });
        if (u.indexOf('/api/feeds') === 0) return res({ feeds: [], groups: [], total: 0 });
        return res({ entries: [], hasMore: false, total: 0, tags: [] });
      };
      const prev = { tab: st.tab, scope: st.rdScope, q: st.rdQ, watch: st.rdWatch };
      st.tab = 'reader';
      st.rdScope = 'favorite';
      st.rdQ = '';
      st.rdWatch = null;
      let outcome;
      try {
        const p = c2.readerReadAll();
        await sleep(0);
        c2.settleConfirm(true);
        await p;
        const toast1 = c2.getToastState();
        c2.runToastAction();
        await sleep(60);
        const readCall = calls.find(
          (c) => c.url.indexOf('/api/entries/read-all') === 0 && c.url.indexOf('/undo') < 0,
        );
        const undoCall = calls.find((c) => c.url.indexOf('/api/entries/read-all/undo') === 0);
        outcome = {
          readCall,
          undoCall,
          hasAction: !!(toast1 && typeof toast1.action === 'function'),
          toast2: c2.getToastState(),
        };
      } catch (err) {
        outcome = { error: err };
      } finally {
        sw.fetch = origFetch;
        Object.assign(st, prev);
      }
      t('全部已读撤销：收藏范围带 fav、提示条给撤销、undo 回传同一批次时间戳', () => {
        if (outcome.error) throw outcome.error;
        const { readCall, undoCall, hasAction, toast2 } = outcome;
        if (!readCall) throw new Error('没发 read-all');
        const readBody = JSON.parse(readCall.body);
        if (readBody.fav !== '1') throw new Error('收藏视图的批量已读没带 fav：' + readCall.body);
        if (!hasAction) throw new Error('提示条没有撤销动作');
        if (!undoCall) throw new Error('点撤销没有发 undo 请求');
        const undoBody = JSON.parse(undoCall.body);
        if (undoBody.at !== '2026-11-12T08:00:00.000Z')
          throw new Error('undo 没用回执里的批次时间戳：' + undoCall.body);
        if (undoBody.fav !== '1') throw new Error('undo 丢了作用域（fav）');
        if (toast2 && toast2.action) throw new Error('撤销执行后不该还留着动作按钮');
      });
    }

    // 卡片页「在文章页查看」只发一次首屏请求（v2.5.0 修正）：
    // 切视图自身也会补一次重置重载，两次重置交错时后落地的那次会把刚展开的文章清掉 ——
    // 用户点「在文章页查看」却停在一篇收起的行上。这里在真实 core 上验请求次数与展开态。
    ta('冒烟：在文章页查看只发一次首屏请求，目标篇保持展开', async () => {
      const c2 = sw.__coreForTest;
      const st = c2.state;
      const calls = [];
      const origFetch = sw.fetch;
      const entry = { id: 'e1', name: '目标文章', feedId: '7' };
      sw.fetch = (url, opts) => {
        const u = String(url);
        calls.push(((opts && opts.method) || 'GET') + ' ' + u);
        if (u.indexOf('/api/entries?') === 0) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ entries: [entry], hasMore: false, total: 1 }),
          });
        }
        if (u.indexOf('/api/entries/') === 0) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ ...entry, body: [] }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      };
      const prev = {
        tab: st.tab,
        feedId: st.rdFeedId,
        entries: st.rdEntries,
        expanded: st.rdExpanded,
        body: st.rdBody,
      };
      // 冒烟环境不挂 React 列表：放一个最小 #readerList 让 core 能找到目标行，
      // 否则 focusReaderArt 会按「目标不在列表里」提前返回，验不到展开。
      const fakeList = sw.document.createElement('div');
      fakeList.id = 'readerList';
      const fakeItem = sw.document.createElement('article');
      fakeItem.className = 'art-item';
      fakeItem.dataset.id = 'e1';
      fakeList.appendChild(fakeItem);
      sw.document.body.appendChild(fakeList);
      try {
        for (let i = 0; i < 80 && st.rdLoading; i++) await sleep(25);
        st.tab = 'cards';
        st.rdEntries = [];
        st.rdExpanded = new Set();
        st.rdBody = new Map();
        st.rdScope = 'all';
        st.rdGroup = null;
        st.rdQ = '';
        st.rdWatch = null;
        c2.jumpToFeed(7, 'e1');
        for (let i = 0; i < 80 && !st.rdExpanded.has('e1'); i++) await sleep(25);
        const resets = calls.filter((c) => c.indexOf('GET /api/entries?') === 0);
        if (!st.rdExpanded.has('e1')) {
          throw new Error('跳转后目标篇没有展开 / 请求：' + JSON.stringify(resets));
        }
        if (resets.length !== 1) {
          throw new Error(
            '一次跳转发起了 ' +
              resets.length +
              ' 次列表重置（重复请求会清掉展开态）：' +
              JSON.stringify(calls),
          );
        }
      } finally {
        sw.fetch = origFetch;
        fakeList.remove();
        Object.assign(st, prev);
      }
    });

    await pending; // 异步用例跑完再关窗口，否则它们在已关闭的 jsdom 上继续跑
    sw.close();
  }

  /* ---------- v1.3.11 全面重构守门 ---------- */

  // 频道树只有一份实现：两页各写一遍是「改一处另一处不跟」的根源
  t('组件复用：频道树只有 ChannelList 一份，两页都用它', () => {
    const root = path.join(__dirname, '..', '..');
    const list = path.join(root, 'src', 'views', 'ChannelList.tsx');
    if (!fs.existsSync(list)) throw new Error('缺 src/views/ChannelList.tsx');
    const src = fs.readFileSync(list, 'utf8');
    if (src.indexOf("variant = 'reader'") < 0)
      throw new Error('ChannelList 应支持 reader / cards 两种形态');
    for (const f of ['ReaderView.tsx', 'CardsView.tsx']) {
      const v = fs.readFileSync(path.join(root, 'src', 'views', f), 'utf8');
      if (!/from '\.\.\/views\/ChannelList(?:\.tsx)?'|from '\.\/ChannelList(?:\.tsx)?'/.test(v))
        throw new Error(f + ' 未使用共享频道树');
      if (/function (ReaderChannels|CardsChannels)/.test(v))
        throw new Error(f + ' 里还留着旧频道树实现');
      if (/className=\{?'?rd-ch/.test(v.replace(/ChannelList[\s\S]*$/, '')))
        throw new Error(f + ' 仍在手写 .rd-ch 行');
    }
  });

  // 无文字按钮的可访问名：.btn-label 被 display:none 后，名字只能靠 aria-label
  t('可访问性：视图切换在窄屏仍有可访问名与选中态', () => {
    const nav = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'ui', 'ViewNav.tsx'),
      'utf8',
    );
    if (!/aria-label=\{v\.label\}/.test(nav)) {
      throw new Error(
        '视图切换按钮缺 aria-label —— 窄屏 .btn-label 被 display:none 后按钮就无名了',
      );
    }
    if (!/aria-current=\{active \? 'page' : undefined\}/.test(nav))
      throw new Error('当前视图应用 aria-current 表达，而不是只有 .active 类');
    if (!/aria-hidden="true"[^>]*>\s*\{v\.label\}/.test(nav))
      throw new Error('视觉文字重复朗读，应给 .btn-label 加 aria-hidden');
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (!/@media \(max-width: 820px\)[\s\S]{0,900}?\.viewnav-btn \{/.test(css)) {
      throw new Error(
        '视图切换的图标化断点必须与 .btn-label 隐藏同步（820），否则 561–820 是一条空胶囊',
      );
    }
  });

  // v1.6.0：顶部标签栏整体移除 —— 不再有 TagBar 组件 / .tag-chip 样式；标签仅保留在文章正文 .art-tags
  t('标签栏移除：无 TagBar 组件与 .tagbar / .tag-chip 样式', () => {
    const root = path.join(__dirname, '..', '..');
    if (fs.existsSync(path.join(root, 'src', 'ui', 'TagBar.tsx')))
      throw new Error('TagBar.jsx 应已删除');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (/\.tagbar\b/.test(css)) throw new Error('.tagbar 样式应已移除');
    if (/\.tag-chip\b/.test(css)) throw new Error('.tag-chip 样式应已移除');
    const cards = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    const reader = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    for (const [n, src] of [
      ['CardsView', cards],
      ['ReaderView', reader],
    ]) {
      if (src.indexOf('<TagBar') >= 0) throw new Error(n + ' 不应再渲染 <TagBar>');
    }
  });

  // 卡片页「下拉即标题」：同一信息只出现一次
  t('卡片页头部：桌面由筛选下拉充当标题，窄屏才用文字标题', () => {
    const root = path.join(__dirname, '..', '..');
    const v = fs.readFileSync(path.join(root, 'src', 'views', 'CardsView.tsx'), 'utf8');
    const head = v.slice(v.indexOf('wrap cards-head'), v.indexOf('<main className="wrap">'));
    if (head.indexOf('wrapId="feedDD"') < 0)
      throw new Error('#feedDD 应在 .cards-head 里（标题位）');
    const tools = head.slice(head.indexOf('head-right'));
    if (tools.indexOf('wrapId="feedDD"') >= 0)
      throw new Error('#feedDD 仍在工具组里 —— 标题与筛选会重复');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    // 导航降级已统一到 720，桌面下拉标题段改为 ≥721px；可能有多个 721 段，挑含 .cards-head > #feedDD 的那个
    const mw = [...css.matchAll(/@media \(min-width: 721px\) \{([\s\S]*?)\n\}/g)].find((m) =>
      /\.cards-head\s*>\s*#feedDD/.test(m[1]),
    );
    if (!mw) throw new Error('缺 ≥721px 卡片下拉标题段');
    if (!/\.cards-head > \.cards-title \{ display: none/.test(mw[1])) {
      throw new Error(
        '桌面应隐藏文字标题（下拉即标题）；这条必须写在 min-width 里，否则窄屏标题也被藏掉',
      );
    }
    if (!/\.cards-head > #feedDD \{/.test(mw[1]))
      throw new Error('下拉的标题样式应只作用于 ≥721px');
  });

  // 卡片动作的悬停门控（v3.0.10：浮层移除后，门控对象改为图标按钮的提示气泡）
  t('视觉：卡片动作的显隐策略', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (/\.card-media-actions/.test(css)) {
      throw new Error('封面浮层动作样式应已移除');
    }
    const hov = [...css.matchAll(/@media \(hover: hover\) and \(pointer: fine\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1])
      .find((b) => b.indexOf('data-tip') >= 0);
    if (!hov) {
      throw new Error('图标动作按钮的提示气泡应有 hover 门控（触屏没有 hover，靠 aria-label）');
    }
    if (!/:focus-visible::after/.test(hov)) {
      throw new Error('悬停显示提示的同时要照顾键盘：:focus-visible 也要显示');
    }
    // 禁止 transition: all（会把布局属性一起动画）
    const chip = css.match(/^\.tag-chip \{([\s\S]*?)\n\}/m);
    if (chip && /transition:\s*all/.test(chip[1]))
      throw new Error('.tag-chip 不该用 transition: all');
  });

  // 拟态浮起感守门：UI 评审 #9「降阴影」曾把 --neu-shadow 从 7/18 降到 4/12，
  // 实测 Windows 150% 下拟态浮起深度从 12 掉到 6、阴影过渡带从 21 设备像素缩到 7，
  // 卡片从「浮起来」退化成「贴在背景上」——用户感知为「界面发飘、层次感弱」。
  // offset 主导浮起深度、blur 决定过渡带宽度；两者都不能再降回 4/12 那一档。
  t('视觉：拟态阴影保持浮起感（三主题 offset ≥ 5px / blur ≥ 14px）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const decls = css.match(/--neu-shadow:\s*([^;]+);/g) || [];
    if (decls.length < 3) throw new Error('应有三套主题的 --neu-shadow，实际 ' + decls.length);
    for (const d of decls) {
      const off = d.match(/(\d+)px\s+\d+px\s+\d+px\s+var\(--neu-lo\)/);
      if (!off) throw new Error('拟态阴影写法变了，需同步更新本断言：' + d);
      const o = Number(off[1]);
      if (o < 5) throw new Error('拟态阴影 offset 降到 ' + o + 'px，浮起感会塌（需 ≥ 5px）：' + d);
      const blur = Number(d.match(/\d+px\s+\d+px\s+(\d+)px\s+var\(--neu-lo\)/)[1]);
      if (blur < 14)
        throw new Error(
          '拟态阴影 blur 降到 ' + blur + 'px，阴影过渡带会过窄发硬（需 ≥ 14px）：' + d,
        );
    }
    // 图标描边：15px 图标上 stroke-width 1.85 只有 1.156 设备像素，落在分数像素上会被摊开发虚
    const ico = css.match(/^\.ico,\n[\s\S]{0,400}?\n\}/m);
    if (ico) {
      const sw = ico[0].match(/stroke-width:\s*([\d.]+);/);
      if (sw && Number(sw[1]) < 2)
        throw new Error('图标描边回到 ' + sw[1] + '，15px 图标上会发虚（需 ≥ 2）');
    }
  });

  // CDN 版本错配守门（v1.5.0）：
  // 2026-10-27 线上事故 —— 移动端在 Cloudflare CDN 外网环境下抽屉顶部出现
  // 一个 106×106 的黑色实心圆、搜索框被压成窄条。根因链条：
  //   public/style.css 是固定文件名、无内容哈希 → CDN 边缘缓存 1~4 小时；
  //   /index.html 是 no-cache，永远最新 → 新 HTML + 旧 CSS 错配；
  //   v1.3.9 的 CSS 里没有 .rd-ch-search 规则（该功能是 1.4.0 新增）→
  //   搜索框内的 <svg> 按 SVG 默认规则撑成 300×150，<use href="#i-search">
  //   渲染成一个 106×106 的黑圆。
  // 修复：样式表移入 src/ 由 Vite 打包 → 产物带内容哈希，HTML 引的永远是配套那一版。
  // 以下断言钉住这个前提不被回退。
  t('CDN：样式表已移入 src/，public/ 下不得再有 style.css / login.css', () => {
    const root = path.join(__dirname, '..', '..');
    if (!fs.existsSync(path.join(root, 'src', 'style.css')))
      throw new Error('src/style.css 不存在 —— 样式表必须由 Vite 打包');
    if (!fs.existsSync(path.join(root, 'src', 'login.css')))
      throw new Error('src/login.css 不存在');
    if (fs.existsSync(path.join(root, 'public', 'style.css'))) {
      throw new Error(
        'public/style.css 复活了 —— 固定路径会被 CDN 缓存，与 HTML 错配（移动端元素丢失的根因）',
      );
    }
    if (fs.existsSync(path.join(root, 'public', 'login.css'))) {
      throw new Error('public/login.css 复活了 —— 同上，登录页样式会与 HTML 错配');
    }
  });

  t('CDN：入口 HTML 不得手写固定路径的样式表 <link>', () => {
    const root = path.join(__dirname, '..', '..');
    for (const f of ['index.html', 'login.html']) {
      const html = fs.readFileSync(path.join(root, f), 'utf8');
      if (/<link[^>]+rel=["']?stylesheet["']?[^>]+href=["']\/(style|login)\.css/.test(html)) {
        throw new Error(f + ' 仍手写 <link href="/style.css"> —— 固定路径会被 CDN 缓存 1~4 小时');
      }
    }
    // 样式表必须由入口 JS import 引入（Vite 由此打出带哈希的 CSS 并自动注入 link）
    const main = fs.readFileSync(path.join(root, 'src', 'main.tsx'), 'utf8');
    if (!/import\s+['"]\.\/style\.css['"]/.test(main))
      throw new Error('src/main.tsx 未 import ./style.css');
    const lmain = fs.readFileSync(path.join(root, 'src', 'login-main.ts'), 'utf8');
    if (!/import\s+['"]\.\/login\.css['"]/.test(lmain))
      throw new Error('src/login-main.ts 未 import ./login.css');
  });

  t('登录页 next 只允许站内路径（拒绝 //evil、/\\evil 与跨源绝对地址）', () => {
    const root = path.join(__dirname, '..', '..');
    const html = fs.readFileSync(path.join(root, 'login.html'), 'utf8');
    const m = html.match(/function safeNext\(raw\) \{[\s\S]*?\n {2}\}/);
    if (!m)
      throw new Error('login.html 缺少 safeNext()：next 跳转又退回只判断 startsWith("/") 的写法');
    const safeNext = new Function('location', m[0] + '\nreturn safeNext;')({
      origin: 'http://localhost:3000',
    });
    const cases = [
      ['/', '/'],
      ['/reader?x=1#a', '/reader?x=1#a'],
      ['//evil.example', '/'],
      ['/\\evil.example', '/'],
      ['https://evil.example', '/'],
      ['javascript:alert(1)', '/'],
      [null, '/'],
    ];
    for (const [input, want] of cases) {
      const got = safeNext(input);
      if (got !== want)
        throw new Error(
          `safeNext(${JSON.stringify(input)}) = ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}`,
        );
    }
  });

  t('登录页错误走词典（服务端只回错误码，中文由 errText 生成）', () => {
    const root = path.join(__dirname, '..', '..');
    const html = fs.readFileSync(path.join(root, 'login.html'), 'utf8');
    if (!/showError\(window\.errText\(data, '登录失败'\)\)/.test(html)) {
      throw new Error(
        'login.html 又直接显示 data.error 了：那现在是 E_BAD_CREDENTIALS 这类码，用户看不懂',
      );
    }
    const entry = fs.readFileSync(path.join(root, 'src', 'login-main.ts'), 'utf8');
    if (!/window\.errText\s*=\s*errorText/.test(entry)) {
      throw new Error('login-main.ts 没把 errorText 挂到 window，内联脚本会拿到 undefined');
    }
  });

  t('CDN：构建产物带内容哈希，且服务器按哈希分档设缓存', () => {
    const root = path.join(__dirname, '..', '..');
    const vite = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8');
    if (!/assetFileNames:\s*'assets\/\[name\]-\[hash\]/.test(vite)) {
      throw new Error('vite 的 assetFileNames 必须带 [hash]，否则 CSS 又是固定路径');
    }
    if (!/chunkFileNames:\s*'assets\/\[name\]-\[hash\]/.test(vite)) {
      throw new Error('vite 的 chunkFileNames 必须带 [hash]');
    }
    // v2 的静态缓存分档在 apps/server/src/app.ts 的 mountWeb 里
    const srv = fs.readFileSync(path.join(root, '..', 'server', 'src', 'app.ts'), 'utf8');
    if (!/immutable/.test(srv)) throw new Error('服务器未对带哈希资源设 immutable 长缓存');
    if (!/cache\('no-cache'\)/.test(srv))
      throw new Error('服务器未对 HTML / 无哈希资源设 no-cache');
    // SW 的双策略：带哈希 → 缓存优先；其余 → 网络优先
    const sw = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
    if (!/HASHED/.test(sw)) throw new Error('sw.js 缺少按哈希判定的双策略');
    if (!/VERSION = 'feedlore-v2/.test(sw))
      throw new Error('sw.js 版本未升到 feedlore-v2（旧 SW 会继续用旧缓存）');
  });

  t('CDN：Service Worker 预缓存清单不得含无哈希的样式表', () => {
    const root = path.join(__dirname, '..', '..');
    const sw = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
    if (/'\/style\.css'/.test(sw) || /'\/login\.css'/.test(sw)) {
      throw new Error(
        '预缓存含无哈希样式表 —— 文件名带 hash 后预缓存具体路径没有意义，反而可能缓存到旧版',
      );
    }
  });

  t('性能：服务器对文本类响应启用 gzip', () => {
    const root = path.join(__dirname, '..', '..');
    // v2 用 hono/compress：默认只压文本类型，图片自动跳过
    const srv = fs.readFileSync(path.join(root, '..', 'server', 'src', 'app.ts'), 'utf8');
    if (!/from 'hono\/compress'/.test(srv) || !/app\.use\(compress\(\)\)/.test(srv)) {
      throw new Error('app.ts 未启用 hono/compress —— 108KB CSS 原样传输，弱网下 FCP 超过 3.5 秒');
    }
  });

  // 图标基类守门：所有 sprite 图标类（<svg> + <use href="#i-xxx">）都必须落在基础组内。
  // 漏进去会有两种后果：
  //  1) 缺 width/height 约束 → <svg> 按 SVG 默认规则撑成 300×150（本次事故的放大版）；
  //  2) 缺 fill:none / stroke:currentColor → 路径被填成实心黑块
  //     （.rd-ch-search-ico 实测：搜索框里的放大镜圆圈变成一颗黑点）。
  t('图标：sprite 图标类必须在基础组内（含 fill:none / stroke:currentColor）', () => {
    const root = path.join(__dirname, '..', '..');
    // 归一化换行：仓库 style.css 在 Windows 工作区是 CRLF，但 CI(Linux) 检出为 LF，
    // 只用 \r\n 拼接 group 会在 Linux 上 indexOf 失败。统一转 LF 再比，跨平台稳定。
    const css = fs
      .readFileSync(path.join(root, 'src', 'style.css'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    // 取基础组（.ico 开头的那条选择器）
    const base = css.match(/^\.ico,\n([\s\S]{0,400}?)\{/m);
    if (!base) throw new Error('找不到图标基础组（.ico, … {）');
    const group = '.ico,\n' + base[1];
    const gi = css.indexOf(group);
    if (gi < 0) throw new Error('图标基础组定位失败');
    // 基础组正文必须含 fill:none 与 stroke:currentColor
    const ruleBody = css
      .slice(gi + group.length)
      .slice(0, 600)
      .split('}')[0];
    if (!/fill:\s*none/.test(ruleBody))
      throw new Error('图标基础组缺 fill:none —— 路径会被填成实心黑块');
    if (!/stroke:\s*currentColor/.test(ruleBody))
      throw new Error('图标基础组缺 stroke:currentColor —— 图标不会跟随文字颜色');
    // 扫源码：<svg className="X"> 且含 <use href="#i-… 的类，必须在基础组里
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(jsx|js)$/.test(e.name)) files.push(p);
      }
    };
    walk(path.join(root, 'src'));
    const svgCls = new Set();
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      const re = /<svg className="([^"]+)"[^>]*>\s*<use\s+href=['"]\{?['"]?#i-/g;
      let m;
      while ((m = re.exec(src))) {
        // 只取图标主类（第一个不是 .ico 的 token）；后面的 token 多是状态修饰（err / spin）
        const main = m[1].split(/\s+/).find((c) => c && c !== 'ico');
        if (main) svgCls.add(main);
      }
    }
    const missing = [...svgCls].filter(
      (c) => !new RegExp('\\.' + c + '(?![a-z0-9_-])', 'i').test(group),
    );
    if (missing.length) {
      throw new Error(
        '这些 sprite 图标类不在图标基础组内（会缺尺寸/描边约束）：' + missing.join(', '),
      );
    }
  });

  // ============ v1.6.0 合并头部 + App Shell；顶部标签栏移除 ============
  // 守门：三视图各自渲染合并后的 Row1（≡频道 / 标题 / 搜索 / ⋮）；内容区独立滚动、顶栏钉住；
  // 顶部标签栏（TagBar）整体移除（仅文章正文 .art-tags 保留）；品牌 logo 落在频道栏顶部。
  t('v1.6.0：各视图 Row1 合并 + App Shell 独立滚动；标签栏移除', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
    const cards = read('src/views/CardsView.tsx') + read('src/views/CardsView.parts.tsx');
    const reader =
      read('src/views/ReaderView.tsx') +
      read('src/views/ReaderView.body.tsx') +
      read('src/views/ReaderView.parts.tsx');
    const ai = read('src/ai/AiView.tsx') + read('src/ai/AiView.parts.tsx');
    for (const [name, src] of [
      ['CardsView', cards],
      ['ReaderView', reader],
      ['AiView', ai],
    ]) {
      if (src.indexOf('<OverflowMenu') < 0) throw new Error(name + ' 未渲染 ⋮ 溢出菜单');
      if (!/useTopbarHeight\(headRef\)/.test(src))
        throw new Error(name + ' 未调用 useTopbarHeight(headRef)');
    }
    if (cards.indexOf('cardControls') < 0)
      throw new Error('卡片页 ⋮ 应传 cardControls（排序 / 视图切换）');
    // 标签栏移除：不再有 <TagBar>；文章正文 .art-tags 必须保留
    for (const [n, src] of [
      ['CardsView', cards],
      ['ReaderView', reader],
    ]) {
      if (src.indexOf('<TagBar') >= 0) throw new Error(n + ' 不应再渲染 <TagBar>');
    }
    if (reader.indexOf('art-tags') < 0) throw new Error('文章正文标签 .art-tags 应保留');
    // 品牌 logo 移到频道栏顶部
    if (reader.indexOf('<BrandLogo') < 0 || cards.indexOf('<BrandLogo') < 0)
      throw new Error('频道栏顶部应有品牌 logo');
    const css = read('src/style.css');
    const head = css.match(/\.page-head,\s*\.reader-head,\s*\.cards-head \{([^}]*)\}/);
    if (!head || !/top:\s*0/.test(head[1])) throw new Error('Row1 应贴顶（top:0）');
    // App Shell：内容区独立滚动，顶栏在滚动容器内 sticky 钉住
    if (!/\.reader-main \{[^}]*overflow-y:\s*auto/.test(css))
      throw new Error('.reader-main 应独立滚动');
    if (!/#cardsRoot > main\.wrap \{[^}]*overflow-y:\s*auto/.test(css))
      throw new Error('卡片 main 应独立滚动');
    if (!/#aiView \{[^}]*overflow-y:\s*auto/.test(css)) throw new Error('#aiView 应独立滚动');
    if (/\.tagbar\b/.test(css) || /\.tag-chip\b/.test(css)) throw new Error('标签栏样式应已移除');
    const hr = css.match(/\.head-right\s*\{([^}]*)\}/);
    if (!hr || !/margin-left:\s*auto/.test(hr[1]))
      throw new Error('.head-right 应 margin-left:auto 靠右');
    const hook = read('src/shell/useTopbarHeight.ts');
    if (hook.indexOf('--topbar-h') < 0) throw new Error('useTopbarHeight 未写 --topbar-h');
    if (!/getBoundingClientRect\(\)\.height/.test(hook) || !/Math\.ceil/.test(hook)) {
      throw new Error('--topbar-h 应取整（小数像素会露 1px 缝）');
    }
    if (!/getClientRects\(\)\.length === 0/.test(hook))
      throw new Error('隐藏视图（display:none）测得 0 高时不应覆盖 --topbar-h');
  });

  t(
    'v1.7.0：⋮ 菜单不再承载三视图（已提升为常驻 ViewNav），仍承载 刷新 / 主题 / 设置 / 排序 / 视图切换',
    () => {
      const root = path.join(__dirname, '..', '..');
      const m = fs.readFileSync(path.join(root, 'src', 'ui', 'OverflowMenu.tsx'), 'utf8');
      // 三视图切换已常驻到 ViewNav，溢出菜单不应再内联视图项
      for (const id of ["'reader'", "'cards'", "'ai'"]) {
        if (m.indexOf(id) >= 0)
          throw new Error('⋮ 菜单不应再含视图项 ' + id + '（应常驻到 ViewNav）');
      }
      for (const fn of ['refresh', 'cycleTheme', 'openSettings']) {
        if (m.indexOf(fn) < 0) throw new Error('⋮ 菜单缺 ' + fn);
      }
      for (const s of ["'new'", "'old'", "'name'"]) {
        if (m.indexOf(s) < 0) throw new Error('排序档位缺 ' + s);
      }
      if (m.indexOf("'hot'") >= 0 || m.indexOf("'unread'") >= 0)
        throw new Error('排序档位含卡片页不支持的 hot/unread');
      if (m.indexOf('cardsSort') < 0 || m.indexOf('cardsView') < 0)
        throw new Error('排序 / 视图切换应经 cardsSort / cardsView');
      if (m.indexOf('role="menu"') < 0 || m.indexOf('role="menuitemradio"') < 0)
        throw new Error('⋮ 菜单缺 menu 语义');

      // 常驻视图导航应在独立组件里承载三视图切换
      const v = fs.readFileSync(path.join(root, 'src', 'ui', 'ViewNav.tsx'), 'utf8');
      for (const id of ["'reader'", "'cards'", "'ai'"]) {
        if (v.indexOf(id) < 0) throw new Error('ViewNav 缺视图项 ' + id);
      }
      if (v.indexOf('switchView') < 0) throw new Error('ViewNav 应调用 switchView 切换视图');
      if (v.indexOf('viewnav-btn') < 0) throw new Error('ViewNav 应使用 .viewnav-btn 结构');
      if (!/EVENT\.VIEW/.test(v)) throw new Error('ViewNav 应订阅内核的 EVENT.VIEW 高亮当前视图');
    },
  );

  // ============ 移动端底部视图标签栏（v2.4.0） ============
  // 视图切换在 ≤720px 从顶栏右簇挪到视口底部：位置类规则 jsdom 跑不了媒体查询，
  // 按源码守门；「切走记位置 / 切回恢复」的行为在下面的真实核心冒烟里验。
  t('底部标签栏：挂载点在三个视图之外，且复用同一份 ViewNav', () => {
    const root = path.join(__dirname, '..', '..');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const mj = fs.readFileSync(path.join(root, 'src', 'main.tsx'), 'utf8');
    if (html.indexOf('<div id="mobileTabbarRoot" class="mobile-tabbar"></div>') < 0) {
      throw new Error('index.html 缺 #mobileTabbarRoot 挂载点（class 必须是 mobile-tabbar）');
    }
    const at = html.indexOf('mobileTabbarRoot');
    // 挂在视图容器里面会被 container-type（.reader-head 等）变成 fixed 的包含块，
    // 标签栏就只贴在头部那一小块上 —— 挂载点必须是三个视图的同级、排在它们之后。
    for (const id of ['readerView', 'cardsView', 'aiView']) {
      if (html.indexOf('id="' + id + '"') > at)
        throw new Error('#' + id + ' 排到了标签栏挂载点之后');
    }
    const pts = fs.readFileSync(path.join(root, 'src', 'kernel', 'mount-points.ts'), 'utf8');
    if (!/id: 'mobileTabbarRoot', component: 'ViewNav'/.test(pts))
      throw new Error('挂载表未把 #mobileTabbarRoot 指向 ViewNav');
    if (!/mountAll\(\)/.test(mj)) throw new Error('main.tsx 未调用声明式装配入口');
  });

  t('style.css：≤720 顶栏实例让位、底部栏固定，且压在抽屉遮罩之下', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/^\.mobile-tabbar \{ display: none; \}$/m.test(css)) {
      throw new Error('基线必须 .mobile-tabbar{display:none}：桌面/平板仍用顶栏那一份导航');
    }
    const segs = css.match(/@media \(max-width: 720px\)[\s\S]*?\n\}\n/g) || [];
    const block = segs.join('\n');
    if (!block) throw new Error('缺 ≤720 媒体段');
    if (!/\.view-toolbar \.viewnav \{ display: none; \}/.test(block)) {
      throw new Error('≤720 未隐藏顶栏里的视图导航：会出现上下两排导航');
    }
    if (!/\.mobile-tabbar \{ display: block; \}/.test(block)) throw new Error('≤720 未显示底部栏');
    const bar = block.match(/\.mobile-tabbar \.viewnav \{([^}]*)\}/);
    if (!bar) throw new Error('缺 .mobile-tabbar .viewnav 定位规则');
    const b = bar[1];
    if (!/position: fixed/.test(b)) throw new Error('底部栏必须 fixed 贴视口：' + b.trim());
    // v2.5.0 起是悬浮胶囊：左右留出页边距、底边抬到安全区之上，高度仍等于 --tabbar-h。
    // v2.5.1 再压一档：两侧 12→16（更窄的胶囊）、距底 8→6、圆角 20→16，总占位 64→54px。
    if (!/left: var\(--sp-4\); right: var\(--sp-4\)/.test(b)) {
      throw new Error(
        '悬浮胶囊两侧要留出页边距（left/right: var(--sp-4)），否则又变成切页面的横条：' + b.trim(),
      );
    }
    if (!/bottom: calc\(6px \+ env\(safe-area-inset-bottom/.test(b)) {
      throw new Error('底部栏必须停在安全区之上（距底 6px）：' + b.trim());
    }
    if (!/height: var\(--tabbar-h\)/.test(b))
      throw new Error('底部栏高度应为 --tabbar-h：' + b.trim());
    if (!/border-radius: 16px/.test(b)) throw new Error('胶囊圆角应收到 16px（48px 高）');
    if (!/box-shadow: var\(--float-shadow\), inset 0 1px 0 var\(--float-hi\)/.test(b)) {
      throw new Error('浮层应使用「双层柔光 + 顶部高光」令牌，不要在改一处时硬编码阴影');
    }
    if (/backdrop-filter\s*:/.test(b)) throw new Error('常驻 fixed 表面不该再吃模糊预算');
    // 只压外框、不压手指落点：栏高 48 - 上下各 2 = 44，仍满足触屏命中。
    const btn = block.match(/\.mobile-tabbar \.viewnav-btn \{([^}]*)\}/);
    if (!btn) throw new Error('缺 .mobile-tabbar .viewnav-btn 规则');
    if (!/height: calc\(var\(--tabbar-h\) - 4px\)/.test(btn[1]) || !/margin: 2px 0/.test(btn[1])) {
      throw new Error('底栏按钮应 44px 高（48 - 上下各 2），触屏命中不能跟着外框一起缩');
    }
    // 间距刻度统一后允许走 --sp-0 令牌（=2px），断言仍守住「必须收紧到 2px」这一事实
    if (!/gap: (2px|var\(--sp-0\))/.test(btn[1]) || !/border-radius: 12px/.test(btn[1])) {
      throw new Error('底栏按钮内间距/圆角未同步收紧');
    }
    if (
      !/\.mobile-tabbar \.viewnav-btn \.ico \{ width: 18px; height: 18px; font-size: 18px; \}/.test(
        block,
      )
    ) {
      throw new Error('底栏图标应收到 18px');
    }
    if (!/\.mobile-tabbar \.viewnav-btn \.btn-label \{[^}]*font-size: var\(--fs-sm\)/.test(block)) {
      throw new Error('底栏文字应提到 12px（--fs-sm），10px 在长列表里读不清');
    }
    const zi = b.match(/z-index: (\d+)/);
    const mask = css.match(/--z-drawer-mask: (\d+)/);
    if (!zi || !mask) throw new Error('底部栏 z-index 或 --z-drawer-mask 缺失');
    if (Number(zi[1]) >= Number(mask[1])) {
      throw new Error(
        `标签栏 z-index ${zi[1]} 必须低于抽屉遮罩 ${mask[1]}，否则抽屉打开时两层导航打架`,
      );
    }
  });

  t('style.css：三个滚动容器各按 --tabbar-h 预留底部，且就是 activeScrollEl 那一组', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    const st = fs.readFileSync(path.join(root, 'src', 'core', 'state.ts'), 'utf8');
    if (!/^ {2}--tabbar-h: 48px;$/m.test(css))
      throw new Error(':root 缺 --tabbar-h: 48px（预留高度与栏高必须同源）');
    const segs = css.match(/@media \(max-width: 720px\)[\s\S]*?\n\}\n/g) || [];
    const block = segs.join('\n');
    const padAt = block.indexOf('padding-bottom: calc(var(--tabbar-h)');
    if (padAt < 0) throw new Error('≤720 未给滚动容器预留底部空间：最后一条内容会被标签栏盖住');
    // 选择器列表是多行的，往回取到规则开头（再兜一层长度，够装下三条选择器）
    const pad = block.slice(Math.max(0, padAt - 200), padAt).replace(/\/\*[\s\S]*?\*\//g, '');
    // 预留规则的选择器必须覆盖 activeScrollEl() 返回的三个容器，少一个就是那个页面被盖住
    const containers = [
      ['.reader-main', '#readerView .reader-main'],
      ['#cardsRoot > main.wrap', '#cardsRoot > main.wrap'],
      ['#aiView', "getElementById('aiView')"],
    ];
    for (const [cssSel, jsSel] of containers) {
      if (!pad.includes(cssSel)) throw new Error('预留底部空间缺滚动容器 ' + cssSel);
      if (!st.includes(jsSel))
        throw new Error(
          'activeScrollEl 已不再取 ' + cssSel + '（找的是 ' + jsSel + '），本条守门需同步',
        );
    }
    // toast 默认底边 40px 落在标签栏高度里，z-index 又高于栏 —— 提示语会骑在标签栏上
    if (
      !/\.toast \{ bottom: calc\(var\(--tabbar-h\) \+ var\(--sp-5\) \+ env\(safe-area-inset-bottom/.test(
        block,
      )
    ) {
      throw new Error('≤720 未把 toast 抬到标签栏之上');
    }
  });

  t('玻璃与浮层：模糊走 --glass-blur + 饱和度，常驻浮层只用柔光与高光', () => {
    const css = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    // 两个全屏遮罩：模糊值走主题令牌（16px），并加一点饱和度让背后颜色透出来
    const glass =
      /backdrop-filter: blur\(var\(--glass-blur\)\) saturate\(1\.4\); -webkit-backdrop-filter: blur\(var\(--glass-blur\)\) saturate\(1\.4\);/;
    // 同名规则有多条（定位 / 窄屏各一份），取带模糊声明的那一条
    const ruleWithBlur = (sel) =>
      [...css.matchAll(new RegExp('\\.' + sel + ' \\{([^}]*)\\}', 'g'))]
        .map((m) => m[1])
        .find((body) => /backdrop-filter/.test(body));
    const modal = ruleWithBlur('modal-mask');
    const cmdk = ruleWithBlur('cmdk-mask');
    if (!modal || !glass.test(modal))
      throw new Error('.modal-mask 应走 --glass-blur + saturate(1.4)');
    if (!cmdk || !glass.test(cmdk)) throw new Error('.cmdk-mask 应走 --glass-blur + saturate(1.4)');
    // 三套主题（亮 / 暗 / GitHub 暗）都要有令牌，否则切主题就掉回无模糊
    for (const tok of ['--glass-blur: 16px;', '--float-shadow:', '--float-hi:']) {
      const n = (css.match(new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || [])
        .length;
      if (n !== 3) throw new Error(`${tok} 应在三套主题各定义一次（当前 ${n}）`);
    }
    // 模糊声明总数仍是 4（两遮罩 × webkit 双写），不能被浮层偷偷加回去
    const decls = (css.match(/backdrop-filter:/g) || []).length;
    if (decls !== 4) throw new Error(`backdrop-filter 声明应为 4 条（当前 ${decls}）`);
    // 回顶钮也走同一套浮层语言
    const top = css.match(/^\.scroll-top \{([^}]*)\}/m);
    if (!top || !/var\(--float-shadow\), inset 0 1px 0 var\(--float-hi\)/.test(top[1])) {
      throw new Error('回顶钮应与底栏共用浮层阴影');
    }
  });

  // ============ v2.5.0 资讯流改版 ============
  t('源码：横滑频道条已移除，两页都不再引用 ChannelTabs', () => {
    const root = path.join(__dirname, '..', '..');
    if (fs.existsSync(path.join(root, 'src', 'ui', 'ChannelTabs.tsx')))
      throw new Error('ChannelTabs.tsx 仍存在');
    for (const v of ['ReaderView.tsx', 'CardsView.tsx']) {
      const src = fs.readFileSync(path.join(root, 'src', 'views', v), 'utf8');
      if (/ChannelTabs|chan-tabs/.test(src)) throw new Error(v + ' 仍引用横滑频道条');
    }
    const files = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        if (fs.statSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        if (/\.(js|jsx|ts|tsx)$/.test(name)) files.push(p);
      }
    };
    walk(path.join(root, 'src'));
    const dup = files.filter((p) =>
      /(?:className|classList|createElement)[^\n]*chan-tab/.test(fs.readFileSync(p, 'utf8')),
    );
    if (dup.length)
      throw new Error('仍存在横滑频道条实现：' + dup.map((p) => path.relative(root, p)).join(', '));
  });

  t('style.css：横滑频道条样式已清除', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (/\.chan-tab(?:s|-)/.test(css))
      throw new Error('style.css 仍残留 .chan-tabs / .chan-tab 规则');
  });

  t('style.css：文章列表是圆角卡片行（面板底 + 细边 + 轻阴影 + 展开箭头）', () => {
    const css = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const list = css.match(/\.reader-list \{([^}]*)\}/);
    if (!list || !/gap: var\(--sp-3\)/.test(list[1])) throw new Error('卡片之间应留 --sp-3 间距');
    const item = css.match(/\.art-item \{([^}]*)\}/);
    if (!item) throw new Error('缺 .art-item 基础规则');
    if (!/background:\s*var\(--panel\)/.test(item[1]))
      throw new Error('卡片应有面板底（不能是透明行）');
    if (!/border: 1px solid var\(--border\)/.test(item[1])) throw new Error('卡片缺细边');
    if (!/border-radius: var\(--radius\)/.test(item[1])) throw new Error('卡片应圆角');
    if (!/box-shadow:\s*var\(--elevation-1\)/.test(item[1]))
      throw new Error('文章行应与卡片/行同一档轻阴影（--elevation-1）');
    if (!/overflow: hidden/.test(item[1])) throw new Error('卡片需裁掉溢出的缩略图');
    const caret = css.match(/\.art-caret \{([^}]*)\}/);
    if (!caret) throw new Error('缺 .art-caret 规则');
    if (!/font-size:\s*1rem/.test(caret[1]) || !/color:\s*var\(--text-faint\)/.test(caret[1])) {
      throw new Error('展开箭头应 1rem、低对比');
    }
    if (!/\.art-item\.open \.art-caret \{[^}]*transform:\s*rotate\(90deg\)/.test(css)) {
      throw new Error('展开后箭头应转 90°');
    }
    if (!/\.art-item\.is-line \.art-caret \{[^}]*margin-top:\s*0/.test(css)) {
      throw new Error('单行卡片里箭头应垂直居中（margin-top: 0）');
    }
    // 手机上紧凑档不压成单行：标题一行（可换到两行），来源时间落到第二行
    if (
      !/手机上紧凑仍占两行[\s\S]{0,700}?\.art-item\.is-line \.art-text \{[^}]*flex-direction: column/.test(
        css,
      )
    ) {
      throw new Error('手机上紧凑密度应收成两行（art-text 纵向排列）');
    }
    if (
      !/手机上紧凑仍占两行[\s\S]{0,1400}?\.art-item\.is-line \.art-title \{[^}]*white-space: normal/.test(
        css,
      )
    ) {
      throw new Error('手机上紧凑标题应恢复换行（最多两行）');
    }
    // 动作列是 .art-row 的第二列，grid 自动算宽；不再靠 translateY / 五套 padding-right 让位。
    const artRow = css.match(/\.art-row \{([^}]*)\}/);
    if (!artRow || !/display:\s*grid/.test(artRow[1])) throw new Error('文章行应为 grid 两列布局');
    if (!/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/.test(artRow[1])) {
      throw new Error('文章行列宽应为 minmax(0,1fr) auto（第二列留给动作）');
    }
    const baseActs = css.match(/\.art-acts \{([^}]*)\}/);
    if (!baseActs || !/flex-direction:\s*column/.test(baseActs[1])) throw new Error('动作列应竖排');
    if (/position:\s*absolute/.test(baseActs[1]))
      throw new Error('动作列不能再绝对定位（会盖住标题）');
    if (/\.art-item\.is-line \.art-acts \{[^}]*translateY\(-50%\)/.test(css)) {
      throw new Error('动作列已由 grid 垂直居中，不该再靠 translateY');
    }
    const title = css.match(/\.art-title \{([^}]*)\}/);
    if (!title || !/-webkit-line-clamp: 3/.test(title[1])) throw new Error('标题应最多 3 行');
    const thumb = css.match(/\.art-thumb \{([^}]*)\}/);
    if (!thumb || !/aspect-ratio: 4 \/ 3/.test(thumb[1])) throw new Error('缩略图应为 4:3');
    if (/\.art-item\.has-thumb \.art-acts \{/.test(css)) {
      throw new Error('动作列已独立成列、不再压在缩略图上，暗底 / 白图标补丁应删除');
    }
    const sum = css.match(/\.art-sum \{([^}]*)\}/);
    if (!sum || !/-webkit-line-clamp: 2/.test(sum[1])) throw new Error('摘要应最多 2 行');
    if (!/\.art-item\.has-sum \.art-title \{[^}]*-webkit-line-clamp: 2/.test(css)) {
      throw new Error('摘要开启时标题应收紧到 2 行（否则整条被摘要撑高）');
    }
    // 落点闪烁只叠加主色光圈，不能把卡片本身的阴影抹掉
    if (!/@keyframes artFlash[\s\S]*?100%\s*\{\s*box-shadow:\s*var\(--elevation-1\)/.test(css)) {
      throw new Error('artFlash 结束帧应回到文章行阴影，否则闪完卡片就塌了');
    }
    if (!/\.art-item:hover \{[^}]*box-shadow:\s*var\(--elevation-2\)/.test(css)) {
      throw new Error('文章行悬停应抬到 --elevation-2，与卡片/行的手感一致');
    }

    // 纯文字 + 隐藏摘要 = 单行清单。三条缺一不可：标题单行省略、元信息不换行、动作垂直居中。
    // 少了 min-width:0 的 flex 子项不肯收缩，省略号根本不会出现；元信息一旦换行就退回两行。
    const lineTitle = css.match(/\.art-item\.is-line \.art-title \{([^}]*)\}/);
    if (!lineTitle) throw new Error('缺 .art-item.is-line .art-title 规则');
    if (
      !/white-space: nowrap/.test(lineTitle[1]) ||
      !/text-overflow: ellipsis/.test(lineTitle[1])
    ) {
      throw new Error('单行模式标题应 nowrap + ellipsis');
    }
    if (!/min-width: 0/.test(lineTitle[1]))
      throw new Error('单行模式标题缺 min-width: 0，flex 下省略号不生效');
    const lineText = css.match(/\.art-item\.is-line \.art-text \{([^}]*)\}/);
    if (!lineText || !/flex-direction: row/.test(lineText[1]))
      throw new Error('单行模式 art-text 应改成横向排列');
    const lineMeta = css.match(/\.art-item\.is-line \.art-meta \{([^}]*)\}/);
    if (!lineMeta || !/flex-wrap: nowrap/.test(lineMeta[1]))
      throw new Error('单行模式元信息应 nowrap（换行就等于回到两行）');
    // 动作列宽度由 grid 算，文字列里不该再出现任何「给按钮让位」的固定 padding。
    if (/\.art-(?:meta|text)[^{]*\{[^}]*padding-right:\s*(?:40|44|60|64|96)px/.test(css)) {
      throw new Error('动作列改 grid 后，文字列不该再有 40/44/60/64/96px 让位宽度');
    }

    // 文件末尾还有两段「组件统一」规则（v1.1.7 拟态 / v1.3.8 统一表面），
    // 同特异度靠源顺序取胜。只在前面写好样式，会被它们整段反盖回拟态卡 ——
    // 真机上量出来就是「行式列表每条都带渐变底 + 6px 柔光阴影」。
    // 这里验最终生效的那条（去掉媒体查询块后的最后一条同类规则）。
    const top = (() => {
      let out = '',
        i = 0;
      for (;;) {
        const at = css.indexOf('@media', i);
        if (at < 0) return out + css.slice(i);
        out += css.slice(i, at);
        const brace = css.indexOf('{', at);
        let depth = 0,
          j = brace;
        for (; j < css.length; j++) {
          if (css[j] === '{') depth++;
          else if (css[j] === '}' && --depth === 0) break;
        }
        i = j + 1;
      }
    })();
    const lastRule = (sel) => {
      const re = new RegExp(
        '(?:^|\\n)\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}',
        'g',
      );
      let m,
        body = '';
      while ((m = re.exec(top))) body = m[1];
      return body;
    };
    const effective = lastRule('.art-item');
    if (!/background:\s*var\(--panel\)/.test(effective))
      throw new Error('卡片最终生效规则应是面板底（末尾拟态块反盖了卡片外壳）');
    if (!/box-shadow:\s*var\(--elevation-1\)/.test(effective))
      throw new Error('文章行最终生效规则应保留 --elevation-1');
    if (/var\(--neu-/.test(effective)) throw new Error('文章卡片最终生效规则里又出现了拟态阴影');
    if (
      !/border-color:\s*var\(--border-strong\)/.test(lastRule('.art-item:hover')) ||
      /var\(--neu-/.test(lastRule('.art-item:hover'))
    ) {
      throw new Error('文章卡片悬停应加深描边 + 轻抬阴影，不该用拟态阴影');
    }
    // 收藏只靠星标标金：通栏行式里左侧主色竖条会被读成「当前选中」或未读标记
    const favRules = [...css.matchAll(/\.art-item\.is-fav[^{]*\{([^}]*)\}/g)].map((m) => m[1]);
    if (favRules.some((b) => /inset 3px 0 0 var\(--accent\)/.test(b))) {
      throw new Error('收藏文章不该再压左侧主色竖条（星标已经标金）');
    }
    if (!/\.art-item\.is-fav \.art-star\[data-fav\]\s*\{[^}]*color:\s*var\(--star\)/.test(css)) {
      throw new Error('收藏态必须保留星标标金，否则列表里看不出收藏');
    }
    for (const sel of ['.card', '.row-item']) {
      if (!/box-shadow:\s*var\(--elevation-1\)/.test(lastRule(sel))) {
        throw new Error(
          `${sel} 最终生效阴影应是 --elevation-1（末尾拟态块反盖了 v2.5.0 薄边浅影）`,
        );
      }
      if (!/background:\s*var\(--panel\)/.test(lastRule(sel))) {
        throw new Error(`${sel} 最终生效底色应是 --panel（不该是拟态渐变）`);
      }
      if (/var\(--neu-/.test(lastRule(sel)))
        throw new Error(`${sel} 最终生效规则里不该再有拟态阴影`);
    }
    if (!/box-shadow:\s*var\(--elevation-2\)/.test(lastRule('.card:hover')))
      throw new Error('.card:hover 最终生效阴影应是 --elevation-2');
    if (!/box-shadow:\s*var\(--elevation-2\)/.test(lastRule('.row-item:hover')))
      throw new Error('.row-item:hover 最终生效阴影应是 --elevation-2');
    if (!/var\(--elevation-1\), inset 3px 0 0 var\(--accent\)/.test(lastRule('.row-item.is-fav'))) {
      throw new Error('收藏行应保留浅影 + 左侧主色条');
    }
  });

  t('回顶钮：挂载点在视图之外，滚过一屏才出现，浮在标签栏之上', () => {
    const root = path.join(__dirname, '..', '..');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const at = html.indexOf('id="scrollTopRoot"');
    if (at < 0) throw new Error('index.html 缺 #scrollTopRoot 挂载点');
    for (const id of ['readerView', 'cardsView', 'aiView']) {
      if (html.indexOf('id="' + id + '"') > at)
        throw new Error('#' + id + ' 排在回顶钮之后（回顶钮必须在视图之外）');
    }
    const _mj = fs.readFileSync(path.join(root, 'src', 'main.tsx'), 'utf8');
    const pts = fs.readFileSync(path.join(root, 'src', 'kernel', 'mount-points.ts'), 'utf8');
    if (!/id: 'scrollTopRoot', component: 'ScrollTop'/.test(pts))
      throw new Error('挂载表未把 #scrollTopRoot 指向 ScrollTop');
    const st = fs.readFileSync(path.join(root, 'src', 'ui', 'ScrollTop.tsx'), 'utf8');
    if (!/SHOW_AFTER = 600/.test(st)) throw new Error('出现阈值应为 600px（滚过一屏）');
    if (!/addEventListener\('scroll'/.test(st)) throw new Error('缺滚动监听');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    const rule = css.match(/^\.scroll-top \{([^}]*)\}/m);
    if (!rule) throw new Error('缺 .scroll-top 样式');
    if (!/position: fixed/.test(rule[1])) throw new Error('回顶钮应固定在视口');
    if (!/border-radius: 50%/.test(rule[1])) throw new Error('回顶钮应是圆形');
    if (
      !/bottom: calc\(var\(--tabbar-h\) \+ var\(--sp-5\) \+ env\(safe-area-inset-bottom/.test(
        rule[1],
      )
    ) {
      throw new Error('手机端要浮在标签栏之上');
    }
    const bar = css.match(/\.mobile-tabbar \.viewnav \{([^}]*)\}/);
    const zi = rule[1].match(/z-index: (\d+)/);
    if (!bar || !zi) throw new Error('缺 z-index（回顶钮 / 标签栏）');
    const barZi = bar[1].match(/z-index: (\d+)/);
    if (Number(zi[1]) >= Number(barZi[1])) throw new Error('回顶钮 z-index 必须低于标签栏');
    if (!/@media \(min-width: 721px\) \{\s*\.scroll-top \{ bottom: var\(--sp-6\); \}/.test(css)) {
      throw new Error('桌面要回到普通页边距（没有底部标签栏）');
    }
  });

  t('style.css：≤560 仅列表行收起「打开原文」（卡片融合胶囊常显，命中区 44px）', () => {
    const css = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const segs = css.match(/@media \(max-width: 560px\)[\s\S]*?\n\}\n/g) || [];
    const block = segs.join('\n');
    const hide = block.match(/([^{}]*?)\{\s*display: none; \}/g) || [];
    for (const sel of [
      '.card-media-actions .btn-open',
      '.card-meta.card-act-btn',
      '.row-actions .btn-open',
    ]) {
      const hidden = hide.some((r) => r.includes(sel));
      if (sel === '.row-actions .btn-open') {
        if (!hidden) throw new Error('≤560 未收起「打开原文」：' + sel);
      } else if (hidden) {
        throw new Error('≤560 不应隐藏：' + sel + '（卡片顶栏胶囊 44px 放得下）');
      }
    }
    if (/\.btn-copy[^{}]*\{[^}]*width:\s*(?:30|36|40)px/.test(block))
      throw new Error('≤560 不应把复制链接命中区缩回 40px 以下');
    const touch = css.match(/@media \(pointer: coarse\), \(max-width: 720px\) \{([\s\S]*?)\n\}/);
    if (
      !touch ||
      !/\.card-meta \{ height: 28px; \}/.test(touch[1]) ||
      !/\.card-meta\.card-act-btn::before \{ inset: -8px; \}/.test(touch[1])
    )
      throw new Error('≤560 卡片融合胶囊应继承 28px 视觉槽 + 44×44 命中区');
  });

  // 「恢复上次位置」只属于视图导航：筛选 / 深链 / 命令面板换了列表，沿用旧位置会停在半截。
  t('源码：只有 ViewNav 传 restoreScroll，其它 switchView 调用保持回顶', () => {
    const root = path.join(__dirname, '..', '..');
    const calls = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        if (fs.statSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        if (!/\.(js|jsx|ts|tsx)$/.test(name)) continue;
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(/switchView\(([^)]*)\)/g)) {
          calls.push({ rel: path.relative(root, p), arg: m[0] });
        }
      }
    };
    walk(path.join(root, 'src'));
    if (calls.length < 5)
      throw new Error('没抓到 switchView 调用，本条守门失效（' + calls.length + ' 处）');
    for (const c of calls) {
      const isNav = c.rel === path.join('src', 'ui', 'ViewNav.tsx');
      if (isNav) {
        if (!/restoreScroll/.test(c.arg))
          throw new Error('ViewNav 必须传 restoreScroll，否则切回来又回顶');
        if (!/retap/.test(c.arg)) throw new Error('ViewNav 必须传 retap，再点当前视图要能回顶');
      } else if (/restoreScroll|retap/.test(c.arg)) {
        throw new Error(c.rel + ' 不该要求恢复位置：' + c.arg);
      }
    }
  });

  // 安装壳（WebAPK）的底栏颜色取自清单，且只在安装 / 后台刷新时重读 —— 页面 CSS 和运行时
  // 都改不了，换主题也不会变。所以清单固定深色（= 暗色 --bg）：暗色下不留白条；浅色下是
  // 一条深色底栏，这是有意选择。系统状态栏另由 meta theme-color 按当前主题走，两条链路无关。
  // 顶色仍必须等于页面真正画出来的 --bg（不是面板色 --panel）。
  t('manifest.json：安装壳恒用深色 --bg；meta theme-color 仍随主题等于各档 --bg', () => {
    const root = path.join(__dirname, '..', '..');
    const mf = JSON.parse(fs.readFileSync(path.join(root, 'public', 'manifest.json'), 'utf8'));
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    const metas = [
      ...html.matchAll(/<meta name="theme-color" content="([^"]+)"(?: media="([^"]+)")?>/g),
    ].map((m) => ({ color: m[1], media: m[2] || '' }));
    const light = metas.find((m) => /prefers-color-scheme:\s*light/.test(m.media));
    const dark = metas.find((m) => /prefers-color-scheme:\s*dark/.test(m.media));
    const bg = (css.match(/:root\s*\{[\s\S]*?--bg:\s*(#[0-9a-fA-F]{3,8});/) || [])[1];
    const bgDark = (css.match(
      /html\[data-theme="dark"\]\s*\{[\s\S]*?--bg:\s*(#[0-9a-fA-F]{3,8});/,
    ) || [])[1];
    const bgGithub = (css.match(
      /html\[data-theme="github"\]\s*\{[\s\S]*?--bg:\s*(#[0-9a-fA-F]{3,8});/,
    ) || [])[1];
    if (!light || !dark || !bg || !bgDark || !bgGithub) {
      throw new Error('没抓到亮 / 暗 theme-color 或三套 --bg，本条守门失效');
    }
    const norm = (v) => String(v).toLowerCase();
    if (norm(mf.theme_color) !== norm(bgDark)) {
      throw new Error(
        '清单 theme_color(' +
          mf.theme_color +
          ') 应等于暗色 --bg(' +
          bgDark +
          ')：安装壳底栏取它，浅色清单会在暗色下留白条',
      );
    }
    if (norm(mf.background_color) !== norm(bgDark)) {
      throw new Error(
        '清单 background_color(' +
          mf.background_color +
          ') 应等于暗色 --bg(' +
          bgDark +
          ')：启动屏会先闪一帧浅色',
      );
    }
    if (norm(light.color) !== norm(bg)) {
      throw new Error(
        '亮色 meta(' + light.color + ') 应等于亮色 --bg(' + bg + ')：页面顶部画的就是这个颜色',
      );
    }
    if (norm(dark.color) !== norm(bgDark)) {
      throw new Error(
        '深色 meta(' +
          dark.color +
          ') 应等于深色 --bg(' +
          bgDark +
          ')：JS 未跑时状态栏靠它兜底，色差就是首屏闪一条色带',
      );
    }
    // 首屏内联脚本跑在样式表之前，只能硬编码三档；必须与 --bg 同值，否则第一帧仍跳一次色。
    const map = html.match(
      /var THEME_COLORS = \{ light: '(#[0-9a-fA-F]{3,8})', dark: '(#[0-9a-fA-F]{3,8})', github: '(#[0-9a-fA-F]{3,8})' \};/,
    );
    if (!map) throw new Error('index.html 没抓到 THEME_COLORS 三档映射');
    if (
      norm(map[1]) !== norm(bg) ||
      norm(map[2]) !== norm(bgDark) ||
      norm(map[3]) !== norm(bgGithub)
    ) {
      throw new Error('index.html THEME_COLORS 与 --bg 不一致：' + map.slice(1, 4).join(' / '));
    }
  });

  // 两条 theme-color 兜底必须一起改：浏览器只认 media 命中的那条，
  // 只改第一条（旧写法）会在系统深浅与当前主题相反时留下旧色。
  // 颜色必须取自 --bg：运行时两处同步都读计算值，报 --panel 会与页面顶部差一档灰。
  t('theme-color：同步色取自 --bg，内联脚本与运行时都改写全部条目', () => {
    const root = path.join(__dirname, '..', '..');
    for (const f of [
      'index.html',
      'login.html',
      'src/core/ui.pwa.ts',
      'src/core/state.appearance.ts',
    ]) {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      if (!/querySelectorAll\('meta\[name="theme-color"\]'\)/.test(src)) {
        throw new Error(
          f + ' 没有改写全部 theme-color 条目：只改第一条会在系统深浅与主题相反时留下旧色',
        );
      }
    }
    for (const f of ['src/core/ui.pwa.ts', 'src/core/state.appearance.ts']) {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      if (!/getPropertyValue\('--bg'\)/.test(src)) throw new Error(f + ' 运行时同步没有取 --bg');
      if (/getPropertyValue\('--panel'\)/.test(src))
        throw new Error(f + ' 仍从 --panel 取同步色：状态栏会与页面顶部差一档灰');
    }
  });

  // 样式表到达之前，画布 / 滚动条 / 表单控件先按系统深浅定一档，深色下不先闪一块白。
  t('index.html 与 login.html 都有 color-scheme 兜底', () => {
    const root = path.join(__dirname, '..', '..');
    for (const f of ['index.html', 'login.html']) {
      const html = fs.readFileSync(path.join(root, f), 'utf8');
      if (!/<meta name="color-scheme" content="light dark">/.test(html)) {
        throw new Error(f + ' 缺 <meta name="color-scheme" content="light dark">');
      }
    }
  });

  // 登录页是独立文档：theme-color 同样要与 login.css 的 --bg 同源（三档都写死在这里）。
  t('login.html：theme-color 与 login.css 的 --bg 同源', () => {
    const root = path.join(__dirname, '..', '..');
    const html = fs.readFileSync(path.join(root, 'login.html'), 'utf8').replace(/\r\n/g, '\n');
    const css = fs.readFileSync(path.join(root, 'src', 'login.css'), 'utf8').replace(/\r\n/g, '\n');
    const metas = [
      ...html.matchAll(/<meta name="theme-color" content="([^"]+)"(?: media="([^"]+)")?>/g),
    ].map((m) => ({ color: m[1], media: m[2] || '' }));
    const light = metas.find((m) => /prefers-color-scheme:\s*light/.test(m.media));
    const dark = metas.find((m) => /prefers-color-scheme:\s*dark/.test(m.media));
    const bg = (css.match(/:root\s*\{[\s\S]*?--bg:\s*(#[0-9a-fA-F]{3,8});/) || [])[1];
    const bgDark = (css.match(
      /html\[data-theme="dark"\]\s*\{[\s\S]*?--bg:\s*(#[0-9a-fA-F]{3,8});/,
    ) || [])[1];
    if (!light || !dark || !bg || !bgDark) throw new Error('没抓到登录页 theme-color 或 --bg');
    const norm = (v) => String(v).toLowerCase();
    if (norm(light.color) !== norm(bg))
      throw new Error('登录页亮色 meta(' + light.color + ') 应为 --bg(' + bg + ')');
    if (norm(dark.color) !== norm(bgDark))
      throw new Error('登录页深色 meta(' + dark.color + ') 应为 --bg(' + bgDark + ')');
  });

  t('登录页：同源字号 / 统一校验出口 / 提交忙态', () => {
    const root = path.join(__dirname, '..', '..');
    const html = fs.readFileSync(path.join(root, 'login.html'), 'utf8').replace(/\r\n/g, '\n');
    const css = fs.readFileSync(path.join(root, 'src', 'login.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/novalidate/.test(html) || !/请输入用户名和密码/.test(html)) {
      throw new Error('登录页空值校验要统一走常驻 role=alert 红框，不要原生气泡');
    }
    if (
      !/setAttribute\('aria-busy', 'true'\)/.test(html) ||
      !/removeAttribute\('aria-busy'\)/.test(html)
    ) {
      throw new Error('登录提交缺 aria-busy 置忙 / 复位');
    }
    if (!/button\[aria-busy="true"\]::after/.test(css) || !/@keyframes loginSpin/.test(css)) {
      throw new Error('登录按钮缺转圈指示');
    }
    if (
      !/setAttribute\('data-font-size', fontSize\)/.test(html) ||
      !/html\[data-font-size="l"\]/.test(css)
    ) {
      throw new Error('登录页未响应界面字号');
    }
    if (!/getPropertyValue\('--bg'\)/.test(html)) {
      throw new Error('运行时 theme-color 必须从 CSS 计算值取 --bg');
    }
    if (/font-size:\s*(12|13|14|20)px/.test(css)) {
      throw new Error('登录页仍有组件字号写死 px，界面字号开关会是死的');
    }
  });

  t('登录页玻璃拟态：唯一磨砂玻璃、大圆角、流动光晕与减动效', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'login.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/--login-radius:\s*28px/.test(css)) throw new Error('登录卡应用 28px 大圆角令牌');
    if (!/--glass-bg:\s*color-mix\(in srgb, var\(--panel\)/.test(css))
      throw new Error('玻璃卡底色必须从主题 --panel 派生，不能写死装饰色板');
    // 卡片是静止表面：全页只允许这一处磨砂玻璃（标准属性 + -webkit 双写恰好各一条）。
    // 只数行首的真实声明，避免把 @supports not 条件里的探测值也算进去。
    const std = (css.match(/^\s*backdrop-filter:\s*blur\(/gm) || []).length;
    const webkit = (css.match(/^\s*-webkit-backdrop-filter:\s*blur\(/gm) || []).length;
    if (std !== 1 || webkit !== 1)
      throw new Error(`登录页只允许卡片一处磨砂玻璃，当前标准 ${std} / webkit ${webkit}`);
    if (
      !/@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\)/.test(
        css,
      )
    )
      throw new Error('无 backdrop-filter 的旧 WebView 要有实色回退');
    if (!/@supports not \(color: color-mix\(in srgb, red 50%, transparent\)\)/.test(css))
      throw new Error('无 color-mix 的旧 WebView 要有静态回退');
    for (const k of ['@keyframes auraDriftA', '@keyframes auraDriftB', '@keyframes cardSheen']) {
      if (!css.includes(k)) throw new Error('缺登录页流光关键帧：' + k);
    }
    if (!/body::before,\s*body::after\s*\{/.test(css)) throw new Error('缺少流动光晕伪元素');
    if (
      !/prefers-reduced-motion: reduce[\s\S]*body::before,\s*body::after\s*\{\s*animation:\s*none/.test(
        css,
      )
    )
      throw new Error('减少动效时必须停掉流动光晕与卡片流光');
    if (!/\.theme-toggle::before\s*\{[\s\S]*?inset:\s*-6px/.test(css))
      throw new Error('主题切换按钮触屏命中需扩到 44×44');
  });

  t('交互反馈：确认框内联校验 / 撤销键盘可达 / hover 与 click 分流 / 触屏命中', () => {
    const root = path.join(__dirname, '..', '..');
    const ov = fs.readFileSync(path.join(root, 'src', 'ui', 'Overlays.tsx'), 'utf8');
    const om = fs.readFileSync(path.join(root, 'src', 'ui', 'OverflowMenu.tsx'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (
      !/className="confirm-err" id="confirmErr" role="alert"/.test(ov) ||
      !/setErr\(c\.input\.label/.test(ov)
    ) {
      throw new Error('确认框必填校验缺常驻 role=alert 与内联错误');
    }
    if (!/aria-invalid=\{err/.test(ov) || !/\.confirm-input\[aria-invalid="true"\]/.test(css)) {
      throw new Error('校验失败时输入框要同时给 aria-invalid 与红边');
    }
    if (/className="toast-act"[^>]*tabIndex=\{-1\}/.test(ov)) {
      throw new Error('toast 撤销按钮不能移出 Tab 序列：键盘用户无法撤销');
    }
    if (!/\.toast-act::after/.test(css) || !/\.dd-group-filter::after/.test(css)) {
      throw new Error('行内动作 / 分组漏斗缺 44px 命中补偿');
    }
    const channelFilter = css.match(
      /\.rd-ch-filter \{[^}]*position:\s*relative;[^}]*width:\s*44px;[^}]*height:\s*44px/,
    );
    if (!channelFilter) {
      throw new Error('频道漏斗触屏应使用 44px 实盒，不再依赖伪元素');
    }
    if (
      !/matchMedia\('\(hover: hover\) and \(pointer: fine\)'\)/.test(om) ||
      !/if \(canHover\(\)\) setSubOpen\(true\)/.test(om)
    ) {
      throw new Error('排序子菜单要按 hover 能力分流，别让合成 mouseenter 与 click 互相打架');
    }
    // hover-only 控件必须有触屏常显出口；新增隐藏式控件时把选择器加进这份清单
    const cap = css
      .split('@media (hover: none)')
      .slice(1)
      .map((s) => s.slice(0, 600))
      .join('\n');
    for (const sel of [
      '.feed-group-rename',
      '.feed-row .drag-handle',
      '.dd-group-filter',
      '.rd-ch-filter',
      '.card-meta.card-act-btn',
    ]) {
      if (cap.indexOf(sel) < 0) throw new Error(sel + ' 是 hover-only 控件，触屏段没有常显出口');
    }
  });

  t('弹层关闭键：统一 44×44（触屏可点，不再 30–36px）', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const ruleOf = (sel) => {
      const i = css.indexOf(sel + ' {');
      return i < 0 ? '' : css.slice(i, css.indexOf('}', i) + 1);
    };
    for (const sel of ['.dd-sheet-close', '.modal-close', '.ds-close', '.cd-close']) {
      const r = ruleOf(sel);
      if (!/width:\s*44px/.test(r) || !/height:\s*44px/.test(r)) {
        throw new Error(sel + ' 关闭键未到 44×44：' + r.replace(/\s+/g, ' '));
      }
    }
  });

  t('日报：说明行与操作行分层、状态块共用外壳', () => {
    const root = path.join(__dirname, '..', '..');
    const ai =
      fs.readFileSync(path.join(root, 'src', 'ai', 'AiView.tsx'), 'utf8') +
      fs.readFileSync(path.join(root, 'src', 'ai', 'AiView.parts.tsx'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    const sb = fs.readFileSync(path.join(root, 'src', 'ui', 'StateBlock.tsx'), 'utf8');
    const head = ai.match(/<div className="digest-head">([\s\S]*?)<\/div>/);
    if (!head || /digest-actions/.test(head[1]))
      throw new Error('日报说明行应独立，操作行另起一行');
    if ((ai.match(/<StateBlock/g) || []).length < 6)
      throw new Error('日报 6 处加载/空态/失败态应复用 StateBlock');
    if (!/className=\{/.test(sb) || !/role=\{alert/.test(sb)) {
      throw new Error('共用外壳要保留旧类名并支持失败态播报');
    }
    if (!/\.state-block > p/.test(css) || !/\.digest-actions \{[^}]*flex-wrap: wrap/.test(css)) {
      throw new Error('共用外壳间距 / 操作行换行规则缺失');
    }
    if (!/\.digest-actions \.select \{ flex: 1 1 100%/.test(css))
      throw new Error('窄屏日期选择应独占一行');
  });

  t('首屏外观脚本覆盖两套密度，默认值与运行时一致（都是紧凑）', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
    if (!/pick\(ap\.density, \['cozy', 'compact'\], 'compact'\)/.test(html))
      throw new Error('index.html 未写 data-density（默认紧凑）');
    if (!/pick\(ap\.listDensity, \['cozy', 'compact'\], 'compact'\)/.test(html))
      throw new Error('index.html 未写 data-list-density（默认紧凑）');
  });

  // 独立窗口（添加到主屏幕）下，没有 viewport-fit=cover 就留出一条宿主填色的边：
  // style.css 的「PWA / 刘海屏：安全区适配」整段都以它为前提，登录页也得同一套。
  t('index.html 与 login.html 的 viewport 都带 viewport-fit=cover', () => {
    const root = path.join(__dirname, '..', '..');
    for (const f of ['index.html', 'login.html']) {
      const html = fs.readFileSync(path.join(root, f), 'utf8');
      const vp = (html.match(/<meta name="viewport" content="([^"]+)"/) || [])[1];
      if (!vp) throw new Error(f + ' 没有 viewport meta');
      if (!/viewport-fit=cover/.test(vp))
        throw new Error(f + ' 的 viewport 缺 viewport-fit=cover：' + vp);
    }
  });

  // 后台标签页不给排帧：只等 rAF 的启动收口会卡住，20s 看门狗于是把
  // 「用户还在别的标签页」误报成「加载时间超出预期」（真机 / 隐藏页都复现过）。
  t('启动收口不依赖渲染帧：bootReady、末帧等待、首屏主题都要有定时兜底', () => {
    const root = path.join(__dirname, '..', '..');
    const src = fs
      .readFileSync(path.join(root, 'src', 'core', 'bootstrap.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    const ready = src.match(/function bootReady\(\)\s*\{[\s\S]*?\n\}/);
    if (!ready) throw new Error('没抓到 bootReady，本条守门失效');
    if (!/requestAnimationFrame/.test(ready[0]))
      throw new Error('bootReady 仍应优先等帧（前台要的是真画出来）');
    if (!/setTimeout\(\(\) => window\.__boot\.ready\(\)/.test(ready[0])) {
      throw new Error('bootReady 缺定时兜底：不可见页面不排帧，启动层会被看门狗判成加载超时');
    }
    const paint = src.match(/async function waitViewFirstPaint[\s\S]*?\n\}/);
    if (!paint) throw new Error('没抓到 waitViewFirstPaint，本条守门失效');
    if (!/Promise\.race\(\[[\s\S]*?requestAnimationFrame[\s\S]*?setTimeout/.test(paint[0])) {
      throw new Error(
        'waitViewFirstPaint 的末帧等待必须包在 Promise.race 里，否则后台打开时整条启动链卡死在这里',
      );
    }
    if (!/setTimeout\(bootThemeAndView/.test(src)) {
      throw new Error(
        '首屏主题 / 视图模式也要有定时兜底：后台标签页里它只挂在 rAF 上，切过来才跳一下主题',
      );
    }
  });

  t(
    'P1 动效：cardIn keyframes + 卡片错峰 + 弹层/遮罩沿用基础层 popIn/fadeIn + reduce-motion 局部关闭',
    () => {
      const root = path.join(__dirname, '..', '..');
      const css = fs
        .readFileSync(path.join(root, 'src', 'style.css'), 'utf8')
        .replace(/\r\n/g, '\n');
      if (!/@keyframes cardIn\s*\{/.test(css)) throw new Error('缺 cardIn keyframes');
      if (!/\.grid > \.card,\s*\.grid > \.row-item\s*\{[^}]*animation:\s*cardIn/.test(css))
        throw new Error('卡片/列表行未接入 cardIn');
      if (!/\.grid > :nth-child\(2\)\s*\{\s*animation-delay/.test(css))
        throw new Error('缺首屏错峰 delay');
      if (!/animation:\s*popIn/.test(css) || !/animation:\s*fadeIn/.test(css))
        throw new Error('弹层 popIn / 遮罩 fadeIn 应存在（沿用基础层）');
      if (/@keyframes (modalIn|maskIn)/.test(css))
        throw new Error('modalIn/maskIn 与已有 popIn/fadeIn 重复，应删除');
      if (
        !/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.grid > \.card[\s\S]{0,140}?animation:\s*none/.test(
          css,
        )
      )
        throw new Error('reduce-motion 未局部关闭入场动画');
    },
  );

  // ============ 窄屏导航栏：频道名单行 + 省略号（v1.7.0） ============
  // 背景：≤720 段标题写的是 `flex: 1 1 auto` —— flex 基准取 auto 等于取**内容宽度**，
  // 而 flex 换行是按「假设主尺寸」（= flex-basis，被 min/max 夹住）分行的，
  // 于是长频道名（如「奥斯卡4K蓝光(精品)影视磁力站🍟」）的假设尺寸直接撑爆整行：
  // 标题独占第一行、右簇工具被挤到第二行，导航栏变成两行（实测 375px 下
  // .reader-head 高度 44 → 88）。基准取 0 后假设尺寸只剩 min-width 的 60px，
  // 整行不再被撑破，标题在剩余空间里伸展、长名按 nowrap + 省略号单行截断。
  t('窄屏标题的 flex 基准必须是 0，不能退回 auto（长频道名会把导航栏撑成两行）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    // 定位 ≤720 媒体段里的标题规则
    // （style.css 里有多个 ≤720 段，标题规则在末尾那个「工具栏令牌层」里，
    //   所以要把所有 ≤720 段拼起来一起搜，不能只取第一个）
    const segs = css.match(/@media \(max-width: 720px\)[\s\S]*?\n\}\n/g) || [];
    if (!segs.length) throw new Error('缺 ≤720 媒体段');
    const block = segs.join('\n');
    const m = block.match(/\.page-title,\s*\.cards-head > \.page-title\s*\{([^}]*)\}/);
    if (!m) throw new Error('≤720 段缺标题 flex 规则');
    if (!/flex:\s*1 1 0\b/.test(m[1]))
      throw new Error(
        '≤720 标题 flex 基准应为 0（现为 ' + (m[1].match(/flex:[^;]*/) || ['?'])[0] + '）',
      );
    if (!/max-width:\s*none/.test(m[1])) throw new Error('≤720 标题应解除 40% 上限');
    const rt = block.match(/\.reader-head-text\s*\{([^}]*)\}/);
    if (!rt) throw new Error('≤720 段缺 .reader-head-text 规则');
    if (!/flex:\s*1 1 0\b/.test(rt[1])) throw new Error('≤720 .reader-head-text flex 基准应为 0');
    // 标题自身必须单行 + 省略号（基础层已有，别被改掉）
    const base = css.match(/^\.page-title,[\s\S]{0,200}?\{([^}]*)\}/m);
    if (!base) throw new Error('缺 .page-title 基础规则');
    if (!/white-space:\s*nowrap/.test(base[1]))
      throw new Error('.page-title 缺 white-space:nowrap（会换行成两行）');
    if (!/text-overflow:\s*ellipsis/.test(base[1]))
      throw new Error('.page-title 缺 text-overflow:ellipsis（长名不截断）');
    if (!/overflow:\s*hidden/.test(base[1])) throw new Error('.page-title 缺 overflow:hidden');
    if (!/min-width:\s*60px/.test(base[1]))
      throw new Error('.page-title 应保留 min-width:60px（不缩成「全…」）');
  });

  // ============ 卡片页列表视图：宽度自适应 + 复制按钮紧凑（v1.7.0） ============  // 背景：① 卡片页 .wrap 作为 #cardsRoot 的 flex 子项时不写 min-width:0，会被内容
  // 最小宽度撑开（实测 1280 视口下 .wrap 宽 1600px、375 视口下 698px），超出部分
  // 被 #cardsView{overflow:hidden} 裁掉 —— 列表元素溢出/错位、右侧内容看不见。
  // ② 复制按钮基础层曾是整宽文字按钮（flex:1），窄屏段还有 flex:1 0 100%，
  // 在列表行里被拉成 591px 宽的巨型蓝条。现在统一收成图标方块。
  t('卡片页列表：容器宽度必须跟着视口走（.wrap min-width:0 + width:100%）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    const m = css.match(/#cardsRoot\s*>\s*main\.wrap\s*\{([^}]*)\}/);
    if (!m) throw new Error('缺 #cardsRoot > main.wrap 规则');
    if (!/min-width:\s*0/.test(m[1]))
      throw new Error('.wrap 未设 min-width:0（会被内容最小宽度撑开 → 溢出视口）');
    if (!/width:\s*100%/.test(m[1])) throw new Error('.wrap 未设 width:100%（不占满可用宽度）');
    const listMode = css.match(/\.grid\.list-mode\s*\{([^}]*)\}/);
    if (!listMode || !/min-width:\s*0/.test(listMode[1]))
      throw new Error('.grid.list-mode 未设 min-width:0');
    const rowItem = css.match(/\.row-item\s*\{([^}]*)\}/);
    if (!rowItem || !/min-width:\s*0/.test(rowItem[1]))
      throw new Error('.row-item 未设 min-width:0');
  });

  t('复制按钮必须是紧凑图标方块，不得回退成整宽文字按钮', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs
      .readFileSync(path.join(root, 'src', 'style.css', ''), 'utf8')
      .replace(/\r\n/g, '\n');
    // 基础规则（行首 .btn-copy）——上下文覆写（.card-media-actions / .row-actions / .art-actions）
    // 另有各条，这里只看基础层，避免匹配到上下文的窄选择器
    const m = css.match(/^\.btn-copy\s*\{([^}]*)\}/m);
    if (!m) throw new Error('缺 .btn-copy 基础规则');
    if (!/width:\s*32px/.test(m[1]) || !/height:\s*32px/.test(m[1]))
      throw new Error('.btn-copy 未定死为 32×32 方块');
    if (!/flex:\s*0 0 auto/.test(m[1]))
      throw new Error('.btn-copy 未固定尺寸（flex:0 0 auto），会被拉成巨型按钮');
    // 窄屏段不得再有把复制按钮拉成整行的规则
    // （先剥掉注释：注释里会引用旧写法，如「曾有 .btn-copy{flex:1 0 100%}」）
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/\.btn-copy\s*\{[^}]*flex:\s*1 0 100%/.test(rules))
      throw new Error('仍有 .btn-copy{flex:1 0 100%}（窄屏巨型按钮）');
    if (/\.row-actions\s+\.btn-copy\s*\{[^}]*flex:\s*1\b/.test(rules))
      throw new Error('仍有 .row-actions .btn-copy{flex:1}（窄屏巨型按钮）');
    if (!/\.btn-copy\s+\.btn-label\s*\{[^}]*display:\s*none/.test(css))
      throw new Error('.btn-copy 未隐藏「已复制」文字（会溢出方块）');
  });

  // ============ 文章页：进入即置顶 + 条目深链 + 窄屏收纳（v1.7.0） ============
  t('滚动策略：进入一篇文章置顶，等 DOM 提交后按实际布局设 scrollTop', () => {
    const root = path.join(__dirname, '..', '..');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.flow.ts'), 'utf8');
    // 置顶必须走 scrollReaderToArt（双 rAF + 直接设 scrollTop）。
    // 旧的 scrollIntoView({block:'start'}) 会在手风琴收起的**旧布局**里算目标位置，
    // 等 DOM 提交后列表整体上移，新文章被甩到视口上方（实测 openTop=-461）。
    if (!/function scrollReaderToArt/.test(r)) throw new Error('缺 scrollReaderToArt（置顶实现）');
    // 置顶必须「每帧按当前实际布局修正」直到对齐：手风琴收起上一篇会让列表上方
    // 少一大截高度，单次测量（无论 scrollIntoView 还是双 rAF 后再量）都可能用到
    // 收起前的旧布局，实测会把新文章甩到视口上方 465px。
    if (!/const step = \(\) => \{[\s\S]{0,200}requestAnimationFrame\(step\)/.test(r))
      throw new Error('置顶必须用收敛循环逐帧修正');
    if (!/main\.scrollTop \+= delta/.test(r)) throw new Error('置顶应直接设内容区 scrollTop');
    if (!/frames >= \d+/.test(r)) throw new Error('收敛循环必须有帧数上限，不能无限滚');
    // 注释里会提到 scrollIntoView 的旧写法，断言只看真实调用（排除注释行）
    const rCode = r
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/)/.test(l))
      .join('\n');
    if (/scrollIntoView\(\{\s*block:\s*'start'/.test(rCode))
      throw new Error('不应再用 scrollIntoView block:start 置顶（旧布局测量）');
    if (/anchorTop/.test(r)) throw new Error('旧的锚点补偿仍在（与「进入即置顶」互斥）');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/\.art-item\s*\{[^}]*scroll-margin-top/.test(css))
      throw new Error('.art-item 缺 scroll-margin-top（置顶会被吸顶条盖住）');
  });
  // 置顶必须是一次性动作：早先它一直生效到收起为止，用户滚到列表深处后
  // 一次自动翻页就把视口拽回那篇的标题，表现为「页面自己在快速滚动」。
  t('滚动策略：置顶只覆盖本次布局动作，用户滚动即失效', () => {
    const root = path.join(__dirname, '..', '..');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.flow.ts'), 'utf8');
    if (!/PIN_WINDOW_MS/.test(r) || !/function pinAlive/.test(r))
      throw new Error('置顶缺时间窗（pinAlive）');
    // TS strict 下 readerPinnedId 可能带非空断言/类型断言后缀，语义不变（pinAlive 已保证非空）
    if (!/if \(pinAlive\(\)\) scrollReaderToArt\(readerPinnedId!?\)/.test(r)) {
      throw new Error('翻页后的重校必须受置顶窗口约束，否则用户滚走后会被拽回');
    }
    if (!/takenOver/.test(r)) throw new Error('置顶校正循环必须能在用户接管后停手');
    for (const ev of ['wheel', 'touchmove', 'keydown', 'pointerdown']) {
      if (!new RegExp("addEventListener\\('" + ev + "'").test(r)) {
        throw new Error('缺用户滚动接管监听：' + ev + '（置顶不会及时失效）');
      }
    }
    const ui = fs.readFileSync(path.join(root, 'src', 'core', 'ui.nav.ts'), 'utf8');
    if (!/if \(name !== 'reader'\) clearReaderPin\(\)/.test(ui))
      throw new Error('切离文章页必须清掉置顶目标');
    const st = fs.readFileSync(path.join(root, 'src', 'core', 'state.ts'), 'utf8');
    if (!/Math\.min\(want, max\)/.test(st))
      throw new Error('恢复视图位置必须夹在当前可达范围（否则停在底部）');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (
      !/\.art-img\[src\]:not\(\[width\]\):not\(\.img-ready\)\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/.test(
        css,
      )
    ) {
      throw new Error('无宽高的正文图必须有占位比例（1px 占位等于没有，图片到达会顶偏位置）');
    }
  });
  t('前后篇导航已彻底移除：组件、桥、样式、sprite 均无残留', () => {
    const root = path.join(__dirname, '..', '..');
    const rv = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    if (/art-nav/.test(rv)) throw new Error('ReaderView 仍渲染 .art-nav');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.ts'), 'utf8');
    if (/readerGotoArt/.test(r)) throw new Error('reader.ts 仍有 readerGotoArt');
    const ix = fs.readFileSync(path.join(root, 'src', 'core', 'index.ts'), 'utf8');
    if (/readerGotoArt/.test(ix)) throw new Error('core 桥仍导出 readerGotoArt');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (/\.art-nav/.test(css)) throw new Error('style.css 仍有 .art-nav 样式');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    if (/i-chevron-left/.test(html)) throw new Error('i-chevron-left sprite 已无使用者，应删除');
  });
  t('深链：条目级 hash 只 replaceState 不进历史，刷新/返回据此恢复并置顶', () => {
    const root = path.join(__dirname, '..', '..');
    const u = fs.readFileSync(path.join(root, 'src', 'core', 'util.hash.ts'), 'utf8');
    if (!/export function writeHash/.test(u) || !/export function parseHash/.test(u))
      throw new Error('util 缺 writeHash / parseHash');
    if (!/history\.replaceState/.test(u))
      throw new Error('应只用 replaceState（不把文章写进浏览器历史）');
    if (/history\.pushState/.test(u)) throw new Error('不得 pushState（后退会在文章之间逐条回退）');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.articles.ts'), 'utf8');
    if (!/writeHash\('#reader\/art\/'/.test(r)) throw new Error('展开文章未写条目级 hash');
    if (!/export async function restoreReaderArt/.test(r))
      throw new Error('缺 restoreReaderArt（深链恢复）');
    const b = fs.readFileSync(path.join(root, 'src', 'core', 'bootstrap.ts'), 'utf8');
    if (!/#reader\/art\//.test(b)) throw new Error('bootstrap 未解析条目级深链');
    // 深链目标优先于列表筛选：范围 / 关注视图 / 搜索词 / 频道筛选会把目标筛掉
    // （打开即标已读，「未读」范围下刷新必然找不到刚读的那篇）。
    const art = b.slice(
      b.indexOf("location.hash.startsWith('#reader/art/')"),
      b.indexOf("else if (location.hash.startsWith('#cards'))"),
    );
    for (const need of [
      "state.rdScope = 'all'",
      'state.rdWatch = null',
      "state.rdQ = ''",
      'state.rdFeedId = null',
      'state.rdGroup = null',
    ]) {
      if (art.indexOf(need) < 0) throw new Error('条目级深链未清掉列表筛选：' + need);
    }
  });
  t('窄屏收纳：≤720 段把文章页三枚动作按钮收进 ⋮（.is-narrow-only）', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/\.reader-head-tools \.vt-action\s*\{\s*display:\s*none/.test(css))
      throw new Error('≤720 未隐藏动作按钮');
    if (!/\.overflow-item\.is-narrow-only[^{]*\{\s*display:\s*none/.test(css))
      throw new Error('窄屏专属菜单项应在基础层默认隐藏');
    if (!/\.overflow-item\.is-narrow-only\s*\{\s*display:\s*flex/.test(css))
      throw new Error('窄屏未放出 .is-narrow-only 菜单项');
    const o = fs.readFileSync(path.join(root, 'src', 'ui', 'OverflowMenu.tsx'), 'utf8');
    if (!/readerControls/.test(o)) throw new Error('OverflowMenu 未接 readerControls');
    const rv = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    if (!/readerControls/.test(rv)) throw new Error('ReaderView 未传 readerControls');
  });

  // ============ 阅读体验收口（v2.5.0 五项） ============
  t('卡片页「在文章页查看」一步到位：直接展开并置顶，不再原生 scrollIntoView', () => {
    const root = path.join(__dirname, '..', '..');
    const r = fs
      .readFileSync(path.join(root, 'src', 'core', 'reader.articles.ts'), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/)/.test(l))
      .join('\n');
    const body = r.slice(
      r.indexOf('export async function focusReaderArt'),
      r.indexOf('export async function restoreReaderArt'),
    );
    if (!/await expandReaderArt\(want\)/.test(body)) {
      throw new Error('「在文章页查看」必须直接展开目标篇（否则用户还要再点一次才看到正文）');
    }
    if (/scrollIntoView/.test(body)) {
      throw new Error('不应再用原生 scrollIntoView（会连带滚动所有祖先容器）');
    }
    // 注释里会提到 scrollIntoView（说明「不再用它」），只查代码本身
    const rv = fs
      .readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (/scrollIntoView/.test(rv)) throw new Error('组件层不应再直接操作 scrollIntoView');
    if (/rootRef/.test(rv)) throw new Error('收起滚动的 ref 已下沉到 core，组件里不该再留 rootRef');
  });

  t('收起文章：统一走 core 的 scrollReaderToArt（只动 .reader-main，用户可打断）', () => {
    const root = path.join(__dirname, '..', '..');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.articles.ts'), 'utf8');
    const start = r.indexOf('export function collapseReaderArt');
    const body = r.slice(start, r.indexOf('export function readerToggleArt'));
    if (!/scrollReaderToArt\(id\)/.test(body))
      throw new Error('收起后没有把标题行钉回吸顶条下方（会停在空白处）');
    if (!/dropReadPos\(id\)/.test(body)) throw new Error('收起后必须丢掉这篇的阅读位置记录');
    if (!/readerPinnedId = id[\s\S]{0,80}scrollReaderToArt\(id\)/.test(body)) {
      throw new Error('收起时的修正要立一个置顶标记，用户一动手才能打断');
    }
  });

  t('篇内阅读位置：localStorage 本机记录、旧会话级数据迁移、恢复前清置顶、按文章高度 clamp', () => {
    const root = path.join(__dirname, '..', '..');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.articles.ts'), 'utf8');
    if (!/const READ_POS_KEY = 'feedlore\.readPos\.v2'/.test(r))
      throw new Error('缺阅读位置的本机存储键');
    if (!/localStorage\.setItem\(READ_POS_KEY/.test(r))
      throw new Error('阅读位置应存 localStorage（换标签 / 重开 PWA 仍接得上）');
    if (
      !/sessionStorage\.getItem\(READ_POS_LEGACY_KEY\)[\s\S]{0,300}localStorage\.setItem\(READ_POS_KEY/.test(
        r,
      )
    )
      throw new Error('旧版会话级阅读位置应迁移一次，不能让用户读了一半的位置丢掉');
    if (!/if \(state\.tab !== 'reader' \|\| readerPinnedId != null\) return;/.test(r)) {
      throw new Error('置顶自己写的 scrollTop 不能当成阅读位置记下来');
    }
    if (!/const saved = readSavedOffset\(want\);/.test(r))
      throw new Error('restoreReaderArt 未读取同一篇的阅读位置');
    const restore = r.slice(
      r.indexOf('export async function restoreReaderArt'),
      r.indexOf('function replaceEntry'),
    );
    if (!/clearReaderPin\(\);[\s\S]{0,120}restoreReaderOffset\(want, saved\)/.test(restore)) {
      throw new Error('恢复前必须先清掉置顶，否则展开的收敛循环会把视口拖回标题');
    }
    if (!/Math\.min\(itemTop \+ offset, limit, max\)/.test(r))
      throw new Error('恢复位置必须夹在文章高度与滚动上限之内');
    // 展开是 React 异步提交，首帧可能量到收起行高（clamp 偏小）；后台标签页 rAF 不跑，
    // 不能只靠 requestAnimationFrame —— 必须有定时器重试，且用户动手可停。
    const fn = r.slice(
      r.indexOf('function restoreReaderOffset'),
      r.indexOf('/* ---------- 文章展开 / 置顶'),
    );
    if (
      !/for \(const delay of \[[^\]]+\]\)[\s\S]{0,160}setTimeout\([\s\S]{0,80}place\(\)/.test(fn)
    ) {
      throw new Error('恢复位置需要定时重试：rAF 在后台标签页不跑，首帧可能还是收起行高');
    }
    if (!/timers\.push\(setTimeout\(cleanup, 3000\)\)/.test(fn))
      throw new Error('恢复重试必须 3 秒收口，不能一直改滚动');
    const all = r.slice(
      r.indexOf('export function readerCollapseAll'),
      r.indexOf('const FLASH_MS'),
    );
    if (!/dropReadPos\(id\)/.test(all)) throw new Error('全部收起时应清掉各篇的位置记录');
  });

  t('全部已读可撤销：契约 / 服务端批次时间戳 / 提示条动作三处一致', () => {
    const root = path.join(__dirname, '..', '..');
    const c = fs.readFileSync(
      path.join(root, '..', '..', 'packages', 'contract', 'src', 'endpoints.ts'),
      'utf8',
    );
    if (!/export const readAllUndoBody = readAllBody\.extend\(\{\s*at:/.test(c))
      throw new Error('撤销请求体必须复用 read-all 作用域并加批次时间戳');
    if (!/path: '\/api\/entries\/read-all\/undo'/.test(c)) throw new Error('缺撤销端点');
    if (!/undo: z\.object\(\{ at: z\.string\(\) \}\)/.test(c))
      throw new Error('read-all 回执必须带撤销凭据');
    const s = fs.readFileSync(
      path.join(root, '..', 'server', 'src', 'routes', 'entries.ts'),
      'utf8',
    );
    if (!/const at = new Date\(\);/.test(s))
      throw new Error('服务端要给这一批统一写一个批次时间戳');
    if (!/update entries set is_read = true, read_at = \$\{at\}/.test(s))
      throw new Error('read-all 必须写批次时间戳（不是 now()）');
    if (!/entries\.read_at = \$\{at\}/.test(s)) throw new Error('撤销必须按批次时间戳精确命中');
    if (!/if \(Number\.isNaN\(at\.getTime\(\)\)\)/.test(s))
      throw new Error('撤销要拒绝非法时间戳（400 而不是 500）');
    const r = fs.readFileSync(path.join(root, 'src', 'core', 'reader.view.ts'), 'utf8');
    if (!/\.\.\.\(p\.get\('fav'\) \? \{ fav: '1' \} : \{\}\)/.test(r)) {
      throw new Error('收藏视图的批量已读必须带 fav（否则会标掉范围外所有未读）');
    }
    if (!/action: \(\) => undoReadAll\(scope, undoAt\)/.test(r))
      throw new Error('提示条未接撤销动作');
    const u = fs.readFileSync(path.join(root, 'src', 'core', 'util.toast.ts'), 'utf8');
    if (!/export function runToastAction/.test(u)) throw new Error('util 缺行内动作执行器');
    const o = fs.readFileSync(path.join(root, 'src', 'ui', 'Overlays.tsx'), 'utf8');
    if (!/className="toast-act"/.test(o)) throw new Error('Overlays 未渲染撤销按钮');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    if (!/\.toast\.show:has\(\.toast-act\) \{ pointer-events: auto; \}/.test(css)) {
      throw new Error('toast 默认 pointer-events:none，带动作时必须放开命中');
    }
  });

  t('阅读页顶栏常驻：收展实现与样式契约已移除，置顶落点仍按真实头部高度', () => {
    const root = path.join(__dirname, '..', '..');
    const r = fs
      .readFileSync(path.join(root, 'src', 'core', 'reader.flow.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (/installReaderHeadTuck|HEAD_HIDE_AFTER|head-tucked|head-instant|readerHeadReveal/.test(r)) {
      throw new Error('阅读页顶栏不应再随滚动收起');
    }
    const pin = r.slice(
      r.indexOf('function scrollReaderToArt'),
      r.indexOf('/* ---------- 篇内阅读位置'),
    );
    if (!/const headOff = readerHeadOffset\(\)/.test(pin)) {
      throw new Error('置顶落点仍要按吸顶头部的真实高度计算');
    }
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (/\.reader-main\.head-tucked|head-instant/.test(css)) {
      throw new Error('生成样式里仍有顶栏收起规则');
    }
    // 正文滑到吸顶的标题行底下时只会在行底边被切一刀，半截字贴分隔线很扎眼；
    // 行底边要有渐隐遮罩，让它淡出。必须是渐变到透明，不能是实色（实色等于把切口下移）。
    if (
      !/\.art-item\.open \.art-row::after \{[^}]*top: 100%;[^}]*height: 8px;[^}]*background: var\(--panel\);[^}]*pointer-events: none;/s.test(
        css,
      )
    ) {
      throw new Error('标题行底边要有 8px 不透明遮罩，防止正文透出');
    }
    if (!/scroll-margin-top: var\(--reader-sticky-offset,/.test(css)) {
      throw new Error('scroll-margin-top 要跟 JS 实测同源');
    }
    const hig = fs.readFileSync(path.join(root, 'src', 'hig.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/\.new-pill, \.reader-head,/.test(hig)) throw new Error('减少动效时顶栏不能做位移动画');
    if (!/\.art-row,/.test(hig)) throw new Error('减少动效时标题行也不能做位移动画');
  });

  /* 折叠状态必须能从 state 读到（1.7.2 回归，症状：点分组行毫无反应）。
   *
   * 这条是**静态**用例，刻意不跑组件：折叠集合的真身在 core 的 layoutPref 里，
   * 而 ReaderView 用 `state.rdCollapsedGroups` 当 useMemo 的 key。state 上没有这个
   * 字段时 key 恒为 "[]" → 折叠集合算一次就冻结 → 点击写了偏好但界面不动。
   * 而测试桩自己会造 `state.rdCollapsedGroups`，跑组件反而看不出来 —— 只有查源码
   * 才能拦住这种「桩比生产多一个字段」的漂移。 */
  t('折叠状态：state 声明 rdCollapsedGroups 且 setLayout 会回填（否则点分组无反应）', () => {
    const root = path.join(__dirname, '..', '..');
    // V5：初始字段真源迁至 store/app.ts；core/state.ts 只 re-export Proxy、保留 setter
    const stBase = fs.readFileSync(path.join(root, 'src', 'core', 'state.layout.ts'), 'utf8');
    const stStore = fs.readFileSync(path.join(root, 'src', 'store', 'app.ts'), 'utf8');
    const st = stStore;
    // ① state 初始化对象里必须有这个字段（V5：真源在 store/app.ts 的 initial）
    const stateStart = /const initial\s*:\s*AppState\s*=\s*\{/.exec(st);
    if (!stateStart) throw new Error('state 声明缺失');
    const body = st.slice(
      stateStart.index + stateStart[0].length - 1,
      st.indexOf('};', stateStart.index),
    );
    if (!/rdCollapsedGroups\s*:/.test(body))
      throw new Error('state 缺 rdCollapsedGroups 字段（React 侧 memo 会永远读到 undefined）');
    // ② setLayout 的镜像表要登记它，否则写入不会回填到 state（setter 仍在 core/state.ts）
    // TS 下镜像表可能带类型标注（如 `: (keyof AppState)[]`），语义不变
    const mirror = stBase.match(/const LAYOUT_MIRROR(?:\s*:[^=]+)?\s*=\s*\[([^\]]*)\]/);
    if (!mirror) throw new Error('缺 LAYOUT_MIRROR 镜像表');
    if (mirror[1].indexOf('rdCollapsedGroups') < 0)
      throw new Error('LAYOUT_MIRROR 未登记 rdCollapsedGroups');
    // ③ 初始值要从 layoutPref 取，不能留空数组
    if (!/state\.rdCollapsedGroups\s*=\s*layoutPref\.rdCollapsedGroups/.test(stBase))
      throw new Error('启动时未从 layoutPref 取初值');
    // ④ 消费方别改成别的字段名（改了这条就得同步改）
    const rv = fs.readFileSync(path.join(root, 'src', 'views', 'ReaderView.tsx'), 'utf8');
    if (!/rdCollapsedGroups/.test(rv)) throw new Error('ReaderView 未读 rdCollapsedGroups');
  });

  /* 反馈语义：失败必须 assertive，耗时操作必须 aria-busy。
     浏览器里只验得到初始态，错误分支与置忙分支靠源码断言守住。 */
  t('操作反馈：失败结果走 alert/assertive，耗时按钮带 aria-busy 与转圈', () => {
    const root = path.join(__dirname, '..', '..', 'src');
    const prim = fs.readFileSync(path.join(root, 'settings', 'primitives.tsx'), 'utf8');
    if (!/role=\{failed \? 'alert' : 'status'\}/.test(prim))
      throw new Error('Result 失败时未切到 role=alert');
    if (!/aria-live=\{failed \? 'assertive' : 'polite'\}/.test(prim))
      throw new Error('Result 失败时未切到 assertive');
    const ov = fs.readFileSync(path.join(root, 'ui', 'Overlays.tsx'), 'utf8');
    if (!/role=\{toast\.ok \? 'status' : 'alert'\}/.test(ov))
      throw new Error('toast 失败时未切到 role=alert');
    for (const [file, marker] of [
      ['views/ReaderView.parts.tsx', '正文加载失败'],
      ['views/CardDetail.tsx', '正文加载失败'],
      ['settings/McpPane.tsx', 'listError'],
    ]) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      if (!new RegExp('role="alert"[\\s\\S]{0,180}' + marker).test(source))
        throw new Error(file + ' 的异步失败态未播报');
    }
    const acc = fs.readFileSync(path.join(root, 'settings', 'AccountPane.tsx'), 'utf8');
    for (const id of ['exportBtn', 'backupBtn', 'importBtn', 'restoreBtn']) {
      const btn = new RegExp('id="' + id + '"[^>]*aria-busy=');
      if (!btn.test(acc)) throw new Error(id + ' 缺 aria-busy');
    }
    for (const [file, ids] of [
      ['settings/SourcePane.tsx', ['refreshAllFeedsBtn', 'saveSourceBtn']],
      ['settings/DigestPane.tsx', ['digSaveBtn']],
    ]) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      for (const id of ids) {
        const btn = new RegExp('id="' + id + '"[^>]*aria-busy=');
        if (!btn.test(source)) throw new Error(file + ' 的 ' + id + ' 缺 aria-busy');
      }
    }
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    if (!/\.btn\[aria-busy="true"\]::after/.test(css)) throw new Error('置忙按钮缺转圈指示');
    if (!/@keyframes spin/.test(css) || /@keyframes btnSpin/.test(css)) {
      throw new Error('旋转关键帧应只有 spin 一份（置忙按钮与刷新图标共用）');
    }
  });

  /* 排版刻度：字重只用四档、元信息最小 12px、小图标按钮命中补到 44px。 */
  t('排版刻度：字重四档 / 元信息 12px / 触屏命中 44px', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    if (/font-weight:\s*(450|550|620|650)\b/.test(css))
      throw new Error('仍有 450/550/620/650 字重，跨平台渲染会各差一档');
    if (!/--hit-min:\s*44px/.test(css)) throw new Error('缺 --hit-min: 44px 令牌');
    const shell = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'styles', 'style', '09-shell-components.css'),
      'utf8',
    );
    const hig = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'styles', 'hig', '04-content.css'),
      'utf8',
    );
    if (/\.mini-tag \{[^}]*border-radius/.test(shell))
      throw new Error('mini-tag 圆角不应在布局层重复声明');
    if (
      !/\.src-pill, \.meta-size, \.mini-tag, \.badge-size, \.count-chip \{[^}]*border-radius:\s*var\(--radius-pill\)/.test(
        hig,
      )
    )
      throw new Error('mini-tag 应归入 hig 层统一胶囊圆角');
    const touch = css.match(/@media \(pointer: coarse\), \(max-width: 720px\) \{([\s\S]*?)\n\}/);
    const narrow = [...css.matchAll(/@media \(max-width: 720px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1])
      .join('\n');
    if (!touch) throw new Error('缺触屏命中区媒体段');
    const hit = touch[1] + '\n' + narrow;
    for (const sel of [
      '.reader-side-fold',
      '.reader-side-close',
      '.rd-ch-filter',
      '.feed-group-rename',
      '.feed-icon-btn',
      '.feed-order',
    ]) {
      const rule = hit.match(new RegExp('\\' + sel + ' \\{([^}]*)\\}'));
      if (!rule || !/44px/.test(rule[1])) throw new Error(sel + ' 的触屏实盒未达到 44px');
    }
    for (const sel of [
      'reader-search-clear',
      'search-clear',
      'settings-search-clear',
      'rd-ch-search-clear',
    ]) {
      if (!new RegExp('\\.' + sel + '::after').test(css))
        throw new Error(sel + ' 缺 44px 命中伪元素');
    }
    if (!/\.art-meta \{[^}]*font-size: var\(--fs-sm\)/.test(css))
      throw new Error('文章元信息应 ≥12px');
    if (!/\.card-meta \{[^}]*font-size: var\(--fs-sm\)/.test(css))
      throw new Error('卡片元信息应 ≥12px');
  });

  /* 横屏矮屏：844×390 这类尺寸宽度 >720，不能落回「常驻侧栏 + 顶栏 ViewNav」。 */
  t('适配：粗指针矮屏复用移动降级，横屏单独压头部', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const combo = '@media (max-width: 720px), (max-height: 500px) and (pointer: coarse)';
    if (css.split(combo).length - 1 < 4)
      throw new Error('移动降级主断点未覆盖粗指针矮屏（抽屉 / 底栏 / 密度至少 4 处）');
    const land = css.match(/@media \(max-height: 500px\) and \(pointer: coarse\) \{([\s\S]*?)\n\}/);
    if (!land) throw new Error('缺横屏专属密度块');
    if (!/--head-h: 38px/.test(land[1])) throw new Error('横屏未压缩头部高度');
    if (!/\.reader-side, \.cards-side \{ width: min\(272px, 40vw\)/.test(land[1]))
      throw new Error('横屏抽屉仍会盖住整屏');
  });

  /* 窄屏信息量：保留「≤720 最少两栏」硬规矩，≤400 只收图片区限高与摘要行数。 */
  t('适配：≤400px 只收紧卡片内边距与标题行距，不再压摘要行数', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'style.css'), 'utf8');
    const b = css.match(/@media \(max-width: 400px\) \{([\s\S]*?)\n\}/);
    if (!b) throw new Error('缺 ≤400px 的卡内密度块');
    if (!/\.card-body \{ padding: var\(--sp-2\) var\(--sp-2\) var\(--sp-2\); \}/.test(b[1]))
      throw new Error('≤400px 应把卡内边距收到 8px');
    if (!/\.card-title \{ line-height: 1\.35;/.test(b[1])) throw new Error('≤400px 应收紧标题行距');
    // 摘要行数由 ≤720 统一给；这里再写 clamp 会在窄屏双栏下把文字截得更短
    if (/\.card-desc/.test(b[1]))
      throw new Error('≤400px 不应再覆盖 .card-desc（摘要行数由 720 段统一给）');
    if (/\.card-has-media \.card-desc/.test(b[1]))
      throw new Error('≤400px 不应再给带图卡摘要写 clamp（已在 ≤720 隐藏）');
    if (/grid-template-columns/.test(b[1]))
      throw new Error('≤400px 不该改网格列数（仓库要求两栏）');
  });

  /* 设置脏态常驻 + 吸顶头部内距共用同一变量。 */
  t('设置：未保存提示常驻动作栏；头部内距共用 --sticky-pad', () => {
    const root = path.join(__dirname, '..', '..', 'src');
    const prim = fs.readFileSync(path.join(root, 'settings', 'primitives.tsx'), 'utf8');
    if (!/export function PaneFoot\(\{[^}]*dirty/.test(prim))
      throw new Error('PaneFoot 未接收 dirty');
    if (!/pane-foot-dirty/.test(prim)) throw new Error('动作栏未渲染常驻未保存提示');
    for (const f of ['AccountPane', 'DigestPane', 'SourcePane']) {
      const pane = fs.readFileSync(path.join(root, 'settings', f + '.tsx'), 'utf8');
      if (!/<PaneFoot\s+dirty=/.test(pane)) throw new Error(f + ' 未把脏态传给动作栏');
    }
    // 模型页全部即改即生效（没有整页草稿），动作栏不应再显示「有未保存的更改」
    const model = fs.readFileSync(path.join(root, 'settings', 'ModelPane.tsx'), 'utf8');
    if (/<PaneFoot dirty=/.test(model)) throw new Error('ModelPane 已是即时生效，不该再带整页脏态');
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    if (!/\.pane-foot\.is-dirty \{/.test(css)) throw new Error('缺动作栏脏态样式');
    if (
      !/--sticky-pad: var\(--sp-4\)/.test(css) ||
      !/\.cards-sticky \{ --sticky-pad: var\(--sp-3\)/.test(css)
    ) {
      throw new Error('吸顶头部内距必须共用 --sticky-pad，否则 ≤480 档左右各溢出 4px');
    }
  });

  /* 内核契约：用运行时行为 + 架构不变量守门，替代「grep 实现字符串」。
     改实现（事件名、订阅方式）不该让断言失效，破坏契约才该红。 */
  t('内核：事件订阅 / 派发 / 退订在真实 DOM 上生效', () => {
    const k = w.__kernelForTest;
    if (!k || !k.EVENT || !k.emit || !k.on) throw new Error('内核未挂到测试 window');
    let hits = 0;
    let detailSeen = null;
    const stopCards = k.on(k.EVENT.CARDS, () => {
      hits += 1;
    });
    const stopView = k.on(k.EVENT.VIEW, (ev) => {
      detailSeen = ev.detail;
    });
    k.emit(k.EVENT.CARDS);
    k.emit(k.EVENT.CARDS);
    k.emit(k.EVENT.VIEW, 'ai');
    stopCards();
    k.emit(k.EVENT.CARDS);
    stopView();
    if (hits !== 2) throw new Error('退订未生效，hits=' + hits);
    if (detailSeen !== 'ai') throw new Error('CustomEvent detail 未透传：' + detailSeen);
  });
  t('内核：能力桥提供 / 读取 / 撤销，未登记名立即报错', () => {
    const k = w.__kernelForTest;
    k.provide('settingsOpen', true);
    if (!k.isOn('settingsOpen')) throw new Error('provide/isOn 未生效');
    k.provide('cardsFocusSearch', () => {});
    if (typeof k.requireBridge('cardsFocusSearch') !== 'function')
      throw new Error('requireBridge 未取回已提供能力');
    k.revoke('cardsFocusSearch');
    k.revoke('settingsOpen');
    if (k.isOn('settingsOpen')) throw new Error('revoke 未清掉桥值');
    let threw = false;
    try {
      k.provide('typoBridge', 1);
    } catch (_) {
      threw = true;
    }
    if (!threw) throw new Error('未登记的桥名应明确报错，不能静默写到 window');
  });
  t('内核：事件名集中登记且业务源码无裸字符串', () => {
    const srcRoot = path.join(__dirname, '..', '..', 'src');
    const ev = fs.readFileSync(path.join(srcRoot, 'kernel', 'events.ts'), 'utf8');
    for (const k of ['VIEW', 'SHELL', 'CARDS', 'READER', 'APPEARANCE', 'OVERLAYS']) {
      if (!new RegExp('\\b' + k + ": '__").test(ev)) throw new Error('EVENT 未登记 ' + k);
    }
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(js|jsx)$/.test(e.name)) files.push(p);
      }
    };
    walk(srcRoot);
    const bare = [];
    for (const p of files) {
      if (p.endsWith(path.join('kernel', 'events.ts'))) continue;
      const s = fs.readFileSync(p, 'utf8');
      const m = s.match(
        /['"]__(viewChanged|shellTick|cardsTick|readerTick|appearanceChanged|overlaysTick)['"]/g,
      );
      if (m) bare.push(path.relative(srcRoot, p) + ':' + m.join(','));
    }
    if (bare.length) throw new Error('仍有裸事件字符串（应改用 EVENT 常量）：' + bare.join(' | '));
  });
  t('内核：挂载点清单运行时可查、无重复，入口不再直接 createRoot', () => {
    const k = w.__kernelForTest;
    const ids = k.MOUNT_IDS;
    if (!Array.isArray(ids) || ids.length !== 8)
      throw new Error('挂载点应为 8 个，实际 ' + (ids && ids.length));
    if (new Set(ids).size !== ids.length) throw new Error('挂载点 id 重复');
    for (const id of [
      'cmdkRoot',
      'cardsRoot',
      'readerRoot',
      'overlaysRoot',
      'mobileTabbarRoot',
      'scrollTopRoot',
      'settingsRoot',
      'aiRoot',
    ]) {
      if (!ids.includes(id)) throw new Error('缺挂载点 ' + id);
    }
    const lazy = k.MOUNT_POINTS.filter((p) => p.lazy);
    if (lazy.length !== 3) throw new Error('按需加载项应为 3 个，实际 ' + lazy.length);
    if (!lazy.some((p) => p.id === 'cmdkRoot')) throw new Error('命令面板应按需加载，不能进首屏包');
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main.tsx'), 'utf8');
    if (/createRoot\s*\(/.test(main))
      throw new Error('入口不应再直接 createRoot（装配已收口到 kernel/mounts.jsx）');
    if (main.indexOf('mountAll()') < 0) throw new Error('入口未调用 mountAll()');
  });
  t('内核：业务源码不再直接读写 window.__* 能力桥', () => {
    const srcRoot = path.join(__dirname, '..', '..', 'src');
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(js|jsx)$/.test(e.name)) files.push(p);
      }
    };
    walk(srcRoot);
    // 首屏注入的布局与启动看门狗钩子不属于跨 Root 能力桥，仍允许直接读。
    const ALLOW = new Set(['__boot', '__LAYOUT__', '__coreForTest', '__kernelForTest']);
    const bad = [];
    for (const p of files) {
      if (p.endsWith(path.join('kernel', 'bridge.ts'))) continue;
      const lines = fs
        .readFileSync(p, 'utf8')
        .split(/\r?\n/)
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)); // 注释里提到桥名不算
      for (const line of lines) {
        const m = line.match(/window\.(__[A-Za-z_]+)/g);
        if (!m) continue;
        for (const hit of m)
          if (!ALLOW.has(hit.slice(7))) bad.push(path.relative(srcRoot, p) + ':' + hit);
      }
    }
    if (bad.length) throw new Error('仍有直连全局桥：' + bad.join(' | '));
  });

  /* ---------- 弱网守门：这些坑都是浏览器实测复现过的，别再退回去 ---------- */
  t('弱网：请求层统一超时 + 幂等重试，写操作不自动重试', () => {
    const src = fs
      .readFileSync(path.join(__dirname, '..', '..', 'src', 'core', 'util.fetch.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/NET_TIMEOUT_MS = 8000/.test(src)) throw new Error('缺 GET 8s 超时上限');
    if (!/NET_WRITE_TIMEOUT_MS = 30000/.test(src)) throw new Error('缺写操作 30s 上限');
    if (!/function fetchOnce/.test(src) || !/Promise\.race\(\[req, timeout\]\)/.test(src)) {
      throw new Error('超时必须同时 abort 真实请求 + race 兜底（fetch 实现可能忽略 signal）');
    }
    if (!/const attempts = idempotent && o\.retry !== false \? 2 : 1/.test(src))
      throw new Error('只有幂等请求才允许重试');
    if (!/if \(o\.signal && o\.signal\.aborted\) throw err/.test(src))
      throw new Error('调用方主动取消时不能继续重试');
    if (!/export async function uploadArchive[\s\S]*?timeoutMs: 0/.test(src))
      throw new Error('大文件上传不能被 30s 写超时误杀');
    if (!/export function timeoutText/.test(src))
      throw new Error('超时文案必须收成单一函数，供独立登录页共用');
  });

  t('弱网：登录 / 改密独立页共用主站超时口径，不硬编码 15s', () => {
    const root = path.join(__dirname, '..', '..');
    const bridge = fs
      .readFileSync(path.join(root, 'src', 'login-main.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/window\.netTimeout = \{/.test(bridge)) throw new Error('登录桥未挂统一超时口径');
    if (!/writeMs: NET_WRITE_TIMEOUT_MS/.test(bridge) || !/text: timeoutText/.test(bridge))
      throw new Error('统一超时口径必须直接取自主站网络层');
    for (const name of ['login.html', 'change-password.html']) {
      const html = fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
      if (/AbortSignal\.timeout\(15000\)|秒无响应/.test(html))
        throw new Error(name + ' 仍有硬编码 15s 超时');
      if (!/window\.netTimeout/.test(html) || !/AbortSignal\.timeout\(NT\.writeMs\)/.test(html))
        throw new Error(name + ' 未读主站统一超时常量');
      if (!/NT\.text\(NT\.writeMs\)/.test(html)) throw new Error(name + ' 超时文案未走统一口径');
    }
    const cp = fs
      .readFileSync(path.join(root, 'change-password.html'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/fetch\('\/api\/session'\)/.test(cp))
      throw new Error('改密页必须保留自身 session guard（裸 fetch，不经 apiFetch）');
  });

  t('弱网：慢响应被取代只给低干扰提示，竞态防护本身不变', () => {
    const root = path.join(__dirname, '..', '..', 'src', 'core');
    const hint = fs
      .readFileSync(path.join(root, 'util.staleHint.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/STALE_HINT_MIN_MS = 1500/.test(hint)) throw new Error('缺快速操作免打扰阈值');
    if (!/STALE_HINT_COOLDOWN_MS = 4000/.test(hint)) throw new Error('缺提示冷却窗');
    if (!/toast\(STALE_HINT_TEXT, true\)/.test(hint))
      throw new Error('低干扰提示必须走成功态，不抢撤销/不清空队列');
    if (!/if \(now - startedAt < STALE_HINT_MIN_MS\) return/.test(hint))
      throw new Error('快速操作必须静默');
    for (const [name, file, gen] of [
      ['卡片页', 'feeds.ts', 'pageGeneration'],
      ['文章页', 'reader.flow.ts', 'readerGeneration'],
    ]) {
      const src = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
      if (!/noteListStale\(startedAt\)/.test(src)) throw new Error(name + ' 未接入慢响应提示');
      const iGen = src.indexOf('if (gen !== ' + gen + ') {');
      if (iGen < 0) throw new Error(name + ' 的代际判断丢了（提示不能替代竞态防护）');
      const block = src.slice(iGen, iGen + 300);
      if (!/noteListStale\(startedAt\);[\s\S]*?return;/.test(block))
        throw new Error(name + ' 提示必须放在代际判断的 return 分支里');
    }
  });

  t('弱网：启动层不等数据请求，失败时也不锁死页面', () => {
    const root = path.join(__dirname, '..', '..');
    const boot = fs
      .readFileSync(path.join(root, 'src', 'core', 'bootstrap.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    // 注释里会提到旧实现，只看真实代码行
    const bootCode = boot
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    if (/await loadPage\(/.test(bootCode))
      throw new Error('启动链不得 await 列表请求：弱网悬挂会让启动层永久报错');
    const iSwitch = boot.indexOf('await switchView(tab)');
    const iReady = boot.indexOf('bootReady();', iSwitch);
    if (iSwitch < 0 || iReady < 0) throw new Error('视图切完就该 bootReady（启动层只负责外壳）');
    if (!/setTimeout\(\(\) => window\.__boot\.ready\(\)/.test(boot))
      throw new Error('bootReady 的定时兜底不能丢');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
    if (!/#appBoot\.is-error \{ pointer-events: none; \}/.test(html))
      throw new Error('启动失败时遮罩不能吃掉点击');
    if (!/}, 20000\)/.test(html)) throw new Error('看门狗应放宽到 20s，给弱网留余量');
    if (!/classList\.remove\('boot-lock'\)/.test(html)) throw new Error('启动失败时要解锁页面滚动');
  });

  t('弱网：两页列表有请求代际与可打断重试，刷新/自动刷新有互斥', () => {
    const root = path.join(__dirname, '..', '..', 'src', 'core');
    const pairs = [
      ['卡片页', 'feeds.ts', 'pageGeneration', 'cancelPageLoad', 'state.loadError'],
      ['文章页', 'reader.flow.ts', 'readerGeneration', 'cancelReaderLoad', 'state.rdReadError'],
    ];
    for (const [name, file, gen, cancel, errFlag] of pairs) {
      const src = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
      if (!src.includes(`let ${gen} = 0`))
        throw new Error(name + ' 缺请求代际（旧慢响应会覆盖新列表）');
      if (!src.includes(`export function ${cancel}()`))
        throw new Error(name + ' 缺可打断的取消入口');
      if (!new RegExp('const force = reset && ' + errFlag.replace('.', '\\.')).test(src)) {
        throw new Error(name + ' 错误态下的「重试」没有强制打断上一次请求');
      }
      if (
        !/signal: ctrl\.signal,\s*timeoutMs:\s*(?:[\w.]+\s*\?\s*NET_SEARCH_TIMEOUT_MS\s*:\s*)?NET_TIMEOUT_MS/.test(
          src,
        )
      )
        throw new Error(name + ' 列表请求没接取消信号 / 超时');
      if (!/NET_SEARCH_TIMEOUT_MS/.test(src))
        throw new Error(name + ' 搜索请求没放宽超时（全库正文搜索会误报 8s 超时）');
      if (!/if \(stale\(\)\) return/.test(src)) throw new Error(name + ' 缺旧请求失效判定');
    }
    const ui = fs.readFileSync(path.join(root, 'ui.nav.ts'), 'utf8').replace(/\r\n/g, '\n');
    if (!/if \(refreshing\) return/.test(ui)) throw new Error('连点「刷新」没有互斥');
    if (!/Promise\.all\(\[/.test(ui)) throw new Error('两页列表刷新仍串行，弱网下延迟累加');
    if (
      !/!state\.loadError\) loadPage\(true\)/.test(ui) ||
      !/!state\.rdReadError\) loadReader/.test(ui)
    ) {
      throw new Error('首屏失败后切页不该自动重复拉列表（错误空态已有「重试」）');
    }
    const ar = fs.readFileSync(path.join(root, 'autorefresh.ts'), 'utf8').replace(/\r\n/g, '\n');
    if (!/if \(checking\) return 0/.test(ar)) throw new Error('定时器与回前台补检查没有互斥');
  });

  t('弱网：首屏失败后自动翻页在数据层与组件层都停下', () => {
    const root = path.join(__dirname, '..', '..', 'src');
    const feeds = fs
      .readFileSync(path.join(root, 'core', 'feeds.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    const reader = fs
      .readFileSync(path.join(root, 'core', 'reader.flow.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    const cards = fs
      .readFileSync(path.join(root, 'views', 'CardsView.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/if \(!reset && state\.loadError && !state\.entries\.length\) return/.test(feeds)) {
      throw new Error('卡片页数据层没有拦住「错误态下的翻页」');
    }
    if (!/if \(!reset && state\.rdReadError && !state\.rdEntries\.length\) return/.test(reader)) {
      throw new Error('文章页数据层没有拦住「错误态下的翻页」');
    }
    if (
      !/gate\.loadError \|\| !gate\.count/.test(cards) ||
      !/loadError: st\.loadError,[\s\S]{0,120}count: \(st\.entries \|\| \[\]\)\.length/.test(cards)
    ) {
      throw new Error('CardsView 滚动哨兵仍会在首屏失败时无限重拉');
    }
  });

  // ============ 11-07：标题置顶与 Apple HIG 视觉层 ============
  t('标题置顶：吸顶头部按实测高度让位，不再只读静态 --head-h', () => {
    const root = path.join(__dirname, '..', '..');
    const reader = fs
      .readFileSync(path.join(root, 'src', 'core', 'reader.flow.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    const fn = reader.match(/function readerHeadOffset\(\) \{[\s\S]*?\n\}/);
    if (!fn) throw new Error('readerHeadOffset 不见了');
    const body = fn[0];
    if (!/getBoundingClientRect/.test(body))
      throw new Error('必须实测吸顶头部高度，静态 --head-h 会少算换行后的工具行');
    if (!/\.reader-head/.test(body) || !/\.view-toolbar/.test(body))
      throw new Error('工具行要计入吸顶高度');
    if (!/--reader-sticky-offset/.test(body)) throw new Error('实测值要写回令牌，CSS 才能同源');
    // 每帧重算：正文异步到达 / 搜索框换行都会改头部高度
    const place = reader.match(/const place = \(\) => \{[\s\S]*?\n {2}\};/);
    if (!place || !/const headOff = readerHeadOffset\(\)/.test(place[0])) {
      throw new Error('headOff 必须在每帧的 place() 里重算，不能只量一次');
    }
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/scroll-margin-top: var\(--reader-sticky-offset,/.test(css)) {
      throw new Error('scroll-margin-top 要跟 JS 实测同源（窄屏头部两行会盖住标题）');
    }
    // 收起的头部 rect 整体上移：不能只认 bottom，否则收起时量成 0 / 落下再弹回
    if (!/r\.height \+ Math\.max\(0, r\.top - mainTop\)/.test(body)) {
      throw new Error('头部高度要按「自身高度 + 偏移（不取负）」量，宿主 inset 下也稳定');
    }
    // 搜索展开 / 工具行换行 / 转屏都会改头部高度，只量一次会让标题行停在旧深度
    if (!/new ResizeObserver\(/.test(reader) || !/headRO\.observe\(head\)/.test(reader)) {
      throw new Error('头部尺寸变化要用 ResizeObserver 重写吸顶高度（否则标题行比头部低一截）');
    }
    if (!/if \(state\.tab === 'reader'\) readerHeadOffset\(\);/.test(reader)) {
      throw new Error('切到别的视图时头部尺寸为 0，不能把回退值写进阅读页变量');
    }
  });

  t('Apple HIG 视觉层：分层导入 + 令牌真源 + 不破坏硬规矩', () => {
    const root = path.join(__dirname, '..', '..');
    const main = fs.readFileSync(path.join(root, 'src', 'main.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const iBase = main.indexOf("import './style.css';");
    const iHig = main.indexOf("import './hig.css';");
    if (iBase < 0 || iHig < 0 || iHig <= iBase)
      throw new Error('hig.css 必须在 style.css 之后导入（后写者胜）');
    const hig = fs.readFileSync(path.join(root, 'src', 'hig.css'), 'utf8').replace(/\r\n/g, '\n');
    for (const token of [
      '--hig-separator:',
      '--hig-fill:',
      '--hig-tint:',
      '--hig-press-scale:',
      '--ease:',
    ]) {
      if (!hig.includes(token)) throw new Error('设计令牌缺失：' + token);
    }
    // 圆角 / 焦点反馈只在基础层定义一份：视觉层重定义会让「后写者胜」把基础层变成死规则
    const baseCss = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8');
    for (const token of [
      '--radius-xs: 8px',
      '--radius-sm: 10px',
      '--radius-md: 12px',
      '--radius-lg: 18px',
      '--radius-xl: 24px',
      '--focus-ring: var(--accent)',
      '--focus-halo: color-mix',
    ]) {
      if (!baseCss.includes(token)) throw new Error('基础层缺设计令牌真源：' + token);
    }
    if (/--radius-(xs|sm|md|lg|xl):\s*\d+px/.test(hig)) {
      throw new Error('视觉层不该再定义 --radius-* 刻度（真源在 style.css :root）');
    }
    if (
      /--focus-ring: rgba\(/.test(baseCss) ||
      /html\[data-theme\]\[data-accent\]\s*\{\s*--focus-ring/.test(baseCss)
    ) {
      throw new Error('主题块不该再各写半透明 --focus-ring，也不该靠覆盖洗色');
    }
    // 只看真实声明：契约注释里会提到这个属性名，别把说明文字当成违规
    if (/backdrop-filter\s*:/.test(hig))
      throw new Error('视觉层不得新增 backdrop-filter（模糊预算 ≤4，fixed 表面会掉帧）');
    if (/opacity:/.test(hig)) throw new Error('次要文字禁用 opacity 弱化（对比度 ≥4.5:1）');
    if (!/inset 0 0 0 2px var\(--hig-tint\)/.test(hig))
      throw new Error('焦点环必须是 2px 实色主色');
    // 布局契约留在 style.css：视觉层不碰网格列数与触屏命中区
    for (const forbidden of ['grid-template-columns', '--hit-min:']) {
      if (hig.includes(forbidden)) throw new Error('视觉层不该改布局契约：' + forbidden);
    }
    const login = fs
      .readFileSync(path.join(root, 'src', 'login.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/Apple HIG 视觉层（登录页）/.test(login) || !/--hig-fill:/.test(login)) {
      throw new Error('登录页是独立入口，要补同一套视觉语言');
    }
  });

  t('Apple HIG 视觉层：当前阅读项突出、按压反馈统一、移动规则同断点', () => {
    const root = path.join(__dirname, '..', '..');
    const hig = fs.readFileSync(path.join(root, 'src', 'hig.css'), 'utf8').replace(/\r\n/g, '\n');
    if (
      !/\.art-item\.open \.art-title \{ color: var\(--hig-label\); font-weight: 600; \}/.test(hig)
    ) {
      throw new Error('展开即已读会把标题降成次要色，正在读的反而最看不清');
    }
    if (
      !/\.btn:not\(:disabled\)[^\n]*:active \{[\s\S]{0,120}scale\(var\(--hig-press-scale\)\)/.test(
        hig,
      )
    ) {
      throw new Error('按钮按压反馈要统一成整块轻缩，不要 translateY(1px) 各写一份');
    }
    const mq = '@media (max-width: 720px), (max-height: 500px) and (pointer: coarse)';
    const at = hig.indexOf(mq);
    if (at < 0) throw new Error('移动降级主断点不能少');
    const seg = hig.slice(at, hig.indexOf('\n}\n', at) + 3);
    if (!/\.mobile-tabbar \.viewnav \{/.test(seg))
      throw new Error('底栏规则必须写在同一个断点里，否则被旧层叠盖掉');
  });

  t('设置：异步回填不得覆盖加载期间的用户输入', () => {
    const dir = path.join(__dirname, '..', '..', 'src', 'settings');
    const prim = fs.readFileSync(path.join(dir, 'primitives.tsx'), 'utf8').replace(/\r\n/g, '\n');
    if (!/export function useFormLoadGuard/.test(prim)) throw new Error('缺共享的回填守卫');
    if (!/if \(touched\.current\) return false/.test(prim))
      throw new Error('守卫没有拦住已编辑表单的回填');
    /* 有首包回填 + 用户可编辑的面板全集：Digest / 数据源配置 / 自动化规则 /
       关注屏蔽 / AI 能力。ModelPane 是列表 + 详情层，没有整页回填，明确排除。 */
    const guarded = [
      ['DigestPane.tsx', 'setForm(next)'],
      ['SourcePane.controller.ts', 'setCfg(next)'],
      ['RulesEditor.tsx', 'setDrafts(list)'],
      ['WatchPane.controller.ts', 'applyPrefs(prefsQuery.data)'],
      ['AiCapabilities.tsx', 'applyData(prefsQuery.data)'],
    ];
    for (const [f, backfillCall] of guarded) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
      if (!/const (guard|cfgGuard) = useFormLoadGuard\(\)/.test(src))
        throw new Error(f + ' 未接入守卫');
      // 数据源配置的 mark 在 actions.ts（controller 只持有 guard 并传给 hook）
      const markSrc =
        f === 'SourcePane.controller.ts'
          ? fs.readFileSync(path.join(dir, 'SourcePane.actions.ts'), 'utf8').replace(/\r\n/g, '\n')
          : src;
      if (!/(guard|cfgGuard)\.mark\(\)/.test(markSrc))
        throw new Error(f + ' 用户输入没有标记 touched');
      // 数据源配置的 apply 在 config.ts（controller 只传入 cfgGuard）
      const applyFile = f === 'SourcePane.controller.ts' ? 'SourcePane.config.ts' : f;
      const applySrc =
        applyFile === f
          ? src
          : fs.readFileSync(path.join(dir, applyFile), 'utf8').replace(/\r\n/g, '\n');
      const iApply =
        applySrc.indexOf('guard.apply(') >= 0
          ? applySrc.indexOf('guard.apply(')
          : applySrc.indexOf('cfgGuard.apply(');
      if (iApply < 0) throw new Error(f + ' 回填没走守卫');
      // V5：回填在 useQuery 数据的 useEffect 里。定位守卫所在的作用域
      //（最近的 useEffect 起点 → guard.apply），只拦「进守卫之前就无条件覆盖」。
      const blockStart = applySrc.lastIndexOf('useEffect(() => {', iApply);
      if (blockStart < 0) throw new Error(f + ' 找不到异步回填块');
      if (applySrc.slice(blockStart, iApply).includes(backfillCall))
        throw new Error(f + ' 仍在无条件回填：' + backfillCall);
      // gcTime:0 防旧缓存破坏「未加载完禁止保存」（数据源配置在 config.ts）
    }
    const cfg = fs
      .readFileSync(path.join(dir, 'SourcePane.config.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/gcTime:\s*0/.test(cfg)) throw new Error('数据源配置丢了 gcTime:0，旧缓存会破坏回填守卫');
    // 模型页已改为列表 + 详情层：字段在开层时用当前行初始化，没有异步回填可覆盖
    const model = fs.readFileSync(path.join(dir, 'ModelPane.tsx'), 'utf8').replace(/\r\n/g, '\n');
    if (/useFormLoadGuard/.test(model)) throw new Error('ModelPane 已无整页表单，不该再挂回填守卫');
  });

  t('自动填充：非登录输入框三层防护齐备、登录页语义不被误删', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
    const mod = read('src/ui/noAutofill.ts');
    if (!/export const NO_AUTOFILL_PROPS/.test(mod)) throw new Error('缺共享防填充属性');
    if (
      !/data-fl-no-autofill/.test(mod) ||
      !/data-lpignore/.test(mod) ||
      !/data-1p-ignore/.test(mod)
    ) {
      throw new Error('缺密码管理器忽略标记');
    }
    if (!/export function installAutofillGuard/.test(mod)) throw new Error('缺全局哨兵');
    if (!/desc\.set\.call\(input, ''\)/.test(mod))
      throw new Error('清值必须绕过 React value tracker');
    if (!/export function useNoAutofillName/.test(mod))
      throw new Error('name 必须非语义且每次挂载唯一');
    if (!/installAutofillGuard\(\)/.test(read('src/main.tsx'))) throw new Error('入口没装全局哨兵');
    const hig = read('src/hig.css');
    if (
      !/@keyframes flAutofillGuard/.test(hig) ||
      !/input\[data-fl-no-autofill\]:-webkit-autofill/.test(hig)
    ) {
      throw new Error('视觉层缺 autofill 哨兵动画与背景重置');
    }
    for (const f of [
      'src/settings/SettingsModal.tsx',
      'src/settings/ModelPane.sheets.tsx',
      'src/settings/SourcePane.tsx',
      'src/settings/RuleScopePicker.tsx',
      'src/settings/WatchPane.sheets.tsx',
      'src/views/CardsView.tsx',
      'src/views/ReaderView.tsx',
      'src/views/ChannelList.tsx',
    ]) {
      if (!/NO_AUTOFILL_PROPS/.test(read(f))) throw new Error(f + ' 的搜索/过滤框没接防填充属性');
    }
    const login = read('login.html');
    if (!/autocomplete="username"/.test(login) || !/autocomplete="current-password"/.test(login)) {
      throw new Error('登录页的密码管理器语义不能被误删');
    }
  });

  t('自动填充：运行时哨兵清掉塞进来的账号，卸载后不再拦', () => {
    const api = w.__noAutofillForTest;
    if (!api || !api.installAutofillGuard) throw new Error('ui-entry 未把真实模块挂到 window');
    const input = w.document.createElement('input');
    input.setAttribute('data-fl-no-autofill', 'true');
    input.value = 'admin';
    w.document.body.appendChild(input);
    const off = api.installAutofillGuard(w.document);
    const ev = new w.Event('animationstart', { bubbles: true });
    Object.defineProperty(ev, 'animationName', { value: api.AUTOFILL_ANIMATION });
    input.dispatchEvent(ev);
    if (input.value !== '') throw new Error('哨兵没清掉自动填充的账号：' + input.value);
    input.value = 'admin2';
    off();
    input.dispatchEvent(ev);
    if (input.value !== 'admin2') throw new Error('卸载后不该再改输入框');
    input.remove();
  });

  t('下滑关闭已整体下线：弹层只留 × / Esc / 返回键', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
    // 真机上收起动画会整屏闪白，手势实现连同 hook 一起删除；别再偷偷加回来
    if (fs.existsSync(path.join(root, 'src/views/useSwipeDismiss.js'))) {
      throw new Error('useSwipeDismiss 应已删除');
    }
    for (const f of [
      'src/views/CardDetail.tsx',
      'src/views/Dropdown.tsx',
      'src/settings/SettingsModal.tsx',
      'src/settings/DetailSheet.tsx',
    ]) {
      const src = read(f);
      if (/useSwipeDismiss|dd-sheet-grip|data-sheet-grip|setPanelRef|touchstart/.test(src)) {
        throw new Error(f + ' 仍残留下滑关闭');
      }
    }
    const css = read('src/style.css');
    if (/\.dd-sheet-grip/.test(css)) throw new Error('手势条样式应一并移除');
    if (/\.modal::before\s*\{[^}]*38px/.test(css))
      throw new Error('设置弹层的抓手伪元素应一并移除');
    // 手没了，设置弹层的脏态守卫不能跟着丢
    const sm = read('src/settings/SettingsModal.tsx');
    if (!/askDiscard/.test(sm)) throw new Error('设置关闭前的未保存确认不能丢');
    if (!/clearAutofilledInput\(el\)/.test(sm))
      throw new Error('打开设置时要兜底清「已填好」的账号');
  });

  t('浮层架构（V5）：Radix 接管主要浮层，自研返回键栈已移除，popstate 只按 hash 切视图', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
    // 自研返回键栈模块必须彻底删除（标准库 DismissableLayer 接管浮层关闭）。
    const stackPath = path.join(root, 'src', 'ui', 'overlayStack.ts');
    if (fs.existsSync(stackPath)) throw new Error('overlayStack.ts 应随 V5 移除');
    // 六个浮层组件都不得再残留 registerLayer 引用（漏一个会引用已删模块）。
    for (const f of [
      'src/views/CardDetail.tsx',
      'src/views/Dropdown.tsx',
      'src/settings/SettingsModal.tsx',
      'src/settings/DetailSheet.tsx',
      'src/cmdk/CommandPalette.tsx',
      'src/ui/Overlays.tsx',
    ]) {
      if (/registerLayer\(/.test(read(f))) throw new Error(f + ' 仍接入已删的返回键栈');
    }
    // Radix 必须真接管四类模态浮层（确认框 / 灯箱 / 详情 / 命令面板）。
    for (const f of [
      'src/ui/Overlays.tsx',
      'src/views/CardDetail.tsx',
      'src/cmdk/CommandPalette.tsx',
    ]) {
      if (!/@radix-ui\/react-(dialog|alert-dialog)/.test(read(f)))
        throw new Error(f + ' 未用 Radix 原语接管浮层语义');
    }
    const ov = read('src/ui/Overlays.tsx');
    if (!/react-alert-dialog/.test(ov) || !/react-dialog/.test(ov))
      throw new Error('确认框 / 灯箱未分别用 AlertDialog / Dialog');
    // popstate 不再问弹层栈，直接按 hash 恢复视图。
    const ui = read('src/core/ui.nav.ts');
    const at = ui.indexOf("window.addEventListener('popstate'");
    const pop = at < 0 ? '' : ui.slice(at);
    if (/handleOverlayPop/.test(pop)) throw new Error('popstate 仍在调用已删的弹层栈');
    if (pop.indexOf('parseHash') < 0) throw new Error('popstate 缺 hash 视图恢复');
    // 移动端设置的「返回列表」业务路径由 Esc 的 host.escape() 承接（标准库不提供两级历史返回）。
    const sm = read('src/settings/SettingsModal.tsx');
    if (!/escape\(\)/.test(sm) || !/goHome\(\)/.test(sm))
      throw new Error('移动端设置：Esc 应先退回设置列表，而不是整层关闭');
  });

  t('底栏收展：方向判据 / 安全网 / 样式契约齐备', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
    const mod = read('src/ui/tabbarAutoHide.ts');
    if (!/export function installTabbarAutoHide/.test(mod)) throw new Error('缺底栏收展模块');
    if (!/const HIDE_AFTER = 24/.test(mod) || !/const SHOW_AFTER = 6/.test(mod)) {
      throw new Error('收起阈值必须大于展开阈值，否则会来回闪');
    }
    if (!/const EDGE = 32/.test(mod)) throw new Error('贴顶 / 贴底必须强制展开');
    if (!/Math\.abs\(dy\) > el\.clientHeight/.test(mod)) {
      throw new Error('拖滚动条 / 深链的一帧跨屏位移不能当作下滑，否则会莫名收起');
    }
    if (!/SCROLLERS = '\.reader-main, #cardsRoot > main\.wrap, #aiView'/.test(mod)) {
      throw new Error('只认三个视图滚动容器，抽屉 / 弹层 / 详情里的滚动不该影响底栏');
    }
    // 断点只准存在于 CSS：JS 里再写一份 query 迟早跟 CSS 走散
    if (/matchMedia/.test(mod)) throw new Error('断点判断不该进 JS，视觉规则只在移动断点里生效');
    const css = read('src/style.css');
    const rule = css.match(/body\.tabbar-tucked \.mobile-tabbar \.viewnav \{[\s\S]*?\n {2}\}/);
    if (!rule) throw new Error('缺 body.tabbar-tucked 的收起规则');
    for (const decl of [
      'transform: translateY',
      'opacity: 0',
      'visibility: hidden',
      'pointer-events: none',
    ]) {
      if (rule[0].indexOf(decl) < 0)
        throw new Error('收起规则缺 ' + decl + '（只写 opacity 会留看不见的可点区）');
    }
    if (!/body\.tabbar-tucked \.scroll-top/.test(css))
      throw new Error('底栏收起时回顶钮要跟着落下去');
    if (!/installTabbarAutoHide\(\)/.test(read('src/main.tsx')))
      throw new Error('入口没装底栏收展');
    if (
      !/\.mobile-tabbar \.viewnav, \.scroll-top \{\n {4}transition: none !important/.test(
        read('src/hig.css'),
      )
    ) {
      throw new Error('减少动效时收展必须直接切换，不做位移动画');
    }
  });

  t('底栏收展：运行时下滚收起、上滚立刻回、贴底与切视图强制展开', () => {
    const api = w.__tabbarAutoHideForTest;
    if (!api || !api.installTabbarAutoHide) throw new Error('ui-entry 未暴露底栏收展模块');
    const doc = w.document;
    const mk = (cls, id) => {
      const el = doc.createElement('div');
      el.className = cls;
      if (id) el.id = id;
      Object.defineProperty(el, 'scrollHeight', { value: 5000, configurable: true });
      Object.defineProperty(el, 'clientHeight', { value: 800, configurable: true });
      Object.defineProperty(el, 'scrollTop', { value: 0, writable: true, configurable: true });
      doc.body.appendChild(el);
      return el;
    };
    const scroll = (el, top) => {
      el.scrollTop = top;
      el.dispatchEvent(new w.Event('scroll'));
    };
    const tucked = () => doc.body.classList.contains('tabbar-tucked');

    const main = mk('reader-main');
    const off = api.installTabbarAutoHide(doc, { cooldown: 0 });
    try {
      scroll(main, 100);
      if (tucked()) throw new Error('第一次滚动只该记基准');
      scroll(main, 130);
      if (!tucked()) throw new Error('向下 30px 没收起底栏');
      scroll(main, 122);
      if (tucked()) throw new Error('向上 8px 没把底栏拿回来（安全网不能等冷却）');

      scroll(main, 160);
      if (!tucked()) throw new Error('回翻后再下滚没重新收起');

      // 贴底：一帧跨过整屏属于「不可信方向」，但触底必须强制展开
      scroll(main, 4200);
      if (tucked()) throw new Error('贴底没强制展开');

      // 大跳回中部只更新基准，不判方向
      scroll(main, 2000);
      if (tucked()) throw new Error('一帧跨屏的跳转不应当作上翻');
      scroll(main, 2024);
      if (!tucked()) throw new Error('中部下滚 24px 没收起');

      // 抽屉 / 卡片详情里的滚动不属于这三个容器，不改变底栏状态
      scroll(mk('dd-sheet-body'), 300);
      if (!tucked()) throw new Error('非白名单滚动容器不该影响底栏');

      // 切视图（换成另一个白名单容器）：直接展开，别让用户找不到入口
      scroll(mk('aiScroll', 'aiView'), 100);
      if (tucked()) throw new Error('切换滚动容器后必须展开底栏');
    } finally {
      off();
    }
    if (tucked()) throw new Error('卸载后必须还原展开态');
  });

  // ============ 审查修复回归（P1-2 / P1-7 / P1-13） ============

  // P1-2：ViewNav 之前只把 view 存进 state，shell 快照每次 render 现读 —— digestVisible
  // 变了不重绘，关掉日报后导航仍留着入口，点它被守卫改回文章页 = 「点了没反应」。
  // 注意：阅读页的 React 根是测试自己建的一个 div（不是 #readerView），要从 readerEl 里找
  const navViews = () =>
    [...readerEl.querySelectorAll('.viewnav .viewnav-btn')].map((b) => b.getAttribute('data-view'));
  w.feedlore.setDigestEnabled(true);
  await sleep(60);
  const navOn = navViews();
  w.feedlore.setDigestEnabled(false);
  await sleep(60);
  const navOff = navViews();
  t('P1-2 探索页常驻：关闭日报后视图导航仍保留「探索」入口', () => {
    if (navOn.length !== 3 || navOn.indexOf('ai') < 0)
      throw new Error('应有三项：' + navOn.join(','));
    if (navOff.length !== 3 || navOff.indexOf('ai') < 0)
      throw new Error('探索应常驻，实际：' + navOff.join(','));
  });
  w.feedlore.setDigestEnabled(true);
  await sleep(60);

  // P1-13：「夜间模式」其实是四档循环，文案要改成「切换主题」并标出当前档位
  {
    const btn =
      document.querySelector('#readerView .overflow-btn') ||
      document.querySelector('.overflow-btn');
    btn.click();
    await sleep(40);
    const items = [...document.querySelectorAll('.overflow-menu .overflow-item')];
    t('P1-13 主题项文案为「切换主题（当前档位）」', () => {
      if (items.some((b) => b.textContent.indexOf('夜间模式') >= 0))
        throw new Error('仍写着「夜间模式」');
      const theme = items.find((b) => b.textContent.indexOf('切换主题') >= 0);
      if (!theme) throw new Error('没有「切换主题」项');
      if (!/切换主题（.+）/.test(theme.textContent))
        throw new Error('没标当前档位：' + theme.textContent.trim());
    });
    btn.click();
    await sleep(20);
  }

  // 忙碌态归属（用户反馈：点 AI「摘要」时，兄弟按钮一起变「… ⟳」，像五个任务并行）。
  // 约束：同一时刻只允许被点的那个按钮带 aria-busy/「…」，其余只置灰防并发。
  {
    const webRoot = path.join(__dirname, '..', '..');
    const aiBar = fs.readFileSync(path.join(webRoot, 'src', 'ui', 'EntryAiBar.tsx'), 'utf8');
    t('AI 动作条：忙碌态按动作区分，不共用一枚 boolean', () => {
      if (/const \[busy, setBusy\]/.test(aiBar)) throw new Error('仍是共享 boolean 忙碌态');
      if (/\{busy \?/.test(aiBar)) throw new Error('仍有共享 busy 的文案切换');
      if (aiBar.indexOf('busyKey === a.k') < 0) throw new Error('动作按钮未按 key 判断忙碌态');
      if (aiBar.indexOf('aria-busy={busyKey === a.k') < 0)
        throw new Error('aria-busy 应只落在当前动作上');
      if (aiBar.indexOf("busyKey === 'tags'") < 0) throw new Error('标签按钮未按 key 判断忙碌态');
      if (aiBar.indexOf('disabled={anyBusy}') < 0)
        throw new Error('其余按钮应仍被禁用（防并发覆盖同一块结果区）');
    });
    const aiView = fs.readFileSync(path.join(webRoot, 'src', 'ai', 'AiView.tsx'), 'utf8');
    t('日报：重新生成 / 生成摘要 各自独立忙碌态', () => {
      if (/generating \?/.test(aiView)) throw new Error('仍在用共享 generating 做文案切换');
      for (const k of ['regen', 'gen']) {
        if (aiView.indexOf(`genKey === '${k}'`) < 0) throw new Error('缺 genKey === ' + k);
      }
      if (aiView.indexOf('disabled={genKey !== null}') < 0)
        throw new Error('两个生成按钮应互斥禁用');
    });

    /* 位置：正文之前（标题行正下方）。用户明确要求过，别再挪回正文末尾。 */
    const readerView = fs.readFileSync(
      path.join(webRoot, 'src', 'views', 'ReaderView.tsx'),
      'utf8',
    );
    t('AI 动作条在正文之前（标题正下方）', () => {
      const fnIdx = readerView.indexOf('export function ArtBody');
      if (fnIdx < 0) throw new Error('找不到 ArtBody');
      // 只在 ArtBody 函数体内比较：文件别处也有 parseBlocks（bodyShowsText）
      const body = readerView.slice(fnIdx);
      const aiIdx = body.indexOf('parts.push(<EntryAiBar');
      if (aiIdx < 0) throw new Error('ArtBody 里没有 EntryAiBar');
      const firstBody = body.indexOf('const blocks = parseBlocks(e.bodyJson)');
      if (firstBody < 0) throw new Error('找不到正文解析起点');
      if (aiIdx > firstBody) throw new Error('AI 动作条又挪回正文之后了');
      // 也不能被挤到动作行之后（正文末尾）
      const actIdx = body.indexOf('parts.push(<ArtActions');
      if (actIdx > 0 && aiIdx > actIdx) throw new Error('AI 动作条跑到正文末尾了');
    });
    /* 长任务形态：提交（毫秒级）→ 轮询，不再挂一个 90 秒的 POST。
     * 挂长 POST 会被 Cloudflare 100 秒读超时换成 524（界面报错、服务端还在跑）。 */
    t('AI 长任务走「提交 + 轮询」，不退同步长请求', () => {
      for (const [name, src] of [
        ['EntryAiBar', aiBar],
        ['AiView', aiView],
      ]) {
        if (src.indexOf('submitAiJob') < 0) throw new Error(name + ' 未提交异步任务');
        if (src.indexOf('pollAiJob') < 0) throw new Error(name + ' 未轮询任务状态');
      }
      if (aiBar.indexOf("'/ai'") >= 0) throw new Error('EntryAiBar 又退回同步接口');
    });
    /* 思考是每个模型自己的参数（0017）：保存时写进 llmModel.thinking，
     * 不再当成账号级 llm 字段一把梭。 */
    const modelPane =
      fs.readFileSync(path.join(webRoot, 'src', 'settings', 'ModelPane.tsx'), 'utf8') +
      fs.readFileSync(path.join(webRoot, 'src', 'settings', 'ModelPane.sheets.tsx'), 'utf8');
    t('思考开关写进模型配置（llmModel.thinking），不再走账号 llm 字段', () => {
      if (modelPane.indexOf('#modelThinking') < 0 && modelPane.indexOf('id="modelThinking"') < 0) {
        throw new Error('缺模型详情层里的思考开关');
      }
      if (!/\bthinking,\s*\n/.test(modelPane))
        throw new Error('保存模型时没把 thinking 写进请求体');
      if (modelPane.indexOf('onToggleThinking') >= 0) throw new Error('思考开关不该再走账号级补丁');
      if (modelPane.indexOf('secKey="llm-capabilities"') < 0)
        throw new Error('任务分配区段锚点丢了');
    });
  }

  // ============ 运行期错误边界（v3.0.0）：渲染抛错降级而非白屏 ============
  ta('错误边界：渲染抛错展示中文 fallback，三个出口齐备，无英文堆栈', async () => {
    const ebHost = document.createElement('div');
    ebHost.id = 'ebHost';
    document.body.appendChild(ebHost);
    const origError = console.error;
    console.error = () => {}; // React 会把被捕获的错误打到控制台，测试期静音避免刷屏
    try {
      w.__mountErrorBoundary(ebHost, 'view');
      await sleep(20);
      if (!ebHost.querySelector('.eb-ok')) throw new Error('前置：正常子树未渲染');
      w.__ebSetThrow(true);
      await waitFor(() => !!ebHost.querySelector('.eb-fallback'), 800);
      const fb = ebHost.querySelector('.eb-fallback');
      if (!fb) throw new Error('渲染抛错后没有 fallback（仍白屏）');
      if (/synthetic render failure|Error:/.test(fb.textContent))
        throw new Error('fallback 把英文堆栈直呈用户');
      for (const text of ['测试视图暂时无法显示', '重试', '回到文章页', '重新加载']) {
        if (fb.textContent.indexOf(text) < 0) throw new Error('fallback 缺出口/文案：' + text);
      }
      if (fb.getAttribute('role') !== 'alert') throw new Error('fallback 缺 role=alert');
      // 关掉抛错开关后点「重试」：子树重新挂载，fallback 让位给正常内容。
      // 必须先重渲染一次让 Bomb 拿到新 props，否则重试拿到的还是那棵会抛错的子树。
      w.__ebSetThrow(false);
      await sleep(20);
      const btn = [...fb.querySelectorAll('button')].find((b) => b.textContent === '重试');
      if (!btn) throw new Error('重试按钮不可点');
      btn.click();
      await waitFor(() => !!ebHost.querySelector('.eb-ok'), 800);
      if (ebHost.querySelector('.eb-fallback')) throw new Error('重试后 fallback 未卸载');
    } finally {
      console.error = origError;
      ebHost.remove();
    }
  });
  t('错误边界：应用级 / 视图级双层挂载，fallback 只降级局部', () => {
    const root = path.join(__dirname, '..', '..');
    const mounts = fs
      .readFileSync(path.join(root, 'src', 'kernel', 'mounts.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');
    const appWrap = /<ErrorBoundary\s+scope="app"/.test(mounts);
    const viewWrap = /<ErrorBoundary\s+label=\{BOUNDARY_LABELS/.test(mounts);
    if (!appWrap) throw new Error('缺应用级错误边界');
    if (!viewWrap) throw new Error('缺视图级错误边界');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    if (!/\.eb-fallback\s*\{/.test(css)) throw new Error('fallback 样式未进聚合产物');
  });
  t('文档与实现一致：看门狗 20s、卡片详情无下滑出口、安装入口只在账号面板', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
    const boot = read('src/core/bootstrap.ts');
    if (/12s 看门狗|12 秒看门狗/.test(boot)) throw new Error('bootstrap 仍写 12s 看门狗');
    if (!/20s 看门狗/.test(boot)) throw new Error('bootstrap 未注明 20s 看门狗');
    if (!/Date\.now\(\) - t0 < 12000/.test(boot))
      throw new Error('首 paint 轮询上限不应被误改成看门狗值');
    const design = read('DESIGN.md');
    if (/12 秒看门狗/.test(design)) throw new Error('DESIGN 仍写 12 秒看门狗');
    const detail = read('src/views/CardDetail.tsx');
    if (/往下拖/.test(detail)) throw new Error('卡片详情又写出已下线的下滑出口');
    const pwa = read('src/core/ui.pwa.ts');
    if (/顶栏.*installReady/.test(pwa)) throw new Error('PWA 注释仍指向已移除的顶栏按钮');
    const menu = read('src/ui/OverflowMenu.tsx');
    if (/installReady/.test(menu)) throw new Error('溢出菜单残留 installReady 字段');
  });

  t('弱网：429 重试采纳 Retry-After（秒/日期、上限 5s），写操作仍不重试', () => {
    const root = path.join(__dirname, '..', '..');
    const src = fs.readFileSync(path.join(root, 'src', 'core', 'util.fetch.ts'), 'utf8');
    if (!/export function parseRetryAfter/.test(src)) throw new Error('缺 Retry-After 解析');
    if (!/res\.status === 429.*Retry-After/.test(src)) throw new Error('429 分支没读响应头');
    if (!/Math\.max\(NET_RETRY_DELAY_MS \* \(i \+ 1\), retryAfterMs\)/.test(src))
      throw new Error('退避没与 Retry-After 取大');
    if (!/NET_RETRY_AFTER_MAX_MS = 5000/.test(src)) throw new Error('缺 5s 上限');
    if (/methods.*retry/.test(src)) throw new Error('不该按方法放宽重试');
  });

  t('可访问性：全局 focus-visible 基线存在，关环控件有替代、双环已归一', () => {
    const root = path.join(__dirname, '..', '..');
    const css = fs.readFileSync(path.join(root, 'src', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    const baseline = /:focus-visible\s*\{\s*outline:\s*2px solid var\(--accent\);/.test(css);
    if (!baseline) throw new Error('缺全局 2px 实色 focus-visible 基线');
    const section = (sel) => {
      const i = css.indexOf(sel + ' {');
      if (i < 0) throw new Error('缺规则 ' + sel);
      return css.slice(i, css.indexOf('}', i) + 1);
    };
    const overflow = section('.overflow-item:focus-visible');
    if (
      /outline:\s*none/.test(overflow) ||
      !/outline:\s*2px solid var\(--focus-ring\)/.test(overflow)
    )
      throw new Error('菜单项关了焦点环却没有替代');
    const scrollTop = section('.scroll-top:focus-visible');
    if (/--focus-halo/.test(scrollTop)) throw new Error('回顶按钮仍有 outline + halo 双环');
    const codeTest = fs
      .readFileSync(path.join(root, 'tests', 'error-text.test.mjs'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/codes\.length, 96/.test(codeTest)) throw new Error('错误码快照未覆盖 96 码');
  });

  t('撤销窗口按批量条数动态放宽（6s 起、10s 封顶），批量撤销并行并汇总失败', () => {
    const root = path.join(__dirname, '..', '..');
    const toastSrc = fs.readFileSync(path.join(root, 'src', 'core', 'util.toast.ts'), 'utf8');
    if (!/export function undoWindowMs/.test(toastSrc)) throw new Error('缺动态窗口工具');
    if (!/TOAST_ACTION_MAX_MS = 10000/.test(toastSrc)) throw new Error('缺 10s 上限');
    const bulk = fs
      .readFileSync(path.join(root, 'src', 'settings', 'SourcePane.bulk.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/undoWindowMs\(targets\.length\)/.test(bulk) && !/undoWindowMs\(ids\.length\)/.test(bulk))
      throw new Error('批量撤销没用动态窗口');
    if (!/Promise\.all\(/.test(bulk)) throw new Error('批量撤销仍逐条串行');
    if (!/重试剩余/.test(bulk)) throw new Error('缺「重试剩余」出口');
  });

  t('快捷键可发现：命令面板有帮助分组，只列真实键位且不抢 / 让位', () => {
    const root = path.join(__dirname, '..', '..');
    const cmds = fs
      .readFileSync(path.join(root, 'src', 'cmdk', 'commands.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/group: '帮助'/.test(cmds)) throw new Error('命令面板缺快捷键发现入口');
    if (!/查看键盘快捷键/.test(cmds)) throw new Error('缺帮助项文案');
    if (!/⌘K \/ Ctrl K 打开命令面板，\/ 聚焦搜索/.test(cmds))
      throw new Error('键位说明与真实实现不一致');
    const nav = fs
      .readFileSync(path.join(root, 'src', 'core', 'ui.nav.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/if \(ev\.key !== '\/'/.test(nav)) throw new Error('`/` 让位逻辑被改动');
  });

  t('搜索增强：高亮/保存词/相关度四层真源齐全，且高亮不碰 innerHTML', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
    const hl = read('src/ui/HighlightText.tsx');
    if (/dangerouslySetInnerHTML\s*[=:]/.test(hl)) throw new Error('高亮不能拼 HTML');
    if (!/lowerHay\.indexOf\(/.test(hl)) throw new Error('高亮没用 indexOf 切文本');
    if (!/splitTerms|needles/.test(hl)) throw new Error('高亮未按多词搜索口径拆词');
    const saved = read('src/core/savedSearches.ts');
    if (!/feedlore\.savedSearches\.v1/.test(saved)) throw new Error('保存词键名漂移');
    if (!/SAVED_SEARCH_LIMIT = 20/.test(saved)) throw new Error('保存词缺条数上限');
    const ui = read('src/ui/SavedSearches.tsx');
    if (!/useSyncExternalStore/.test(ui)) throw new Error('保存词没接稳定快照订阅');
    if (!/view \+ 'SavedSearchAdd'/.test(ui))
      throw new Error('两页同时挂载，保存按钮 id 必须带视图前缀');
    const menu = read('src/ui/OverflowMenu.tsx');
    if (!/v: 'relevance', label: '相关度'/.test(menu)) throw new Error('排序菜单缺相关度档');
    const flow = read('src/core/reader.flow.ts');
    if (!/params\.set\('sort', 'relevance'\)/.test(flow)) throw new Error('阅读页搜索没按相关度拉');
    const idx = read('src/core/index.ts');
    if (!/if \(v && S\.state\.sort !== 'relevance'\) S\.setLayout\('sort', 'relevance'\)/.test(idx))
      throw new Error('卡片页搜索没切到相关度档');
    const contract = read('../../packages/contract/src/endpoints.ts');
    if (!/z\.enum\(\['new', 'old', 'name', 'relevance'\]\)/.test(contract))
      throw new Error('列表契约不接受 sort=relevance');
    const prefs = read('../../apps/server/src/lib/prefs.ts');
    if (!/sort: \['new', 'old', 'name', 'relevance'\]/.test(prefs))
      throw new Error('服务端布局白名单会洗掉 relevance');
    const local = read('src/core/state.layout.ts');
    if (!/sort: \['new', 'old', 'name', 'relevance'\]/.test(local))
      throw new Error('前端布局白名单会洗掉 relevance');
    const css = read('src/styles/hig/04-content.css') + read('src/styles/hig/03-controls.css');
    if (!/mark\.hl \{/.test(css) || !/\.saved-search-chip \{/.test(css))
      throw new Error('高亮 / 保存词样式缺片');
    if (/dangerouslySetInnerHTML/.test(read('src/views/CardsView.parts.tsx')))
      throw new Error('卡片列表不该拼 HTML');
  });

  t('服务端相关度：标题 > 标签 > 摘要 > 正文，关键词不把 LIKE 转义带进 strpos', () => {
    const root = path.join(__dirname, '..', '..');
    const q = fs
      .readFileSync(path.join(root, '..', 'server', 'src', 'lib', 'entriesQuery.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (!/export function relevanceScore/.test(q)) throw new Error('缺相关度打分真源');
    if (!/strpos\(lower\(/.test(q)) throw new Error('没用 strpos 分层打分');
    const seg = q.slice(q.indexOf('export function relevanceScore'), q.indexOf('/** 防止调用方漏'));
    if (/const esc\b/.test(seg)) throw new Error('把 LIKE 转义串带进 strpos 会漏命中');
    const weights = [100, 60, 30, 10].filter((n) => seg.indexOf('then ' + n) >= 0);
    if (weights.length !== 4) throw new Error('字段权重不齐：' + weights.join(','));
    const route = fs
      .readFileSync(path.join(root, '..', 'server', 'src', 'routes', 'entries.ts'), 'utf8')
      .replace(/\r\n/g, '\n');
    if (
      !/const relevance = q\.sort === 'relevance' \? relevanceScore\(q\.q, uid\) : null/.test(route)
    )
      throw new Error('列表路由没接相关度排序');
    const orderSeg = route.slice(route.indexOf('const relevance'), route.indexOf('const [rows'));
    if (
      orderSeg.indexOf("q.fav === '1'") >= 0 &&
      orderSeg.indexOf("q.fav === '1'") < orderSeg.indexOf('? [')
    )
      throw new Error('收藏时间分支不能再盖掉相关度');
  });

  await pending;
  let fail = 0;
  results.forEach(([s, n]) => {
    if (s === 'FAIL') fail++;
    console.log(s, n);
  });
  const byKind = (kind) => results.filter((r) => (r[2] || 'behavior') === kind);
  const behavior = byKind('behavior');
  const contract = byKind('contract');
  const countFail = (rows) => rows.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n共 ${results.length} 项，通过 ${results.length - fail}，失败 ${fail}`);
  console.log(
    `  ├ 行为测试 ${behavior.length} 项（DOM/API 真实交互）：通过 ${behavior.length - countFail(behavior)}，失败 ${countFail(behavior)}`,
  );
  console.log(
    `  └ 架构契约 ${contract.length} 项（读源码/CSS 文本；重构期红灯=预期契约变更，需人工确认）：通过 ${contract.length - countFail(contract)}，失败 ${countFail(contract)}`,
  );
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});

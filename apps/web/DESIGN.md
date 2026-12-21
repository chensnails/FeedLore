# 笺川 v2 · 界面约定

> 适用范围：`apps/web`。
> 前端沿用既有交互与界面（整体搬入，未重设计）。权威实现：
> - 样式**真相源是分片**：`apps/web/src/styles/style/*`（10 片，布局 / 断点 / 几何 / 状态类）
>   与 `apps/web/src/styles/hig/*`（9 片，Apple HIG 令牌 / 材质 / 圆角 / 反馈 / 控件形态）。
>   根目录的 `style.css` / `hig.css` 是 `node scripts/build-css.mjs` 生成的**聚合产物**，
>   **不要手改**；改样式一律改分片后跑 `css:build`。两文件由 `main.tsx` 先后导入，
>   靠「后写者胜」覆盖视觉声明，HIG 层不复制布局规则。
>   登录页是独立入口，只加载 `login.css`，其末尾带一份同源的简化视觉层。
> - 装配层：`apps/web/src/kernel/`（Query / Zustand store / Router / 单 root 挂载）
> - 视图：`apps/web/src/views/`（文章 / 卡片 / AI 探索三视图）
> - 逻辑与 I/O 端口：`apps/web/src/core/`（`@core` 别名；`apiFetch` 是网络端口）
> - 状态真源：`apps/web/src/store/app.ts`（Zustand；`core/state.ts` 是指向它的 Proxy）
> - 设置：`apps/web/src/settings/`（9 个页签，见 §4）
>
> **设计规范系统**：色彩 / 字体排版 / 间距布局 / 组件 / 交互的完整语言定义见同目录
> `DESIGN-SYSTEM.md`（权威真源），可视化手册见 `design-system.html`。本文件专注「改界面时先确认的硬规矩」，
> 两者冲突时：令牌与数值以样式源文件为准，交互红线以本文件为准。

---

## 1. 改界面时先确认的几条硬规矩

1. **断点就近写，不要合并**。`style.css` 里的响应式规则是按功能就近放置的，同一断点分多段；
   收成一段会改变层叠结果（实测 181 处偏差）。新增规则先 `grep -n '@media (max-width: 720px)'`
   看段数与位置，并注意同特异度下「后写者胜」。
2. **触屏没有 hover**。只在 hover 出现的控件在手机上等于不存在；用 `@media (hover:none)` /
   `pointer:coarse` 做能力查询，不按宽度猜设备。产物校验会检查这两条查询还在 CSS 里。
   新增「悬停才现身」的控件必须同时在该能力查询里补常显规则，并把自己加进
   `ui-regression.cjs` 的「交互反馈」清单（否则手机上会悄悄消失）。同理，依赖 hover 打开的
   子菜单要按 `(hover: hover) and (pointer: fine)` 分流：触屏点击会合成 `mouseenter`，
   与 `onClick` 的 toggle 叠在一起会「刚开又关」。
3. **玻璃模糊只给静止表面**（`.modal-mask` / `.cmdk-mask`）。sticky / fixed 的长列表元素
   禁用 `backdrop-filter`：每帧重采样必掉帧，这是早期实测换来的规矩。
4. **字号与栏宽走令牌**：`--reader-fs` / `--reader-width` / `--reader-side-w`；
   设置里的「字号 / 栏宽」开关直接写这些变量，写死数值会让开关变成死的。
   Row1 的实测高度由 JS 写入 `--topbar-h`，供吸顶元素对齐。
5. **视图切换只有一份实现**：`.viewnav` + `ViewNav` 组件。桌面 / 平板由三视图各自顶栏右簇渲染；
   ≤720px 顶栏实例隐藏，由 `main.jsx` 挂载在视图之外的同一个组件停靠到视口底部（`.mobile-tabbar`）。
   不要另起一套 tab 或把切换塞回溢出菜单。
6. **启动收口不能只等渲染帧，也不能等数据**：`bootReady`、`waitViewFirstPaint` 的末帧等待、
   `bootThemeAndView` 三处都得配 `setTimeout` 兜底（后台标签页不排帧，只等帧会被看门狗误报）。
   但**启动层只负责「外壳已渲染」**：`bootstrap.js` 不得 `await` 任何列表请求，视图切完就
   `bootReady()`，数据的骨架 / 失败态 / 重试留在应用内。旧实现在卡片页 `await loadPage(true)`，
   弱网请求一悬挂，整条启动链就到不了 ready，看门狗报「加载时间超出预期」并盖住整页，
   连应用内带「重试」的错误空态都渲染不出来（浏览器实测复现）。
   现在看门狗放宽到 20 秒，且 `.is-error` 状态不吃点击、不锁滚动，最坏情况也不会把页面锁死。
   请求层统一在 `core/util.js`：GET 单次 8 秒 + 一次幂等重试，写操作 30 秒且绝不自动重试；
   上传归档 / RSS 刷新等长任务显式给 `timeoutMs`。两页列表各带 controller / generation，
   「重试」必须能打断悬挂请求，旧的慢响应不得覆盖新列表；切页与自动刷新都要有互斥，避免弱网叠请求。
   旧响应被取代时只丢数据、不动竞态：请求挂够 1.5 秒才值得解释一句，且 4 秒冷却内只提示一次；
   快速改条件保持静默，提示走成功态 toast（不抢撤销、不清空队列），见 `core/util.staleHint.ts`。
7. **样式两层，各管一件事**。`style.css` 管骨架 / 断点 / 几何 / 状态类名；`hig.css` 管设计令牌、
   材质、圆角、字阶、按压反馈、控件形态。视觉层**不改** grid 列数、`--hit-min`、字号下限、
   断点数值，也不新增 `backdrop-filter`（模糊预算仍是 4 条）。颜色一律用 `color-mix()` 从现有
   主题变量派生，自动适配 light / dark / github × 6 档主色，别在视觉层复制一套色板。
   焦点反馈只有一组真源：`--focus-ring`（2px 实色描边，= `--accent`）与 `--focus-halo`
   （22% 派生光环，供输入框 `box-shadow`），都定义在 `style.css :root`；主题块不再各写
   半透明值，也不靠 `html[data-theme][data-accent]` 覆盖洗色。圆角刻度同理只在基础层
   `:root` 定义一份，`hig.css` 只引用不重定义。次要文字禁用 opacity 弱化。移动端覆盖规则必须写进
   `@media (max-width:720px), (max-height:500px) and (pointer:coarse)` 同一个断点里。
8. **展开文章的置顶按实测吸顶高度让位**。`core/reader.js#readerHeadOffset` 每帧量
   `.reader-head` / `.chan-tabs` / `.view-toolbar` 的底边，写回 `--reader-sticky-offset`，
   CSS 的 `scroll-margin-top` 与它同源。**不要再读静态 `--head-h`**：窄屏头部是两行
   （工具行 44 + 频道条 44 = 88），令牌仍写 44，实测会少算一行、把展开标题盖住 35px，
   看起来就像「标题被划过头」。频道条出现、横屏压缩、搜索换行都由实测自动跟随。
9. **设置表单的异步回填不许覆盖用户输入**。面板一挂载就 GET `/api/prefs`，用户在响应
   回来前完全可能已经开始改。统一用 `settings/primitives.jsx#useFormLoadGuard`：输入时
   `mark()`，回填时 `apply()`；`apply` 返回 false 就跳过 `setForm` / `setSaved`，
   脏态基线仍按初始值算。模型面板保存 / 清除成功后的主动重拉走 `load(true)` 绕过守卫，
   否则掩码态刷新不回来。日报、模型两个表单型面板都已接入，新增面板照此办理。
10. **非登录输入框不许被账密自动填充**。登录页保存的凭据会被 Chrome / Edge Android
    启发式忽略 `autocomplete="off"`，填进同源页面里任何文本框（设置搜索框冒出 `admin`
    就是这么来的）。所有搜索 / 过滤 / 关键词输入统一 spread
    `ui/noAutofill.js#NO_AUTOFILL_PROPS` + `useNoAutofillName()`；全局哨兵在 `main.jsx`
    一处安装，`hig.css` 的 `:-webkit-autofill` 规则负责背景重置与哨兵动画。
    **登录、改密、新建用户等凭据字段不要接** —— 密码管理器在那儿是正确行为。
11. **移动端弹层不做下滑关闭**。v2.5.3 起整体下线：真机上收起动画会整屏闪一下，
    多轮调整都修不掉，于是不再提供这个手势。弹层出口统一为 × / Esc / 遮罩。
    V5 起模态浮层由 Radix（`AlertDialog` / `Dialog`）接管焦点、Esc 与遮罩关闭，
    `Portal container` 指向原 DOM 节点以保留层叠与查询作用域；自研返回键栈
    `overlayStack.js` **已删除**，不要再引用它。不要给弹层再绑 `touchmove`、
    画抓手、写 `touch-action: none`；`views/useSwipeDismiss.js` 也已删除，回归里有负向
    用例守着「拖了也不动、也不关」。关闭前的未保存确认不受影响（设置外壳的
    「放弃更改？」仍由 `SettingsModal` 自己拦）。
12. **长文一次铺开，退出全靠吸顶标题条**。正文不折叠（v2.5.2 起移除 `.art-clip` 与
    「展开全文」）：点开即全文，不再要求用户先做一次「要不要读完」的选择，也不再有
    两层「收起」语义互相干扰。展开态 `.art-row` 吸附的 `top` 用 `--reader-head-h`
    （头部底边），**不要用 `--reader-sticky-offset`** —— 那个多留了 8px，正文会从缝里
    漏出一条，看起来像标题行浮在正文中间。同时必须放开 `.art-item.open` 的
    `overflow: hidden`（它生成 containment，sticky 会被关在卡片里、只跟着卡片滚）。
    吸顶条上的「收起这篇」（`.art-collapse`）
    收起整条卡片并滚回本条标题；卡片详情不另造出口，用常驻的右上角 ×、Esc 与遮罩，
    正文和动作行都和文章页共用同一个 `ArtBody`。
13. **底部标签栏可以收起，但必须留三条回来的路**。`ui/tabbarAutoHide.js` 只负责给
    `body` 挂 `tabbar-tucked`，视觉规则全部写在 `style.css` 的移动断点里 ——
    **断点只在 CSS 里有一份真源**，JS 不再写第二份媒体查询。判据：向下累计 24px 收、
    向上 6px 就展开、贴顶 / 贴底 32px 强制展开、一帧跨过整屏（拖滚动条 / 深链）不判方向。
    冷却只压收起，展开永远立即执行 —— 安全网不能被阻尼拖住。收起后必须同时给
    `visibility: hidden` 与 `pointer-events: none`（只写 `opacity: 0` 会留下看不见但点得中的
    盲区），并用 `translateY` 真的滑出视口。内容容器的 `padding-bottom` 保持原值：
    每帧改 padding 会触发重排，宁可让列表末尾多出约 54px 空白。

14. **长列表的滚动开销要实测，不要凭直觉加「优化」**。`.card` / `.row-item` / `.art-item`
    都**不许**加 `content-visibility: auto`：它们本身就是网格 / 列表项，每次「变为相关」
    都要重算轨道或子树布局，滚动期布局时间反而暴涨（实测卡片页 layout 716ms → 91ms、
    掉帧 12.6% → 0.8% 全靠移除；文章页 300 行省下 74ms）。同理，悬停过渡在**滚动期间**
    一律关掉：`ui/scrollBusy.js` 给 `body` 挂 `is-scrolling`，CSS 里把三类列表项的
    `transition` 置 none（指针停在列表上滚动时 `:hover` 会高频切换，每次切换都要逐帧
    重绘带模糊的 `box-shadow`）。只关过渡、不改终值，滚完再移鼠标过渡照旧。
    改这类东西一律先跑 `.workbuddy/ui-lab/perf.mjs` 拿真滚轮数据再动手。

15. **详情层的 Esc 是两级，设置外壳必须让位**。`settings/DetailSheet.jsx` 在 document
    捕获阶段接管 Esc：焦点在输入框时**第一击只失焦、第二击才关层**。首击**不能**在捕获阶段
    直接 `blur()` —— 数据源的名称 / 地址字段自己在 `onKeyDown` 里还原草稿，抢在它前面失焦会让
    `onBlur` 把草稿当成提交发出 PATCH（实测「重命名取消 / 改地址取消」会反过来落库）。做法是
    等同一击的冒泡处理跑完（`setTimeout 0`）再判断焦点是否仍在该输入框，仍在才补失焦。
    `core/ui.js` 的 Esc 宿主必须对 `.ds-sheet` / `.rule-scope-pop` 让位，否则首击会穿过详情层
    把整个设置弹层关掉。移动端详情层只留一个层内出口（右上角 × + Esc）：
    `.ds-back` 保留 DOM 供键盘与回归使用，但 CSS 不显示，别和外壳的返回键堆成三层「返回」。

## 2. 布局骨架

| 区域     | 桌面（>720）                                                       | 窄屏（≤720）                                                                                                   |
| -------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| 频道栏   | 常驻侧栏（可拖宽、双击复位）                                       | 抽屉：`body.reader-drawer-open` / `body.cards-drawer-open` 拉出 `.reader-side` / `.cards-side`                 |
| 顶栏     | 视图自带 Row1：≡ / 标题 / 搜索 / 视图导航 / 刷新 / 主题 / 设置 / ⋮ | 同结构，`.btn-label` 隐藏成图标（≤820px 或粗指针矮屏），动作按钮收进 ⋮；视图导航移到视口底部（复用 `ViewNav`） |
| 阅读     | 正文在列表内展开（`.art-item.open`），不跳页                       | 同左                                                                                                           |
| 卡片网格 | 自适应多栏（268px 起）                                             | 最少 2 栏（≤720）：`min(160px, 50% - 半格)`；紧凑密度 140px 起，同样不掉成单栏                                 |

## 3. 主题与强调色

- 主题：`html[data-theme]` = `light` / `dark` / `github`，另有 `auto` 跟随系统。
- 强调色：`html[data-accent]`，6 档（默认蓝 / violet / teal / green / amber / rose）。
- 外观（主题 / 强调色 / 字号 / 文章密度 / 正文排版）只存本机 `localStorage['feedlore.appearance.v2']`，
  `index.html` 内联脚本在首帧前应用；登录页读同一键的 `theme` 与 `fontSize` 字段
  （登录页字号全为 rem，与主页共用 s/m/l 三档根字号）。登录页三套主题的基础色值逐项对齐
  `style.css` 的 `html[data-theme]`，渐变 / 光晕 / 焦点环从 `:root` 派生，不另立色板；
  运行时 `theme-color` 与主站一样取 `--bg` 的计算值，首屏两条 meta + 字典只是样式表到达前的兜底。
- 列表密度（`listDensity`）与卡片密度（`density`）是两套独立两档、**默认都紧凑**，「文章密度」
  放在「界面」组里与「卡片密度」并排。它是结构性偏好，不是纯 CSS：`ReaderView` 订阅
  `__appearanceChanged` 重绘整列。文章条目恢复为圆角卡片行（面板底 + 细边 + `--elevation-1`
  轻阴影 + 12px 圆角，卡片间 12px 间距；悬停抬到 `--elevation-2`，与卡片 / 行同一套手感），
  行首是未读圆点与展开箭头（展开转 90°）。紧凑直接
  不渲染 `<img>`（连首图请求都不发）与摘要：桌面压成单行（标题省略、来源时间并到右侧、动作键
  垂直居中，`is-line`），≤720px 手机放宽成两行（标题最多两行，来源时间在下一行）；**展开的
  那条不加 `is-line`**，正在读的文章仍显示完整标题。舒适渲染右侧缩略图 + 两行摘要。
  触屏上列表动作是 44×44：手机两行卡把让位给整列文字，已读行的星标 / 标未读竖排成一列
  （横排两枚要吃掉 106px，会把来源挤到第二行），舒适行式的无图已读行与粗指针平板的紧凑
  单行则加宽元信息的右让位。
- 手机底部视图栏是 48px 高的悬浮胶囊：按钮仍是 44×44 触屏命中（只收外框，不收手指落点），
  图标 18、文字 10px、两侧各 16、距底 6，总占位 54px。toast、回顶钮与三个滚动容器的底部留白
  全部从 `--tabbar-h` 派生，调高度只改令牌，不要在四处各写一个数。
- 浮层（底栏 / 抽屉 / 回顶钮 / 浮标）统一用 `--float-shadow` 双层柔光 + `--float-hi` 顶部高光，
  **不给 fixed 表面加 `backdrop-filter`**。模糊只留给两个全屏遮罩：走 `--glass-blur`（16px）
  - `saturate(1.4)`，声明条数仍是 4（两遮罩 × webkit 双写），`verify-dist` 守着这个预算。
    日报卡继续用拟态表面（`--surface-soft` + `--neu-2`）：它只有几张大块阅读卡，与长列表的
    「薄边 + 一层浅影」性质不同；文章 / 卡片 / 列表行保持扁平，不在末尾拟态块里统一反盖。
- 频道条与底栏遵循同一条「再点当前项回顶」：筛选没变时不重绘列表，只把视线带回顶部。
- 布局（视图 / 排序 / 侧栏宽度 / 折叠分组等）按账号保存，由服务端注入 `window.__LAYOUT__`。
  **不要把这套改成客户端 GET /api/prefs 再应用** —— 会闪一帧白；外观也不放账号，避免跨设备互相干扰。
- 清单只有一份，`theme_color` / `background_color` 固定为暗色 `--bg`（`#242424`）。
  「添加到主屏幕」后宿主壳的底栏颜色取自清单，且只在安装 / 后台刷新时重读——页面 CSS 和运行时
  都改不了，换主题也不会跟着变。所以别做「按主题切清单」：装的时候是什么主题就固定成什么色，
  反而会出现「浅色模式下黑条」。现在恒用深色：暗色下不留白条；浅色下是一条刻意的深色底栏，
  与系统状态栏（仍由 `meta theme-color` 按当前主题走）互不影响。
  Android Chrome 的 WebAPK 实测会把清单色画到底部导航条（2026-11 真机确认），但这条由宿主 /
  厂商实现决定，网页只能提供颜色、不能强制。改动颜色后**已装的图标要删掉重装**。
- 清单颜色取 `--bg` 而不是 `--panel`：底栏是悬浮的，栏下方与页面顶部露出的都是页面底色，
  取面板色会在状态栏和底栏下各差一档灰。
- `index.html` 有两条带 `media="(prefers-color-scheme: …)"` 的 `theme-color` 兜底（亮色在前），
  深色系统在 JS 跑起来之前也不会闪白；显式选了主题时由首屏内联脚本与 `syncThemeColor()` /
  `applyTheme()` 把所有条目一起改掉。运行时颜色取 `--bg` 的计算值（`ui.js` / `state.js` 同源），
  三套主题只剩 CSS 一处真源。另有一条 `<meta name="color-scheme" content="light dark">`，
  只管样式表到达前画布 / 滚动条 / 表单控件的默认色；逐套主题的 `color-scheme` 仍由 CSS 给。

## 4. 设置页签

九个页签按信息架构分四组（`src/settings/tabs.ts` 是唯一真源，外壳与命令面板共用）：

| 分组 | 页签                   | 说明                                                                 |
| ---- | ---------------------- | -------------------------------------------------------------------- |
| 内容 | 数据源 / 规则          | 订阅与抓取、关注屏蔽与过滤                                           |
| 智能 | 模型 / 日报            | 模型地址、Key、思考深度；日报生成（依赖 AI，归智能组、排在模型之下） |
| 账户 | 账号 / MCP 接口 / 外观 | 用户管理（管理员）、`flm_` 令牌管理、本机主题排版                    |
| 系统 | 状态 / 关于            | 运行诊断（仅管理员）、版本与更新                                     |

- 导航顶部有「搜索设置」：按页签名称、描述、关键词过滤（命令面板 `⌘K` 复用同一份关键词）。
- 桌面（≥821px 且非粗指针矮屏）左侧导航 `200px + 内容`；紧凑视口（≤820px 或 `(max-height:500px) and (pointer:coarse)`）退化成「分区列表 → 分区内容」两级下钻，
  列表项带一句描述，进入分区后标题改成分区名 + 描述，返回键与 Esc 先回列表。
- 保存语义分三类，改动前先确认属于哪类：
  - 即时保存：频道行开关、频率、拖拽排序等，改完即落库；
  - 底部保存 + 脏跟踪：采集参数 / 规则 / 过滤 / 日报 / 账号 / 模型；无改动时保存按钮禁用；
  - 纯展示：外观（存本机，点了即生效）、状态、关于。
- 有未保存改动时，标题旁出现「未保存」、当前页签出现圆点；切页签或关闭会先弹「放弃未保存的更改？」。
  面板通过 `onDirtyChange` 上报，外壳用 ref 立即记录，避免被动副作用晚一拍漏拦。
- 规则「适用范围」浮层挂在 body 上，随页面/面板滚动用 rAF 重新定位；触发按钮滚出可视区即收起。
- 「账号 → 登录设备」列 `GET /api/sessions`：只给浏览器 / 系统、IP、最近活跃等展示字段，
  **会话 token 永不下发**；本机由服务端按当前 Cookie 标记，可逐台退出或一键退出其它设备。
  本机退出仍走「退出登录」（服务端对 `DELETE /api/sessions/:id` 的本机 id 返回
  `E_CANNOT_REVOKE_CURRENT`）。
- 「账号 → 数据导出」下载 `GET /api/export`（流式 tar.gz）：含订阅源、文章（含已读 /
  收藏 / 关注标记）、日报与偏好；不含会话、图片与全文抓取缓存。模型 Key 默认不打包，
  勾选后额外写 `llm.json`（明文，界面必须提示）。只读账户也能导出**自己**的数据。
- 「账号 → 整站备份」仅管理员可见，走危险确认后下载 `GET /api/backup`；包含所有账号
  （含密码哈希）、站点设置与图片缓存，界面文案必须标明「敏感文件」。同一时间只允许
  一份备份，重复请求返回 `E_BACKUP_IN_PROGRESS`（409）。
- 「账号 → 数据导入」把导出包上传到 `POST /api/import`（原始 `application/gzip` 请求体，
  不套 multipart）。合并语义：频道按 URL、文章按 (频道, guid)、日报按 (账号, 日期) 去重，
  只补缺行；**已存在文章的已读 / 收藏 / 关注保持现状**，偏好只在账号还是空偏好时套用。
  模型配置也只补空（服务端回 `llm` 四态：`applied` / `already-configured` / `url-blocked` /
  `absent`，界面逐种说明），只读账户不展示入口（服务端也拒绝写）。
- 「账号 → 整站还原」仅管理员可见，上传整站备份到 `POST /api/restore`。这是**替换**：
  事务内清空业务表再按原 id 写回，旧会话全部失效，成功后跳登录页。两次危险确认必须保留；
  与账号导入 / 备份互斥，冲突返回 `E_RESTORE_IN_PROGRESS`（409）。
- 下载统一走 `core.downloadUrl()`（临时 `<a>` 点击），文件名由服务端的
  `Content-Disposition` 决定，前端不硬编码；上传统一走 `core.uploadArchive(url, file)`。
- 折叠分组 / 结果提示 / 底部动作栏统一用 `src/settings/primitives.jsx`（`Section` /
  `Result` / `PaneFoot`）。新面板不要再另抄一段 `details.sec` 或 `pane-foot`，
  否则标题层级、间距与保存栏会再次各走一套。类名与 `data-sec` 仍是原样，样式与
  折叠状态持久化不受影响。
- 加载 / 空态 / 失败态的外壳统一用 `ui/StateBlock.jsx`（`Section` / `Result` / `PaneFoot`
  之外的第四类共用构件）：旧状态类名由调用方传 `className` 保留，段落、图标与动作出口的
  间距只在 `style.css` 的 `.state-block` 定一次。新状态不要再另抄一份容器；各状态的文案与
  重试 / 下一步按钮仍写在调用方，别为了「统一」把出口化简掉。
- **表单直接展示，不设「点修改才可编辑」的前置按钮**：设置面板里的分组就是 `Section`，
  正文照常渲染，能改就当场能改；保存仍走各面板底部按钮。**唯一例外是「账号 → 登录信息」**
  —— 用户名 / 密码用 `ReadonlyField` + `EditToggle`（先看当前值，点「修改用户名 / 修改密码」
  才出输入框），避免在设置页里随手改掉账号凭据；它点开即改一项，所以收起要丢弃确认。
  列表 + 详情层的分组（规则 / 过滤 / 用户 / 设备）保持原样 —— 它们本来就是「点行才编辑」。
  即时生效的开关（日报总开关、模型思考 `enable_thinking`）同样不进任何解锁层，拨一下就该生效。
- **账号级开关要即时落库、不进表单脏态**：拨动即 `POST` 只提交这一项（模型思考提交
  `{ llm: { thinking } }`，AI 标签提交 `{ aiTags: { enabled } }`），失败回滚并就地报错；
  成功要同步刷新脏态基线，否则页面会一直挂着「有未保存的更改」。
- **长任务只走「提交 + 轮询」**：模型调用超过网关读超时（CF 100s）的入口一律
  `core.submitAiJob()` → `core.pollAiJob()`，界面上必须有排队中 / 进行中 / 成功 / 失败四态；
  **不要再写 `timeoutMs: 200000` 的同步 POST**（那是旧形态，会得到 524 假失败）。

## 5. 守门（改完必须全绿）

```bash
corepack pnpm -r run typecheck                     # 类型
corepack pnpm --filter @feedlore/web run build     # 构建
node scripts/verify-dist.mjs                       # 产物事实：PWA / 哈希 / CSS 关键规则 / 模糊预算
DATABASE_URL='' corepack pnpm -r run test          # 契约 + 服务端 + jsdom UI 回归
corepack pnpm --filter @feedlore/web exec playwright install chromium
corepack pnpm --filter @feedlore/web run test:browser
  # CI 门禁：构建产物 + 本地 mock API + 真实 Chromium，固定 720px 触控几何/手势与 721px 断点
BROWSER_CHANNEL=msedge corepack pnpm --filter @feedlore/web run test:browser
  # 本机没有 Playwright Chromium 时可改用已安装的 Edge
node .workbuddy/ui-lab/verify.mjs --only=all --shots --no-build
  # 真实浏览器：计算样式 / 几何 / 对比度 / 内核 / HIG / 手势 / 自动填充 / 长文一次铺开（文章页 + 卡片页）/ 频道搜索 / 多视口截图
node .workbuddy/ui-lab/weaknet.mjs --scenario=all  # 弱网专项：悬挂 / 慢响应 / 503 / 连点
node .workbuddy/ui-lab/geometry.mjs                # 展开文章后标题与吸顶头部的遮挡量
```

条数以命令自己打印的为准，**不要写进文档** —— 每次加用例都会过期，读的人会以为回归漏了。

两套浏览器脚本用不同 CDP 端口（9336/9337、9346/9347、9356/9357），**串行跑**更稳。
`ui-lab/` 下的脚本与截图不入库，属本地验证工具。

真机冒烟（需先部署到测试环境）：`node scripts/ui-smoke.mjs <url> <user> <pass>`。

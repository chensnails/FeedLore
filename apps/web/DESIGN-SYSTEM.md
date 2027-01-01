# 笺川 FeedLore · 设计规范系统（Design System）

> 适用范围：`apps/web`（含主站、登录页、改密页）与 Android WebView 套壳的页面侧样式。
> 状态：**权威规范真源**。本文把散落在 CSS 注释、`DESIGN.md` 硬规矩与历史决策中的视觉约定收敛为一份可复用、可落地的人类可读规范。
>
> **本文与 `DESIGN.md` 的分工**
> - `DESIGN.md` = 界面约定与"改界面时先确认的硬规矩"（15 条，偏流程与防回归）。
> - `DESIGN-SYSTEM.md`（本文）= 设计语言本身（原则 / 色彩 / 排版 / 间距 / 组件 / 交互 / 改造蓝图），偏"是什么"与"怎么用"。
> - 两者冲突时：**令牌与数值以 `src/styles/style/01-shell-theme.css` 与 `src/styles/hig/01-tokens.css` 为准；交互红线以 `DESIGN.md` 为准。**

---

## 0. 真源地图（改任何视觉前先读）

| 层       | 位置                                                    | 职责                                       | 是否手改              |
| -------- | ------------------------------------------------------- | ------------------------------------------ | --------------------- |
| 布局层   | `src/styles/style/*`（10 片）                           | 骨架、断点、几何、状态类名、栅格           | ✅ 改样式改这里       |
| 视觉层   | `src/styles/hig/*`（9 片）                              | 设计令牌、材质、圆角、字阶、反馈、控件形态 | ✅ 视觉调整改这里     |
| 聚合产物 | `src/style.css` / `src/hig.css`                         | 由 `node scripts/build-css.mjs` 生成       | ❌ 绝不手改           |
| 首屏骨架 | `01-shell-theme.css` 内 `CRITICAL_SHELL` 标记段         | 构建时内联进 `index.html`，首帧不闪主题    | ✅ 同源，改这里即同步 |
| 登录页   | `src/login.css`                                         | 独立入口，自带同源简化视觉层               | ✅ 独立改             |
| 组件装配 | `src/kernel/`、`src/views/`、`src/ui/`、`src/settings/` | DOM 与交互                                 | ✅ 结构与状态改这里   |

**四条不可破的架构铁律**

1. **响应式规则按功能就近放置**，同一断点分多段；收成一段会改变层叠结果（实测 181 处偏差）。
2. **样式两层各管一件事**：布局层不管颜色，视觉层不改 grid 列数 / `--hit-min` / 字号下限 / 断点数值。
3. **颜色一律从现有主题变量派生**（`color-mix()`），三主题 × 六主色自动适配，绝不复制第二套色板。
4. **视觉层不新增 `backdrop-filter`**：模糊预算 ≤4 条活跃声明，只给 `.modal-mask` / `.cmdk-mask` 两个静止遮罩，由 `verify-dist` 守门。

---

## 1. 设计原则

从现有体系提炼的 7 条原则，按优先级排序。所有组件与交互决策都可由这些原则推导。

| #   | 原则                         | 含义                                                                            | 在规范中的体现                                                                                          |
| --- | ---------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| P1  | **内容优先，界面退隐**       | RSS 阅读器里正文是主角，chrome（工具栏、边框、阴影）服务于阅读而非抢戏          | 正文色 `--text-read` 独立调校；卡片扁平、阴影克制；展开态标题恢复主色 + 600 字重                        |
| P2  | **一致性优于个性**           | 同一语义只用一套令牌、一个组件实现                                              | 圆角/焦点/字阶各一份真源；视图切换只有 `.viewnav` + `ViewNav`；复用 `primitives.jsx` / `StateBlock.jsx` |
| P3  | **主题等价**                 | light / dark / github 三主题 + 六主色，任何界面在三套下都可读、可辨、对比度达标 | 颜色全部派生；暗色有专门阴影；次要文字禁 opacity（用实色语义令牌）                                      |
| P4  | **触屏与桌面同权**           | 触屏没有 hover；能力查询而非宽度猜设备                                          | `@media (hover:none)` / `(pointer:coarse)`；44px 最小命中区；hover 控件必须补常显规则                   |
| P5  | **可访问性内建**             | WCAG AA 起步（正文 ≥4.5:1，大字 ≥3:1），键盘可达，焦点清晰                      | 焦点环 2px 实色 `--focus-ring`；`prefers-reduced-motion` 降级；skip-link；Radix 管焦点陷阱              |
| P6  | **性能克制**                 | 长列表的滚动开销要实测，不凭直觉加"优化"                                        | 列表项禁 `content-visibility:auto`；滚动期关 hover 过渡；fixed 表面禁模糊                               |
| P7  | **渐进演进，尊重已确立决定** | 新增不改旧 DOM/class；已回退项不重做                                            | 见第 7 章"红线清单"                                                                                     |

---

## 2. 色彩系统

### 2.1 主题矩阵

`html[data-theme]` = `light`（默认） / `dark` / `github`，另有 `auto` 跟随系统。
`html[data-accent]` = `blue`（默认） / `violet` / `teal` / `green` / `amber` / `rose`。
组合：3 主题 × 6 主色 = 18 套，全部由令牌派生，**不需要也不允许**为某套单独写视觉规则。

### 2.2 基础色板（三主题）

真源：`style/01-shell-theme.css`。下表为设计决策值，实现以文件为准。

| 语义令牌          | light     | dark      | github    | 用途                 |
| ----------------- | --------- | --------- | --------- | -------------------- |
| `--bg`            | `#f4f5f7` | `#242424` | `#0d1117` | 页面底色             |
| `--panel`         | `#ffffff` | `#2e2e2e` | `#151b23` | 卡片 / 面板表面      |
| `--panel-2`       | `#fbfcfd` | `#292929` | `#010409` | 次级表面             |
| `--hover`         | `#f5f7fa` | `#3b3b3b` | `#1c242e` | 悬停填充             |
| `--border`        | `#e5e7ec` | `#424242` | `#3d444d` | 常规描边             |
| `--border-strong` | `#d5d9e0` | `#575757` | `#656c76` | 强调描边             |
| `--text`          | `#1b1f26` | `#c9c9c9` | `#f0f6fc` | 主文字               |
| `--text-2`        | `#333c4a` | `#b8b8b8` | `#c9d1d9` | 次级文字             |
| `--text-read`     | `#252b36` | `#d3dae3` | `#d3dae3` | 长文正文（独立调校） |
| `--text-muted`    | `#57616f` | `#b0b0b0` | `#9198a1` | 辅助文字（≥4.5:1）   |
| `--text-faint`    | `#66717f` | `#999999` | `#8b949e` | 最弱文字             |

> **对比度承诺**：`--text-muted` 在 dark 由 `#a6a6a6` 提亮到 `#b0b0b0`（原值在 `--accent-soft` 上仅 4.39:1）；`--star` 在 light 由 `#a8710a` 调到 `#9a6608`（原值仅 3.83:1）。任何弱化文字的改动必须实测对比度。

### 2.3 强调色（6 档）

`--accent` / `--accent-strong` / `--accent-text` / `--accent-soft` / `--accent-soft-2` / `--accent-glow` 一组五件套，随主题自动切换明度；`--on-accent` 保证按钮上的文字对比度。

| 主色   | light `--accent` | dark `--accent` | github `--accent`  |
| ------ | ---------------- | --------------- | ------------------ |
| blue   | `#1f5ce8`        | `#7aa2ff`       | `#1f6feb`          |
| violet | `#6a3fe0`        | `#a68bff`       | —（github 固定蓝） |
| teal   | `#0b6f74`        | `#4fd1c5`       | —                  |
| green  | `#0e7440`        | `#5ed68f`       | —                  |
| amber  | `#9a4a06`        | `#f0b45f`       | —                  |
| rose   | `#c0255c`        | `#ff8fb1`       | —                  |

### 2.4 语义色

三主题各一组三件套（`*-bg` / `*-border` / `*-text`）：成功 `--ok-*`（别名 `--green`）、错误 `--err-*`（`--danger`）、警告 `--warn-*`。收藏星标 `--star` / `--star-soft`；Toast 反相 `--toast-*`；灯箱恒暗 `--lightbox-bg` / `--lightbox-text`。

### 2.5 派生材质（视觉层唯一着色方式）

真源：`hig/01-tokens.css`。**所有视觉层颜色从主题变量派生，不写死色值。**

| 令牌                                                      | 派生规则                                              | 用途       |
| --------------------------------------------------------- | ----------------------------------------------------- | ---------- |
| `--hig-label`                                             | `var(--text)`                                         | 主标签     |
| `--hig-secondary` / `--hig-tertiary` / `--hig-quaternary` | `--text-2` / `--text-muted` / `--text-faint`          | 四级文字   |
| `--hig-separator`                                         | `color-mix(text 11%, transparent)`                    | 分隔线     |
| `--hig-separator-strong`                                  | `color-mix(text 19%, transparent)`                    | 强分隔线   |
| `--hig-fill` / `--hig-fill-2`                             | `color-mix(text 5%/9%, panel)`                        | 填充控件底 |
| `--hig-tint` 系列                                         | `--accent` 系列                                       | 主色强调   |
| `--state-hover/focus/press/drag`                          | `color-mix(--on-surface 8%/10%/12%/16%, transparent)` | MD3 状态层 |

> WebView 降级：`@supports not (color-mix(...))` 分支用主题已有静态 rgba 兜底，不新建色板。

### 2.6 色彩使用禁区

- ❌ 次要文字用 `opacity` 弱化（会跌破 4.5:1）→ 用 `--text-muted` / `--text-faint` 实色。
- ❌ 正文文字用 `color-mix()` → `color-mix` 只用于填充 / 分隔线 / 阴影。
- ❌ 搜索命中写死黄底 → 用 `mark.hl { background: var(--hig-tint-soft); color: inherit }`，暗色不刺眼。
- ❌ 阴影写死 `rgba()` → 用 `--elevation-*` / `--neu-*`，暗色有专门深阴影。
- ❌ 在视觉层复制一套色板 → 三主题六主色会失配。

---

## 3. 字体排版

### 3.1 字体族

- `--font-ui`：界面字体。system-ui 栈，中文优先 PingFang SC / Microsoft YaHei。
- `--font-read`：阅读正文。默认无衬线；外观页可切 `data-reader-font="serif"`（Georgia / Songti SC / Noto Serif SC）。
- 全站 `font-size` 用 `rem`，改 `html` 根字号即可整体缩放（三档 15 / 16 / 17.5px）。

### 3.2 字阶（真源 `01-shell-theme.css`）

| 令牌        | 值                 | 典型用途         |
| ----------- | ------------------ | ---------------- |
| `--fs-2xs`  | 0.6875rem / 11px   | 角标、元信息     |
| `--fs-xs`   | 0.7188rem / 11.5px | 次要说明         |
| `--fs-sm`   | 0.75rem / 12px     | 提示、小标签     |
| `--fs-md`   | 0.8125rem / 13px   | 控件正文（默认） |
| `--fs-base` | 0.875rem / 14px    | 强调文本、Toast  |
| `--fs-lg`   | 0.9375rem / 15px   | 小标题、卡片标题 |
| `--fs-xl`   | 1.0625rem / 17px   | 弹层标题         |
| `--fs-2xl`  | 1.3125rem / 21px   | 页面主标题       |

> 阶梯外取值一律并入相邻档，不新增档位。

### 3.3 阅读排版档位

| 令牌              | 默认      | 档位                                    | 说明                                     |
| ----------------- | --------- | --------------------------------------- | ---------------------------------------- |
| `--reader-fs`     | `1rem`    | xs 14 / s 15 / m 16 / l 18 / xl 20px    | 正文字号（五档）                         |
| `--reader-lh`     | `1.8`     | s 1.65 / m 1.8 / l 2.1                  | 行高                                     |
| `--reader-width`  | `47.5rem` | s 42.5 / m 47.5 / l 62.5rem / full 100% | 正文栏宽（约 47 字/行）                  |
| `--reader-gap`    | `1.15em`  | s 0.7 / m 1.15 / l 1.8em                | 段距（结构化正文按 `--reader-gap-rich`） |
| `--reader-indent` | `2em`     | s 0 / m 2 / l 3em                       | 散文段首行缩进（仅 `.is-prose`）         |

### 3.4 排版细节

- 标题字距收紧 `.011em`（`.art-title` / `.card-title` / `.row-title` / 弹层标题等）；阅读列表 `.art-title` 反向用 `.01em`。
- 时间 / 计数 / 未读数用 `font-variant-numeric: tabular-nums`（`.art-date` / `.meta-date` / `.list-count` 等），滚动时列不抖动。
- 正文按钮字重 500，负字距 `.01em`；元信息胶囊字重 500（600 在小字上偏重）。

---

## 4. 间距与布局

### 4.1 间距刻度（4px 栅格）

`--sp-0: 2px`（半格，紧凑列表项间）· `--sp-1: 4px` · `--sp-2: 8px` · `--sp-3: 12px` · `--sp-4: 16px` · `--sp-5: 20px` · `--sp-6: 24px` · `--sp-7: 32px` · `--sp-8: 40px`。
组件 padding / margin / gap 一律取刻度，不写魔数。

### 4.2 圆角刻度（连续，随容器层级递增）

| 令牌            | 值    | 对象                                  |
| --------------- | ----- | ------------------------------------- |
| `--radius-xs`   | 8px   | 行内编辑框、代码块                    |
| `--radius-sm`   | 10px  | 图标按钮、小标签、缩略图              |
| `--radius-md`   | 12px  | 按钮、输入框、下拉、Toast（默认控件） |
| `--radius-lg`   | 18px  | 卡片、内容块、列表行                  |
| `--radius-xl`   | 24px  | 模态窗、移动底栏                      |
| `--radius-pill` | 999px | 胶囊、徽标、segmented control         |

> 圆角刻度只在 `style.css :root` 定义一份，视觉层只引用不重定义（后写者胜会变死规则）。

### 4.3 阴影与层级

- **静态容器**：`--elevation-1..4`（`--shadow-sm` / `--shadow` / `--shadow-hover` / `--shadow-lg`）+ `--elevation-toast`。
- **拟态表面**（仅日报卡）：`--neu-1..3` + `--neu-inset`，双向柔光阴影，不依赖模糊。
- **浮层**（底栏 / 抽屉 / 回顶钮）：`--float-shadow` 双层柔光 + `--float-hi` 顶部高光，禁 `backdrop-filter`。
- **玻璃**（仅两个静止遮罩）：`--glass-blur: 16px` + `saturate(1.4)`。
- **登录页流光玻璃**（独立入口，不占主站模糊预算）：`src/login.css` 的静止玻璃卡用
  `--glass-blur: 26px` + `saturate(1.45)`、`--login-radius: 28px` 大圆角、`--glass-*`
  （由 `--panel` / `--text` 派生的底色 / 描边 / 高光 / 阴影），背景为低饱和渐变 + 两团
  `body::before/::after` 慢速漂移光晕（`auraDriftA/B`，30s/36s），卡片长周期掠过高光
  （`cardSheen`，10s）；无 `color-mix` / `backdrop-filter` 的旧 WebView 走文末静态回退，
  `prefers-reduced-motion` 下全部停光晕与流光。

### 4.4 z-index 层级（逐级递增，禁止魔数）

`--z-drawer-mask 55` → `--z-drawer 60` → `--z-panel 90` → `--z-float 95` → `--z-modal 200` → `--z-sheet 220` → `--z-menu 300` → `--z-toast 400` → `--z-cmdk 500`。
toast 必须高于所有弹层；命令面板最高。

### 4.5 触屏热区与动效刻度

- `--hit-min: 44px`：视觉尺寸可小，落点不能小（次级按钮如删除 chip 可 26px，不占主操作预算）。
- `--tabbar-h: 48px`：移动底栏高（44×44 命中，图标 18 / 文字 10px，两侧 16，距底 6，总占位 54px）。toast / 回顶钮 / 滚动留白全部从它派生。
- 动效：`--dur-fast .12s` / `--dur-base .15s` / `--dur-med .18s` / `--dur-slow .22s`；`--ease: cubic-bezier(.32,.72,0,1)`（快出慢收）；按压 `--hig-press-scale .965` / `--hig-press-dur .12s`。
- 令牌禁止自引用 `var(--dur-xxx)`（会循环依赖解析为无效值，全站动画回落 0s 硬切）。

### 4.6 布局骨架与断点

| 区域     | 桌面（>720）                                              | 窄屏（≤720）                                                        |
| -------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| 频道栏   | 常驻侧栏（可拖宽、双击复位，`--reader-side-w` 232px）     | 抽屉（`.reader-drawer-open` / `.cards-drawer-open`）                |
| 顶栏     | Row1：≡ / 标题 / 搜索 / 视图导航 / 刷新 / 主题 / 设置 / ⋮ | 同结构，`.btn-label` 收成图标，动作进 ⋮；视图导航移到底部 `ViewNav` |
| 阅读     | 正文在列表内展开（`.art-item.open`），不跳页              | 同左                                                                |
| 卡片网格 | 自适应多栏（268px 起）                                    | 最少 2 栏（≤720：min(160px, 50% − 半格)），不掉单栏                 |

断点：720（导航降级）· 820（文字收图标）· 640 / 560 / 480（排版微调）。移动端覆盖规则统一写进 `@media (max-width:720px), (max-height:500px) and (pointer:coarse)`。

---

## 5. 组件样式

所有组件遵守"结构类名不动，视觉走令牌"的原则。下表给出关键规格，完整声明见对应分片。

### 5.1 按钮族（`hig/03-controls.css`）

| 组件     | 类名                                     | 圆角          | 材质 / 状态                                        |
| -------- | ---------------------------------------- | ------------- | -------------------------------------------------- |
| 主按钮   | `.btn-primary`                           | `--radius-md` | 主色填色 + 双层光晕阴影；active `scale(.965)`      |
| 幽灵按钮 | `.btn-ghost`                             | `--radius-md` | `--hig-fill` 底 + 细边；hover 转 `--hig-tint-soft` |
| 危险实心 | `.btn-danger-solid`                      | —             | active `scale(.965)`                               |
| 小按钮   | `.btn-sm`                                | `--radius-sm` | —                                                  |
| 图标按钮 | `.icon-btn`                              | `--radius-md` | 表面底 + 细边；press 缩放                          |
| 卡片动作 | `.btn-copy/.btn-open/.btn-fav/.btn-jump` | `--radius-sm` | 同一按压手势                                       |

**统一按压规则**：非禁用态 `:active` 一律 `transform: scale(var(--hig-press-scale))`，**不用 opacity / translateY**（文字压淡会跌破 4.5:1，旧拟物位移已废弃）。禁用态判定含 `:disabled` / `[disabled]` / `[aria-disabled="true"]` / `[aria-busy="true"]`。

### 5.2 输入与控件（`hig/03-controls.css`）

- 输入框 / 文本域 / 下拉 / 确认框：填充式（`--hig-fill` 底 + `--hig-separator` 边 + `--radius-md`）；focus 时实色主色描边 + `3px --hig-tint-halo` 柔光。
- 开关 `.switch-slider`：轨道 `inset 0 0 0 1px --hig-separator`；focus-visible 用 `2px` 实色主色环（评审硬规矩）。
- 自绘下拉触发器 `.dd-trigger.select`：清掉内嵌箭头，箭头由 `.dd-caret` 画（避免双箭头）。
- 保存搜索 chip：pill 胶囊，26px 删除命中区，词限宽 160px 省略。

### 5.3 内容卡片（`hig/04-content.css`）

- 文章行 / 卡片 / 列表行 / 骨架：统一 `--hig-separator` 细边 + `--radius-lg`；hover 边转 `--hig-separator-strong`。
- 当前阅读项 `.art-item.open`：`color-mix(accent 34%, separator)` 细环 + `1px --hig-tint-soft`，标题恢复主色 + 600；读者列表内展开态去外框（吸顶标题圆角无法跟随）。
- 未读点：7px + `3px --hig-tint-soft` 光晕；缩略图圆角跟容器 `--radius-sm`。
- 元信息胶囊（`.src-pill` / `.meta-size` / `.mini-tag` / `.badge-size` / `.count-chip`）：pill + 500 字重。
- 阅读列表未读行：`color-mix(panel 96%, accent)` 极淡主色底，扫列表时能捕捉但仍以标题为焦点。

### 5.4 导航（`hig/05-nav.css`）

- 视图切换 `.viewnav`：pill 容器 + pill 选中项（iOS segmented control 观感），选中底 `--accent-soft` + 主色文字 + 极淡投影。
- 移动底栏：同一断点内写圆角 / 描边 / 按压；`--float-shadow` 双层柔光 + 顶部高光；focus-visible 用 `inset 2px` 主色环。
- "再点当前项回顶"：筛选不变时不重绘列表，只带回顶部。

### 5.5 弹层与菜单（`hig/06-overlays.css`）

- `.modal`：`--radius-xl` + 细边；`.modal-close` 圆形 + `--hig-fill`。
- 溢出菜单 / 下拉面板 / 子菜单：`--radius-lg`；分隔 `.overflow-sep` 用 `--hig-separator`。
- 焦点陷阱 / Esc / 遮罩关闭由 Radix（`Dialog` / `AlertDialog`）接管，`Portal container` 指向原 DOM 保留层叠与查询作用域。

### 5.6 反馈与状态（`hig/07-feedback.css`）

- `.toast`：反相底（亮主题深底 / 暗主题浅底），描边从 `--toast-text` 派生（不能从 `--text`——暗色近白会没边）；有界多槽队列，成功态用 `success`（非 `ok`）。
- `.new-pill` / `.scroll-top`：pill；空态动作按钮 `--radius-md`，重试按钮 `--radius-sm`。
- 加载 / 空 / 失败态统一用 `ui/StateBlock.jsx`，间距只在 `.state-block` 定一次。

### 5.7 设置组件（`hig/09-settings.css`）

- 设置弹层头部 / 导航 / 搜索 / 上下文条 / 页脚：均用 `color-mix(panel, accent/bg)` 派生淡底，细边。
- 模型三张大卡 `.model-card`：`--radius-lg` + `--surface-soft` 拟态面 + 编号圆章；卡内子节 `.model-sub` 用淡分隔线，标题小一档。
- 表单直接展示、不设"点修改才可编辑"前置按钮（唯一例外：账号登录信息用 `ReadonlyField` + `EditToggle`）。

---

## 6. 交互规范

### 6.1 焦点系统（唯一真源）

- `--focus-ring`（2px 实色描边 = `--accent`）：用于 outline / inset 焦点环，键盘可达控件必须清晰可见。
- `--focus-halo`（22% 派生柔光）：用于输入框 `box-shadow: 0 0 0 3px`。
- 两者定义在 `style.css :root`，主题块不再各写半透明值。禁用 `opacity` 弱化焦点。

### 6.2 按压与悬停

- 所有可交互控件 active 统一 `scale(.965)`；滚动期间由 `body.is-scrolling` 关掉列表项过渡（避免 hover 高频切换重绘带模糊的阴影）。
- 触屏无 hover：只在 hover 出现的控件必须在 `(hover:none)` / `(pointer:coarse)` 补常显规则，并加入 `ui-regression.cjs` 的"交互反馈"清单。
- 依赖 hover 打开的子菜单按 `(hover:hover) and (pointer:fine)` 分流（触屏点击会合成 `mouseenter`，与 `onClick` 的 toggle 叠加会"刚开又关"）。

### 6.3 动效与可访问

- 统一 `--ease` 快出慢收；入场 / 过渡共用，不另造曲线。
- `prefers-reduced-motion: reduce`：关掉缩放 / 位移 / 淡入，并把 hover 终态复位；**不写全局 `*{animation:none}`**（启动收口 / 看门狗 / 骨架屏依赖 CSS 状态）。
- 键盘：skip-link 焦点可达；Radix 管焦点陷阱与 Esc；详情层 Esc 两级（焦点在输入框时首击只失焦、二击才关层，且用 `setTimeout 0` 等冒泡跑完避免误提交草稿）。

### 6.4 浮层层级与手势

- 层级见 §4.4；移动浮层借历史栈（`core/ui.backstack.ts` 的 `pushLayer`/`releaseLayer`，仅 `(pointer:coarse)` 压 `pushState`）。
- 弹层出口统一为 × / Esc / 遮罩；**移动端不做下滑关闭**（真机整屏闪，已下线）；不绑 `touchmove`、不画抓手、不写 `touch-action:none`。
- 长文一次铺开，退出靠吸顶标题条 `.art-collapse`；展开态 `top` 用 `--reader-head-h`（非 `--reader-sticky-offset`），且放开 `.art-item.open` 的 `overflow:hidden`（否则 sticky 被关在卡片里）。

### 6.5 保存语义与加载态

- 三类保存：即时保存（开关 / 频率 / 拖拽）、底部保存 + 脏跟踪（采集 / 规则 / 账号 / 模型）、纯展示（外观 / 状态 / 关于）。
- 账号级开关即时落库、不进脏态；长任务只走"提交 + 轮询"（`submitAiJob` → `pollAiJob`），UI 四态（排队 / 进行中 / 成功 / 失败）必齐。
- 弱网：`apiFetch` GET 8s + 一次幂等重试、写 30s 不重试；启动层只等"外壳已渲染"，不 await 列表；看门狗 20s，错误态不吃点击、不锁滚动。

---

## 7. 改造蓝图：范围、页面与优先级

### 7.1 现状审计结论

现有 UI **规范符合度很高**——令牌统一、组件同族、三主题等价、对比度达标、守门完备。因此本次"全面改造"不采用推翻重写，而是分三层推进：

1. **规范显性化**（本次已完成）：把散落约定收敛为本文 + 可视化手册，让后续改造有章可循。
2. **一致性收敛**：找出真正偏离规范的点，按风险分级处理。
3. **渐进提升**：在不触碰红线的前提下精修视觉与交互。

**本次审计实证**（对 `src/styles/hig/*` 视觉层扫描）：

- `opacity` 弱化文字：**0 处** —— §2.6 禁令已完全落实。
- 硬编码色值 / `rgba()`：**仅 6 处**，全部位于 `hig/01-tokens.css` 的 `@supports not (color-mix)` WebView 降级分支（三主题 × 分隔符/强分隔符），是有意保留的合规降级，**不应收敛**。
- 视觉层无第二套色板、无新增 `backdrop-filter`、无散落魔数。

结论：视觉层本身已高度自洽，"改造"的收益不在重写这些规则，而在于**规范的可发现性、可复用性与新功能的对齐约束**。

### 7.2 改造范围界定

**纳入**：本文作为规范真源、`DESIGN.md` 交叉引用、可视化规范手册、新面板对 `primitives.jsx`/`StateBlock.jsx` 的复用率、令牌硬编码收敛。

**不纳入（红线，勿重做）**：

- 顶部工具条 / 卡片动作行随滚动收起 —— **已回退**。
- 移动端横滑频道条 / `.chan-tab*` —— **已移除**，频道入口走抽屉。
- 弹层下滑关闭 / `useSwipeDismiss.js` / `overlayStack.js` —— **已删除**。
- 长列表加 `content-visibility:auto` —— 实测掉帧暴涨。
- 视觉层新增 `backdrop-filter`、次要文字 opacity、第二套色板 —— 见 §2.6。
- 改 DOM/class/几何、收拢断点、重排 CSS 分片物理顺序 —— 破坏 50 项冒烟与 181 处层叠。

### 7.3 涉及页面 / 视图

| 页面                 | 入口                                  | 规范关注点                                                                                      | 优先级 |
| -------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------- | ------ |
| 阅读视图             | `views/ReaderView.tsx`                | 正文排版、未读/当前态、吸顶标题、密集/舒适两档                                                  | P1     |
| 卡片视图             | `views/CardsView.tsx`                 | 卡片形态（标题→摘要→置底署名行含内联动作）、断点自适应卡高（188/212/248/292/316）、封面不叠角标 | P1     |
| 卡片详情             | `views/CardDetail.tsx`                | 弹层规范、Esc/遮罩、动作对齐                                                                    | P2     |
| AI 探索              | `views/`（tab:'ai'）                  | 问答卡、引用、四态、生成中反馈                                                                  | P2     |
| 设置（9 页签）       | `settings/*`                          | `primitives.jsx` 复用、保存语义、模型卡、脏跟踪                                                 | P1     |
| 登录 / 改密          | `login.html` / `change-password.html` | 独立视觉层与主题同源、自动填充白名单                                                            | P2     |
| 全局壳               | `ui/*`、`kernel/*`                    | 焦点、toast 队列、浮层层级、底栏、返回栈                                                        | P1     |
| Android WebView 套壳 | 独立仓库                              | 注入样式钉死安全区、主题回传、返回键桥接                                                        | P2     |

### 7.4 优先级清单

**P0 — 立即可做（纯文档 / 零风险）**

- ✅ 建立规范真源（本文）+ 可视化手册。
- ⬜ 在 `DESIGN.md` 顶部加一行交叉引用本文（不删现有 15 条）。
- ⬜ 全仓扫描硬编码色值 / 魔数间距 / `opacity` 弱化文字，产出审计清单（只报告，不批量改）。

**P1 — 一致性收敛（低风险，需守门）**

- ⬜ 新面板 / 新组件强制复用 `primitives.jsx` / `StateBlock.jsx` / `Dropdown.tsx`，消除重复实现。
- ⬜ 收敛视觉层残留硬编码到令牌（`color-mix` 派生），保持三主题六主色适配。
- ⬜ 核对所有 hover 控件在 `(hover:none)` 下有常显规则，并在 UI 回归清单登记。

**P2 — 渐进提升（中风险，需真机 + 守门）**

- ⬜ 阅读节奏精修：字数/行高/段距档位的真机可读性复核（不改令牌默认值）。
- ⬜ 空态 / 加载态文案与出口统一（复用 `StateBlock`，不化简出口）。
- ⬜ 登录页视觉层与主题令牌逐项对齐审计。

### 7.5 验收门禁（改完必须全绿）

```bash
corepack pnpm -r run typecheck
corepack pnpm --filter @feedlore/web run build
node scripts/verify-dist.mjs
corepack pnpm run css:check
DATABASE_URL='' corepack pnpm -r run test
corepack pnpm --filter @feedlore/web run test:browser   # 或 BROWSER_CHANNEL=msedge
node .workbuddy/ui-lab/verify.mjs --only=all --shots --no-build
node .workbuddy/ui-lab/weaknet.mjs --scenario=all
node scripts/ui-smoke.mjs <url> <user> <pass>          # 真机冒烟（需先部署测试机）
```

> 保留"红色"语义给涨跌 / 错误；本规范不涉及金融数据，遵循项目既有语义色定义即可。

---

## 附录 A · 令牌速查

| 类别                      | 令牌前缀                                                                                 | 真源                       |
| ------------------------- | ---------------------------------------------------------------------------------------- | -------------------------- |
| 主题基础色                | `--bg --panel --panel-2 --text --text-2 --text-read --text-muted --text-faint --border*` | `style/01-shell-theme.css` |
| 强调色                    | `--accent* --on-accent --sw-*`                                                           | 同上                       |
| 语义色                    | `--ok-* --err-* --warn-* --danger* --star* --toast-* --green`                            | 同上                       |
| 字阶 / 间距 / 圆角 / 动效 | `--fs-* --sp-* --radius-* --dur-* --ease`                                                | 同上                       |
| 阴影 / 层级 / 材质        | `--shadow* --elevation-* --neu-* --float-* --glass-* --z-*`                              | 同上                       |
| 阅读排版                  | `--reader-fs --reader-lh --reader-width --reader-gap* --reader-indent --font-*`          | 同上                       |
| HIG 派生材质              | `--hig-* --state-*`                                                                      | `hig/01-tokens.css`        |

---

_文档版本：v1.0 · 生成于 2026-12-21 · 维护者：UI Design（像素君）_
_配套可视化手册：`design-system.html`（同目录，独立可打开，不参与构建）_

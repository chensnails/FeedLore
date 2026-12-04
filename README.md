# 笺川 · FeedLore

> 自托管的内容聚合器。一份订阅，两种看法 —— **列表用来读，卡片用来看**。

多用户 · 无广告 · 无遥测 · 数据存于自己的 PostgreSQL

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)

[在线演示](https://feedlore.669600.xyz)（`demo` / `demo`）· [更新日志](CHANGELOG.md) · [MCP 接入](docs/MCP.md)

**当前版本：3.0.5**

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/02-reader.png" alt="列表视图"></td>
    <td width="50%"><img src="docs/screenshots/03-cards.png" alt="卡片视图"></td>
  </tr>
  <tr>
    <td align="center"><b>列表</b>：点标题就地展开全文</td>
    <td align="center"><b>卡片</b>：图片与资源铺成一面墙</td>
  </tr>
</table>

## 它想解决的事

大多数阅读器只有一种形态。要么是一列标题，读长文很顺，碰到图集、影视更新、网盘分享就瞎了：
封面看不见，文件多大不知道，提取码要回原文里翻。要么反过来是一堵瀑布流，看图很爽，
可你想读完一篇三千字的文章，只能在卡片间反复点进点出。

FeedLore 让同一份订阅**同时**有两种呈现，共用同一份数据、同一套已读与收藏：

- **列表**负责「读」。点标题就在原位铺开全文，不跳页。
- **卡片**负责「看」。封面铺成网格，资源信息直接解析到卡面上。
- **进哪一边由频道自己决定**。正文博客只进列表，图集与资源类频道开了卡片才进墙。

切换是换一种看法，不是换一个应用。

## 用起来是什么样

### 读长文：点开就在原位

标题点一下，全文在当前位置铺开。不跳页、不丢滚动位置、不回顶部。读到一半想找上一篇，
往上滚就行，不用「返回列表」再重新定位。

开了手风琴模式后，同一时间只展开一篇，扫读时列表不会越铺越长。底栏会随滚动收起，
手机上一屏能多显示小半篇正文。

### 看图集：一堵墙，点开就是原图

卡片页把封面铺成网格，网格和紧凑列表随时切换 —— 看图多用网格，扫标题用紧凑列表。
点开一张进入灯箱，左右翻页，单篇最多收录 60 张。

灯箱取的是服务端透传的原图，不压缩、不重新编码，也可以直接下载。图片统一走服务端代理，
源站防盗链挡得住浏览器挡不住它；被拒绝时会自动换 Referer 和 UA 再试一次。

### 拿资源：提取码不用回原文找

识别到网盘链接时，卡面直接标出提取码和文件大小。点一次复制，链接和提取码一起到手，
不用点进正文从头翻到尾。

单篇点「重新抓取」后，正文更新了，卡面上的封面、摘要、大小、标签也一起换掉 ——
不会出现「正文是新的，卡面还是旧的」这种让人怀疑没生效的情况。

### 改设置：立刻生效

给频道开卡片开关、改频道名、挪分组，频道栏、侧栏和卡片页当场就变，不需要刷新页面。

这条听起来是理所当然的，但做起来需要在写操作后把读缓存一并作废 —— 之前确实踩过这个坑：
开关按下去毫无反应，非得手动刷新才看到变化。

### 换设备：还是上次那个样子

视图模式、当前页面、分组折叠、手风琴开关、排序方式、频道栏宽度，全部按账号存在服务端。
换一台电脑或手机打开，还是上次那个布局。首屏的初值由服务端直接注入，
不会先闪一下默认样式再跳成你的设置。

### 网络不好：不会卡在原地

列表请求 8 秒没响应会自动重试一次（读操作重试是安全的）；写操作给 30 秒且不重试，
避免重复提交。首屏不会阻塞在列表数据上，20 秒的超时兜底。

界面本身也做了防抖：滚动时不加过渡动画，出错时有双层兜底和通知队列，
不会因为一个组件挂掉就白屏。

### 还有几处用久了才会注意到

- 刷新内容不会打乱列表顺序，也不会碰你的已读与收藏标记。
- 深链可以直接分享：`#reader/art/<文章ID>`、`#cards` 能定位到具体那篇或那个视图。
- 搜索在桌面是常驻的胶囊框，窄屏收进放大镜；展开时独占一行，不挤压正文。
- 布局按账号隔离，同一个实例上多人共用也不会互相改到对方的界面。

## 其它功能

### 订阅与规则

- RSS / Atom 订阅，支持 OPML 批量导入导出。
- 频道分组、拖拽排序，每个频道可单独设置刷新频率、是否抓全文、是否进卡片页。
- 关键词 / 正则过滤，可对指定频道生效；支持关注与屏蔽规则。
- 批量已读与撤销，按频道或全部标记。
- 源站只给摘要时，可对指定频道开启全文抓取，正文与配图一并入库。

### 多用户与权限

- 角色分管理员、普通用户、只读成员；只读成员可浏览，不能改动数据。
- 每个账号拥有独立的订阅、已读、收藏、规则与布局偏好。
- 默认关闭公开注册，由管理员在「设置 → 账号」中添加成员。
- 空站点首次启动创建 `admin`，初始密码公开，登录后强制修改。

### 部署与运维

- 一条 `docker compose up -d` 拉起应用、PostgreSQL 与 Watchtower，首次启动零配置可用。
- 健康检查端点 `/api/health`；容器内 `doctor` 可跑只读部署自检。
- 支持 Watchtower 自动升级，或在「设置 → 关于」点「一键更新」。
- 结构化日志，可切换为人类可读格式；支持启动严格模式。

### 可选：AI 与 MCP

两者都可选，不配置完全不影响阅读、订阅与卡片。

- **AI**：日报、单篇摘要 / 翻译 / 打标签。支持多家 OpenAI 兼容服务商，可按任务分别指定模型。
  没配模型时相关入口提示未启用。
- **MCP**：内置 MCP 服务器，Claude Desktop、Cherry Studio、Cline 等客户端可直接查询订阅内容。
  端点为 `<站点地址>/mcp`，独立令牌鉴权，与网页登录态完全隔离。详见 [MCP 接入文档](docs/MCP.md)。

## 快速开始

### 环境要求

| 项目 | 要求 |
| --- | --- |
| Docker | 24 或更高 |
| Docker Compose | v2 |
| 端口 | 默认 `3210`，可通过 `HOST_PORT` 修改 |
| 资源 | 1 核 1 GB 起步；磁盘占用取决于保留策略与是否抓全文 |

### 安装

compose 文件存成默认名 `docker-compose.yml`，之后的命令都不用再写 `-f`。

**海外网络**

```bash
mkdir -p feedlore && cd feedlore
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml
V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.5 docker compose up -d
```

**国内网络**（compose 走 gh-proxy，镜像走南京大学镜像站）

```bash
mkdir -p feedlore && cd feedlore
curl -fsSL -o docker-compose.yml 'https://gh-proxy.org/https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml'
V2_IMAGE=ghcr.nju.edu.cn/chensnails/feedlore:3.0.5 docker compose up -d
```

### 首次登录

浏览器打开 `http://<主机地址>:3210`。

| 字段 | 值 |
| --- | --- |
| 用户名 | `admin` |
| 初始密码 | `Admin2026` |

**首次登录必须先改密码**，改完才能使用其它功能。初始密码是公开值，未修改前除改密接口外
一律返回 403。

### 确认运行状态

```bash
docker compose ps
curl -s http://127.0.0.1:3210/api/health
```

三个容器（`feedlore`、`feedlore-db`、`feedlore-watchtower`）均为 `Up`，应用为 `healthy`
即部署完成。

## 使用方法

### 1. 添加订阅

进入「设置 → 数据源」，粘贴 RSS / Atom 地址，或导入 OPML 文件。新频道默认只进列表。

### 2. 让该进卡片的频道进卡片

在「设置 → 数据源」里打开频道的**卡片开关**，开关一按，频道栏与卡片页立刻更新。
图集、影视更新、资源分享类频道适合打开；纯文字博客留在列表更好读。

### 3. 切换视图

每个视图的顶栏右侧都有常驻的三段导航：

- **列表**：按时间阅读，点标题就地展开全文。
- **卡片**：网格浏览封面与资源，点卡片看详情。
- **探索**：检索自己的订阅内容。

选中的视图下次打开还是它。

### 4. 调成自己顺手的样子

卡片页可在**网格**与**紧凑列表**之间切换；频道栏宽度可拖；列表页可开关手风琴、
切换排序与范围。这些都会跟着账号走。

### 5. 使用资源卡片

识别到网盘链接时，卡面会标出提取码与文件大小。点复制一次拿到链接与提取码；
点开详情看完整正文与图集，图片可进灯箱看原图、下载。

### 6.（可选）配置 AI

进入「设置 → 模型」，添加服务商与密钥，然后为各任务选择模型。配置后可在探索页查看日报、
在文章页做摘要与翻译、用自然语言提问。

### 7.（可选）接入 MCP

1. 打开「设置 → MCP 接口」，创建令牌（明文只显示一次）。
2. 在 AI 客户端中添加 HTTP / Streamable HTTP 类型的 MCP 服务器：
   - 地址：`https://你的域名/mcp`
   - 请求头：`Authorization: Bearer flm_你的令牌`
3. 客户端中会出现 7 个 `feedlore_*` 工具，可直接对话查询。

### 8. 添加成员

「设置 → 账号」中新建用户并指定角色。只读成员适合分享给他人浏览；普通成员的数据
与管理员互不可见。需要开放自助注册时设置 `ALLOW_SIGNUP=1`，对外网实例请谨慎。

## 配置

全新安装不需要 `.env`，所有项都有可用默认值。需要改端口、走 HTTPS 反代或固定账号时，
把 [`.env.example`](.env.example) 复制成 `.env`，修改后 `docker compose up -d`。

常用变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST_PORT` | `3210` | 对外映射端口 |
| `V2_IMAGE` | `ghcr.io/chensnails/feedlore:3.0.5` | 镜像标签；设为 `latest` 可跟随滚动升级 |
| `PG_PASSWORD` | `feedlore` | 数据库密码，共享主机建议修改 |
| `PG_DB` | `feedlore_v2` | 库名，升级时须沿用原值 |
| `AUTH_BASE_URL` | 空 | 实际访问地址；反代改写 Host 时建议显式填写 |
| `AUTH_SECURE_COOKIES` | `0` | 前面是 HTTPS 反代时设为 `1` |
| `ADMIN_PASS` | 空 | 替换初始管理员密码；留空则用 `Admin2026` |
| `PROXY_URL` | 空 | 抓取与模型调用的 HTTP(S) 代理 |
| `ALLOW_PRIVATE_HOSTS` | 空 | 允许访问内网地址（自建 FreshRSS、本机 Ollama 等）时设 `1` |
| `MCP_ENABLED` | `1` | 设为 `0` 关闭 MCP 端点 |
| `STRICT_BOOT` | 空 | 设 `1` 时结构迁移失败即拒绝启动 |
| `LOG_LEVEL` | `info` | `trace` / `debug` / `info` / `warn` / `error` / `fatal` |

完整说明见 [`.env.example`](.env.example) 内的逐项注释。

> **时区是硬约束**：容器固定 `TZ=UTC`。数据库时间列按 UTC 壁钟存值，改动会让历史时间整体偏移。

## 升级

```bash
cd feedlore
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml
V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.5 docker compose up -d
```

国内用户把下载命令换成 gh-proxy 版本，镜像名换成
`ghcr.nju.edu.cn/chensnails/feedlore:3.0.5`。

升级不会改动账号、密码与数据；老账号不会被要求改密。结构迁移由应用启动时自动完成。
使用 Watchtower 或「一键更新」的站点无需手动操作。

> 想固定版本，把 `V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.5` 写进 `.env`；
> 不写则下次 `docker compose up -d` 会回到 compose 文件内的默认标签。

升级前建议先备份：

```bash
docker exec feedlore-db pg_dump -U feedlore -d feedlore_v2 > feedlore-$(date +%F).sql
```

恢复时先停应用，再导入：

```bash
docker compose stop feedlore
cat feedlore-2026-12-04.sql | docker exec -i feedlore-db psql -U feedlore -d feedlore_v2
docker compose start feedlore
```

## 常见问题

**忘记密码怎么办？**

```bash
docker exec -it feedlore initial-password --reset
```

密码重置为 `Admin2026`，该账号的旧会话全部失效，登录后仍需先改密。

**卡片页是空的 / 某个频道只有列表没有卡片？**

卡片的显示由频道级开关控制。到「设置 → 数据源」里打开该频道的卡片开关即可，
开启后新抓到的内容会进入卡片墙。

**反代之后登录不上？**

确认 `AUTH_SECURE_COOKIES` 与实际协议一致（HTTPS 反代设 `1`，纯 HTTP 设 `0`）；
反代改写 Host 时填写 `AUTH_BASE_URL`。若反代返回 502 且日志出现
`upstream sent too big header`，把 `proxy_buffer_size` 调到 `32k`。

**升级后原账号登录不了，像进了空站点？**

多半是连接到了错误的库。老站点需要沿用原来的 `PG_DB`（通常是 `feedlore_v2`）与
`PG_PASSWORD`，不要在新 compose 里改成默认值后直接启动。

**图片显示不出来？**

多为源站防盗链或网络不通。检查服务器能否直连图片域名；需要代理时设置 `PROXY_URL`。
自建图床或内网地址需要 `ALLOW_PRIVATE_HOSTS=1`。

**时间显示不对？**

容器必须保持 `TZ=UTC`，时区展示由前端按浏览器本地时间处理，改容器时区会让历史时间错位。

**能开放注册吗？**

可以，设 `ALLOW_SIGNUP=1`。对外网实例不建议开启，任何拿到网址的人都能建号并消耗
带宽与模型额度。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 前端 | React 19 · TypeScript · Vite |
| 服务端 | Node.js 22 · Hono |
| 数据库 | PostgreSQL 18 · Drizzle ORM |
| 鉴权 | better-auth（会话 Cookie 与 MCP 令牌分离） |
| 校验 | Zod |
| 扩展 | OpenAI 兼容接口 · MCP（Streamable HTTP） |
| 部署 | Docker Compose（应用 + PostgreSQL + Watchtower） |

## 许可证

[GPL-3.0](LICENSE)

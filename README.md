# 笺川 · FeedLore

> 自托管 RSS 阅读器与资源卡片墙。把分散的网站、频道和博主收进一个地方，
> 文章、图片和下载资源都留在自己的服务器上。

多用户 · 无广告 · 无遥测 · 数据存于自己的 PostgreSQL

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)

[在线演示](https://feedlore.669600.xyz)（`demo` / `demo`）· [更新日志](CHANGELOG.md) · [MCP 接入](docs/MCP.md)

**当前版本：3.0.5**

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/02-reader.png" alt="文章视图"></td>
    <td width="50%"><img src="docs/screenshots/03-cards.png" alt="卡片视图"></td>
  </tr>
  <tr>
    <td align="center">文章视图：点标题就地展开全文</td>
    <td align="center">卡片视图：图片与资源铺成网格</td>
  </tr>
</table>

## 项目简介

FeedLore 是一个可以完全跑在自己服务器上的内容聚合工具。它订阅 RSS / Atom 源，
把新文章抓取到本地数据库；阅读界面刻意做成两种：**文章视图**适合连续阅读长文，
**卡片视图**把带图的内容和下载资源铺成网格，适合浏览图集、影视、网盘分享这类内容。

和常见的 RSS 阅读器相比，它多做三件事：

- **把「资源」当一等公民**：卡片能识别常见网盘的分享链接、提取码与文件大小，一键复制。
- **内置 AI**：日报、单篇摘要 / 翻译 / 打标签、自然语言检索，模型可以按任务分别指定。
- **多人共用**：每个账号有独立的订阅、已读、收藏与规则，支持只读成员。

它是单进程 Node 服务 + PostgreSQL，用 Docker Compose 部署，首次启动零配置可用。

## 功能

### 阅读

- **文章视图**：列表按时间排列，点标题在原位展开全文，不跳页、不丢滚动位置。
- **卡片视图**：封面图铺成网格或紧凑列表，适合快速扫图；长文摘要可折叠。
- **全文抓取**：源站只给摘要时，可开启单篇全文抓取，正文与配图一并入库。
- **图片处理**：图片经服务端代理加载，绕过防盗链；支持查看原图与灯箱浏览。
- **阅读偏好**：字号、行距、阅读宽度、密度可调，外观只保存在本机。

### 订阅与规则

- RSS / Atom 订阅，支持 OPML 批量导入导出。
- 频道分组、拖拽排序，每个频道可单独设置刷新频率与全文抓取。
- 关键词 / 正则过滤，可对指定频道生效；支持关注与屏蔽规则。
- 批量已读、撤销，按频道或全部标记。

### AI 能力

- **日报**：把过去 24 小时的新内容整理成一份中文简报。
- **单篇处理**：摘要、翻译、自动打标签。
- **探索**：用自然语言提问，返回答案并给出引用文章。
- **模型管理**：支持多家 OpenAI 兼容服务商，按「日报 / 摘要 / 翻译 / 标签 / 问答 / 探索」
  等任务分别指定模型，也可统一指定默认模型。

### MCP 接口

内置 MCP 服务器，Claude Desktop、Cherry Studio、Cline 等客户端可以直接查询你的订阅：
频道与未读数、文章检索与全文、AI 日报。端点为 `<站点地址>/mcp`，用独立令牌鉴权，
与网页登录态完全隔离。详见 [MCP 接入文档](docs/MCP.md)。

### 多用户与权限

- 角色分管理员、普通用户、只读成员；只读成员可浏览，不能改动数据。
- 每个账号拥有独立的订阅、已读、收藏、规则与模型配置。
- 默认关闭公开注册，由管理员在「设置 → 账号」中添加成员。
- 空站点首次启动创建 `admin`，初始密码公开，登录后强制修改。

### 部署与运维

- 一条 `docker compose up -d` 拉起应用、PostgreSQL 与 Watchtower。
- 健康检查端点 `/api/health`；容器内 `doctor` 可跑只读部署自检。
- 支持 Watchtower 自动升级，或在「设置 → 关于」点「一键更新」。
- 结构化日志，可切换为人类可读格式；支持启动严格模式。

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

进入「设置 → 数据源」，粘贴 RSS / Atom 地址，或导入 OPML 文件。新频道默认参与抓取，
可以在列表里单独调整刷新频率、是否抓全文、是否显示在卡片页。

### 2. 切换视图

每个视图的顶栏右侧都有常驻的三段导航：

- **文章**：按时间阅读，点标题展开全文。
- **卡片**：网格浏览带图内容与资源，点卡片看详情。
- **探索**：用自然语言检索自己的订阅内容。

### 3. 使用卡片

卡片会显示封面、标题、摘要、文件大小与标签。识别到网盘链接时，会在卡片上标出提取码，
点复制按钮即可拿到链接与提取码。点开详情可看完整正文与图集。

### 4. 配置 AI

进入「设置 → 模型」，添加服务商与密钥，然后为各任务选择模型。没有配置模型时，
AI 相关入口会提示未启用，不影响阅读与订阅。

配置完成后可以：

- 在探索页的「日报」标签查看每日简报（生成时间、范围与风格在「设置 → 日报」配置）；
- 在文章页对单篇做摘要、翻译；
- 在探索页直接提问。

### 5. 接入 MCP

1. 打开「设置 → MCP 接口」，创建令牌（明文只显示一次）。
2. 在 AI 客户端中添加 HTTP / Streamable HTTP 类型的 MCP 服务器：
   - 地址：`https://你的域名/mcp`
   - 请求头：`Authorization: Bearer flm_你的令牌`
3. 客户端中会出现 7 个 `feedlore_*` 工具，可直接对话查询。

### 6. 添加成员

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
| AI 协议 | OpenAI 兼容接口 · MCP（Streamable HTTP） |
| 部署 | Docker Compose（应用 + PostgreSQL + Watchtower） |

## 许可证

[GPL-3.0](LICENSE)

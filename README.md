# 笺川 · FeedLore 自托管的内容聚合器，同一份订阅提供列表与卡片两种视图，基于 Hono 与 React/TypeScript。

![preview](docs/screenshots/03-cards.png)

**当前版本 3.0.10** · [更新日志](CHANGELOG.md) · [MCP 接入](docs/MCP.md) · [在线演示](https://feedlore.669600.xyz)（`demo` / `demo`）

## Features

- 两种浏览形态：时间列表与封面卡片墙，同一份订阅共用已读与收藏状态
- 频道级卡片开关：由频道自己决定进列表还是进卡片墙，改完即时生效
- 资源卡片：自动识别网盘分享链接、提取码、文件名与大小，一键复制
- 图集与灯箱：单篇最多收录 60 张配图，灯箱查看原图并可直接下载
- 图片代理：绕过源站防盗链，被拒绝时自动升级 Referer 与 UA 重试
- 列表就地展开：点标题在当前位置铺开全文，不跳页、不丢滚动位置
- 手风琴模式：同一时间只展开一篇，长列表扫读不越铺越长
- 全文抓取：源站只给摘要时，可抓取完整正文与配图入库
- 订阅管理：RSS / Atom、OPML 导入导出、分组与拖拽排序
- 频道级设置：每个订阅可单独指定刷新频率、是否抓全文、是否进卡片页
- 规则引擎：关键词 / 正则过滤，关注与屏蔽规则，可按频道生效
- 批量操作：按频道或全部标记已读、撤销已读
- 命令面板：`Ctrl` / `⌘` + `K` 切换视图、跳转频道、切换主题、导出 OPML
- 四档主题：跟随系统 / 浅色 / 暖灰 / GitHub，外观只保存在本机
- 布局跟随账号：视图、排序、折叠状态与栏宽存于服务端，换设备保持一致
- 多用户：管理员 / 普通用户 / 只读成员，订阅与已读记录互相隔离
- MCP 服务器：Claude Desktop、Cherry Studio、Cline 等客户端可直接查询订阅内容
- 可选 AI：日报、摘要、翻译、自动打标签，可按任务分别指定模型
- 响应式：桌面与移动端同一套界面，底栏随滚动收起
- 深链：`#reader/art/<id>`、`#cards` 可直接定位到具体文章或视图
- PostgreSQL 存储，结构迁移在启动时自动完成
- 一条命令部署：Docker Compose 拉起应用与 PostgreSQL，不含任何自动更新组件

## Usage

### 在线演示

https://feedlore.669600.xyz 提供一个公开实例，账号 `demo`，密码 `demo`。无广告、无遥测，
数据不进第三方。该账号是只读成员，可以浏览、检索与切换布局，写入操作不可用；
完整能力请自行部署。

### Docker

Docker 是最快的上手方式。镜像同时提供 `amd64` 与 `arm64`，compose 文件存成默认名
`docker-compose.yml`，之后的命令都不用再写 `-f`。

```bash
mkdir -p feedlore && cd feedlore
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml
V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.10 docker compose up -d
```

国内网络把 compose 下载地址换成 gh-proxy，镜像换成南京大学镜像站：

```bash
mkdir -p feedlore && cd feedlore
curl -fsSL -o docker-compose.yml 'https://gh-proxy.org/https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml'
V2_IMAGE=ghcr.nju.edu.cn/chensnails/feedlore:3.0.10 docker compose up -d
```

两个容器（`feedlore`、`feedlore-db`）起来后，浏览器打开
`http://<主机地址>:3210`，用 `admin` / `Admin2026` 登录。**首次登录必须先改密码**，
未修改前除改密接口外一律返回 403。

资源占用：1 核 1 GB 起步，磁盘取决于保留策略与是否开启全文抓取。

### 从源码构建

需要 Node.js 22 与 pnpm（通过 corepack 启用）。

```bash
git clone https://github.com/chensnails/FeedLore.git
cd FeedLore
corepack pnpm install
corepack pnpm build
```

产物在 `apps/web/dist` 与 `apps/server/dist`。也可以用仓库根的 `Dockerfile` 自行构建镜像，
构建上下文是仓库根目录。

### 发行方式

只提供 Docker 镜像与源码两种形态，没有预编译的二进制包。版本标签与 `latest` 同源，
想固定版本就在 compose 里写明确标签。

## Configuration

全新安装不需要任何配置，容器启动即用。需要改端口、接 HTTPS 反代或固定账号时，
把 `.env.example` 复制成 `.env`，修改后 `docker compose up -d`。

常用变量：

| 变量                  | 默认值                               | 说明                                                      |
| --------------------- | ------------------------------------ | --------------------------------------------------------- |
| `HOST_PORT`           | `3210`                               | 对外映射端口                                              |
| `V2_IMAGE`            | `ghcr.io/chensnails/feedlore:3.0.10` | 镜像标签；换版本就升级，容器不会自己漂移                  |
| `PG_PASSWORD`         | `feedlore`                           | 数据库密码，共享主机建议修改                              |
| `PG_DB`               | `feedlore_v2`                        | 库名，升级时须沿用原值                                    |
| `AUTH_BASE_URL`       | 空                                   | 实际访问地址，反代改写 Host 时建议填写                    |
| `AUTH_SECURE_COOKIES` | `0`                                  | 前面是 HTTPS 反代时设 `1`                                 |
| `ADMIN_PASS`          | 空                                   | 替换初始管理员密码，留空则用 `Admin2026`                  |
| `PROXY_URL`           | 空                                   | 抓取与模型调用的 HTTP(S) 代理                             |
| `ALLOW_PRIVATE_HOSTS` | 空                                   | 允许访问内网地址（自建 FreshRSS、本机 Ollama 等）时设 `1` |
| `MCP_ENABLED`         | `1`                                  | 设为 `0` 关闭 MCP 端点                                    |
| `STRICT_BOOT`         | 空                                   | 设 `1` 时结构迁移失败即拒绝启动                           |
| `LOG_LEVEL`           | `info`                               | `trace` / `debug` / `info` / `warn` / `error` / `fatal`   |

逐项注释见 `.env.example`。这些变量也可以直接写进 compose 的 `environment`，效果等同。

### 反向代理

反代需要转发 `Host` 与 `X-Forwarded-*`。前面是 HTTPS 时设 `AUTH_SECURE_COOKIES=1`；
反代改写了 Host 时填 `AUTH_BASE_URL`。

若反代返回 502 且日志出现 `upstream sent too big header`，把 `proxy_buffer_size`
调到 `32k` 或更高 —— 登录响应头会带上一段用户偏好，默认 4k 缓冲区不够。

### 时区

容器固定 `TZ=UTC`，数据库时间列按 UTC 壁钟存储，展示时由前端转成浏览器本地时间。
不要改容器时区，否则历史时间会整体偏移。

### 更新

订阅 [releases.atom](https://github.com/chensnails/FeedLore/releases.atom) 可收到新版本通知。

升级只需重新拉取 compose 文件并重启：

```bash
cd feedlore
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml
V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.10 docker compose up -d --remove-orphans
```

发布版 compose 里没有 Watchtower 之类的自动更新组件，容器不会自己检查或拉取镜像；
要不要升级完全由你决定。「设置 → 关于 → 检查更新」只在你点击时查一次 GitHub 上的
最新 Release，不产生后台请求。

`--remove-orphans` 是给 3.0.6 及更早的**三容器**版本准备的：那些部署里还有
`feedlore-watchtower`，新 compose 里没有这个服务，不加这个参数它会以孤儿容器身份
留在机器上继续每 5 分钟轮询一次镜像。全新安装带上也无害。

想让「一键更新」按钮可用，在 `.env` 里填自己的更新通道（自建更新器、CI webhook，
或另行部署的 Watchtower 的 `/v1/update`）：

```bash
UPDATE_WEBHOOK_URL=http://watchtower:8080/v1/update
UPDATE_WEBHOOK_TOKEN=<你的令牌>
```

两项都填才会出现按钮；留空则只显示上面那条手动升级命令。升级不改动账号、密码与数据，
结构迁移在启动时自动完成。

### 备份

```bash
docker exec feedlore-db pg_dump -U feedlore -d feedlore_v2 > feedlore-$(date +%F).sql
```

恢复时先停应用，再导入，最后启动：

```bash
docker compose stop feedlore
cat feedlore-2026-12-04.sql | docker exec -i feedlore-db psql -U feedlore -d feedlore_v2
docker compose start feedlore
```

## FAQ

### 卡片页是空的，或者某个频道只有列表没有卡片

卡片的显示由频道级开关控制。到「设置 → 数据源」里打开该频道的卡片开关，之后新抓到的
内容会进入卡片墙。历史条目不会自动补进卡片，需要的话对单篇点「重新抓取」。

### 忘记密码怎么办

```bash
docker exec -it feedlore initial-password --reset
```

密码重置为 `Admin2026`，该账号的旧会话全部失效，登录后仍需先改密。

### 反代之后登录不上

确认 `AUTH_SECURE_COOKIES` 与实际协议一致（HTTPS 反代设 `1`，纯 HTTP 设 `0`），
反代改写 Host 时填写 `AUTH_BASE_URL`。若响应 502 且日志出现
`upstream sent too big header`，调大 `proxy_buffer_size`。

### 升级后登录不上，像进了空站点

多半是连到了错误的库。沿用原来的 `PG_DB`（通常是 `feedlore_v2`）与 `PG_PASSWORD`，
不要在新 compose 里改成默认值后直接启动。升级前先 `pg_dump` 备份一份。

### 图片显示不出来

多为源站防盗链或网络不通。先确认服务器能否直连图片域名；需要代理时设 `PROXY_URL`。
自建图床或内网地址需要 `ALLOW_PRIVATE_HOSTS=1`。

### 订阅内网里的源被拒绝

出于 SSRF 防护，默认禁止访问内网地址。确认你信任这个实例的所有使用者后，
设 `ALLOW_PRIVATE_HOSTS=1` 可以放行。

### 能开放注册吗

可以，设 `ALLOW_SIGNUP=1`。对外网实例不建议开启，任何拿到网址的人都能建号并消耗
带宽与模型额度。日常更推荐在「设置 → 账号」里逐个添加成员。

## Local development

### 环境

| 项目       | 要求                   |
| ---------- | ---------------------- |
| Node.js    | 22 或更高              |
| pnpm       | 通过 corepack 启用     |
| PostgreSQL | 18，或用 Docker 起一个 |
| 端口       | 应用默认 `3210`        |

### 启动

```bash
corepack pnpm install
corepack pnpm dev
```

前后端由 turbo 同时拉起，前端带热更新。需要 `DATABASE_URL` 指向一个可写的 PostgreSQL
实例；首次启动会自动完成结构迁移并创建初始管理员。

### 守门

提交前跑一遍，CI 也是这套：

```bash
corepack pnpm -r typecheck                                   # 类型检查
./node_modules/.bin/biome check .                            # 代码风格
DATABASE_URL='' corepack pnpm -r test                        # 单元测试与 UI 回归
corepack pnpm --filter @feedlore/web build                   # 前端构建
node scripts/verify-dist.mjs                                 # 产物完整性
corepack pnpm run css:check                                  # CSS 分片一致性
```

### 部署自检

容器内提供只读自检命令，排查部署问题时用：

```bash
docker exec feedlore pnpm --filter @feedlore/server run doctor
```

检查数据库连通性、迁移状态、索引健康度与目录权限，不写入任何数据。

## License

[GPL-3.0](LICENSE)

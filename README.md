# 笺川 · FeedLore

把喜欢的网站、频道和博主聚到一个地方读。文章和图片都存在你自己的数据库里。

- 多用户，各看各的
- 没有广告，没有遥测
- 数据放在自己的 PostgreSQL

**想先试试**：https://feedlore.669600.xyz ，账号和密码都是 `demo`。
当前版本 **3.0.5** · [更新日志](CHANGELOG.md) · [快速开始](#快速开始)

## 核心功能

**两种看法。** 文章模式点标题就地展开全文；卡片模式把封面图和链接铺成网格，点一下就复制，常见网盘链接能自动认出来。

**订阅和筛选。** 支持 OPML 导入导出、分组排序、每个频道单独设刷新频率；可以用关键词或正则过滤，也能关注或屏蔽某些内容。

**AI 帮忙读。** 把过去 24 小时的新内容整理成中文简报。其它 AI 工具可以通过 `/mcp` 直接搜索你的频道、文章和简报（[接入说明](docs/MCP.md)）。

**多人用也行。** 每人有自己的订阅、已读、收藏、规则和模型设置；可以开只读账号，默认不开放注册。

**界面随便调。** 4 套主题、6 种主色，字号、密度、阅读宽度都能改。手机上能横滑切频道，弹层支持系统返回键。

## 快速开始

准备一台装了 Docker 24+ 和 Compose v2 的机器，端口默认 `3210`。
下面的命令都在同一个文件夹里执行，compose 文件统一叫 `docker-compose.yml`。

### 第一次安装

海外网络：

```bash
mkdir -p feedlore && cd feedlore
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml
V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.5 docker compose up -d
```

国内网络（compose 走 gh-proxy，镜像走南京大学镜像站）：

```bash
mkdir -p feedlore && cd feedlore
curl -fsSL -o docker-compose.yml 'https://gh-proxy.org/https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml'
V2_IMAGE=ghcr.nju.edu.cn/chensnails/feedlore:3.0.5 docker compose up -d
```

打开 `http://机器地址:3210`，用户名 `admin`，初始密码 `Admin2026`。
**第一次登录会要求改密码**，改完才能用其它功能。初始密码是公开的，不改等于没上锁。

### 升级

做两件事：重新下载 compose 文件，然后重启。

```bash
cd feedlore
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/chensnails/FeedLore/main/docker-compose.v2.release.yml
V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.5 docker compose up -d
```

国内用户把上面这条下载命令换成「第一次安装」里的 gh-proxy 版本，镜像名换成
`ghcr.nju.edu.cn/chensnails/feedlore:3.0.5`。

数据、账号、密码都不变，老用户不会被要求改密码。
用了 Watchtower、或在「设置 → 关于」点过「一键更新」的站点，不用手动做这些。

> 想一直用 3.0.5，就把 `V2_IMAGE=ghcr.io/chensnails/feedlore:3.0.5` 写进 `.env`。
> 不写的话，下次直接 `docker compose up -d` 会按 compose 文件里的默认版本走。

### 忘记密码

```bash
docker exec -it feedlore initial-password --reset
```

密码会变回 `Admin2026`，原来的登录状态全部失效。登录后还是要先改密码。

### 看看跑起来没有

```bash
docker compose ps
curl -s http://127.0.0.1:3210/api/health
```

## 常用设置

改端口、配 HTTPS 反代、指定初始账号：把 [`.env.example`](.env.example) 复制成 `.env`，改完重启。
想自动跟随最新版，把 `V2_IMAGE` 设为 `ghcr.io/chensnails/feedlore:latest`，交给 Watchtower；
也可以在「设置 → 关于」里点「一键更新」。

## 许可证

[GPL-3.0](LICENSE)

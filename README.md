<div align="center">
  <img src="docs/logo.svg" alt="Resource Radar Logo" width="88" height="88" />
  <h1>资源雷达 · Resource Radar</h1>
  <p><strong>全网福利、黑五好价、拼车交易、开源项目与新闻资讯的多兴趣自托管聚合雷达站</strong></p>
  <p>六大内容形态分流 · 28 类分频道目录 · 统一屏蔽词省额度 · AI 语义定级 · 多路由精准推送</p>

  ---
  <a href="https://trendshift.io/repositories/356297?utm_source=trendshift-badge&amp;utm_medium=badge&amp;utm_campaign=badge-trendshift-356297" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/356297/daily?language=TypeScript" alt="ZiChuanLan%2Ffreebie-radar | Trendshift" width="250" height="55"/></a>
  <a href="https://trendshift.io/repositories/356297?utm_source=trendshift-badge&amp;utm_medium=badge&amp;utm_campaign=badge-trendshift-356297" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/356297/weekly?language=TypeScript" alt="ZiChuanLan%2Ffreebie-radar | Trendshift" width="250" height="55"/></a>

  <p>
    <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a>
  </p>

  <p>
    <a href="https://github.com/ZiChuanLan/freebie-radar/releases"><img src="https://img.shields.io/github/v/tag/ZiChuanLan/freebie-radar?label=release&color=2563eb" alt="Release" /></a>
    <a href="https://hub.docker.com/r/zichuanlan/freebie-radar"><img src="https://img.shields.io/docker/pulls/zichuanlan/freebie-radar?logo=docker&logoColor=white" alt="Docker Pulls" /></a>
    <a href="https://hub.docker.com/r/zichuanlan/freebie-radar"><img src="https://img.shields.io/docker/image-size/zichuanlan/freebie-radar/latest?logo=docker&logoColor=white&label=image" alt="Image Size" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933?logo=nodedotjs&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
  </p>
</div>

---

**资源雷达** 是一款开箱即用的多兴趣信息聚合与精准推送工作台。它从开发者社区、游戏平台、软件限免站、GitHub、Reddit、Bluesky、Telegram 与自定义 RSS 采集内容，按 **「规则初筛与统一屏蔽 → AI 语义定级 → 分频道目录 → 多路由精准推送」** 送到该去的位置：

- 只想蹲羊毛？首页 **「真福利精选」** 严格锁定 AI 验真的 `freebie`，不被付费好价、拼车或新闻污染。
- 想看 **黑五 VPS / 合规拼车 / 开源项目 / 重大新闻**？切顶部兴趣频道，各有独立下级分类与推送路由。
- 想找库外的东西？**「外部检索」** 一页搜遍 SearchGal / PanSou / SearXNG，结果只带去源头、不入库。

> 在线演示：<https://radar.zichuanlan.top> · 文档站：<https://zichuanlan.github.io/freebie-radar/>

---

## 界面预览

| 工作台列表视图 | 三列图文卡片视图 |
| :---: | :---: |
| ![列表](docs/ui-public.png) | ![卡片](docs/ui-grid.png) |

| 多路由精准推送 | AI 语义引擎 |
| :---: | :---: |
| ![推送](docs/ui-push-panel.png) | ![AI](docs/ui-ai-panel.png) |

---

## 能力一览

| | 说明 |
|---|---|
| **正交分类** | 6 大形态（`freebie` / `deal` / `opensource` / `news` / `info` / `noise`）× 28 个垂直领域 × 6 级获取方式，8 个兴趣频道各有独立下级分类 |
| **三层治理** | 统一屏蔽词（连 AI 调用都省）→ AI 语义定级与跨源去重 → `enforceFreebieEvidence` 证据校验，管理员可单条覆盖 |
| **多路由推送** | 每条路由独立设定形态/分类/价格/关键词/即时或攒批，支持推前过 AI、先推后审、夜间静默与命中诊断 |
| **116 个内置源** | LINUX DO、NodeSeek、V2EX、NGA、B站、微博、Epic、Steam、GamerPower、Reddit、Bluesky、Telegram 频道等，默认精选启用 67 个 |
| **外部检索** | 独立 `#search` 页面，内置 3 个第三方源 + 13 个可一键安装的商店条目，结果永不入库 |
| **零外部依赖** | `node:24-alpine` + 内置 `node:sqlite`，自动迁移，常驻内存 < 100 MB |
| **部署形态** | 一个 `SITE_MODE` 切换单用户自建 / 公开多用户（OAuth、邀请码、个人 Bot 与 RSS） |

分类口径、治理细节、外部检索与代码结构 → [能力清单](docs/features.md)

## 工作流架构

```mermaid
flowchart LR
  S["116 个内置源 + 自定义 RSS + 回环/油猴"] --> E["规则初筛与特征抽取（14 路封面图 / 兑换码 / 价格 / 双语去重指纹）"]
  E --> F{"统一屏蔽与噪音初筛（block_rules + NOISE_TITLE）"}
  F -->|命中屏蔽/硬噪音| D["跳过 AI 省额度并隔离"]
  F -->|通过| M{"AI 审核分流"}
  M -->|白嫖专源免审| A1["直标 freebie · 进精选"]
  M -->|AI 语义定级| Q["输出 keep · kind · category · obtain · quality"]
  Q -->|freebie / deal / opensource / info| P["Web 多频道工作台（列表 / 2列 / 3列）"]
  Q -->|命中多路由规则| R["Telegram 多专题路由（即时直推 / 定时攒批 / 每日精选）"]
```

---

## 快速开始

官方镜像已发布到 Docker Hub，一条 `docker run` 就能跑，不必 clone：

```bash
docker run -d --name radar --restart unless-stopped \
  -p 127.0.0.1:8788:8788 \
  -v "$PWD/data:/data" \
  -e TZ=Asia/Shanghai \
  -e ADMIN_TOKEN=换成你自己的24位随机串 \
  zichuanlan/freebie-radar:latest
```

用 compose 更省事（可固定版本、可带 FlareSolverr）：

```bash
git clone https://github.com/ZiChuanLan/freebie-radar.git && cd freebie-radar
cp .env.example .env      # 填 ADMIN_TOKEN / 代理 / Telegram
docker compose pull && docker compose up -d
```

验证与排障：

```bash
curl http://127.0.0.1:8788/health      # {"ok":true,"version":"1.3.0",...}
docker compose logs -f --tail 50
```

> 源码运行、从源码构建、FlareSolverr、反向代理、升级与备份 → [部署与运维](docs/deploy.md)
> 不想自己动手？把 [交给 AI 一键部署](docs/ai-deploy.md) 里的 Prompt 丢给 Claude Code / Codex 即可。

## 环境变量

`.env` 只管进程级变量；AI 模型、提示词、推送路由、屏蔽词等策略都在网页管理区热改，重启不丢。

| 变量 | 说明 |
|---|---|
| `ADMIN_TOKEN` | 管理区密码，公网部署必须设强密码 |
| `DATABASE_PATH` | SQLite 路径，默认 `./data/radar.db`（容器内 `/data/radar.db`） |
| `PUSH_CHANNEL` + `TELEGRAM_*` | 设 `telegram` 并填 Bot Token / Chat ID 才会推送 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | 首次启动的 AI 默认值，之后在「AI 引擎」里改 |
| `SITE_MODE` | `auto` / `selfhost` / `public`，决定站点形态 |
| `FLARESOLVERR_URL` | 采集 Cloudflare 站点（如 LINUX DO）时需要的过盾地址 |
| `ENABLE_SCHEDULER` | 关掉后只提供网页与 API，不跑采集/推送调度 |

完整变量表、`SITE_MODE` 对照与镜像标签 → [部署与运维 · 环境变量速查](docs/deploy.md#环境变量速查)

## 文档

| | |
|---|---|
| [能力清单](docs/features.md) | 分类口径、三层治理、外部检索、代码结构 |
| [部署与运维](docs/deploy.md) | 三种部署方式、环境变量、反向代理、升级备份 |
| [数据源与可达性](docs/data-sources.md) | 116 个源的清单与实测状态 |
| [多路由推送系统](docs/push.md) | 路由编排、时机策略、去重与静默时段 |
| [AI 语义审核](docs/ai.md) | 审核口径、误判治理、云端提示词 |
| [命令行工具](docs/cli.md) | 采集、重分类、补审、诊断 |
| [登录态站点采集](docs/login-sites.md) | 知乎 / 小红书 / 小黑盒 |
| [公网部署与安全边界](docs/security.md) | 反代、限流、管理域隔离 |
| [公开站：登录与个人隔离](docs/accounts.md) | OAuth、邀请码、个人 Bot 与 RSS |

完整导航见 [文档站](https://zichuanlan.github.io/freebie-radar/)。

---

## 免责与许可

- 本项目仅对公开网页与接口信息进行聚合、筛选与去重，不存储或传播受版权保护的内容，不提供账号共享；请遵守各目标站点的服务条款并控制合理抓取频率。
- 基于 [MIT License](LICENSE) 开源。如果这个项目帮到了你，欢迎点个 ⭐ Star 支持！
- 致谢 [LinuxDo](https://linux.do) 以及所有反馈问题、补充源适配与参与改进的开发者。

### 致谢

外部检索通过 HTTP 直接调用以下项目的 API，不包含、不修改它们的代码：

| 项目 | 协议 | 用途 |
|---|---|---|
| [SearchGal](https://github.com/Moe-Sakura/SearchGal) | AGPL-3.0 | galgame 资源聚合搜索 |
| [PanSou](https://github.com/fish2018/pansou) | MIT | 网盘 / 磁力 / ed2k 资源搜索 |
| [SearXNG](https://github.com/searxng/searxng) | AGPL-3.0 | 元搜索（网页兜底） |

同为开源项目，如果你要二次分发或改造它们，请遵守各自的许可协议（AGPL 项目修改后需同样开源）。

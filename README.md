<div align="center">

# <picture><source media="(prefers-color-scheme: dark)" srcset="brand/little-a-logo-dark.svg"><img src="brand/little-a-logo.svg" width="34" alt="Little A Stock（小A看盘）Logo"></picture> Little A Stock（小A看盘）

<br/>

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)](./LICENSE)
[![Engine: Polars](https://img.shields.io/badge/Engine-Polars-6f42c1?style=for-the-badge)](https://pola.rs/)
[![Open API](https://img.shields.io/badge/Open_API-61_%E7%AB%AF%E7%82%B9-00b386?style=for-the-badge)](./docs/open-platform-plan.md)
[![MCP](https://img.shields.io/badge/MCP-12_%E5%B7%A5%E5%85%B7-7c3aed?style=for-the-badge)](./mcp-server/README.md)

[![Test: Backend + Frontend](https://github.com/flyme8899/Little-A-Stock/actions/workflows/ci.yml/badge.svg)](https://github.com/flyme8899/Little-A-Stock/actions/workflows/ci.yml)
[![Build: Docker CI](https://github.com/flyme8899/Little-A-Stock/actions/workflows/docker.yml/badge.svg)](https://github.com/flyme8899/Little-A-Stock/actions/workflows/docker.yml)

**自托管的 A 股全链路投研与看盘工作台**
<br/>
**数据口径可验证 · 盘中异动不误报 · 选股回测复盘一体 · 全栈本地掌控**

`行情看板` · `条件选股` · `实时盯盘` · `个股与财务` · `盘后复盘` · `严谨回测` · `ETF 中心` · `宏观资讯` · `AI 助手` · `Open API / MCP`

<table>
<tr>
<td align="center"><big><b>61</b></big><br/><sub>Open API 端点</sub></td>
<td align="center"><big><b>12</b></big><br/><sub>MCP 工具</sub></td>
<td align="center"><big><b>9,500+</b></big><br/><sub>前后端自动化测试</sub></td>
<td align="center"><big><b>ms 级</b></big><br/><sub>Polars 全市场扫描</sub></td>
<td align="center"><big><b>严格 PIT</b></big><br/><sub>防未来函数口径守卫</sub></td>
<td align="center"><big><b>1 容器</b></big><br/><sub>Parquet + DuckDB 零外库</sub></td>
</tr>
</table>

**[💡 核心亮点](#-核心亮点)** · **[✨ 功能全景](#-功能全景)** · **[🗺️ 体验演进路线](#️-体验演进路线)** · **[📸 界面预览](#-界面预览)** · **[🏗️ 系统架构](#️-系统架构)** · **[🚀 快速上手](#-快速上手)** · **[📚 文档导航](#-文档导航)** · **[📄 上游署名与许可](#-上游署名与许可)**

</div>

---

> [!IMPORTANT]
> **Little A Stock（小A看盘）** 面向本地自托管的 A 股投研与量化研究工作流，**仅供学习与研究使用，不构成任何投资建议**。所有交易判断与执行须由使用者人工确认；A 股行情默认红涨绿跌。数据源已插件化，接入第三方数据时请遵守对应服务商条款。

---

## 💡 核心亮点

传统自建看盘或量化工具常常面临「口径打架、盘中误报、页面割裂、数据不可控」四大顽疾。**Little A Stock（小A看盘）** 以**数据工程可信度**与**交易者日常动线**双轮驱动，逐一给出工程级解法：

| 真实投研痛点 | Little A Stock（小A看盘）的工程级解法 |
| :--- | :--- |
| **选股、回测、监控口径打架，隐性未来函数防不胜防** | 全站统一 **enriched 指标管道** + 股本双模式（`display_compat` 默认兼容 / `strict_pit` 严格不回退与原始价流通市值）+ 日线成交量空值护栏 + 整日分钟覆盖一致口径守卫 + `2026–2027` 纯标准库官方离线交易日历 |
| **盘中封单与放量异动频繁误报、断线重连吐旧包** | **封单与量额边界守卫**（涨跌停双向镜像、开板清旧重封、日内量额单调高水位、NaN/缺额/阈值严格拦截）+ 行情流「连接恢复」与「数据恢复」物理分离防同日旧包回退 |
| **回测成本拍脑袋，统计检验忽略重叠窗口自相关** | 策略回测内置**可选价格级滑点模型与毛/净收益成本归因拆解**（手续费/印花税/滑点分项透明）；因子回测自动对齐 **Newey-West 重叠前瞻窗口滞后阶** |
| **数据源强耦合，切源即重写整套业务代码** | **能力路由矩阵**：按行情、日 K、分钟 K、财务、资讯等能力独立路由至插件化数据源，换源不改指标与策略口径 |
| **跨页面查证繁琐，历史复盘容易混入今日情绪** | 历史复盘与当日情绪严格隔离、复盘后台流不抢占历史阅读位置；监控规则全路径改参即时失效证据缓存；内置 **AI 对话助手**（21 只读工具 + 4 须确认动作，工具足迹全程可展开核对） |
| **想对接个人脚本、工作流或外部 AI 客户端无从下手** | 原生提供 **61 个契约化 Open API 端点**（6 档 Token 权限、SSE 事件流）+ **12 个 MCP 工具**；数据 100% 落盘本地 Parquet / DuckDB / SQLite，完全自主可控 |

---

## ✨ 功能全景

> 我们严格区分**当前默认启用的生产功能**与**已合入 `main` 但默认关闭（Feature Flag OFF）的新一代能力**，确保文档与代码事实 100% 一致。

### 1. 默认启用的核心投研模块

<table>
<tr>
<td width="33.3%" valign="top">

**📊 行情看板与自选管理**<br/>
市场广度与情绪温度、涨跌/成交额榜、板块领涨与 12 列可拖拽自定义布局；多分组自选股同步管理

</td>
<td width="33.3%" valign="top">

**🔍 条件选股与策略引擎**<br/>
多维条件选股（快照绑定防混传与事后偏差提示）、28+ 内置策略、Polars 毫秒级全市场扫描

</td>
<td width="33.3%" valign="top">

**🚨 异动与实时盯盘中心**<br/>
竞价/盘中/偏移三类异动、封单与量额边界守卫、四类告警规则、只读事件证据留存、语音与多通道推送

</td>
</tr>
<tr>
<td width="33.3%" valign="top">

**📈 个股分析与 PIT 财务**<br/>
日 K 与关键价位叠加、本地筹码参考、多源 PIT 财务合并与 AI 四维结构化解读

</td>
<td width="33.3%" valign="top">

**📝 盘后复盘与连板梯队**<br/>
历史与当日彻底隔离的复盘视图、连板/连跌梯队、市场情绪周期 6 阶段与板块轮动追踪

</td>
<td width="33.3%" valign="top">

**🧪 因子研究与策略回测**<br/>
因子检验（含 Newey-West 滞后校正）/ DSL 编辑器 / 组合挖掘；策略与分钟回测支持 `strict_pit` 股本、滑点模型与毛/净成本归因

</td>
</tr>
<tr>
<td width="33.3%" valign="top">

**🧭 决策工作台（DSA 扩展）**<br/>
物理隔离挂载的只读决策仪表盘、研报、情报、多市场视图与独立审计标识

</td>
<td width="33.3%" valign="top">

**🧠 AI 对话助手（扩展）**<br/>
悬浮球 / `⌘K` 呼出，21 只读查询 + 4 确认卡写操作，流式输出且每一步工具调用可展开核验

</td>
<td width="33.3%" valign="top">

**🌐 Open API · MCP · 数据中心**<br/>
61 端点契约、6 档 Token、12 MCP 工具、全量数据健康度、分钟覆盖校验与 `2026–2027` 离线交易日历

</td>
</tr>
</table>

<details>
<summary><b>📦 默认路由与模块清单（点击展开）</b></summary>

- **行情与总览**：看板（`/`）、自选（`/watchlist`）、指数（`/indices`）、资金流向（`/fund-flow`）、热门事件（`/hot-events`）。
- **选股与研究**：选股（`/stock-picker`）、策略（`/screener`）、因子（`/factors`：检验 / 因子库 / DSL 编辑器 / 组合 / 挖掘）、回测（`/backtest`：策略回测 / 参数优化 / Walk-Forward / 严格 PIT 股本与滑点成本归因）。
- **个股与市场**：个股分析（`/stock-analysis`）、财务分析（`/financials`）、板块分析（`/sector-analysis`）、市场环境（`/regime`）、连板梯队（`/limit-ladder`）。
- **监控、模拟与复盘**：监控中心（`/monitor`）、异动监控（`/abnormal`）、持仓提醒（`/lots`）、模拟盘（`/paper`）、信号库（`/signals`）、复盘（`/review`）。
- **扩展与系统**：决策工作台（`/dsa`，上游冻结于 `vendor/daily_stock_analysis/`）、AI 对话助手（`layout.navigation.extra` 插槽扩展，删目录即卸载）、数据中心（`/data`）、系统设置（`/settings`）。

</details>

### 2. 已合入 `main`、默认关闭（OFF）的新一代 V9 能力矩阵

以下能力已完成独立开发、自动化测试与只读红队审计并合入 `main`，当前全部保持**默认关闭（零侵入经典界面）**，供分阶段体验预览与灰度启用：

| 模块 | 核心能力 | 隔离与回退保护 |
| :--- | :--- | :--- |
| **V9 工作台导航壳层** | 桌面收起简称 + 移动端 5 槽底栏 + 无损一键切回经典界面 | `ui_v9_nav` 默认 OFF，不重挂载 `<Outlet>`、0 写 `nav_order` |
| **只读证据抽屉** | 监控告警与事件 `evidence_card_v1` 侧滑只读查证（含 404 静默与焦点归还） | 默认 OFF，关态 0 挂载 0 请求，无损清理深链参数 |
| **独立 ETF 中心（盘后日频）** | `/etf` 全景排行、日频活跃度、等权对比组合与沪深覆盖盘点，三源资金/份额物理分列绝不补零 | `etf_center_v9_enabled` 默认 OFF，与 `/fund-flow` 零耦合 |
| **模拟盘计划护栏** | 异常偏离（±10%）依据确认、撤单/删规则/冻结二次确认与本地留痕 | `paper_plan_guard_v9_enabled` 默认 OFF，常规建仓不添堵 |
| **金十资讯工作台 v2** | 独立 `/api/news-hub-v2/*`（8 个纯 GET 端点）与前端资讯工作台，本地配额/单飞并发硬守卫 | 前后端双开关默认 OFF，0 改动原资讯采集与推送链路 |
| **主流程全链路串联（I-1）** | 选股 → 回测 → 复盘 → 版本化观察计划（`v9_watch_plan.sqlite`）与事件证据绑定，透传时点/快照哈希/口径 | `v9_watch_plan_enabled` & 前端开关默认 OFF，非法口径严格 422 零降级 |
| **图表工作区基础隔离（P0）** | `chart_state_v1` 独立契约（`adjustment: none \| forward`、`source_snapshot_hash`）与 `kline` 缓存隔离 | `tf-ui-v9-chart-workspace` 默认 OFF（须清零前置阻断后方可启用） |

---

## 🗺️ 体验演进路线

围绕「**打开即清晰、看盘零割裂、桌面专业、手机极爽**」的产品目标，后续按体感优先、逐波独立验收推进（所有新波次仍严守默认关闭与人工拍板合并/部署）：

1. **Wave UX-0（体验预览门）**：统一预览总开关串联上述 6 大已就绪 V9 能力（严禁连带开启未清障图表工作区）、三端单一导航树（5 大场景工作区呈现，底层保留全部 39 条核心路由零破坏）与显式白名单受控 `Cmd/Ctrl+K` 命令面板。
2. **Wave UX-1（TradingView 级极速看盘工作区）**：先清零图表启用前三项前置阻断（盘中 live 行未复权价投影、HTTP 参数透传、SSE 历史缓存保护）与真实周/月 K 线 OHLCV 聚合，再落地手机 `375px` 全宽单列看图、多周期无缝切换与预警/观察位/证据锚点直上 K 线。
3. **Wave UX-2（零跳页个股决策抽屉）**：全站任意列表点标的滑出统一决策抽屉，实现「发现 → 验真 → 入观察计划 / 设预警 / 带参回测」1–2 步闭环，不丢原列表滚动位。
4. **Wave UX-3（今日交易驾驶舱与复盘融合）**：首页按盘前/盘中/盘后自适应切换焦点，并支持可选只读挂载结构化盘后速决简报卡片。
5. **Wave UX-4（可控灰度与智能伴随）**：分开关可回滚的生产灰度包、轻量本地布局偏好记忆，以及严格 Tier-0 零隐私泄露的只读事件摘要助手。

---

## 📸 界面预览

<table>
  <tr>
    <td width="50%" align="center"><b>看板 Dashboard</b></td>
    <td width="50%" align="center"><b>策略 Screener</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="./screenshots/看板.png" alt="看板页面"></td>
    <td width="50%"><img src="./screenshots/策略.png" alt="策略页"></td>
  </tr>
  <tr>
    <td width="50%" align="center"><b>回测 Backtest</b></td>
    <td width="50%" align="center"><b>挖掘 Mining</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="./screenshots/回测.png" alt="回测页"></td>
    <td width="50%"><img src="./screenshots/挖掘因子.png" alt="挖掘页"></td>
  </tr>
  <tr>
    <td width="50%" align="center"><b>监控中心 Monitor</b></td>
    <td width="50%" align="center"><b>市场环境 Regime</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="./screenshots/监控中心.png" alt="监控中心"></td>
    <td width="50%"><img src="./screenshots/市场环境分析.png" alt="市场环境分析"></td>
  </tr>
</table>

<div align="center">

### 📸 [查看更多界面截图 »](./screenshots/README.md)

</div>

---

## 🏗️ 系统架构

**Little A Stock（小A看盘）** 采用「数据工程优先」的网关居中开放单体架构：核心域统一掌控数据与 PIT 语义，5 条扩展通道只消费开放契约（删目录即卸载），回测与全市场扫描共享 `StrategyEngine.run` 并以子进程隔离重计算。

```mermaid
flowchart TB
    subgraph CLIENTS["🖥️ 消费端"]
        direction LR
        UI["Little A Stock 前端<br/>React 18 · Vite · TS"]
        MCP["MCP 服务器<br/>12 工具 · scope 联动"]
        APPC["外部程序<br/>脚本 · 工作流"]
    end

    GW{"开放网关<br/>Token · 六档 scope<br/>限流 120/min · 61 端点契约"}

    API["应用层 · ⚡ FastAPI<br/>REST · SSE 事件流 · 只读中心"]

    subgraph CORE["核心域 · 数据与语义的所有者"]
        S1[("能力路由 · 插件化数据源<br/>enriched 分区存储 · 离线日历<br/>Parquet · DuckDB · SQLite")]
        S2["指标流水线 · 股本严格 PIT<br/>策略 · 因子(NW滞后) · 滑点回测 · 挖掘"]
        S3["监控引擎 · 封单/量额守卫<br/>观察计划与证据链 · ETF/资讯中心 · SSE"]
        S1 -->|"统一 enriched 口径"| S2
        S2 -->|"信号 · 证据 · 事件"| S3
    end

    subgraph EXT["🧩 扩展域 · 5 条接入通道 —— 只消费契约，零核心改动"]
        direction LR
        X1["数据源插件"]
        X2["扩展数据表"]
        X3["自定义策略/信号"]
        X4["前端扩展路由/插槽"]
        X5["custom 后端模块<br/>AI 助手 / DSA"]
    end

    UI -->|"会话 / SSE"| API
    MCP -->|"Bearer + scope"| GW
    APPC -->|"Bearer + scope"| GW
    GW -->|"契约放行"| API
    API ==> S1
    S3 -.-> X3
```

### 技术栈

| 层级 | 核心选型 |
| :--- | :--- |
| **后端服务** | Python 3.11+ · FastAPI · Pydantic v2 · APScheduler · sse-starlette |
| **数据与量化** | Polars（列式引擎）· DuckDB · Parquet · SQLite · 自研 T+1 仓位与滑点归因回测引擎 |
| **数据源（插件化）** | [TickFlow](https://tickflow.org/auth/register?ref=V3KDKGXPEA) SDK · fuyao（同花顺 REST）· 自定义 YAML / 插件源 |
| **AI 能力（可选）** | OpenAI 兼容接口（DeepSeek / 通义 / Ollama 等） |
| **开放生态** | Open API（61 端点）· [MCP Server](./mcp-server/README.md)（12 工具，stdio） |
| **前端界面** | React 18 · Vite · TypeScript · Tailwind CSS · TanStack Query · Lightweight Charts · ECharts · dnd-kit |
| **测试与交付** | pytest (`-W error`) · Vitest + jsdom · ESLint · Docker 多阶段构建 / Docker Compose |

---

## 🌐 开放能力（Open API + MCP）

核心行情、指标、选股与策略能力均可通过 Token 网关向自有脚本与 AI 客户端开放（管理面永不暴露给 Token）：

```bash
# 调用开放接口示例（Token 前缀与既有技术标识保持兼容）
curl -H "Authorization: Bearer tsp_xxxx" \
  "http://localhost:3018/api/kline/daily?symbol=600519.SH&limit=10"
```

- OpenAPI 契约与 6 档权限：`GET /api/openapi.json?tier=a` · [docs/open-platform-plan.md](./docs/open-platform-plan.md)
- 零依赖调用示例：[examples/open-api/README.md](./examples/open-api/README.md)
- MCP 客户端配置：[mcp-server/README.md](./mcp-server/README.md)

---

## 🚀 快速上手

### 1. 克隆仓库并准备环境

```bash
git clone https://github.com/flyme8899/Little-A-Stock.git
cd Little-A-Stock
cp .env.example .env
```

按需在 `.env` 中填入常用配置（也可启动后在「设置」页可视化配置）：

```ini
TICKFLOW_API_KEY=              # 留空 = None 模式（历史日 K 免费）；填 Key 解锁更多数据能力
AI_API_KEY=                    # 留空 = 关闭 AI；填 Key 启用 AI 个股解读与对话助手
PORT=3018                      # 后端服务端口
```

> 完整环境变量、公网访问密码与安全加固见 [docs/configuration.md](./docs/configuration.md) 与 [docs/deploy-password.md](./docs/deploy-password.md)。

### 2. 启动方式

| 方式 | 适用场景 | 前置环境 |
| :--- | :--- | :--- |
| **A · Docker Compose 本地构建（推荐）** | 完整运行本仓 `Little-A-Stock` 最新代码与挂载配置 | Docker · Docker Compose |
| **B · 本地 Dev 模式** | 日常二次开发与前后端热重载 | Python ≥ 3.11 · Node ≥ 20 · [uv](https://docs.astral.sh/uv/) · pnpm |
| **C · 上游参考镜像** | 仅对照体验原上游发布版（不含本仓硬分叉改造） | Docker |

#### 方式 A：Docker Compose（推荐）

```bash
docker compose up --build
# 启动后访问 http://localhost:3018
```

<details>
<summary><b>🐳 Compose 非 root 权限、Codex CLI 挂载与可选插件说明（点击展开）</b></summary>

- Compose 默认以非 root 用户 `APP_UID` / `APP_GID`（默认 `1000:1000`）运行 `app` 与 `dsa` 服务；若历史 `data/` 目录曾由 root 写入，请先调整目录属主（例如 `sudo chown -R 1000:1000 data`），详见 [docs/deployment.md](./docs/deployment.md)。
- 若需挂载本机 Codex CLI 凭据目录，Windows 下建议在 `.env` 显式指定 `CODEX_HOME_HOST=C:\Users\<你的用户名>\.codex`（只读挂载）。
- 镜像默认不含 `stock-sdk` 插件；确需启用时执行 `docker compose build --build-arg INCLUDE_STOCKSDK=1` 后再 `docker compose up -d`。

</details>

#### 方式 B：本地 Dev 模式

```bash
# macOS / Linux
./dev.sh

# Windows PowerShell
.\dev.ps1
```

启动后后端运行于 <http://localhost:3018>，前端开发服务运行于 <http://localhost:3011>。

#### 方式 C：上游参考预构建镜像

如需对照原上游项目发布版，可参考上游 `shy3130/tick-stock-panel` 发布的容器镜像 `ghcr.io/shy3130/tick-stock-panel:latest`（不含本仓 `flyme8899/Little-A-Stock` 的独立改动与修复）；本仓代码部署请以方式 A / B 为准。详见 [docs/deployment.md](./docs/deployment.md)。

### 3. 首次使用 4 步走

1. 打开 <http://localhost:3018>（或 Dev 前端 <http://localhost:3011>），按初始化向导完成基础配置；
2. 前往 **设置 → 数据源** 点击 **重新检测**，核对当前能力路由矩阵；
3. 在 **数据中心** 运行盘后管道，拉取本地日 K 并构建 `enriched` 指标分区；
4. 在 **看板 / 自选 / 选股 / 监控中心 / 回测 / 复盘** 中开启日常投研；配置 AI Key 后可通过悬浮球或 `⌘K / Ctrl+K` 呼出 **AI 对话助手**。

---

## 📚 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/fork-governance.md](./docs/fork-governance.md) | 硬分叉治理、扩展边界与单项移植检查清单 |
| [docs/deployment.md](./docs/deployment.md) | Dev / Docker 部署、老 CPU 兼容与升级指南 |
| [docs/configuration.md](./docs/configuration.md) | `.env` 完整配置参考（数据源、AI、端口、密码、数据目录） |
| [docs/deploy-password.md](./docs/deploy-password.md) | 公网与多人访问密码保护配置 |
| [docs/features.md](./docs/features.md) | 各功能模块详细使用说明 |
| [docs/open-platform-plan.md](./docs/open-platform-plan.md) | 开放平台架构、6 档 Token 权限与 61 端点契约 |
| [docs/dsa-integration.md](./docs/dsa-integration.md) | 决策工作台集成边界与只读契约 |
| [docs/strategy.md](./docs/strategy.md) · [docs/mining.md](./docs/mining.md) | 策略体系、因子挖掘口径与防泄漏边界 |
| [docs/custom-data-source.md](./docs/custom-data-source.md) | 自定义数据源接入与能力路由契约 |
| [mcp-server/README.md](./mcp-server/README.md) | MCP 服务器接入与 12 个工具说明 |
| [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) | 第三方源码快照与开源许可声明 |

---

## ⚠️ 免责声明

本项目仅供**学习与量化研究**，**不构成任何投资建议**。历史回测结果不代表未来收益；股市有风险，投资须谨慎。行情、股本与财务数据准确性以对应数据源官方披露为准。

## 📄 上游署名与许可

- 本仓库 `flyme8899/Little-A-Stock`（**Little A Stock / 小A看盘**）为开源项目 **[shy3130/tick-stock-panel](https://github.com/shy3130/tick-stock-panel)**（MIT License）的独立硬分叉演进版本，遵循原项目 **[MIT License](./LICENSE)**（`© tick-stock-panel contributors`）并保留完整上游署名与治理边界（见 [docs/fork-governance.md](./docs/fork-governance.md)）。
- 决策工作台只读引用 **[ZhuLinsen/daily_stock_analysis](https://github.com/ZhuLinsen/daily_stock_analysis)**（MIT License，Copyright (c) 2026 ZhuLinsen），源码快照与许可文件冻结于 `vendor/daily_stock_analysis/`，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- 外部数据服务说明：[TickFlow](https://tickflow.org/auth/register?ref=V3KDKGXPEA)、[fuyao](https://fuyao.aicubes.cn/docs/api-reference/) 需遵循各自服务条款；可选插件 [stock-sdk](https://stock-sdk.linkdiary.cn) 遵循其 ISC 协议。

---

<div align="center">

**[⬆️ 回到顶部](#-little-a-stock小a看盘)**

</div>

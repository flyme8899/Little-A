<div align="center">

# <picture><source media="(prefers-color-scheme: dark)" srcset="brand/little-a-logo-dark.svg"><img src="brand/little-a-logo.svg" width="32" alt="Little A（小A看盘）Logo"></picture> Little A（小A看盘）

<br/>

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)](./LICENSE)
[![Engine: Polars](https://img.shields.io/badge/Engine-Polars-6f42c1?style=for-the-badge)](https://pola.rs/)
[![Open API](https://img.shields.io/badge/Open_API-61_%E7%AB%AF%E7%82%B9-00b386?style=for-the-badge)](./docs/open-platform-plan.md)
[![MCP](https://img.shields.io/badge/MCP-12_%E5%B7%A5%E5%85%B7-7c3aed?style=for-the-badge)](./mcp-server/README.md)

[![Test: Backend + Frontend](https://github.com/flyme8899/Little-A/actions/workflows/ci.yml/badge.svg)](https://github.com/flyme8899/Little-A/actions/workflows/ci.yml)
[![Build: Docker CI](https://github.com/flyme8899/Little-A/actions/workflows/docker.yml/badge.svg)](https://github.com/flyme8899/Little-A/actions/workflows/docker.yml)

**自托管的 A 股投研工作台 —— 支持行情看板、条件选股、异动监控、个股分析、盘后复盘与量化回测**

`行情看板` · `条件选股` · `异动监控` · `个股分析` · `盘后复盘` · `量化回测` · `AI 助手` · `Open API / MCP`

<table>
<tr><td align="center"><big><b>61</b></big><br/><sub>开放 API 端点</sub></td>
<td align="center"><big><b>6</b></big><br/><sub>Token 权限档</sub></td>
<td align="center"><big><b>12</b></big><br/><sub>MCP 工具</sub></td>
<td align="center"><big><b>8500+</b></big><br/><sub>后端与前端测试守护</sub></td>
<td align="center"><big><b>ms 级</b></big><br/><sub>全市场策略扫描</sub></td>
<td align="center"><big><b>1 容器</b></big><br/><sub>本地 Parquet 零外部库</sub></td></tr>
</table>

**[✨ 已具备功能](#-已具备功能)** · **[🗺️ 规划与演进路线](#️-规划与演进路线)** · **[📸 界面预览](#-界面预览)** · **[🏗️ 架构](#️-架构)** · **[🚀 快速上手](#-快速上手)** · **[📚 完整文档](#-完整文档)** · **[📄 上游来源与许可](#-上游来源与许可)**

</div>

---

> [!IMPORTANT]
> 本项目为自托管的本地 A 股投研与量化研究工作台，**仅供学习与研究使用，不构成任何投资建议**。所有交易决策与执行须由使用者人工确认；A 股行情口径遵循红涨绿跌。数据源已插件化，使用第三方数据时请遵守对应服务商条款。

---

## 💡 定位与特点

**Little A（小A看盘）** 面向本地自托管的 A 股投研工作流，围绕「统一数据口径 + 可验证研究 + 盘中/盘后风控闭环」构建：

| 常见投研痛点 | Little A（小A看盘）的解法 |
| :--- | :--- |
| 数据源绑死，换一家就要重写整套拉数代码 | **能力路由矩阵**：多类数据集按源能力独立路由，换源不换指标与回测口径 |
| 选股、回测、监控口径不一致，容易引入未来函数 | 全站统一 **enriched 口径** + 严格 PIT 股本双模式（`display_compat` / `strict_pit`）+ 分钟覆盖整日一致口径守卫 |
| 盘中封单与放量异动易误报 | **封单与量额边界守卫**：涨跌停双向确认、开板清旧、日内量额单调高水位、NaN/缺额/阈值严格拦截 + 实时弹窗与推送 |
| 跨页面找数据繁琐 | **AI 对话助手**：21 个只读查询工具 + 4 个须确认动作工具，工具足迹逐条可展开核对 |
| 想对接自有脚本或 AI 客户端只能抓页面 | **Open API + MCP**：61 个契约化端点、6 档 Token 权限、SSE 事件流与 12 个 MCP 工具 |
| 云端平台数据无法完全留在本地 | **本地自托管**：Parquet + DuckDB 文件型存储，Docker Compose 或本地 Dev 即可运行 |

---

## ✨ 已具备功能

> 本节仅列出当前 `main` 分支已经落地的功能能力；尚未接入主仓或仍在方案/验证阶段的事项已单独归入下一节「规划与演进路线」。

<table>
<tr>
<td width="33.3%" valign="top">

**📊 行情看板与自选**<br/>市场情绪、涨跌/成交额榜、概念行业领涨与 12 列可自定义拖拽布局；自选多分组管理

</td>
<td width="33.3%" valign="top">

**🔍 条件选股与策略引擎**<br/>多源条件选股（含快照绑定与事后偏差提示）、28+ 内置策略、Polars 毫秒级全市场扫描

</td>
<td width="33.3%" valign="top">

**🚨 异动与实时监控中心**<br/>竞价/盘中/偏移三类异动、封单与量额放量守卫、四类规则、语音播报与推送通知

</td>
</tr>
<tr>
<td width="33.3%" valign="top">

**📈 个股分析与财务**<br/>日 K 与 9 类关键价位、本地筹码参考、财务多源 PIT 合并与 AI 四维解读

</td>
<td width="33.3%" valign="top">

**📝 盘后复盘与连板梯队**<br/>历史与当日隔离的盘后复盘、连板/连跌梯队统计、市场情绪周期 6 阶段与板块轮动

</td>
<td width="33.3%" valign="top">

**🧪 量化因子与策略回测**<br/>因子检验/DSL 编辑器/组合、策略与分钟回测（T+1/费用/滑点/严格 PIT 股本）、样本外挖掘

</td>
</tr>
<tr>
<td width="33.3%" valign="top">

**🧭 决策工作台（DSA 扩展）**<br/>隔离挂载的只读决策仪表盘、研报、情报、多市场视图与独立审计徽章

</td>
<td width="33.3%" valign="top">

**🧠 AI 对话助手（扩展）**<br/>悬浮球 / ⌘K 呼出，21 查询 + 4 确认卡动作，逐字流式输出与工具足迹核对

</td>
<td width="33.3%" valign="top">

**🌐 Open API + MCP + 数据中心**<br/>61 端点契约、6 档 Token、12 MCP 工具、全量数据健康与分钟覆盖校验

</td>
</tr>
</table>

<details>
<summary><b>📦 已具备页面与模块明细（点开查看）</b></summary>

- **行情与总览**：看板（`/`，12 列可拖拽自定义布局与跨设备同步）、自选（`/watchlist`，M:N 分组）、指数（`/indices`）、资金流向（`/fund-flow`）、热门事件（`/hot-events`）。
- **选股与研究**：选股（`/stock-picker`）、策略（`/screener`）、因子（`/factors`，含检验/因子库/DSL 编辑器/组合/挖掘）、回测（`/backtest`，含策略回测、严格 PIT 股本模式、鲁棒性验证与候选复测）。
- **个股与市场**：个股分析（`/stock-analysis`）、财务分析（`/financials`）、板块分析（`/sector-analysis`）、市场环境（`/regime`）、连板梯队（`/limit-ladder`）。
- **监控、模拟与复盘**：监控中心（`/monitor`）、异动监控（`/abnormal`）、持仓提醒（`/lots`）、模拟盘（`/paper`）、信号库（`/signals`）、复盘（`/review`，历史态与今日情绪严格隔离）。
- **决策与扩展**：决策工作台（`/dsa`，隔离扩展模块，上游快照冻结于 `vendor/daily_stock_analysis/`）、AI 对话助手（`layout.navigation.extra` 插槽扩展，删目录即卸载）、自定义扩展分析页（`/analysis/:menuId`）。
- **数据与系统**：数据中心（`/data`，覆盖日 K / Enriched / 分钟 K 整日口径与缺口校验 / 财务同步）、设置（`/settings`，数据源能力路由、AI 配置、监控推送、开放接口 Token、菜单与系统偏好）。

</details>

---

## 🗺️ 规划与演进路线

> 以下项目处于设计定稿或分阶段验证状态，**尚未接入当前默认生产界面**，按独立小 PR 与开关逐阶段验收，绝不混同于已上线能力：

| 方向 | 规划内容 | 当前状态 |
| :--- | :--- | :--- |
| **《小A看盘》V9 界面重整** | 分四批渐进演进：S1 十一工作区导航壳层（默认关闭开关、一键切回经典、38 旧路由与个人布局零破坏）→ S2 只读证据卡 → S3 独立 ETF 中心（估算与实披分列、缺样本不补零）→ S4 模拟盘与观察计划硬化 | V9 离线原型与 S0 只读对照已完结；S1 待品牌小 PR 收口后启动 |
| **智能盯盘 Agent 协同（A0–A5）** | 与盘后/盘中跨日闭环联动：A0 只读能力与预算审计 → A1 确定性事件与风险状态机 → A2 脱敏单 Agent 异步只读调查（零外发持仓与隐私、失败退回规则卡）→ A3 配对影子对照 → A4 界面证据抽屉与独立审批手机触达 → A5 受控可删记忆与已验证信号 | 方案终稿已定案，待基线复盘后按批次单独审批 |
| **主仓可信度与研究底座** | 只读证据卡与合成对账小 PR、日线零成交口径只读评估、只读防泄漏科研底座独立版本演进 | 规划中，独立小改动逐项验证 |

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

## 🏗️ 架构

Little A 延续「数据工程优先」的网关居中开放单体架构：8 个核心域拥有数据与语义，5 条扩展通道只消费开放契约（删除目录即可卸载），回测与策略扫描共享 `StrategyEngine.run` 路径并通过子进程隔离重活。

```mermaid
flowchart TB
    subgraph CLIENTS["🖥️ 消费端"]
        direction LR
        UI["Little A 前端<br/>React · Vite · TS"]
        MCP["MCP 服务器<br/>12 工具 · scope 联动"]
        APPC["外部程序<br/>脚本 · 看板"]
    end

    GW{"开放网关<br/>Token · 六档 scope<br/>限流 120/min · 61 端点契约"}

    API["应用层 · ⚡ FastAPI<br/>REST · SSE 事件流"]

    subgraph CORE["核心域 · 数据与语义的所有者"]
        S1[("能力路由 · 插件化数据源<br/>enriched 分区存储<br/>Parquet · DuckDB")]
        S2["指标流水线 · 股本 PIT 守卫<br/>策略 · 因子 · 回测 · 挖掘"]
        S3["监控引擎 · 封单/量额守卫<br/>事件总线 · SSE · 认证配置"]
        S1 -->|"enriched 口径"| S2
        S2 -->|"信号 · 事件"| S3
    end

    subgraph EXT["🧩 扩展域 · 5 条接入通道 —— 只消费契约，零核心改动"]
        direction LR
        X1["数据源插件"]
        X2["扩展数据表"]
        X3["自定义策略/信号"]
        X4["前端扩展路由/插槽"]
        X5["custom 后端模块<br/>AI 助手 / DSA"]
    end

    UI -->|"密码会话"| API
    MCP -->|"Bearer + scope"| GW
    APPC -->|"Bearer + scope"| GW
    GW -->|"契约放行"| API
    API ==> S1
    S3 -.-> X3
```

### 技术栈

| 层 | 选型 |
| :--- | :--- |
| **后端** | Python 3.11+ · FastAPI · Pydantic v2 · APScheduler · sse-starlette |
| **数据与回测** | Polars（列式计算）· DuckDB（查询）· Parquet（本地存储）· 自研仓位模拟引擎 |
| **数据源（插件化）** | [TickFlow](https://tickflow.org/auth/register?ref=V3KDKGXPEA) SDK · fuyao（同花顺 REST）· 自定义 YAML / 插件源 |
| **AI（可选）** | OpenAI 兼容接口（DeepSeek / 通义 / Ollama 等） |
| **开放协议** | Open API（61 端点）· [MCP Server](./mcp-server/README.md)（12 工具，stdio） |
| **前端** | React 18 · Vite · TypeScript · Tailwind CSS · TanStack Query · Lightweight Charts · ECharts · dnd-kit |
| **部署** | Docker 单容器两阶段构建 / Docker Compose / 本地 Dev |

---

## 🌐 开放能力（Open API + MCP）

核心数据与策略能力可通过 Token 网关向外部脚本与 AI 客户端开放（管理面永不开放给 Token）：

```bash
# 调用开放接口示例（Token 前缀与现有技术标识保持兼容）
curl -H "Authorization: Bearer tsp_xxxx" \
  "http://localhost:3018/api/kline/daily?symbol=600519.SH&limit=10"
```

- 详细契约与 6 档 scope：`GET /api/openapi.json?tier=a`、[docs/open-platform-plan.md](./docs/open-platform-plan.md)
- 零依赖示例脚本：[examples/open-api/README.md](./examples/open-api/README.md)
- MCP 客户端接入：[mcp-server/README.md](./mcp-server/README.md)

---

## 🚀 快速上手

### 1. 克隆本仓库

```bash
git clone https://github.com/flyme8899/Little-A.git
cd Little-A
cp .env.example .env
```

按需在 `.env` 中填入常用配置（也可启动后在「设置」页配置）：

```ini
TICKFLOW_API_KEY=              # 留空 = None 模式（历史日 K 免费）；填 Key 解锁更多能力
AI_API_KEY=                    # 留空 = 关闭 AI；填 Key 启用 AI 分析与对话助手
PORT=3018                      # 后端服务端口
```

> 完整环境变量、访问密码与安全配置见 [docs/configuration.md](./docs/configuration.md) 与 [docs/deploy-password.md](./docs/deploy-password.md)。

### 2. 启动方式

| 方式 | 适用场景 | 前置要求 |
| :--- | :--- | :--- |
| **A · Docker Compose 本地构建（推荐）** | 完整运行本仓 `Little-A` 代码与挂载配置 | Docker / Docker Compose |
| **B · 本地 Dev 模式** | 日常二次开发与前后端热重载 | Python ≥ 3.11 · Node ≥ 20 · [uv](https://docs.astral.sh/uv/) · pnpm |
| **C · 上游参考镜像** | 仅体验原上游发布版本（不含本仓硬分叉改造） | Docker |

#### 方式 A：Docker Compose（推荐）

```bash
docker compose up --build
# 启动后浏览器打开 http://localhost:3018
```

<details>
<summary><b>🐳 Compose 权限、Codex CLI 挂载与可选插件说明（点开查看）</b></summary>

- Compose 默认以非 root 用户 `APP_UID` / `APP_GID`（默认 `1000:1000`）运行 `app` 与 `dsa` 服务；若历史 `data/` 目录曾由 root 写入，请先调整目录属主（例如 `sudo chown -R 1000:1000 data`），详情见 [docs/deployment.md](./docs/deployment.md)。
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

如需对照原上游项目发布版，可参考上游 `shy3130/tick-stock-panel` 发布的容器镜像 `ghcr.io/shy3130/tick-stock-panel:latest`（不含本仓 `flyme8899/Little-A` 的独立改动与修复）；本仓代码部署请以方式 A / B 为准。详见 [docs/deployment.md](./docs/deployment.md)。

### 3. 首次使用步骤

1. 打开 <http://localhost:3018>（或 Dev 前端 <http://localhost:3011>），按引导完成初始化；
2. 进入 **设置 → 数据源** 点击 **重新检测**，确认当前能力路由矩阵；
3. 在 **数据中心** 或 **设置** 运行盘后管道，拉取本地日 K 并构建 `enriched` 数据；
4. 在 **自选 / 选股 / 监控中心 / 回测 / 复盘** 中开展日常投研；配置 AI Key 后可用悬浮球或 `⌘K / Ctrl+K` 呼出 **AI 对话助手**。

---

## 📚 完整文档

| 文档 | 内容 |
| :--- | :--- |
| [docs/fork-governance.md](./docs/fork-governance.md) | 硬分叉治理、扩展边界与单项移植检查清单 |
| [docs/deployment.md](./docs/deployment.md) | 部署方式（Dev / Docker）、老 CPU 兼容与升级说明 |
| [docs/configuration.md](./docs/configuration.md) | `.env` 配置项详解（数据源、AI、端口、密码、数据目录） |
| [docs/deploy-password.md](./docs/deploy-password.md) | 公网与多人访问密码配置说明 |
| [docs/features.md](./docs/features.md) | 各功能模块详细说明 |
| [docs/open-platform-plan.md](./docs/open-platform-plan.md) | 开放平台架构、Token 权限体系与 61 端点契约 |
| [docs/dsa-integration.md](./docs/dsa-integration.md) | 决策工作台集成边界与只读契约 |
| [docs/strategy.md](./docs/strategy.md) / [docs/mining.md](./docs/mining.md) | 策略体系、因子挖掘口径与防泄漏边界 |
| [docs/custom-data-source.md](./docs/custom-data-source.md) | 自定义数据源接入与能力路由契约 |
| [mcp-server/README.md](./mcp-server/README.md) | MCP 服务器接入与工具清单 |
| [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) | 第三方源码快照与开源许可声明 |

---

## ⚠️ 免责声明

本项目仅供**学习与量化研究**，**不构成任何投资建议**。历史回测结果不代表未来收益；A 股有风险，入市需谨慎。行情与财务数据准确性以对应数据源官方为准。

## 📄 上游来源与许可

- 本仓库 `flyme8899/Little-A`（**Little A / 小A看盘**）为开源项目 **[shy3130/tick-stock-panel](https://github.com/shy3130/tick-stock-panel)**（MIT License）的独立硬分叉演进版本，遵循原项目 **[MIT License](./LICENSE)**（`© tick-stock-panel contributors`）并保留完整上游署名与治理边界（见 [docs/fork-governance.md](./docs/fork-governance.md)）。
- 决策工作台只读引用 **[ZhuLinsen/daily_stock_analysis](https://github.com/ZhuLinsen/daily_stock_analysis)**（MIT License，Copyright (c) 2026 ZhuLinsen），源码快照与许可文件冻结于 `vendor/daily_stock_analysis/`，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- 外部数据服务说明：[TickFlow](https://tickflow.org/auth/register?ref=V3KDKGXPEA)、[fuyao](https://fuyao.aicubes.cn/docs/api-reference/) 需遵循各自服务条款；可选插件 [stock-sdk](https://stock-sdk.linkdiary.cn) 遵循其 ISC 协议。

---

<div align="center">

**[⬆️ 回到顶部](#-little-a小a看盘)**

</div>

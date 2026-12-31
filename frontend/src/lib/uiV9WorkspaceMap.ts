// Auto-generated from V9-S0 R2 locked matrix (v9-s0-mapping-matrix.json SHA 68BB0DDD...).
// Pure static navigation mapping to existing BrowserRouter routes. Zero new pages, zero synthetic data.

export interface V9SubNavItem {
  key: string
  label: string
  to: string
  mergedFromLabels: string[]
}

export interface V9WorkspaceNavGroup {
  workspaceIndex: number
  label: string
  /** 桌面 rail 收起态两字简称（ETF/DSA 用英文缩写），保证 10 个工作区互不重复。 */
  shortLabel: string
  defaultTo: string | null
  children: V9SubNavItem[]
}

export interface V9NavCategoryGroup {
  label: string
  workspaces: V9WorkspaceNavGroup[]
}

export interface S1VisibleNavTree {
  groups: V9NavCategoryGroup[]
  workspaces: V9WorkspaceNavGroup[]
  allChildren: V9SubNavItem[]
}

export const V9_NAV_CATEGORY_ORDER = ['行情工作台', '研究复盘', '工具与服务'] as const

/** 6 项延期功能标签：在侧栏、更多抽屉、功能地图与任何快捷入口一致过滤。 */
export const V9_DEFERRED_FEATURE_LABELS: readonly string[] = [
  '全景排行', '热门ETF', '风格监测', '对比与组合', '数据覆盖', '做T提醒',
]

/** 写副作用调试页标签（/dev）：S1 壳层全渠道不挂入口。 */
export const V9_HIDDEN_SHELL_LABELS: readonly string[] = ['系统诊断']

export const V9_VALID_SETTINGS_TABS: readonly string[] = [
  'data-sources', 'ai', 'monitoring', 'ext-pages', 'timeout', 'menus', 'api-tokens', 'system', 'password',
]

export const V9_DSA_SECTIONS: readonly string[] = [
  'dashboard', 'reports', 'intelligence', 'markets', 'screening', 'etf', 'chat', 'bot',
  'schedule', 'alerts', 'signals', 'portfolio', 'backtest', 'import', 'settings',
]

/** main 既有 38 条已注册真实路由路径（37 核心 + /dsa 扩展路由）。 */
export const S1_REGISTERED_ROUTE_PATHS: readonly string[] = [
  "/onboarding",
  "/login",
  "/",
  "/overview",
  "/analysis",
  "/analysis/:menuId",
  "/sector-analysis",
  "/concept-analysis",
  "/industry-analysis",
  "/stock-analysis",
  "/review",
  "/watchlist",
  "/stock-picker",
  "/screener",
  "/backtest",
  "/factors",
  "/mining",
  "/financials",
  "/data",
  "/monitor",
  "/lots",
  "/paper",
  "/signals",
  "/limit-ladder",
  "/indices",
  "/regime",
  "/hot-events",
  "/theme-board",
  "/fund-flow",
  "/abnormal",
  "/branding",
  "/settings",
  "/help",
  "/dev",
  "/settings/keys",
  "/settings/ai",
  "/settings/queries",
  "/dsa",
]

/** 校验单个深链目标是否为合法已接入主仓路由（白名单参数约束）。 */
export function isValidS1NavTarget(to: string): boolean {
  if (!to.startsWith('/') || to.includes('#/')) return false
  const qIdx = to.indexOf('?')
  const path = qIdx >= 0 ? to.slice(0, qIdx) : to
  if (path === '/dev' || path.startsWith('/dev?')) return false
  // S3a 新增 /etf 路由（独立白名单，保持 S1_REGISTERED_ROUTE_PATHS 38 条常量不变以兼容 S1 断言）
  if (!S1_REGISTERED_ROUTE_PATHS.includes(path) && path !== '/etf' && path !== '/news-hub-v2') return false
  if (qIdx < 0) return true
  const params = new URLSearchParams(to.slice(qIdx + 1))
  if (path === '/settings') {
    for (const [k, v] of params.entries()) {
      if (k !== 'tab' || !V9_VALID_SETTINGS_TABS.includes(v)) return false
    }
    return true
  }
  if (path === '/dsa') {
    let hasSection = false
    for (const [k, v] of params.entries()) {
      if (k === 'section') { if (!V9_DSA_SECTIONS.includes(v)) return false; hasSection = true }
      else if (k !== 'code') return false
    }
    return hasSection
  }
  return true
}

/** 判断给定真实 URL 下某个映射项是否处于激活态（pathname 精确 + 指定 query 参数匹配）。 */
export function isV9ItemTargetActive(to: string, pathname: string, search: string): boolean {
  const qIdx = to.indexOf('?')
  const path = qIdx >= 0 ? to.slice(0, qIdx) : to
  if (pathname !== path) return false
  if (qIdx < 0) return true
  const want = new URLSearchParams(to.slice(qIdx + 1))
  const cur = new URLSearchParams(search)
  for (const [k, v] of want.entries()) {
    if (cur.get(k) !== v) return false
  }
  return true
}

const RAW_CATEGORIES: { label: string; workspaces: V9WorkspaceNavGroup[] }[] = [
  {
    label: "行情工作台",
    workspaces: [
      {
        workspaceIndex: 0,
        label: "今日看板",
        shortLabel: "今日",
        defaultTo: "/",
        children: [
          { key: "0:/", label: "全景", to: "/", mergedFromLabels: ["全景"] },
          { key: "0:/indices", label: "指数", to: "/indices", mergedFromLabels: ["指数"] },
          { key: "0:/sector-analysis?focus=concept", label: "板块分析", to: "/sector-analysis?focus=concept", mergedFromLabels: ["板块分析"] },
          { key: "0:/regime", label: "市场环境", to: "/regime", mergedFromLabels: ["市场环境"] },
          { key: "0:/limit-ladder", label: "连板梯队", to: "/limit-ladder", mergedFromLabels: ["连板梯队"] },
          { key: "0:/fund-flow", label: "资金流向", to: "/fund-flow", mergedFromLabels: ["资金流向"] },
          { key: "0:/hot-events", label: "热门事件", to: "/hot-events", mergedFromLabels: ["热门事件"] },
          { key: "0:/abnormal", label: "异动监控", to: "/abnormal", mergedFromLabels: ["异动监控"] },
          { key: "0:/settings?tab=menus", label: "组件管理", to: "/settings?tab=menus", mergedFromLabels: ["组件管理"] },
        ],
      },
      {
        workspaceIndex: 6,
        label: "ETF 中心",
        shortLabel: "ETF",
        defaultTo: "/fund-flow",
        children: [
          { key: "6:/fund-flow", label: "份额与资金", to: "/fund-flow", mergedFromLabels: ["份额与资金"] },
          { key: "6:/dsa?section=etf", label: "ETF轮动", to: "/dsa?section=etf", mergedFromLabels: ["ETF轮动"] },
        ],
      },
      {
        workspaceIndex: 1,
        label: "个股研究",
        shortLabel: "个股",
        defaultTo: "/stock-analysis",
        children: [
          { key: "1:/stock-analysis", label: "行情与笔记（含技术与筹码/消息与研报）", to: "/stock-analysis", mergedFromLabels: ["行情与笔记", "技术与筹码", "消息与研报"] },
          { key: "1:/watchlist", label: "自选管理", to: "/watchlist", mergedFromLabels: ["自选管理"] },
          { key: "1:/financials", label: "财务分析", to: "/financials", mergedFromLabels: ["财务分析"] },
        ],
      },
      {
        workspaceIndex: 3,
        label: "选股中心",
        shortLabel: "选股",
        defaultTo: "/stock-picker",
        children: [
          { key: "3:/screener", label: "条件筛选（含策略中心）", to: "/screener", mergedFromLabels: ["条件筛选", "策略中心"] },
          { key: "3:/stock-picker", label: "多源选股（含快照变动）", to: "/stock-picker", mergedFromLabels: ["多源选股", "快照变动"] },
        ],
      },
      {
        workspaceIndex: 2,
        label: "盯盘风险",
        shortLabel: "盯盘",
        defaultTo: "/monitor",
        children: [
          { key: "2:/lots", label: "持仓提醒（含持仓批次）", to: "/lots", mergedFromLabels: ["持仓提醒", "持仓批次"] },
          { key: "2:monitor-rules", label: "规则管理", to: "/monitor", mergedFromLabels: ["规则管理"] },
          { key: "2:/monitor", label: "触发记录（含买卖信号）", to: "/monitor", mergedFromLabels: ["触发记录", "买卖信号"] },
        ],
      },
    ],
  },
  {
    label: "研究复盘",
    workspaces: [
      {
        workspaceIndex: 4,
        label: "盘后复盘",
        shortLabel: "复盘",
        defaultTo: "/review",
        children: [
          { key: "4:/review", label: "每日复盘（含龙虎榜/历史档案）", to: "/review", mergedFromLabels: ["每日复盘", "龙虎榜", "历史档案"] },
          { key: "4:/theme-board", label: "复盘板", to: "/theme-board", mergedFromLabels: ["复盘板"] },
        ],
      },
      {
        workspaceIndex: 5,
        label: "量化研究",
        shortLabel: "量化",
        defaultTo: "/backtest",
        children: [
          { key: "5:/backtest?tab=strategy", label: "策略回测（含候选方案）", to: "/backtest?tab=strategy", mergedFromLabels: ["策略回测", "候选方案"] },
          { key: "5:/factors?tab=inspect", label: "因子研究", to: "/factors?tab=inspect", mergedFromLabels: ["因子研究"] },
          { key: "5:/signals", label: "信号库", to: "/signals", mergedFromLabels: ["信号库"] },
          { key: "5:/backtest?tab=robustness", label: "稳健性验证", to: "/backtest?tab=robustness", mergedFromLabels: ["稳健性验证"] },
        ],
      },
      {
        workspaceIndex: 7,
        label: "DSA 决策",
        shortLabel: "DSA",
        defaultTo: "/dsa?section=dashboard",
        children: [
          { key: "7:/dsa?section=dashboard", label: "决策仪表盘", to: "/dsa?section=dashboard", mergedFromLabels: ["决策仪表盘"] },
          { key: "7:/dsa?section=reports", label: "个股研报", to: "/dsa?section=reports", mergedFromLabels: ["个股研报"] },
          { key: "7:/dsa?section=intelligence", label: "情报", to: "/dsa?section=intelligence", mergedFromLabels: ["情报"] },
          { key: "7:/dsa?section=markets", label: "多市场", to: "/dsa?section=markets", mergedFromLabels: ["多市场"] },
          { key: "7:/dsa?section=screening", label: "多市场选股", to: "/dsa?section=screening", mergedFromLabels: ["多市场选股"] },
          { key: "7:/dsa?section=etf", label: "ETF轮动", to: "/dsa?section=etf", mergedFromLabels: ["ETF轮动"] },
          { key: "7:/dsa?section=chat", label: "问股", to: "/dsa?section=chat", mergedFromLabels: ["问股"] },
          { key: "7:/dsa?section=bot", label: "机器人", to: "/dsa?section=bot", mergedFromLabels: ["机器人"] },
          { key: "7:/dsa?section=schedule", label: "定时推送", to: "/dsa?section=schedule", mergedFromLabels: ["定时推送"] },
          { key: "7:/dsa?section=alerts", label: "决策预警", to: "/dsa?section=alerts", mergedFromLabels: ["决策预警"] },
          { key: "7:/dsa?section=signals", label: "决策信号", to: "/dsa?section=signals", mergedFromLabels: ["决策信号"] },
          { key: "7:/dsa?section=portfolio", label: "持仓风险", to: "/dsa?section=portfolio", mergedFromLabels: ["持仓风险"] },
          { key: "7:/dsa?section=backtest", label: "决策回测", to: "/dsa?section=backtest", mergedFromLabels: ["决策回测"] },
          { key: "7:/dsa?section=import", label: "智能导入", to: "/dsa?section=import", mergedFromLabels: ["智能导入"] },
          { key: "7:/dsa?section=settings", label: "用量配置", to: "/dsa?section=settings", mergedFromLabels: ["用量配置"] },
        ],
      },
      {
        workspaceIndex: 8,
        label: "模拟盘",
        shortLabel: "模拟",
        defaultTo: "/paper",
        children: [
          { key: "8:/paper", label: "账户对比（含模拟委托/成交记录）", to: "/paper", mergedFromLabels: ["账户对比", "模拟委托", "成交记录"] },
        ],
      },
    ],
  },
  {
    label: "工具与服务",
    workspaces: [
      {
        workspaceIndex: 9,
        label: "数据与系统",
        shortLabel: "数据",
        defaultTo: "/data",
        children: [
          { key: "9:/data", label: "数据中心（含同步历史）", to: "/data", mergedFromLabels: ["数据中心", "同步历史"] },
          { key: "9:/settings?tab=ext-pages", label: "扩展分析", to: "/settings?tab=ext-pages", mergedFromLabels: ["扩展分析"] },
          { key: "9:/settings", label: "设置", to: "/settings", mergedFromLabels: ["设置"] },
          { key: "9:/help", label: "使用说明", to: "/help", mergedFromLabels: ["使用说明"] },
          { key: "9:/branding", label: "品牌预览", to: "/branding", mergedFromLabels: ["品牌预览"] },
          { key: "9:/onboarding", label: "初始化", to: "/onboarding", mergedFromLabels: ["初始化"] },
          { key: "9:/login", label: "登录", to: "/login", mergedFromLabels: ["登录"] },
        ],
      },
    ],
  },
]

function isAllowedSubItem(item: V9SubNavItem): boolean {
  if (V9_DEFERRED_FEATURE_LABELS.includes(item.label)) return false
  if (V9_HIDDEN_SHELL_LABELS.includes(item.label)) return false
  for (const orig of item.mergedFromLabels) {
    if (V9_DEFERRED_FEATURE_LABELS.includes(orig) || V9_HIDDEN_SHELL_LABELS.includes(orig)) return false
  }
  return isValidS1NavTarget(item.to)
}

/**
 * S1 壳层唯一导航数据源：侧栏、移动端「更多」抽屉与「功能地图」总览统一消费此函数。
 * 纯函数、无 IO、无合成数据；全渠道一致过滤 6 项 DEFER 与系统诊断(/dev)。
 */
export function getS1VisibleNavTree(): S1VisibleNavTree {
  const groups: V9NavCategoryGroup[] = RAW_CATEGORIES.map(g => ({
    label: g.label,
    workspaces: g.workspaces.map(w => ({
      ...w,
      children: w.children.filter(isAllowedSubItem).map(c => ({ ...c, mergedFromLabels: [...c.mergedFromLabels] })),
    })),
  }))
  const workspaces = groups.flatMap(g => g.workspaces)
  const allChildren = workspaces.flatMap(w => w.children)
  return { groups, workspaces, allChildren }
}

/** S3a ETF 中心（盘后日频）在 ON 态额外露出的 ETF 工作区入口（OFF 态 0 露出）。 */
export const ETF_CENTER_V9_NAV_ITEM: V9SubNavItem = {
  key: '6:/etf',
  label: 'ETF 中心（盘后日频）',
  to: '/etf',
  mergedFromLabels: ['ETF 中心（盘后日频）'],
}

/** 资讯工作台（默认 OFF）在 ON 态露出的独立导航入口，不并入冻结的 S1 常量。 */
export const NEWS_HUB_V2_V9_NAV_ITEM: V9SubNavItem = {
  key: '0:/news-hub-v2',
  label: '资讯工作台',
  to: '/news-hub-v2',
  mergedFromLabels: ['资讯工作台'],
}

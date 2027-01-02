import {
  getS1VisibleNavTree,
  isValidS1NavTarget,
  isV9ItemTargetActive,
  V9_DSA_SECTIONS,
} from './uiV9WorkspaceMap'

/**
 * UX-5（PR-UX5-1）单一权威导航 Manifest 与五大场景树（纯数据模块，零 React / 零 IO）。
 *
 * 数学守恒：
 * - 45 个规范 `canonicalTo`（16 primary + 4 secondary + 2 contextual + 15 dsa_section + 3 utility + 5 command_only）
 *   + 2 个 `feature_gated`（`/etf`、`/news-hub-v2`）= 47 个 `UX_NAV_MANIFEST` 条目。
 * - 3 处去重合并（`/fund-flow` 合并份额与资金、`/monitor` 合并规则管理、`/dsa?section=etf` 合并 ETF 轮动）
 *   通过 canonical 条目的 `mergedSourceKeys` 吸收 3 个额外 S1 源 key，使全部 S1 源 key 并集 = 精确 48/48 且 0 重复。
 * - `/dev` 永不进入 Manifest / 场景树 / 命令 allowlist；动态 `/analysis/:menuId` 强制 `^[a-zA-Z0-9_-]+$` 校验。
 */
export type UxSceneId = 'today' | 'market' | 'discover' | 'review' | 'execute'

export type UxNavTier =
  | 'primary'
  | 'secondary'
  | 'contextual'
  | 'feature_gated'
  | 'dsa_section'
  | 'utility'
  | 'command_only'

export type UxNavSceneRef = UxSceneId | 'dsa' | 'system'
export type UxFeatureFlagKey = 'etfCenter' | 'newsHubV2'

export interface UxNavManifestEntry {
  id: string
  canonicalTo: string
  label: string
  tier: UxNavTier
  sceneId: UxNavSceneRef
  iconKey: string
  featureFlag?: UxFeatureFlagKey
  mergedSourceKeys: string[]
  sourceLabels: string[]
  commandAliases: string[]
}

export interface UxSceneNavItem {
  /** 兼容旧消费者：`key === id`，`to === canonicalTo`。 */
  key: string
  id: string
  canonicalTo: string
  to: string
  label: string
  tier: UxNavTier | 'dynamic'
  sceneId: string
  iconKey: string
  featureFlag?: UxFeatureFlagKey
  mergedSourceKeys: string[]
  sourceLabels: string[]
  commandAliases: string[]
}

export interface UxSceneNavGroup {
  id: UxSceneId
  label: string
  defaultTo: string
  iconKey: UxSceneId
  /** 该场景全部已知条目（primary/secondary/contextual/feature_gated 与 dynamic 后缀项），供渲染与底栏高亮共用。 */
  items: UxSceneNavItem[]
}

export interface UxSceneNavTree {
  scenes: UxSceneNavGroup[]
  allItems: UxSceneNavItem[]
}

export interface UxAnalysisMenuOption {
  id: string
  label: string
  visible?: boolean
}

export interface UxNavCapabilities {
  etfCenter: boolean
  newsHubV2: boolean
  analysisMenus?: readonly UxAnalysisMenuOption[]
}

export interface UxCommandCandidate {
  id: string
  label: string
  to: string
  sceneLabel: string
  keywords: string[]
}

export const UX_SCENE_ORDER: readonly UxSceneId[] = ['today', 'market', 'discover', 'review', 'execute']

export const UX_SCENE_META: Readonly<Record<UxSceneId, { label: string; defaultTo: string }>> = {
  today: { label: '今日', defaultTo: '/' },
  market: { label: '看盘', defaultTo: '/stock-analysis' },
  discover: { label: '发现', defaultTo: '/stock-picker' },
  review: { label: '复盘', defaultTo: '/review' },
  execute: { label: '执行', defaultTo: '/monitor' },
}

export const UX_SAFE_ANALYSIS_SLUG = /^[a-zA-Z0-9_-]+$/

export function isSafeAnalysisMenuId(id: string): boolean {
  return UX_SAFE_ANALYSIS_SLUG.test(id) && !id.includes('/')
}

export const UX_DSA_ENTRY = {
  id: 'dsa-entry',
  label: 'DSA 决策助手',
  to: '/dsa?section=dashboard',
} as const

interface CanonicalSeed {
  id: string
  canonicalTo: string
  label: string
  tier: UxNavTier
  sceneId: UxNavSceneRef
  iconKey: string
  sourceKeys: string[]
  aliases?: string[]
  extraSourceLabels?: string[]
  featureFlag?: UxFeatureFlagKey
}

const CANONICAL_SEEDS: readonly CanonicalSeed[] = [
  // 16 primary —— 今日 2
  { id: 'today-dashboard', canonicalTo: '/', label: '今日驾驶舱', tier: 'primary', sceneId: 'today', iconKey: 'IconDashboard', sourceKeys: ['0:/'], aliases: ['jr', 'jsc', 'home'] },
  { id: 'today-indices', canonicalTo: '/indices', label: '大盘指数', tier: 'primary', sceneId: 'today', iconKey: 'IconIndices', sourceKeys: ['0:/indices'], aliases: ['dp', 'zs'] },
  // 看盘 6
  { id: 'market-stock-analysis', canonicalTo: '/stock-analysis', label: '个股图表', tier: 'primary', sceneId: 'market', iconKey: 'IconStockFocus', sourceKeys: ['1:/stock-analysis'], aliases: ['gg', 'kx', 'tuxing'] },
  { id: 'market-watchlist', canonicalTo: '/watchlist', label: '自选股', tier: 'primary', sceneId: 'market', iconKey: 'IconWatchlist', sourceKeys: ['1:/watchlist'], aliases: ['zx', 'zixuan'] },
  { id: 'market-sector', canonicalTo: '/sector-analysis?focus=concept', label: '板块分析', tier: 'primary', sceneId: 'market', iconKey: 'IconConcept', sourceKeys: ['0:/sector-analysis?focus=concept'], aliases: ['bk', 'bankuai'] },
  { id: 'market-fund-flow', canonicalTo: '/fund-flow', label: '资金流向', tier: 'primary', sceneId: 'market', iconKey: 'IconFund', sourceKeys: ['0:/fund-flow', '6:/fund-flow'], aliases: ['zj', 'zijin'], extraSourceLabels: ['份额与资金', '基金份额'] },
  { id: 'market-limit-ladder', canonicalTo: '/limit-ladder', label: '连板梯队', tier: 'primary', sceneId: 'market', iconKey: 'IconLadder', sourceKeys: ['0:/limit-ladder'], aliases: ['lb', 'lianban'] },
  { id: 'market-abnormal', canonicalTo: '/abnormal', label: '异动监控', tier: 'primary', sceneId: 'market', iconKey: 'IconAlert', sourceKeys: ['0:/abnormal'], aliases: ['yd', 'yidong'] },
  // 发现 2
  { id: 'discover-stock-picker', canonicalTo: '/stock-picker', label: '多源选股', tier: 'primary', sceneId: 'discover', iconKey: 'IconPicker', sourceKeys: ['3:/stock-picker'], aliases: ['xg', 'duoyuan'] },
  { id: 'discover-screener', canonicalTo: '/screener', label: '条件筛选', tier: 'primary', sceneId: 'discover', iconKey: 'IconStrategy', sourceKeys: ['3:/screener'], aliases: ['sx', 'shaixuan'] },
  // 复盘 3
  { id: 'review-daily', canonicalTo: '/review', label: '每日复盘', tier: 'primary', sceneId: 'review', iconKey: 'IconReview', sourceKeys: ['4:/review'], aliases: ['fp', 'fupan'] },
  { id: 'review-theme-board', canonicalTo: '/theme-board', label: '复盘板', tier: 'primary', sceneId: 'review', iconKey: 'IconReview', sourceKeys: ['4:/theme-board'], aliases: ['fpb', 'zt'] },
  { id: 'review-factors', canonicalTo: '/factors?tab=inspect', label: '因子研究', tier: 'primary', sceneId: 'review', iconKey: 'IconFactors', sourceKeys: ['5:/factors?tab=inspect'], aliases: ['yz', 'factor'] },
  // 执行 3
  { id: 'execute-monitor', canonicalTo: '/monitor', label: '盯盘监控', tier: 'primary', sceneId: 'execute', iconKey: 'IconMonitor', sourceKeys: ['2:/monitor', '2:monitor-rules'], aliases: ['jk', 'monitor', '规则管理', '触发记录'] },
  { id: 'execute-lots', canonicalTo: '/lots', label: '持仓提醒', tier: 'primary', sceneId: 'execute', iconKey: 'IconLots', sourceKeys: ['2:/lots'], aliases: ['cc', 'lots'] },
  { id: 'execute-paper', canonicalTo: '/paper', label: '模拟盘', tier: 'primary', sceneId: 'execute', iconKey: 'IconPaper', sourceKeys: ['8:/paper'], aliases: ['mn', 'paper'] },

  // 4 secondary（组底 `··· 更多` 折叠）
  { id: 'market-financials', canonicalTo: '/financials', label: '财务分析', tier: 'secondary', sceneId: 'market', iconKey: 'IconFinancials', sourceKeys: ['1:/financials'], aliases: ['cw', 'caiwu'] },
  { id: 'review-backtest', canonicalTo: '/backtest?tab=strategy', label: '策略回测', tier: 'secondary', sceneId: 'review', iconKey: 'IconBacktest', sourceKeys: ['5:/backtest?tab=strategy'], aliases: ['ht', 'backtest'] },
  { id: 'review-signals', canonicalTo: '/signals', label: '信号库', tier: 'secondary', sceneId: 'review', iconKey: 'IconSignals', sourceKeys: ['5:/signals'], aliases: ['xh', 'signal'] },
  { id: 'review-robustness', canonicalTo: '/backtest?tab=robustness', label: '稳健性验证', tier: 'secondary', sceneId: 'review', iconKey: 'IconBacktest', sourceKeys: ['5:/backtest?tab=robustness'], aliases: ['wj', 'robust'] },

  // 2 contextual（平时收命令面板，访问该路由时在「今日」下自动显现）
  { id: 'today-regime', canonicalTo: '/regime', label: '市场环境', tier: 'contextual', sceneId: 'today', iconKey: 'IconRegime', sourceKeys: ['0:/regime'], aliases: ['sc', 'regime'] },
  { id: 'today-hot-events', canonicalTo: '/hot-events', label: '热门事件', tier: 'contextual', sceneId: 'today', iconKey: 'IconHot', sourceKeys: ['0:/hot-events'], aliases: ['rm', 'hot'] },

  // 2 feature_gated（不入 mergedSourceKeys，不占 48 源配额；开关 OFF 时物理不可达）
  { id: 'feature-etf', canonicalTo: '/etf', label: 'ETF 中心', tier: 'feature_gated', sceneId: 'discover', iconKey: 'IconLadder', featureFlag: 'etfCenter', sourceKeys: [], aliases: ['etf', 'etf中心', 'ETF中心'], extraSourceLabels: ['ETF 中心（盘后日频）'] },
  { id: 'feature-news-hub', canonicalTo: '/news-hub-v2', label: '资讯工作台', tier: 'feature_gated', sceneId: 'today', iconKey: 'IconHot', featureFlag: 'newsHubV2', sourceKeys: [], aliases: ['news', 'news-hub'] },

  // 15 dsa_section（全部只在命令面板直达，侧栏合并为唯一「DSA 决策助手」入口）
  { id: 'dsa-dashboard', canonicalTo: '/dsa?section=dashboard', label: '决策仪表盘', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=dashboard'], aliases: ['dashboard', 'dsa', '决策助手'] },
  { id: 'dsa-reports', canonicalTo: '/dsa?section=reports', label: '个股研报', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=reports'], aliases: ['reports', 'dsa', '决策助手'] },
  { id: 'dsa-intelligence', canonicalTo: '/dsa?section=intelligence', label: '情报', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=intelligence'], aliases: ['intelligence', 'dsa', '决策助手'] },
  { id: 'dsa-markets', canonicalTo: '/dsa?section=markets', label: '多市场', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=markets'], aliases: ['markets', 'dsa', '决策助手'] },
  { id: 'dsa-screening', canonicalTo: '/dsa?section=screening', label: '多市场选股', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=screening'], aliases: ['screening', 'dsa', '决策助手'] },
  { id: 'dsa-etf', canonicalTo: '/dsa?section=etf', label: 'ETF轮动', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=etf', '6:/dsa?section=etf'], aliases: ['etf轮动', 'ETF轮动', 'etf', 'dsa', '决策助手'] },
  { id: 'dsa-chat', canonicalTo: '/dsa?section=chat', label: '问股', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=chat'], aliases: ['chat', 'dsa', '决策助手'] },
  { id: 'dsa-bot', canonicalTo: '/dsa?section=bot', label: '机器人', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=bot'], aliases: ['bot', 'dsa', '决策助手'] },
  { id: 'dsa-schedule', canonicalTo: '/dsa?section=schedule', label: '定时推送', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=schedule'], aliases: ['schedule', 'dsa', '决策助手'] },
  { id: 'dsa-alerts', canonicalTo: '/dsa?section=alerts', label: '决策预警', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=alerts'], aliases: ['alerts', 'dsa', '决策助手'] },
  { id: 'dsa-signals', canonicalTo: '/dsa?section=signals', label: '决策信号', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=signals'], aliases: ['signals', 'dsa', '决策助手'] },
  { id: 'dsa-portfolio', canonicalTo: '/dsa?section=portfolio', label: '持仓风险', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=portfolio'], aliases: ['portfolio', 'dsa', '决策助手'] },
  { id: 'dsa-backtest', canonicalTo: '/dsa?section=backtest', label: '决策回测', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=backtest'], aliases: ['backtest', 'dsa', '决策助手'] },
  { id: 'dsa-import', canonicalTo: '/dsa?section=import', label: '智能导入', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=import'], aliases: ['import', 'dsa', '决策助手'] },
  { id: 'dsa-settings', canonicalTo: '/dsa?section=settings', label: '用量配置', tier: 'dsa_section', sceneId: 'dsa', iconKey: 'IconMonitor', sourceKeys: ['7:/dsa?section=settings'], aliases: ['settings', 'dsa', '决策助手'] },

  // 3 utility（预览壳底部三联工具行承载，场景组内不重复）
  { id: 'utility-data', canonicalTo: '/data', label: '数据中心', tier: 'utility', sceneId: 'system', iconKey: 'IconData', sourceKeys: ['9:/data'], aliases: ['sj', 'data'] },
  { id: 'utility-settings', canonicalTo: '/settings', label: '设置', tier: 'utility', sceneId: 'system', iconKey: 'IconConcept', sourceKeys: ['9:/settings'], aliases: ['sz', 'settings'] },
  { id: 'utility-help', canonicalTo: '/help', label: '说明', tier: 'utility', sceneId: 'system', iconKey: 'IconData', sourceKeys: ['9:/help'], aliases: ['sm', 'help', '帮助'] },

  // 5 command_only（仅命令面板直达，绝不进侧栏默认 DOM）
  { id: 'cmd-menus', canonicalTo: '/settings?tab=menus', label: '组件管理', tier: 'command_only', sceneId: 'system', iconKey: 'IconConcept', sourceKeys: ['0:/settings?tab=menus'], aliases: ['zjgl', 'menus'] },
  { id: 'cmd-ext-pages', canonicalTo: '/settings?tab=ext-pages', label: '扩展分析', tier: 'command_only', sceneId: 'system', iconKey: 'IconConcept', sourceKeys: ['9:/settings?tab=ext-pages'], aliases: ['kzfx', 'ext'] },
  { id: 'cmd-branding', canonicalTo: '/branding', label: '品牌预览', tier: 'command_only', sceneId: 'system', iconKey: 'IconFactors', sourceKeys: ['9:/branding'], aliases: ['brand'] },
  { id: 'cmd-onboarding', canonicalTo: '/onboarding', label: '初始化', tier: 'command_only', sceneId: 'system', iconKey: 'IconSignals', sourceKeys: ['9:/onboarding'], aliases: ['init', 'setup'] },
  { id: 'cmd-login', canonicalTo: '/login', label: '登录', tier: 'command_only', sceneId: 'system', iconKey: 'IconConcept', sourceKeys: ['9:/login'], aliases: ['login'] },
]

function buildManifest(): UxNavManifestEntry[] {
  const s1ByKey = new Map(getS1VisibleNavTree().allChildren.map(item => [item.key, item]))
  return CANONICAL_SEEDS.map(seed => {
    const sourceLabels = new Set<string>([seed.label, seed.label.replace(/\s+/g, '')])
    for (const key of seed.sourceKeys) {
      const s1 = s1ByKey.get(key)
      if (s1) {
        sourceLabels.add(s1.label)
        for (const label of s1.mergedFromLabels ?? []) sourceLabels.add(label)
      }
    }
    for (const extra of seed.extraSourceLabels ?? []) sourceLabels.add(extra)
    const entry: UxNavManifestEntry = {
      id: seed.id,
      canonicalTo: seed.canonicalTo,
      label: seed.label,
      tier: seed.tier,
      sceneId: seed.sceneId,
      iconKey: seed.iconKey,
      mergedSourceKeys: [...seed.sourceKeys],
      sourceLabels: Array.from(sourceLabels),
      commandAliases: Array.from(new Set(seed.aliases ?? [])),
    }
    if (seed.featureFlag) entry.featureFlag = seed.featureFlag
    return entry
  })
}

/** 单一权威 Manifest（47 条 = 45 canonical + 2 feature_gated；3 处去重合并经 mergedSourceKeys 吸收后 S1 源覆盖精确 48/48）。 */
export const UX_NAV_MANIFEST: readonly UxNavManifestEntry[] = buildManifest()

function toNavItem(entry: UxNavManifestEntry): UxSceneNavItem {
  return {
    key: entry.id,
    id: entry.id,
    canonicalTo: entry.canonicalTo,
    to: entry.canonicalTo,
    label: entry.label,
    tier: entry.tier,
    sceneId: entry.sceneId,
    iconKey: entry.iconKey,
    ...(entry.featureFlag ? { featureFlag: entry.featureFlag } : {}),
    mergedSourceKeys: [...entry.mergedSourceKeys],
    sourceLabels: [...entry.sourceLabels],
    commandAliases: [...entry.commandAliases],
  }
}

/** 统一高亮判定：复用 S1 query 参数精确匹配，兼容 `/sector-analysis` 无 focus、`/backtest`/`/factors` 无 tab 默认口径。 */
export function isUxNavItemActive(item: Pick<UxSceneNavItem, 'canonicalTo' | 'to'>, pathname: string, search: string): boolean {
  const to = item.canonicalTo || item.to
  if (isV9ItemTargetActive(to, pathname, search)) return true
  const params = new URLSearchParams(search)
  const [toPath, q] = to.split('?')
  if ((pathname === '/backtest' || pathname === '/factors') && !params.get('tab')) {
    if (toPath === pathname && q) {
      const defaultTab = pathname === '/backtest' ? 'strategy' : 'inspect'
      return new URLSearchParams(q).get('tab') === defaultTab
    }
  }
  if (pathname === '/sector-analysis') {
    if (toPath === pathname && q && !params.get('focus')) {
      const want = new URLSearchParams(q).get('focus')
      return want === 'concept'
    }
  }
  return false
}

const DSA_BOTTOM_SCENE_BY_SECTION: Readonly<Record<string, UxSceneId>> = {
  dashboard: 'review',
  backtest: 'review',
  signals: 'review',
  reports: 'market',
  intelligence: 'market',
  markets: 'market',
  screening: 'discover',
}

/** 访问 `/dsa`（含 section 子分区）时映射到 5 槽底栏中的代表场景。 */
export function resolveUxDsaBottomScene(search: string): UxSceneId {
  const raw = new URLSearchParams(search).get('section')
  const section = raw && (V9_DSA_SECTIONS as readonly string[]).includes(raw) ? raw : 'dashboard'
  return DSA_BOTTOM_SCENE_BY_SECTION[section] ?? 'execute'
}

export function buildUxSceneNavTree(flags: UxNavCapabilities): UxSceneNavTree {
  const enabledFlag = (flag: UxFeatureFlagKey | undefined): boolean => {
    if (!flag) return true
    return flag === 'etfCenter' ? flags.etfCenter : flags.newsHubV2
  }

  const canonicalItems = UX_NAV_MANIFEST
    .filter(e => e.tier !== 'feature_gated')
    .map(toNavItem)
  const featureItems = UX_NAV_MANIFEST
    .filter(e => e.tier === 'feature_gated' && enabledFlag(e.featureFlag))
    .map(toNavItem)

  const dynamicItems: UxSceneNavItem[] = []
  const seenDynamicIds = new Set<string>()
  for (const menu of flags.analysisMenus ?? []) {
    if (!menu || menu.visible === false || typeof menu.id !== 'string' || typeof menu.label !== 'string') continue
    if (!isSafeAnalysisMenuId(menu.id) || seenDynamicIds.has(menu.id)) continue
    const to = `/analysis/${menu.id}`
    if (!isValidS1NavTarget('/analysis')) continue
    seenDynamicIds.add(menu.id)
    const label = menu.label.trim() || menu.id
    dynamicItems.push({
      key: `analysis:${menu.id}`,
      id: `analysis:${menu.id}`,
      canonicalTo: to,
      to,
      label,
      tier: 'dynamic',
      sceneId: 'discover',
      iconKey: 'IconBacktest',
      mergedSourceKeys: [],
      sourceLabels: [label, '自定义分析'],
      commandAliases: [menu.id, 'analysis'],
    })
  }

  const scenes: UxSceneNavGroup[] = UX_SCENE_ORDER.map(id => {
    const meta = UX_SCENE_META[id]
    const items = [
      ...canonicalItems.filter(item => item.tier === 'primary' && item.sceneId === id),
      ...canonicalItems.filter(item => item.tier === 'secondary' && item.sceneId === id),
      ...canonicalItems.filter(item => item.tier === 'contextual' && item.sceneId === id),
      ...featureItems.filter(item => item.sceneId === id),
      ...(id === 'discover' ? dynamicItems : []),
    ]
    return { id, label: meta.label, defaultTo: meta.defaultTo, iconKey: id, items }
  })

  // 命令面板 allowlist 覆盖 45 规范项 + 已开启条件项 + 合法可见动态项（不含重复 scene 排列的副作用）。
  const allItems = [...canonicalItems, ...featureItems, ...dynamicItems]
  return { scenes, allItems }
}

/** 场景内默认直接可见的条目（排除 secondary 与未命中的 contextual）；更多折叠内的条目为 secondary + 激活 contextual。 */
export function uxSceneDefaultItems(items: readonly UxSceneNavItem[], pathname: string, search: string): UxSceneNavItem[] {
  return items.filter(item =>
    item.tier === 'primary'
    || item.tier === 'feature_gated'
    || item.tier === 'dynamic'
    || (item.tier === 'contextual' && isUxNavItemActive(item, pathname, search)),
  )
}

export function uxSceneMoreItems(items: readonly UxSceneNavItem[]): UxSceneNavItem[] {
  return items.filter(item => item.tier === 'secondary')
}

/** 命令面板候选唯一由 Manifest/场景树派生：硬拒 `/dev`、非法目标与重复 `canonicalTo`。 */
export function buildUxCommandAllowlist(tree: UxSceneNavTree): UxCommandCandidate[] {
  const candidates: UxCommandCandidate[] = []
  const seenTo = new Set<string>()

  const pushItem = (item: UxSceneNavItem) => {
    if (seenTo.has(item.canonicalTo)) return
    const path = item.canonicalTo.split('?')[0]
    if (path.startsWith('/analysis/')) {
      if (!isSafeAnalysisMenuId(path.slice('/analysis/'.length))) return
    } else if (!isValidS1NavTarget(item.canonicalTo)) {
      return
    }
    if (path === '/dev' || path === '/analysis') return
    seenTo.add(item.canonicalTo)
    const sceneLabel = item.sceneId === 'dsa'
      ? 'DSA 决策'
      : item.sceneId === 'system'
        ? '系统工具'
        : (UX_SCENE_META[item.sceneId as UxSceneId]?.label ?? '功能')
    const keywords = Array.from(new Set([
      item.label.replace(/\s+/g, ''),
      ...item.sourceLabels,
      ...item.commandAliases,
      item.canonicalTo,
      sceneLabel,
    ])).filter(k => k && !k.includes('chart_ws') && !k.includes('图表工作区'))
    candidates.push({ id: item.id, label: item.label, to: item.canonicalTo, sceneLabel, keywords })
  }

  for (const item of tree.allItems) pushItem(item)
  // 兼容外部手工构造仅含 scenes 的树对象。
  if (candidates.length === 0) {
    for (const scene of tree.scenes) for (const item of scene.items) pushItem(item)
  }
  return candidates
}

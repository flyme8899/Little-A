import {
  ETF_CENTER_V9_NAV_ITEM,
  NEWS_HUB_V2_V9_NAV_ITEM,
  getS1VisibleNavTree,
  isValidS1NavTarget,
  type V9SubNavItem,
} from './uiV9WorkspaceMap'

/**
 * Wave UX-0 五大场景单一导航树（纯数据模块，零 React / 零 IO）。
 *
 * - 桌面侧栏、移动抽屉、手机端 5 槽底栏、受控命令面板全部消费本模块输出。
 * - 所有条目均派生自 S1 `getS1VisibleNavTree()`（已剔除 6 项延期标签与 `/dev` 调试页）+ 两个条件独立入口
 *   `/etf`（仅当派生 ETF 开启）与 `/news-hub-v2`（仅当派生资讯工作台开启）。
 * - 不新增路由、不改 `CORE_ROUTE_PATHS` 与 S1 白名单；每个 `to` 均通过 `isValidS1NavTarget` 校验。
 */
export type UxSceneId = 'today' | 'market' | 'discover' | 'review' | 'execute'

export interface UxSceneNavItem {
  key: string
  label: string
  to: string
  sceneId: UxSceneId
  sourceLabels: string[]
}

export interface UxSceneNavGroup {
  id: UxSceneId
  label: string
  defaultTo: string
  iconKey: 'today' | 'market' | 'discover' | 'review' | 'execute'
  items: UxSceneNavItem[]
}

export interface UxSceneNavTree {
  scenes: UxSceneNavGroup[]
  allItems: UxSceneNavItem[]
}

export interface UxNavCapabilities {
  etfCenter: boolean
  newsHubV2: boolean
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

const TODAY_PATHS = new Set(['/', '/indices', '/regime', '/hot-events', '/settings?tab=menus'])
const DISCOVER_WORKSPACE_INDEX = 3
const REVIEW_WORKSPACE_INDEXES = new Set([4, 5])

/** 将 S1 子项映射到唯一主场景（每条 S1 子项恰好归入一个场景，无遗漏无虚构）。 */
function sceneForS1WorkspaceItem(workspaceIndex: number, item: V9SubNavItem): UxSceneId {
  if (item.to === '/dsa' || item.to.startsWith('/dsa?')) {
    const section = new URLSearchParams(item.to.split('?')[1] ?? '').get('section')
    if (section === 'dashboard' || section === 'backtest' || section === 'signals') return 'review'
    if (section === 'reports' || section === 'intelligence' || section === 'markets') return 'market'
    if (section === 'screening') return 'discover'
    return 'execute'
  }
  if (TODAY_PATHS.has(item.to)) return 'today'
  if (workspaceIndex === 0 || workspaceIndex === 1) return 'market'
  if (workspaceIndex === 6) return item.to === '/dsa?section=etf' ? 'discover' : 'market'
  if (workspaceIndex === DISCOVER_WORKSPACE_INDEX) return 'discover'
  if (REVIEW_WORKSPACE_INDEXES.has(workspaceIndex)) return 'review'
  return 'execute'
}

export function buildUxSceneNavTree(flags: UxNavCapabilities): UxSceneNavTree {
  const s1 = getS1VisibleNavTree()
  const groups: Record<UxSceneId, UxSceneNavGroup> = {
    today: { id: 'today', label: UX_SCENE_META.today.label, defaultTo: UX_SCENE_META.today.defaultTo, iconKey: 'today', items: [] },
    market: { id: 'market', label: UX_SCENE_META.market.label, defaultTo: UX_SCENE_META.market.defaultTo, iconKey: 'market', items: [] },
    discover: { id: 'discover', label: UX_SCENE_META.discover.label, defaultTo: UX_SCENE_META.discover.defaultTo, iconKey: 'discover', items: [] },
    review: { id: 'review', label: UX_SCENE_META.review.label, defaultTo: UX_SCENE_META.review.defaultTo, iconKey: 'review', items: [] },
    execute: { id: 'execute', label: UX_SCENE_META.execute.label, defaultTo: UX_SCENE_META.execute.defaultTo, iconKey: 'execute', items: [] },
  }

  const push = (item: V9SubNavItem, sceneId: UxSceneId) => {
    if (!isValidS1NavTarget(item.to)) return
    const path = item.to.split('?')[0]
    if (path === '/dev' || (path === '/etf' && !flags.etfCenter) || (path === '/news-hub-v2' && !flags.newsHubV2)) return
    groups[sceneId].items.push({
      key: item.key,
      label: item.label,
      to: item.to,
      sceneId,
      sourceLabels: [...item.mergedFromLabels],
    })
  }

  for (const group of s1.groups) {
    for (const ws of group.workspaces) {
      for (const child of ws.children) {
        push(child, sceneForS1WorkspaceItem(ws.workspaceIndex, child))
      }
    }
  }
  if (flags.etfCenter) push(ETF_CENTER_V9_NAV_ITEM, 'discover')
  if (flags.newsHubV2) push(NEWS_HUB_V2_V9_NAV_ITEM, 'today')

  const scenes = UX_SCENE_ORDER.map(id => groups[id])
  return { scenes, allItems: scenes.flatMap(s => s.items) }
}

/** 命令面板显式 allowlist：与三端单一导航树同源，按目标 `to` 去重并二次过滤非法/调试/未开启入口。 */
export function buildUxCommandAllowlist(tree: UxSceneNavTree): UxCommandCandidate[] {
  const seen = new Set<string>()
  const out: UxCommandCandidate[] = []
  const sceneLabels = new Map(tree.scenes.map(s => [s.id, s.label]))
  for (const item of tree.allItems) {
    if (seen.has(item.to)) continue
    if (!isValidS1NavTarget(item.to)) continue
    const path = item.to.split('?')[0]
    if (path === '/dev') continue
    seen.add(item.to)
    out.push({
      id: item.key,
      label: item.label,
      to: item.to,
      sceneLabel: sceneLabels.get(item.sceneId) ?? '',
      keywords: [...item.sourceLabels, item.to, sceneLabels.get(item.sceneId) ?? ''],
    })
  }
  return out
}

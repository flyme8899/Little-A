import { useCallback, useContext, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { QueryClientContext } from '@tanstack/react-query'
import { QK } from '@/lib/queryKeys'
import { ChevronDown, ChevronRight, Bot } from 'lucide-react'
import {
  UX_DSA_ENTRY,
  isUxNavItemActive,
  uxSceneDefaultItems,
  uxSceneMoreItems,
  type UxSceneId,
  type UxSceneNavItem,
  type UxSceneNavTree as UxSceneNavTreeData,
} from '@/lib/uxSceneNavTree'
import { cn } from '@/lib/cn'
import {
  IconDashboard,
  IconWatchlist,
  IconPicker,
  IconStrategy,
  IconFactors,
  IconBacktest,
  IconStockFocus,
  IconLadder,
  IconConcept,
  IconFinancials,
  IconMonitor,
  IconRegime,
  IconHot,
  IconFund,
  IconAlert,
  IconLots,
  IconPaper,
  IconSignals,
  IconReview,
  IconIndices,
  IconData,
  type BrandIconProps,
} from '../BrandIcons'
import './ux0Preview.css'

const ICON_MAP: Record<string, ComponentType<BrandIconProps>> = {
  IconDashboard,
  IconWatchlist,
  IconPicker,
  IconStrategy,
  IconFactors,
  IconBacktest,
  IconStockFocus,
  IconLadder,
  IconConcept,
  IconFinancials,
  IconMonitor,
  IconRegime,
  IconHot,
  IconFund,
  IconAlert,
  IconLots,
  IconPaper,
  IconSignals,
  IconReview,
  IconIndices,
  IconData,
}

function resolveIcon(iconKey: string): ComponentType<BrandIconProps> {
  return ICON_MAP[iconKey] ?? IconDashboard
}

interface UxDsaStatusCacheValue {
  reachable?: boolean
  detail?: string
}

/** 纯只读订阅 QueryClient 缓存中的 DSA 状态：0 useQuery / 0 fetch / 0 轮询，无缓存时显示中性点。 */
function UxDsaCacheStatusDot() {
  const queryClient = useContext(QueryClientContext)
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (!queryClient) return () => {}
    return queryClient.getQueryCache().subscribe(onStoreChange)
  }, [queryClient])
  const getSnapshot = useCallback(
    () => (queryClient ? (queryClient.getQueryData(QK.dsaStatus) as UxDsaStatusCacheValue | undefined) : undefined),
    [queryClient],
  )
  const data = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const reachable = data?.reachable === true
  const tone = !data ? 'bg-muted/60' : reachable ? 'bg-bear' : 'bg-warning'
  const label = !data ? 'DSA 服务状态（暂无缓存）' : reachable ? 'DSA 服务已连接（缓存）' : 'DSA 服务未连接（缓存）'
  return (
    <span
      data-testid="ux5-dsa-cache-dot"
      data-dsa-status={!data ? 'unknown' : reachable ? 'reachable' : 'unreachable'}
      title={label}
      aria-label={label}
      className="inline-flex items-center justify-center"
    >
      <span className={cn('block h-1.5 w-1.5 rounded-full', tone)} aria-hidden="true" />
    </span>
  )
}

export interface UxSceneNavTreeProps {
  tree: UxSceneNavTreeData
  collapsed?: boolean
  onNavigate?: () => void
  /** 兼容外部旧调用签名保留；切回经典统一走顶栏「体验控制台」或「体验预览中」，树内不再渲染大按钮。 */
  onExitToClassic?: () => void
  /** 活体状态插槽：挂在「盯盘监控」`/monitor` 上，由 Layout 注入既有 `<MonitorBadge />`，零新增请求。 */
  monitorBadge?: (active: boolean) => ReactNode
  /** DSA 入口装饰（如来自 extensionNav 的可达状态点 Accessory），通过通用 props 注入，严禁硬编码 import。 */
  dsaAccessory?: ComponentType
}

/** 桌面侧栏与移动抽屉共用的单一 5 场景导航渲染组件（16 核心 + 更多折叠 + DSA 唯一单入口）。 */
export function UxSceneNavTree({
  tree,
  collapsed = false,
  onNavigate,
  monitorBadge,
  dsaAccessory,
}: UxSceneNavTreeProps) {
  const location = useLocation()
  const { pathname, search } = location
  // 仅在 pathname+search 变化时重置手动折叠覆盖，自动露出新命中场景/更多；同路由内完全尊重用户手动折叠。
  const locationKey = `${pathname}${search}`
  const [foldState, setFoldState] = useState<{
    loc: string
    groups: Partial<Record<UxSceneId, boolean>>
    more: Partial<Record<UxSceneId, boolean>>
  }>({ loc: locationKey, groups: {}, more: {} })
  const groupOverrides = foldState.loc === locationKey ? foldState.groups : {}
  const moreOverrides = foldState.loc === locationKey ? foldState.more : {}

  const isDsaActive = pathname === '/dsa'
  const DsaAccessory = dsaAccessory

  const renderItem = (item: UxSceneNavItem) => {
    const active = isUxNavItemActive(item, pathname, search)
    const Icon = resolveIcon(item.iconKey)
    return (
      <Link
        key={item.id}
        to={item.to}
        data-ux-item-to={item.to}
        data-ux-tier={item.tier}
        aria-current={active ? 'page' : undefined}
        onClick={onNavigate}
        className={cn('ux5-scene-item ux0-item-hover', active && 'ux5-is-active')}
      >
        <Icon size={16} className="ux5-item-icon" aria-hidden="true" />
        <span className="ux5-item-label">{item.label}</span>
        {item.canonicalTo === '/monitor' && monitorBadge && (
          <span className="ux5-item-slot">{monitorBadge(active)}</span>
        )}
      </Link>
    )
  }

  return (
    <div
      data-testid="ux-scene-nav"
      className="ux5-scene-tree space-y-0 text-[12px]"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      {!collapsed && tree.scenes.map(scene => {
        const groupOpen = groupOverrides[scene.id] ?? true
        const defaultItems = uxSceneDefaultItems(scene.items, pathname, search)
        const moreItems = uxSceneMoreItems(scene.items)
        const activeMore = moreItems.some(item => isUxNavItemActive(item, pathname, search))
        const moreOpen = moreOverrides[scene.id] ?? activeMore

        return (
          <div key={scene.id} data-scene-id={scene.id} className="ux5-scene-group min-w-0">
            <button
              type="button"
              aria-label={`${scene.label}工作区`}
              aria-expanded={groupOpen}
              onClick={() => setFoldState(prev => {
                const base = prev.loc === locationKey ? prev : { loc: locationKey, groups: {}, more: {} }
                return { ...base, groups: { ...base.groups, [scene.id]: !groupOpen } }
              })}
              className="ux5-scene-group-btn ux0-item-hover"
            >
              <span className="min-w-0 flex-1 truncate text-left">{scene.label}</span>
              {groupOpen
                ? <ChevronDown className="ux5-chevron" aria-hidden="true" />
                : <ChevronRight className="ux5-chevron" aria-hidden="true" />}
            </button>
            {groupOpen && (
              <div className="ux5-scene-group-items space-y-0">
                {defaultItems.map(renderItem)}
                {moreItems.length > 0 && (
                  <>
                    {moreOpen && moreItems.map(renderItem)}
                    <button
                      type="button"
                      data-ux-more-for={scene.id}
                      aria-expanded={moreOpen}
                      onClick={() => setFoldState(prev => {
                const base = prev.loc === locationKey ? prev : { loc: locationKey, groups: {}, more: {} }
                return { ...base, more: { ...base.more, [scene.id]: !moreOpen } }
              })}
                      className="ux5-scene-more-btn ux0-item-hover"
                    >
                      <span className="truncate">··· 更多 ({moreItems.length})</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )
      })}

      <div className="ux5-dsa-wrap">
        <Link
          to={UX_DSA_ENTRY.to}
          data-ux-item-to={UX_DSA_ENTRY.to}
          data-testid="ux5-dsa-entry"
          aria-current={isDsaActive ? 'page' : undefined}
          onClick={onNavigate}
          className={cn('ux5-dsa-entry ux0-item-hover', isDsaActive && 'ux5-is-active')}
        >
          <Bot size={16} className="ux5-item-icon" aria-hidden="true" />
          <span className="ux5-item-label">{UX_DSA_ENTRY.label}</span>
          <span className="ux5-item-slot">
            {DsaAccessory ? <DsaAccessory /> : <UxDsaCacheStatusDot />}
          </span>
        </Link>
      </div>
    </div>
  )
}

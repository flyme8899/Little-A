import { useState, type ComponentType, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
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
  const [openGroups, setOpenGroups] = useState<Partial<Record<UxSceneId, boolean>>>({})
  const [openMore, setOpenMore] = useState<Partial<Record<UxSceneId, boolean>>>({})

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
      className="ux5-scene-tree space-y-1.5 text-[12px]"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      {!collapsed && tree.scenes.map(scene => {
        const sceneActive = scene.items.some(item => isUxNavItemActive(item, pathname, search))
        const groupOpen = (openGroups[scene.id] ?? true) || sceneActive
        const defaultItems = uxSceneDefaultItems(scene.items, pathname, search)
        const moreItems = uxSceneMoreItems(scene.items)
        const activeMore = moreItems.some(item => isUxNavItemActive(item, pathname, search))
        const moreOpen = (openMore[scene.id] ?? false) || activeMore

        return (
          <div key={scene.id} data-scene-id={scene.id} className="ux5-scene-group min-w-0">
            <button
              type="button"
              aria-label={`${scene.label}工作区`}
              aria-expanded={groupOpen}
              onClick={() => setOpenGroups(prev => ({ ...prev, [scene.id]: !groupOpen }))}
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
                      onClick={() => setOpenMore(prev => ({ ...prev, [scene.id]: !moreOpen }))}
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
          {DsaAccessory && (
            <span className="ux5-item-slot">
              <DsaAccessory />
            </span>
          )}
        </Link>
      </div>
    </div>
  )
}

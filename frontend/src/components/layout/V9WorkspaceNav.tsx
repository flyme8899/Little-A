import { useContext, useEffect, useMemo, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { ChevronDown, ChevronRight, LayoutGrid, X, CornerUpLeft } from 'lucide-react'
import {
  ETF_CENTER_V9_NAV_ITEM,
  NEWS_HUB_V2_V9_NAV_ITEM,
  getS1VisibleNavTree,
  isV9ItemTargetActive,
  type V9SubNavItem,
} from '@/lib/uiV9WorkspaceMap'
import { UiV9LocalStoreContext, useEtfCenterFlag, type KVStoreLike } from '@/lib/uiV9Flags'
import { useNewsHubV2Flag } from '@/lib/newsHubV2Flag'
import { cn } from '@/lib/cn'

export interface V9WorkspaceNavProps {
  collapsed?: boolean
  onNavigate?: () => void
  onExitToClassic: () => void
}

export function V9WorkspaceNav({
  collapsed = false,
  onNavigate,
  onExitToClassic,
  etfLocalStore,
}: V9WorkspaceNavProps & { etfLocalStore?: KVStoreLike | null }) {
  const location = useLocation()
  const baseTree = useMemo(() => getS1VisibleNavTree(), [])
  const etfFlag = useEtfCenterFlag(etfLocalStore ?? null)
  const ctxLocalStore = useContext(UiV9LocalStoreContext)
  const newsHubFlag = useNewsHubV2Flag(ctxLocalStore ?? etfLocalStore ?? null)
  // OFF（默认）保持 S1 严格 2 入口；ON 分别在工作区 6 / 工作区 0 追加 ETF 中心与资讯工作台入口
  const tree = useMemo(() => {
    if (!etfFlag.enabled && !newsHubFlag.enabled) return baseTree
    const groups = baseTree.groups.map(g => ({
      ...g,
      workspaces: g.workspaces.map(w => {
        let children = w.children
        if (etfFlag.enabled && w.workspaceIndex === 6) {
          children = [...children, { ...ETF_CENTER_V9_NAV_ITEM, mergedFromLabels: [...ETF_CENTER_V9_NAV_ITEM.mergedFromLabels] }]
        }
        if (newsHubFlag.enabled && w.workspaceIndex === 0) {
          children = [...children, { ...NEWS_HUB_V2_V9_NAV_ITEM, mergedFromLabels: [...NEWS_HUB_V2_V9_NAV_ITEM.mergedFromLabels] }]
        }
        return children === w.children ? w : { ...w, children }
      }),
    }))
    const workspaces = groups.flatMap(g => g.workspaces)
    return { groups, workspaces, allChildren: workspaces.flatMap(w => w.children) }
  }, [baseTree, etfFlag.enabled, newsHubFlag.enabled])
  const [expanded, setExpanded] = useState<Record<number, boolean>>(() =>
    Object.fromEntries(tree.workspaces.map(w => [w.workspaceIndex, true])),
  )
  const [mapOpen, setMapOpen] = useState(false)

  useEffect(() => {
    if (!mapOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMapOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mapOpen])

  const renderChild = (c: V9SubNavItem, inModal = false) => {
    // 逐项判定而非 find 首项：跨工作区复用同一目标（如 /fund-flow、/dsa?section=etf）的入口均高亮
    const active = isV9ItemTargetActive(c.to, location.pathname, location.search)
    const title = c.mergedFromLabels.length > 1
      ? `${c.label}（含：${c.mergedFromLabels.join('、')}）`
      : c.label
    return (
      <Link
        key={inModal ? `m-${c.key}` : c.key}
        to={c.to}
        title={collapsed && !inModal ? title : undefined}
        aria-label={c.label}
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          if (inModal) setMapOpen(false)
          onNavigate?.()
        }}
        className={cn(
          'flex items-center rounded-btn text-[12px] leading-4 transition-colors',
          inModal || !collapsed ? 'min-h-[36px] gap-2 py-1.5 pr-2 pl-4' : 'mx-auto min-h-[36px] w-9 justify-center px-0',
          active
            ? 'bg-accent/15 text-accent font-medium ring-1 ring-accent/30'
            : 'text-secondary hover:bg-elevated/60 hover:text-foreground',
        )}
      >
        <span className={cn('shrink-0 rounded-full bg-current', active ? 'h-1.5 w-1.5' : 'h-1 w-1 opacity-60')} aria-hidden />
        {(inModal || !collapsed) && <span className="truncate">{c.label}</span>}
      </Link>
    )
  }

  return (
    <div data-testid="v9-workspace-nav" className="pb-2">
      <div className={cn('px-1 pb-2 pt-1', collapsed && 'flex justify-center px-0')}>
        <button
          type="button"
          onClick={() => setMapOpen(true)}
          aria-label="功能地图（全部已接入入口）"
          title="功能地图"
          className={cn(
            'flex min-h-[36px] items-center rounded-btn border border-accent/30 bg-accent/10 text-accent hover:bg-accent/20 transition-colors',
            collapsed ? 'w-9 justify-center p-1.5' : 'w-full gap-2 px-2.5 text-[12px] font-medium',
          )}
        >
          <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
          {!collapsed && <span>功能地图 · 全部入口</span>}
        </button>
      </div>

      {tree.groups.map(group => (
        <div key={group.label} className="mb-2.5">
          {!collapsed && (
            <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-muted/80">
              {group.label}
            </div>
          )}
          <div className="space-y-0.5">
            {group.workspaces.map(ws => {
              const isOpen = expanded[ws.workspaceIndex] !== false
              const wsHasActive = ws.children.some(c => isV9ItemTargetActive(c.to, location.pathname, location.search))
              return (
                <div key={ws.workspaceIndex} data-v9-workspace={ws.workspaceIndex}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={`v9-ws-children-${ws.workspaceIndex}`}
                    aria-label={`${ws.label}工作区`}
                    onClick={() => setExpanded(prev => ({ ...prev, [ws.workspaceIndex]: !isOpen }))}
                    title={ws.label}
                    className={cn(
                      'flex min-h-[36px] items-center rounded-btn text-[12px] font-medium transition-colors',
                      collapsed ? 'mx-auto w-9 justify-center px-0' : 'w-full gap-1.5 px-2 py-1.5 text-left',
                      wsHasActive ? 'text-accent' : 'text-foreground hover:bg-elevated/50',
                    )}
                  >
                    {!collapsed && (isOpen
                      ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
                      : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" />)}
                    {collapsed
                      ? <span className="whitespace-nowrap text-[11px] font-semibold leading-none">{ws.shortLabel}</span>
                      : <span className="truncate">{ws.label}</span>}
                  </button>
                  {isOpen && (
                    <div id={`v9-ws-children-${ws.workspaceIndex}`} className="space-y-0.5">
                      {ws.children.map(c => renderChild(c))}
                    </div>
                  )}
                  {ws.workspaceIndex === 6 && !collapsed && (
                    <div className="mt-1 space-y-1 border-t border-border/40 pt-1.5 pl-2">
                      <button
                        type="button"
                        data-testid="etf-center-persist-toggle"
                        onClick={() => (etfFlag.enabled ? etfFlag.disableEtfCenter() : etfFlag.enableEtfCenter())}
                        className="min-h-[32px] rounded border border-border px-2 py-0.5 text-[11px] text-muted transition-colors hover:border-accent/40 hover:text-accent"
                      >
                        {etfFlag.enabled ? '关闭 ETF 中心（日频）' : '开启 ETF 中心（日频）'}
                      </button>
                      {etfFlag.localStorageUnavailable && (
                        <p className="text-[10px] text-warning">当前仅本标签页生效（本地存储不可用）</p>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ))}

      <div className={cn('mt-2 border-t border-border pt-2', collapsed && 'flex justify-center')}>
        <button
          type="button"
          onClick={onExitToClassic}
          title="切回经典导航"
          aria-label="切回经典导航"
          className={cn(
            'flex min-h-[36px] items-center rounded-btn border border-border text-[12px] text-secondary hover:bg-elevated/70 hover:text-foreground transition-colors',
            collapsed ? 'w-9 justify-center p-1' : 'w-full justify-center gap-1.5 px-2',
          )}
        >
          <CornerUpLeft className="h-3.5 w-3.5 shrink-0" />
          {!collapsed && <span>切回经典导航</span>}
        </button>
      </div>

      {mapOpen && (
        <div
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-3"
          onClick={() => setMapOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="功能地图"
            className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <div>
                <div className="text-sm font-semibold text-foreground">全部功能 · 功能地图（仅含已接入真实入口）</div>
                <div className="text-[11px] text-muted">11 个工作区视角 · 已过滤未接入延期项与调试页 · 不含任何原型合成数据</div>
              </div>
              <button
                type="button"
                aria-label="关闭功能地图"
                onClick={() => setMapOpen(false)}
                className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-btn text-muted hover:bg-elevated/70 hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {tree.groups.map(g => (
                  <div key={`modal-${g.label}`} className="space-y-3">
                    <div className="text-xs font-semibold text-accent">{g.label}</div>
                    {g.workspaces.map(ws => (
                      <div key={`modal-ws-${ws.workspaceIndex}`} className="rounded-xl border border-border/70 bg-base/40 p-2">
                        <div className="mb-1 px-2 text-xs font-medium text-foreground">{ws.label}</div>
                        <div className="space-y-0.5">{ws.children.map(c => renderChild(c, true))}</div>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

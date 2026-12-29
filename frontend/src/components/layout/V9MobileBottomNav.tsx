import { useContext, useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { LayoutDashboard, Coins, Crosshair, Radar, LayoutGrid, X, CornerUpLeft } from 'lucide-react'
import { ETF_CENTER_V9_NAV_ITEM, getS1VisibleNavTree, type V9SubNavItem } from '@/lib/uiV9WorkspaceMap'
import { resolveEtfCenterEnabled, ETF_CENTER_LOCAL_STORAGE_KEY, ETF_CENTER_SESSION_PREVIEW_KEY, UiV9LocalStoreContext } from '@/lib/uiV9Flags'
import { cn } from '@/lib/cn'

export interface V9MobileBottomNavProps {
  onExitToClassic: () => void
  onNavigate?: () => void
  /** 打开「更多」抽屉前回调（用于先关闭侧栏抽屉，避免双层抽屉叠开）。 */
  onBeforeOpenMore?: () => void
}

const BOTTOM_SLOTS = [
  { key: 'board', label: '看板', to: '/', Icon: LayoutDashboard },
  { key: 'fund', label: '资金', to: '/fund-flow', Icon: Coins },
  { key: 'pick', label: '选股', to: '/stock-picker', Icon: Crosshair },
  { key: 'watch', label: '盯盘', to: '/monitor', Icon: Radar },
] as const

/** 33② 激活规则：精确 pathname 命中前四槽，其余所有路径一律激活「更多」。 */
export function activeMobileBottomSlot(pathname: string): string {
  for (const s of BOTTOM_SLOTS) {
    if (s.to === pathname) return s.key
  }
  return 'more'
}

export function V9MobileBottomNav({ onExitToClassic, onNavigate, onBeforeOpenMore }: V9MobileBottomNavProps) {
  const location = useLocation()
  const [moreOpen, setMoreOpen] = useState(false)
  const activeKey = activeMobileBottomSlot(location.pathname)
  const baseTree = getS1VisibleNavTree()
  const localStore = useContext(UiV9LocalStoreContext)
  let localPref: string | null = null
  let sessionPreview: string | null = null
  try { localPref = localStore ? localStore.getItem(ETF_CENTER_LOCAL_STORAGE_KEY) : null } catch { localPref = null }
  try { sessionPreview = window.sessionStorage.getItem(ETF_CENTER_SESSION_PREVIEW_KEY) } catch { sessionPreview = null }
  const etfOn = resolveEtfCenterEnabled(location.search, localPref, sessionPreview)
  const tree = etfOn
    ? {
        ...baseTree,
        workspaces: baseTree.workspaces.map(w => w.workspaceIndex === 6
          ? { ...w, children: [...w.children, ETF_CENTER_V9_NAV_ITEM as V9SubNavItem] }
          : w),
      }
    : baseTree

  useEffect(() => {
    if (!moreOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [moreOpen])

  useEffect(() => {
    setMoreOpen(false)
  }, [location.pathname, location.search])

  return (
    <>
      <nav
        aria-label="工作区"
        data-testid="v9-mobile-bottom-nav"
        className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-border bg-surface/95 backdrop-blur pb-[env(safe-area-inset-bottom,0px)] md:hidden"
      >
        {BOTTOM_SLOTS.map(({ key, label, to, Icon }) => {
          const active = activeKey === key
          return (
            <Link
              key={key}
              to={to}
              data-slot={key}
              data-active={active ? 'true' : 'false'}
              aria-current={active ? 'page' : undefined}
              onClick={() => { setMoreOpen(false); onNavigate?.() }}
              className={cn(
                'flex min-h-[48px] flex-col items-center justify-center gap-0.5 py-1 text-[11px] leading-4 transition-colors',
                active ? 'font-semibold text-accent' : 'text-muted hover:text-foreground',
              )}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{label}</span>
            </Link>
          )
        })}
        <button
          type="button"
          data-slot="more"
          data-active={activeKey === 'more' ? 'true' : 'false'}
          aria-expanded={moreOpen}
          aria-controls="v9-more-drawer"
          onClick={() => {
            if (!moreOpen) onBeforeOpenMore?.()
            setMoreOpen(v => !v)
          }}
          className={cn(
            'flex min-h-[48px] flex-col items-center justify-center gap-0.5 py-1 text-[11px] leading-4 transition-colors',
            activeKey === 'more' ? 'font-semibold text-accent' : 'text-muted hover:text-foreground',
          )}
        >
          <LayoutGrid className="h-4 w-4 shrink-0" />
          <span>更多</span>
        </button>
      </nav>

      {moreOpen && (
        <>
          <div className="fixed inset-0 z-[70] bg-black/40" onClick={() => setMoreOpen(false)} />
          <div
            id="v9-more-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="更多工作区"
            className="fixed inset-x-0 bottom-0 z-[80] flex max-h-[82vh] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-surface shadow-2xl pb-[env(safe-area-inset-bottom,0px)] md:hidden"
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-3 shrink-0">
              <div>
                <div className="text-sm font-semibold text-foreground">更多 · 全部已接入工作区</div>
                <div className="text-[11px] text-muted">仅展示主仓已接入真实页面，未接入能力不挂入口</div>
              </div>
              <button
                type="button"
                aria-label="关闭更多工作区"
                onClick={() => setMoreOpen(false)}
                className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-btn text-muted hover:bg-elevated/70 hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-3 py-2">
              {tree.workspaces.map(ws => (
                <div key={`more-ws-${ws.workspaceIndex}`} className="mb-2">
                  <div className="px-2 py-1 text-[11px] font-semibold text-muted">{ws.label}</div>
                  <div className="space-y-0.5">
                    {ws.children.map(c => (
                      <Link
                        key={`more-${c.key}`}
                        to={c.to}
                        onClick={() => { setMoreOpen(false); onNavigate?.() }}
                        className="flex min-h-[44px] items-center rounded-btn px-3 text-xs text-secondary hover:bg-elevated/70 hover:text-foreground"
                      >
                        {c.label}
                      </Link>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="border-t border-border p-3 shrink-0">
              <button
                type="button"
                onClick={() => { setMoreOpen(false); onExitToClassic() }}
                className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-btn border border-border text-xs font-medium text-secondary hover:bg-elevated/70 hover:text-foreground"
              >
                <CornerUpLeft className="h-3.5 w-3.5" />
                切回经典导航
              </button>
            </div>
          </div>
        </>
      )}
    </>
  )
}

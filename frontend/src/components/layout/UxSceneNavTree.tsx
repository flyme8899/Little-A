import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { ChevronDown, ChevronRight, CornerUpLeft, Crosshair, Eye, LayoutDashboard, Radar, Sparkles } from 'lucide-react'
import type { UxSceneId, UxSceneNavTree as UxSceneNavTreeData } from '@/lib/uxSceneNavTree'
import { isV9ItemTargetActive } from '@/lib/uiV9WorkspaceMap'
import { cn } from '@/lib/cn'
import './ux0Preview.css'

const SCENE_ICONS: Record<UxSceneId, typeof Eye> = {
  today: LayoutDashboard,
  market: Eye,
  discover: Crosshair,
  review: Sparkles,
  execute: Radar,
}

export interface UxSceneNavTreeProps {
  tree: UxSceneNavTreeData
  collapsed?: boolean
  onNavigate?: () => void
  onExitToClassic: () => void
}

/** 桌面侧栏与移动抽屉共用的单一 5 场景导航渲染组件（数据源均为 uxSceneNavTree 模块）。 */
export function UxSceneNavTree({ tree, collapsed = false, onNavigate, onExitToClassic }: UxSceneNavTreeProps) {
  const location = useLocation()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  return (
    <div data-testid="ux-scene-nav" className="space-y-2 px-1 pb-2">
      {tree.scenes.map(scene => {
        const Icon = SCENE_ICONS[scene.id]
        const isOpen = expanded[scene.id] !== false
        const sceneActive = scene.items.some(c => isV9ItemTargetActive(c.to, location.pathname, location.search))
          || location.pathname === scene.defaultTo
        return (
          <div key={scene.id} data-scene-id={scene.id} className="rounded-lg">
            <button
              type="button"
              aria-expanded={isOpen}
              aria-controls={`ux-scene-items-${scene.id}`}
              aria-label={`${scene.label}工作区`}
              onClick={() => setExpanded(prev => ({ ...prev, [scene.id]: !isOpen }))}
              title={scene.label}
              className={cn(
                'ux0-item-hover flex min-h-[44px] w-full items-center gap-2.5 rounded-btn px-2.5 text-sm font-semibold transition-colors',
                collapsed ? 'justify-center px-0' : '',
                sceneActive ? 'bg-accent/10 text-accent' : 'text-foreground',
              )}
            >
              <Icon className={cn('h-4 w-4 shrink-0', sceneActive ? 'text-accent' : 'text-muted')} />
              {!collapsed && <span className="min-w-0 flex-1 truncate text-left">{scene.label}</span>}
              {!collapsed && (isOpen ? <ChevronDown className="h-4 w-4 shrink-0 text-muted" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted" />)}
            </button>
            {isOpen && (
              <div id={`ux-scene-items-${scene.id}`} className={cn('space-y-0.5', collapsed ? 'mt-1' : 'ml-3 border-l border-border/60 pl-1.5')}>
                {scene.items.map(item => {
                  const active = isV9ItemTargetActive(item.to, location.pathname, location.search)
                  return (
                    <Link
                      key={`${scene.id}-${item.key}`}
                      to={item.to}
                      data-ux-item-to={item.to}
                      aria-current={active ? 'page' : undefined}
                      onClick={onNavigate}
                      title={collapsed ? item.label : undefined}
                      className={cn(
                        'ux0-hover flex min-h-[44px] items-center rounded-btn text-sm leading-5 transition-colors',
                        collapsed ? 'mx-auto w-11 justify-center px-0' : 'gap-2 px-2.5 py-1.5',
                        active ? 'bg-accent/15 font-medium text-accent' : 'text-foreground/80',
                      )}
                    >
                      {collapsed
                        ? <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
                        : <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', active ? 'bg-accent' : 'bg-muted/50')} aria-hidden />}
                      {!collapsed && <span className="min-w-0 flex-1 break-words">{item.label}</span>}
                    </Link>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
      <div className="border-t border-border/60 pt-2">
        <button
          type="button"
          onClick={onExitToClassic}
          title="体验预览中 · 切回经典"
          aria-label="体验预览中 · 切回经典"
          className={cn(
            'ux0-hover flex min-h-[44px] items-center gap-2 rounded-btn border border-border/80 text-sm font-medium text-secondary',
            collapsed ? 'mx-auto w-11 justify-center px-0' : 'w-full justify-center px-3',
          )}
        >
          <CornerUpLeft className="h-4 w-4 shrink-0" />
          {!collapsed && <span>切回经典</span>}
        </button>
      </div>
    </div>
  )
}

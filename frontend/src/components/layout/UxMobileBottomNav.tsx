import { Link, useLocation } from 'react-router-dom'
import { Crosshair, Eye, LayoutDashboard, Radar, Sparkles } from 'lucide-react'
import type { UxSceneNavTree } from '@/lib/uxSceneNavTree'
import { isUxNavItemActive, resolveUxDsaBottomScene } from '@/lib/uxSceneNavTree'
import { cn } from '@/lib/cn'
import './ux0Preview.css'

const SLOT_ICONS = {
  today: LayoutDashboard,
  market: Eye,
  discover: Crosshair,
  review: Sparkles,
  execute: Radar,
} as const

/** 依据当前 pathname + search 计算激活的场景槽位（覆盖 primary/secondary/contextual/feature_gated/dynamic 与 DSA 单入口）。 */
export function activeUxBottomSceneId(tree: UxSceneNavTree, pathname: string, search = ''): string | null {
  for (const scene of tree.scenes) {
    if (scene.items.some(item => isUxNavItemActive(item, pathname, search))) return scene.id
    if (scene.defaultTo === pathname) return scene.id
  }
  if (pathname === '/dsa') return resolveUxDsaBottomScene(search)
  return null
}

export interface UxMobileBottomNavProps {
  tree: UxSceneNavTree
  onNavigate?: () => void
  /** 侧栏抽屉打开时置 true：底栏隐藏交互（与侧栏抽屉严格互斥）。 */
  suspended?: boolean
}

export function UxMobileBottomNav({ tree, onNavigate, suspended = false }: UxMobileBottomNavProps) {
  const location = useLocation()
  const activeId = activeUxBottomSceneId(tree, location.pathname, location.search)

  return (
    <nav
      aria-label="场景工作区底栏"
      aria-hidden={suspended ? 'true' : undefined}
      data-testid="ux-mobile-bottom-nav"
      className={cn(
        'ux0-safe-bottom fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-border bg-surface/95 backdrop-blur md:hidden ux0-motion-none transition-opacity',
        suspended && 'pointer-events-none opacity-0',
      )}
    >
      {tree.scenes.map(scene => {
        const Icon = SLOT_ICONS[scene.id]
        const active = activeId === scene.id
        return (
          <Link
            key={scene.id}
            to={scene.defaultTo}
            data-slot={scene.id}
            data-active={active ? 'true' : 'false'}
            aria-current={active ? 'page' : undefined}
            tabIndex={suspended ? -1 : 0}
            onClick={onNavigate}
            className={cn(
              'ux0-item-hover flex min-h-[48px] flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-sm leading-4',
              active ? 'font-semibold text-accent' : 'text-muted',
            )}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="whitespace-nowrap">{scene.label}</span>
          </Link>
        )
      })}
    </nav>
  )
}

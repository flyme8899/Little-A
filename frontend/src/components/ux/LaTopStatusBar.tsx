import { useCallback, type ReactNode } from 'react'
import { Sun, Moon, Search } from 'lucide-react'
import type { LaThemeMode } from '@/lib/ux1bThemeFlag'
import { LaFreshnessPill } from './LaFreshnessPill'
import type { FreshnessStatus } from '@/lib/marketStateEnvelope'

export interface LaTopStatusBarProps {
  readonly theme: LaThemeMode
  readonly onToggleTheme: (mode: LaThemeMode) => void
  readonly sourceAsOf: string | null
  readonly dataStatus: FreshnessStatus
  readonly stale: boolean
  readonly onOpenCommandPalette?: () => void
  readonly onDisableThemePreview?: () => void
  readonly children?: ReactNode
}

/**
 * 顶栏 5 秒定调条：source_as_of / 数据状态 / stale 胶囊 + 等宽数字 + 深浅一键切换。
 * 与 UX-0「体验预览中 / 切回经典 / ⌘K」并列整合，不抢占同一交互语义。
 */
export function LaTopStatusBar({
  theme,
  onToggleTheme,
  sourceAsOf,
  dataStatus,
  stale,
  onOpenCommandPalette,
  onDisableThemePreview,
  children,
}: LaTopStatusBarProps) {
  const nextMode: LaThemeMode = theme === 'dark' ? 'light' : 'dark'
  const toggle = useCallback(() => onToggleTheme(nextMode), [onToggleTheme, nextMode])
  return (
    <div className="la-top-status-bar__inner" data-testid="la-top-status-bar" role="region" aria-label="统一视觉顶栏">
      <span className="la-top-status-bar__title">小A看盘</span>
      <div className="la-top-status-bar__group">
        <span className="la-top-status-bar__meta la-num" title="数据截止交易日">
          数据日 {sourceAsOf ?? '不可用'}
        </span>
        <LaFreshnessPill status={dataStatus} />
        <span className="la-pill la-pill--unavailable la-num" data-stale={stale ? 'true' : 'false'}>
          {dataStatus === 'unavailable'
            ? '口径待核'
            : stale
              ? '昨日口径'
              : sourceAsOf
                ? '当前口径'
                : '口径待核'}
        </span>
        {children}
      </div>
      <div className="la-top-status-bar__group">
        {onOpenCommandPalette && (
          <button
            type="button"
            className="la-top-status-bar__button la-focusable"
            onClick={onOpenCommandPalette}
            aria-label="打开命令面板（Ctrl 或 ⌘ + K）"
          >
            <Search className="h-4 w-4 shrink-0" aria-hidden />
            <span>⌘K</span>
          </button>
        )}
        <button
          type="button"
          className="la-top-status-bar__button la-focusable"
          onClick={toggle}
          aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          title={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
        >
          {theme === 'dark' ? <Sun className="h-4 w-4 shrink-0" aria-hidden /> : <Moon className="h-4 w-4 shrink-0" aria-hidden />}
          <span>{theme === 'dark' ? '浅色' : '深色'}</span>
        </button>
        {onDisableThemePreview && (
          <button
            type="button"
            className="la-top-status-bar__button la-focusable"
            onClick={onDisableThemePreview}
            aria-label="关闭统一视觉主题，切回经典"
          >
            切回经典
          </button>
        )}
      </div>
      <span className="la-sr-only" role="status" aria-live="polite" />
    </div>
  )
}

import { useCallback, type ReactNode } from 'react'
import { Sun, Moon, Search, PanelRight } from 'lucide-react'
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
  /** PR-UX4-5 可选扩展：当前工作区标题（缺省不渲染，保持旧调用零差异）。 */
  readonly workspaceTitle?: string
  /** PR-UX4-5 可选扩展：右侧血缘检查器展开态与开关按钮。 */
  readonly inspectorOpen?: boolean
  readonly onToggleInspector?: () => void
  /** PR-UX4-5 可选扩展：右侧附加操作插槽（体验控制台等）。 */
  readonly rightExtra?: ReactNode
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
  workspaceTitle,
  inspectorOpen,
  onToggleInspector,
  rightExtra,
  children,
}: LaTopStatusBarProps) {
  const nextMode: LaThemeMode = theme === 'dark' ? 'light' : 'dark'
  const toggle = useCallback(() => onToggleTheme(nextMode), [onToggleTheme, nextMode])
  return (
    <div className="la-top-status-bar__inner" data-testid="la-top-status-bar" role="region" aria-label="统一视觉顶栏">
      <span className="la-top-status-bar__title">小A看盘</span>
      <div className="la-top-status-bar__group">
        {workspaceTitle && (
          <span className="la-top-status-bar__meta la-top-status-bar__workspace" data-testid="la-topbar-workspace" title="当前工作区">
            {workspaceTitle}
          </span>
        )}
        <span className="la-top-status-bar__meta la-num la-top-status-bar__date" title="数据截止交易日">
          数据日 {sourceAsOf ?? '不可用'}
        </span>
        <LaFreshnessPill status={dataStatus} />
        <span className="la-pill la-pill--unavailable la-num la-top-status-bar__scope-pill" data-stale={stale ? 'true' : 'false'}>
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
      <div className="la-top-status-bar__group la-top-status-bar__actions">
        {onOpenCommandPalette && (
          <button
            type="button"
            className="la-top-status-bar__button la-focusable"
            onClick={onOpenCommandPalette}
            aria-label="打开命令面板（Ctrl 或 ⌘ + K）"
          >
            <Search className="h-4 w-4 shrink-0" aria-hidden />
            <span className="la-top-status-bar__btn-label">⌘K</span>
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
          <span className="la-top-status-bar__btn-label">{theme === 'dark' ? '浅色' : '深色'}</span>
        </button>
        {onToggleInspector && (
          <button
            type="button"
            className="la-top-status-bar__button la-focusable"
            onClick={onToggleInspector}
            aria-pressed={inspectorOpen ?? false}
            aria-label={inspectorOpen ? '收起血缘检查器' : '展开血缘检查器'}
            title={inspectorOpen ? '收起血缘检查器，释放宽屏主区' : '展开血缘检查器'}
          >
            <PanelRight className="h-4 w-4 shrink-0" aria-hidden />
            <span className="la-top-status-bar__btn-label">{inspectorOpen ? '收起检查器' : '血缘检查器'}</span>
          </button>
        )}
        {rightExtra}
        {onDisableThemePreview && (
          <button
            type="button"
            className="la-top-status-bar__button la-top-status-bar__exit-btn la-focusable"
            onClick={onDisableThemePreview}
            aria-label="关闭统一视觉主题，切回经典"
          >
            <span className="la-top-status-bar__btn-label">切回经典</span>
          </button>
        )}
      </div>
      <span className="la-sr-only" role="status" aria-live="polite" />
    </div>
  )
}

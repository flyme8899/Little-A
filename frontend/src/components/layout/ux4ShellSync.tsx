/**
 * PR-UX4-5 Layout 内部桥接子组件（必须在 `Ux4CanonicalProvider` 内渲染）。
 *
 * - `Ux4CanonicalSync`：监听 pathname/search 与弹层打开态，单事务 `commitCanonicalContext` 同步；
 *   0 DOM、0 存储写入、0 网络请求；提交函数引用稳定，不会引起父级 `<Outlet>` 重挂载。
 * - `Ux4ShellTopBar`：只读 `useUx4CanonicalSelector` 读取数据日/状态喂给 44px `LaTopStatusBar`。
 */
import { useCallback, useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import type { KVStoreLike } from '@/lib/uiV9Flags'
import { useUx4CanonicalCommit, useUx4CanonicalSelector } from '@/lib/ux4CanonicalContext'
import type { LaThemeMode } from '@/lib/ux1bThemeFlag'
import { useUx4PreviewControls } from '@/lib/ux4PreviewStore'
import { LaTopStatusBar } from '@/components/ux/LaTopStatusBar'
import { UxPreviewControlPopover } from './UxPreviewControlPopover'
import { parseUx4CanonicalFromSearch } from './ux4ShellCanonical'

export interface Ux4CanonicalSyncProps {
  readonly enabled: boolean
  readonly commandOpen: boolean
  readonly previewControlOpen: boolean
  readonly drawerOpen: boolean
}

export function Ux4CanonicalSync({ enabled, commandOpen, previewControlOpen, drawerOpen }: Ux4CanonicalSyncProps) {
  const commit = useUx4CanonicalCommit()
  const location = useLocation()

  useEffect(() => {
    const shortcutSuppressed = enabled && (commandOpen || previewControlOpen || drawerOpen)
    const fromUrl = enabled ? parseUx4CanonicalFromSearch(location.search) : {}
    commit({
      route: location.pathname,
      shortcutSuppressed,
      ...fromUrl,
    })
  }, [commit, enabled, location.pathname, location.search, commandOpen, previewControlOpen, drawerOpen])

  return null
}

export interface Ux4ShellTopBarProps {
  readonly localStore: KVStoreLike | null
  readonly themeMode: LaThemeMode
  readonly themeEnabled: boolean
  readonly masterUxEnabled: boolean
  readonly workspaceTitle: string
  readonly inspectorOpen: boolean
  readonly onToggleInspector?: () => void
  readonly onOpenCommandPalette: () => void
  readonly onPreviewControlOpenChange: (open: boolean) => void
}

export function Ux4ShellTopBar({
  localStore,
  themeMode,
  themeEnabled,
  masterUxEnabled,
  workspaceTitle,
  inspectorOpen,
  onToggleInspector,
  onOpenCommandPalette,
  onPreviewControlOpenChange,
}: Ux4ShellTopBarProps) {
  const sourceAsOf = useUx4CanonicalSelector(s => s.asOf)
  const dataStatus = useUx4CanonicalSelector(s => s.dataStatus)
  const controls = useUx4PreviewControls(localStore)

  const handleToggleTheme = useCallback((next: LaThemeMode) => {
    if (!themeEnabled) controls.setSwitchEnabled('ux1bTheme', true)
    controls.setThemeMode(next)
  }, [controls, themeEnabled])

  const handleExitClassic = useCallback(() => {
    controls.rollbackToClassic()
  }, [controls])

  const rightExtra = (
    <>
      {masterUxEnabled && (
        <button
          type="button"
          onClick={handleExitClassic}
          aria-label="体验预览中，切回经典"
          className="la-top-status-bar__button la-top-status-bar__master-exit la-focusable text-accent"
        >
          切回经典
        </button>
      )}
      <UxPreviewControlPopover localStore={localStore} onOpenChange={onPreviewControlOpenChange} />
    </>
  )

  return (
    <LaTopStatusBar
      theme={themeEnabled ? themeMode : 'dark'}
      onToggleTheme={handleToggleTheme}
      onOpenCommandPalette={onOpenCommandPalette}
      onDisableThemePreview={handleExitClassic}
      sourceAsOf={sourceAsOf}
      dataStatus={dataStatus}
      stale={dataStatus === 'stale'}
      workspaceTitle={workspaceTitle}
      inspectorOpen={inspectorOpen}
      onToggleInspector={onToggleInspector}
      rightExtra={rightExtra}
    >
      {masterUxEnabled && (
        <span className="hidden rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent xl:inline-flex">
          体验预览中
        </span>
      )}
    </LaTopStatusBar>
  )
}

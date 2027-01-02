/**
 * PR-UX4-5 Layout 内部桥接子组件（必须在 `Ux4CanonicalProvider` 内渲染）。
 *
 * - `Ux4CanonicalSync`：监听 pathname/search 与弹层打开态，单事务 `commitCanonicalContext` 同步；
 *   0 DOM、0 存储写入、0 网络请求；提交函数引用稳定，不会引起父级 `<Outlet>` 重挂载。
 * - `Ux4ShellTopBar`：只读 `useUx4CanonicalSelector` 读取数据日/状态喂给 44px `LaTopStatusBar`。
 */
import { useCallback, useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import type { KVStoreLike } from '@/lib/uiV9Flags'
import {
  DEFAULT_UX4_DECISION_STEPS,
  useUx4CanonicalCommit,
  useUx4CanonicalSelector,
  type Ux4CanonicalContextPatch,
  type Ux4CanonicalContextState,
} from '@/lib/ux4CanonicalContext'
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

/** 仅提取 URL 中显式出现的口径参数（用于保留子组件已提交值的 preserve 分支）。 */
function parseExplicitUrlPatch(search: string): Ux4CanonicalContextPatch {
  const params = new URLSearchParams(search)
  const full = parseUx4CanonicalFromSearch(search)
  return {
    ...(params.has('symbol') ? { symbol: full.symbol ?? null } : {}),
    ...(params.has('as_of') || params.has('asOf') ? { asOf: full.asOf ?? null } : {}),
    ...(params.has('share_asof_mode') ? { shareAsofMode: full.shareAsofMode } : {}),
    ...(params.has('adjustment') ? { adjustment: full.adjustment } : {}),
    ...(params.has('strict_pit') || params.has('share_asof_mode') ? { strictPit: full.strictPit } : {}),
  }
}

interface Ux4UrlParamPresence {
  readonly hasSymbol: boolean
  readonly hasAsOf: boolean
  readonly hasShareAsofMode: boolean
  readonly hasAdjustment: boolean
  readonly hasStrictPit: boolean
}

function readUrlParamPresence(search: string): Ux4UrlParamPresence {
  const params = new URLSearchParams(search)
  return {
    hasSymbol: params.has('symbol'),
    hasAsOf: params.has('as_of') || params.has('asOf'),
    hasShareAsofMode: params.has('share_asof_mode'),
    hasAdjustment: params.has('adjustment'),
    hasStrictPit: params.has('strict_pit') || params.has('share_asof_mode'),
  }
}

export function Ux4CanonicalSync({ enabled, commandOpen, previewControlOpen, drawerOpen }: Ux4CanonicalSyncProps) {
  const commit = useUx4CanonicalCommit()
  // 通过 selector 在 store 同步通知期间（早于 React 被动 effect 刷新）捕获最新 store.getState() 快照，
  // 避免 React 在 flush 子组件 useLayoutEffect 触发的被动 effect 时仍读到旧 render 闭包 state。
  const liveStateRef = useRef<Ux4CanonicalContextState | null>(null)
  useUx4CanonicalSelector(useCallback((s) => {
    liveStateRef.current = s
    return s
  }, []))

  const location = useLocation()
  const { pathname, search } = location
  const lastUrlSyncRef = useRef<{ pathname: string; search: string; urlSymbol: string | null } | null>(null)
  const prevUrlParamsRef = useRef<Ux4UrlParamPresence | null>(null)
  const lastCommittedScopeRef = useRef<{ route: string; symbol: string | null } | null>(null)

  // P3-1：shortcutSuppressed 独立事务同步，开关浮层绝不重放 URL 字段或覆写页面血缘。
  const shortcutSuppressed = enabled && (commandOpen || previewControlOpen || drawerOpen)
  useEffect(() => {
    commit({ shortcutSuppressed })
  }, [commit, shortcutSuppressed])

  // URL / 路由同步：只依赖 enabled / pathname / search。
  // 跨路由或 URL symbol 变更且 store 尚未反映目标值时，同事务清零旧血缘；
  // 若子组件 useLayoutEffect 已先于本 effect 提交当前新路由/目标 symbol 的血缘，则保留不覆写。
  useEffect(() => {
    const prev = lastUrlSyncRef.current
    const prevParams = prevUrlParamsRef.current
    const fullUrl = enabled ? parseUx4CanonicalFromSearch(search) : null
    const nextUrlSymbol = fullUrl?.symbol ?? null
    lastUrlSyncRef.current = { pathname, search, urlSymbol: nextUrlSymbol }
    prevUrlParamsRef.current = enabled ? readUrlParamPresence(search) : null

    if (!enabled || !fullUrl) {
      lastCommittedScopeRef.current = { route: pathname, symbol: null }
      commit({ route: pathname })
      return
    }

    // P3-3：仅当 (route, URL symbol) 作用域真正变化时重置 decisionSteps（重复规范化不重置）。
    const scopeChanged = lastCommittedScopeRef.current === null
      || lastCommittedScopeRef.current.route !== pathname
      || lastCommittedScopeRef.current.symbol !== nextUrlSymbol
    lastCommittedScopeRef.current = { route: pathname, symbol: nextUrlSymbol }

    // P3-2：同路由上某 URL 参数从上次存在变为本次删除时，同事务精确恢复默认值。
    const curParams = readUrlParamPresence(search)
    const removedDefaults: Ux4CanonicalContextPatch = prevParams
      ? {
          ...(prevParams.hasAsOf && !curParams.hasAsOf ? { asOf: fullUrl.asOf ?? null } : {}),
          ...(prevParams.hasShareAsofMode && !curParams.hasShareAsofMode ? { shareAsofMode: fullUrl.shareAsofMode } : {}),
          ...(prevParams.hasAdjustment && !curParams.hasAdjustment ? { adjustment: fullUrl.adjustment } : {}),
          ...(prevParams.hasStrictPit && !curParams.hasStrictPit ? { strictPit: fullUrl.strictPit } : {}),
        }
      : {}

    const current = liveStateRef.current
    if (!current) {
      commit({ route: pathname, ...fullUrl })
      return
    }
    const urlSymbolChanged = prev ? prev.urlSymbol !== nextUrlSymbol : false
    const needClearLineage = current.route !== pathname || (urlSymbolChanged && current.symbol !== nextUrlSymbol)

    if (needClearLineage) {
      commit({
        route: pathname,
        ...fullUrl,
        sourceSnapshotHash: null,
        dataStatus: 'unavailable',
        decisionSteps: DEFAULT_UX4_DECISION_STEPS,
      })
      return
    }

    // 子组件已在同一导航帧 useLayoutEffect 提交新路由血缘（或仅预览开关切换）：只补显式/已删回默认 URL 参数。
    commit({
      route: pathname,
      ...parseExplicitUrlPatch(search),
      ...removedDefaults,
      ...(scopeChanged ? { decisionSteps: DEFAULT_UX4_DECISION_STEPS } : {}),
    })
  }, [commit, enabled, pathname, search])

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

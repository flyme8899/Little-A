/**
 * Ux1cPageWorkspaceAdapter — Wave UX-4 共用图表工作区挂载适配器（PR-UX4-4）。
 *
 * StockAnalysis.tsx 与 Indices.tsx 共用：
 * - **单实例替换（严禁双渲染）**：工作区 ON 且未切回经典时仅渲染 `Ux1cChartWorkspace`，
 *   经典图表不挂载、不发重复 K 线请求；顶部胶囊「专业图表工作区 / 经典图表」原地单实例互切，
 *   切换不改写 URL，完整保留当前 symbol / as_of / 全部 URL 收敛参数；
 * - **单事务同帧 canonical context**：页面初始化、URL 变化或工作区内切换 symbol / as_of /
 *   interval / adjustment 时，一次 `commitCanonicalContext(...)` 提交全部字段（route、symbol、asOf、
 *   shareAsofMode、adjustment、strictPit、sourceSnapshotHash、dataStatus、shortcutSuppressed），
 *   同帧同步 URL 查询参数（仅更新工作区自有收敛参数，既有 chart_state / chart_workspace 等一律保留）；
 * - **直连已合入 `ux4CanonicalContext.tsx`**：外层存在 `Ux4CanonicalProvider` 时直接提交到同一 store；
 *   无 Provider（如页面级单测/独立挂载）时由本适配器内部兜底挂载 `Ux4CanonicalProvider`，
 *   绝不改该契约文件、绝不抛错；
 * - **主题 / options adapter**：图表主题经 `useUx1cChartThemeOptions()` 响应 `[data-la-theme]`，不靠 CSS 改画布；
 * - **统一 shortcutSuppressed**：抽屉 / 弹窗 / 命令面板（DOM 语义检测）打开时静默工作区快捷键；
 * - 页面层 R2 fail-closed 门控（invalid / strict_pit 等）经 `gateBlocked` 传入时两视图均不挂载。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  DEFAULT_UX4_DECISION_STEPS,
  Ux4CanonicalProvider,
  useUx4CanonicalCommit,
  type Ux4DataStatus,
} from '@/lib/ux4CanonicalContext'
import { isStrictCalendarDate } from '@/lib/chartStateV1'
import type { Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'
import {
  Ux1cChartWorkspace,
  type Ux1cWorkspaceContextSnapshot,
} from './Ux1cChartWorkspace'
import { useUx1cChartThemeOptions } from './useUx1cChartThemeOptions'
import { useUx1cOverlayOpenSignal } from './useUx1cOverlayOpenSignal'
import {
  buildUx1cPageWorkspaceSearch,
  readUx1cWorkspaceIntervalFromSearch,
} from './ux1cPageWorkspaceEntry'

export type Ux1cPageWorkspaceView = 'workspace' | 'classic'
export type Ux1cPageShareAsofMode = 'display_compat' | 'strict_pit' | null

export interface Ux1cPageWorkspaceAdapterProps {
  /** 当前页面路由标识（写入 canonical context.route） */
  readonly route: string
  readonly symbols: readonly string[]
  readonly activeSymbol: string
  readonly onSelectSymbol?: (symbol: string) => void
  readonly asOf?: string | null
  readonly shareAsofMode?: Ux1cPageShareAsofMode
  readonly adjustment?: 'none' | 'forward'
  readonly strictPit?: boolean
  readonly sourceSnapshotHash?: string | null
  readonly shortcutSuppressed?: boolean
  /** 经典图表渲染节点（工作区 OFF 时由页面直接渲染，不经过本适配器） */
  readonly renderClassic: () => ReactNode
  /** 页面层 R2 fail-closed 门控：true 时两视图均不挂载（0 请求），仅渲染 gateFallback 并仍同步 canonical */
  readonly gateBlocked?: boolean
  readonly gateFallback?: ReactNode
  /** 受控视图（未传则内部维护，默认 workspace） */
  readonly view?: Ux1cPageWorkspaceView
  readonly onViewChange?: (view: Ux1cPageWorkspaceView) => void
}

/**
 * 无外层 `Ux4CanonicalProvider` 时的兜底包装：
 * `useUx4CanonicalCommit()` 仅做一次 `useContext` 读取（不占 hook 槽位，不会产生状态不一致），
 * 外层缺失时抛错 → 捕获后在本适配器内挂载 `Ux4CanonicalProvider`（同一契约模块的 store）。
 */
function CanonicalContextScope({ children }: { readonly children: ReactNode }) {
  let hasOuterProvider = true
  try {
    useUx4CanonicalCommit()
  } catch {
    hasOuterProvider = false
  }
  if (hasOuterProvider) return <>{children}</>
  return <Ux4CanonicalProvider>{children}</Ux4CanonicalProvider>
}

export function Ux1cPageWorkspaceAdapter(props: Ux1cPageWorkspaceAdapterProps) {
  return (
    <CanonicalContextScope>
      <Ux1cPageWorkspaceAdapterBody {...props} />
    </CanonicalContextScope>
  )
}

interface AdapterContextInput {
  readonly symbol: string
  readonly interval: Ux1cWorkspaceInterval
  readonly asOf: string | null
  readonly shareAsofMode: Ux1cPageShareAsofMode
  readonly adjustment: 'none' | 'forward'
  readonly sourceSnapshotHash: string | null
  readonly dataStatus: Ux4DataStatus
  readonly strictPit: boolean
}

function Ux1cPageWorkspaceAdapterBody({
  route,
  symbols,
  activeSymbol,
  onSelectSymbol,
  asOf = null,
  shareAsofMode = null,
  adjustment = 'none',
  strictPit = false,
  sourceSnapshotHash = null,
  shortcutSuppressed: shortcutSuppressedProp = false,
  renderClassic,
  gateBlocked = false,
  gateFallback = null,
  view: controlledView,
  onViewChange,
}: Ux1cPageWorkspaceAdapterProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const commitCanonicalContext = useUx4CanonicalCommit()
  const themeOptions = useUx1cChartThemeOptions()
  const overlayOpen = useUx1cOverlayOpenSignal()
  const shortcutSuppressed = shortcutSuppressedProp || overlayOpen

  const [internalView, setInternalView] = useState<Ux1cPageWorkspaceView>('workspace')
  const view: Ux1cPageWorkspaceView = controlledView ?? internalView

  const locationRef = useRef(location)
  const activeSymbolRef = useRef(activeSymbol)
  const asOfRef = useRef(asOf)
  const strictPitRef = useRef(strictPit || shareAsofMode === 'strict_pit')
  const shortcutSuppressedRef = useRef(shortcutSuppressed)
  const liveDataStatusRef = useRef<Ux4DataStatus>('unavailable')
  const lastCommittedRouteSymbolRef = useRef<string | null>(null)
  const onSelectSymbolRef = useRef(onSelectSymbol)
  const onViewChangeRef = useRef(onViewChange)
  locationRef.current = location
  activeSymbolRef.current = activeSymbol
  asOfRef.current = asOf
  strictPitRef.current = strictPit || shareAsofMode === 'strict_pit'
  shortcutSuppressedRef.current = shortcutSuppressed
  onSelectSymbolRef.current = onSelectSymbol
  onViewChangeRef.current = onViewChange

  const intervalFromUrl = readUx1cWorkspaceIntervalFromSearch(location.search)
  const effectiveInterval: Ux1cWorkspaceInterval = intervalFromUrl ?? 'day'

  /** 单事务提交：一次 commitCanonicalContext 覆盖全部字段，并在同一事件帧同步 URL 收敛参数。 */
  const applyContext = useCallback((ctx: AdapterContextInput, syncUrl: boolean) => {
    const loc = locationRef.current
    const nextStrictPit = ctx.strictPit || ctx.shareAsofMode === 'strict_pit'
    // PR-UX4-4 R3：仅当 route 或有效 symbol 相对上次提交真正变化时，才在同一次提交事务中
    // 把 decisionSteps 归零到默认；同股同路由的 URL 规范化 / 视图切换重复同步绝不重置用户已确认步骤。
    const routeSymbolIdentity = `${route}\u0000${ctx.symbol}`
    const identityChanged = lastCommittedRouteSymbolRef.current !== routeSymbolIdentity
    lastCommittedRouteSymbolRef.current = routeSymbolIdentity
    commitCanonicalContext({
      route,
      symbol: ctx.symbol ? ctx.symbol : null,
      asOf: ctx.asOf,
      shareAsofMode: nextStrictPit ? 'strict_pit' : 'display_compat',
      adjustment: ctx.adjustment,
      strictPit: nextStrictPit,
      sourceSnapshotHash: ctx.sourceSnapshotHash,
      dataStatus: ctx.dataStatus,
      shortcutSuppressed: shortcutSuppressedRef.current,
      ...(identityChanged ? { decisionSteps: DEFAULT_UX4_DECISION_STEPS } : {}),
    })
    if (!syncUrl) return
    const nextSearch = buildUx1cPageWorkspaceSearch(loc.search, {
      symbol: ctx.symbol,
      asOf: ctx.asOf,
      shareAsofMode: ctx.shareAsofMode,
      adjustment: ctx.adjustment,
      interval: ctx.interval,
    })
    if (nextSearch !== loc.search) {
      navigate({ pathname: loc.pathname, search: nextSearch, hash: loc.hash }, { replace: true })
    }
  }, [commitCanonicalContext, navigate, route])

  // 工作区内部操作（切票 / as_of / interval / 复权）：同一事件帧提交 canonical + 更新 URL。
  const handleWorkspaceContextChange = useCallback((ctx: Ux1cWorkspaceContextSnapshot) => {
    liveDataStatusRef.current = ctx.dataStatus
    // 输入中的 as_of（如「2026-06」半截）由工作区本地 fail-closed 展示错态（0 请求），
    // 绝不把非法日期写入 URL 触发页面门控卸载工作区：仅在 null 或日历合法时收敛。
    const normalizedAsOf = ctx.asOf === null || isStrictCalendarDate(ctx.asOf) ? ctx.asOf : asOfRef.current
    applyContext({
      symbol: ctx.symbol,
      interval: ctx.interval,
      asOf: normalizedAsOf,
      shareAsofMode: ctx.shareAsofMode,
      adjustment: ctx.adjustment,
      sourceSnapshotHash: ctx.sourceSnapshotHash,
      dataStatus: ctx.dataStatus,
      strictPit: strictPitRef.current,
    }, true)
    if (ctx.symbol && ctx.symbol !== activeSymbolRef.current) {
      onSelectSymbolRef.current?.(ctx.symbol)
    }
  }, [applyContext])

  // 页面初始化 / URL 变化 / 视图切换 / 浮层状态变化：一次事务同步 canonical 与 URL 规范化。
  const propsSnapshotKey = JSON.stringify([
    route,
    activeSymbol,
    asOf,
    shareAsofMode,
    adjustment,
    strictPit,
    sourceSnapshotHash,
    shortcutSuppressed,
    view,
    gateBlocked,
    intervalFromUrl,
  ])
  const propsSnapshotRef = useRef({
    activeSymbol,
    asOf,
    shareAsofMode,
    adjustment,
    strictPit,
    sourceSnapshotHash,
    effectiveInterval,
  })
  propsSnapshotRef.current = {
    activeSymbol,
    asOf,
    shareAsofMode,
    adjustment,
    strictPit,
    sourceSnapshotHash,
    effectiveInterval,
  }
  // 布局期提交：保证后续 PR-UX4-5 血缘检查器在首帧/任意 URL 变化帧读到同一帧 canonical 值。
  useLayoutEffect(() => {
    const snap = propsSnapshotRef.current
    const dataStatus: Ux4DataStatus = view === 'workspace' && !gateBlocked
      ? liveDataStatusRef.current
      : 'unavailable'
    applyContext({
      symbol: snap.activeSymbol,
      interval: snap.effectiveInterval,
      asOf: snap.asOf,
      shareAsofMode: snap.shareAsofMode,
      adjustment: snap.adjustment,
      sourceSnapshotHash: snap.sourceSnapshotHash,
      dataStatus,
      strictPit: snap.strictPit,
    // R2 fail-closed：invalid / strict_pit 等门控态绝不改写 URL（保留原始非法收敛参数，绝不静默“修复”）
    }, !gateBlocked)
    // propsSnapshotKey 已覆盖全部依赖字段；applyContext 为稳定引用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propsSnapshotKey, applyContext])

  // 视图切换后回到经典视图：及时把 dataStatus 诚实回落（不保留旧 fresh）。
  useEffect(() => {
    if (view !== 'workspace' || gateBlocked) {
      liveDataStatusRef.current = 'unavailable'
    }
  }, [view, gateBlocked])

  const changeView = useCallback((next: Ux1cPageWorkspaceView) => {
    if (controlledView === undefined) setInternalView(next)
    onViewChangeRef.current?.(next)
  }, [controlledView])

  if (gateBlocked) {
    return (
      <div
        data-testid="ux1c-page-workspace-adapter"
        data-ux1c-adapter-route={route}
        data-ux1c-adapter-view="blocked"
        className="min-w-0"
      >
        {gateFallback}
      </div>
    )
  }

  const activeIdx = symbols.indexOf(activeSymbol)
  const initialSymbolIndex = activeIdx >= 0 ? activeIdx : 0

  return (
    <div
      data-testid="ux1c-page-workspace-adapter"
      data-ux1c-adapter-route={route}
      data-ux1c-adapter-view={view}
      className="min-w-0"
    >
      <div
        role="tablist"
        aria-label="图表视图切换"
        data-testid="ux1c-view-switch"
        className="mb-2 flex flex-wrap items-center gap-1.5"
      >
        <button
          type="button"
          role="tab"
          data-testid="ux1c-view-workspace"
          aria-selected={view === 'workspace'}
          onClick={() => changeView('workspace')}
          className={`inline-flex min-h-[32px] items-center rounded-full border px-3 py-1 text-xs transition-colors ${view === 'workspace'
            ? 'border-sky-400/50 bg-sky-400/15 text-sky-200'
            : 'border-border/60 bg-surface/40 text-secondary hover:bg-elevated'}`}
        >
          专业图表工作区
        </button>
        <button
          type="button"
          role="tab"
          data-testid="ux1c-view-classic"
          aria-selected={view === 'classic'}
          onClick={() => changeView('classic')}
          className={`inline-flex min-h-[32px] items-center rounded-full border px-3 py-1 text-xs transition-colors ${view === 'classic'
            ? 'border-sky-400/50 bg-sky-400/15 text-sky-200'
            : 'border-border/60 bg-surface/40 text-secondary hover:bg-elevated'}`}
        >
          经典图表
        </button>
      </div>

      {view === 'workspace' ? (
        <Ux1cChartWorkspace
          enabled
          symbols={symbols}
          initialSymbolIndex={initialSymbolIndex}
          activeSymbol={activeSymbol}
          activeAsOf={asOf}
          activeAdjustment={adjustment}
          activeShareAsofMode={shareAsofMode}
          activeInterval={effectiveInterval}
          sourceSnapshotHash={sourceSnapshotHash}
          shortcutSuppressed={shortcutSuppressed}
          themeOptions={themeOptions}
          onContextChange={handleWorkspaceContextChange}
        />
      ) : (
        <div data-testid="ux1c-classic-chart-view" className="min-w-0">
          {renderClassic()}
        </div>
      )}
    </div>
  )
}

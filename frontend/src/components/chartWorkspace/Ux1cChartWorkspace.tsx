/**
 * Ux1cChartWorkspace — Wave UX-1C 图表工作区首包组件（模块 A–D，默认严格 OFF）。
 *
 * 硬边界（冻结规范 ux1c-chart-workspace-exec-spec-v1.md）：
 * - 100% 只读：0 下单、0 自动写入、0 隐式改规则、0 持久化（kline 族不在 queryPersist 白名单）；
 * - `enabled === false` 渲染 null：0 挂载、0 请求、0 存储写入、0 键盘监听（物理四零）；
 * - 模块 A：切票即 abort 全部在途请求并递增单调 seq，非当前 seq / 已中止响应物理丢弃；
 *   重复 symbol 用唯一行上下文防串票；快捷键防抢焦点、焦点精准归还；
 * - 模块 B：chart_state 唯一解析器 + 静态 capability allowlist + 周/月临时桶 + 双哈希隔离；
 * - 模块 C：三类只读叠加层独立 fail-closed 降级，单源失败绝不阻塞主图与其他层；
 * - 模块 D：<768px 全宽单列 + 28px LaCrosshairBar + 折页 + pointer 十字星（不阻断纵向滚动）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { buildMonitorPriceLines } from '@/lib/price-alerts'
import { getDefaultRange } from '@/components/StockDailyKChart'
import { parseChartStateV1, type ChartStateV1 } from '@/lib/chartStateV1'
import type { KlinePitRequestContext } from '@/api/kline'
import {
  UX1C_INTERVAL_LABELS_ZH,
  UX1C_SHORTCUT_INTERVAL_KEYS,
  UX1C_WORKSPACE_INTERVALS,
  assertUx1cRowContextMatches,
  canCommitUx1cOverlayResponse,
  classifyUx1cEventAnchor,
  classifyUx1cFetchError,
  classifyUx1cMinuteResponse,
  classifyUx1cRollupResponse,
  filterUx1cWatchPlans,
  isUx1cMinuteRequestPermitted,
  isolateUx1cDualHash,
  shouldHandleUx1cShortcut,
  ux1cIntervalCapability,
  ux1cSupportedEndpoint,
  UX1C_STALE_REASON_MESSAGES_ZH,
  type Ux1cChartLoadState,
  type Ux1cEventAnchorState,
  type Ux1cWorkspaceInterval,
  UX1C_UNAVAILABLE_REASON_MESSAGES_ZH,
} from '@/lib/ux1cChartWorkspace'
import { ux1cDailyQueryOptions, ux1cMinuteQueryOptions, ux1cRollupQueryOptions } from '@/lib/ux1cChartQueries'
import { LaCrosshairBar, type Ux1cCrosshairBarDatum } from './LaCrosshairBar'
import { Ux1cCandleChart, type Ux1cCandleDatum, type Ux1cEventMarkerDatum, type Ux1cOverlayLineDatum } from './Ux1cCandleChart'
import { Ux1cFoldPanel } from './Ux1cFoldPanel'

// ===== 叠加层只读数据源契约（依赖注入；fail-closed 降级由组件内部实现） =====

export interface Ux1cAlertLinesSourceResult {
  readonly lines: ReadonlyArray<{ readonly price: number; readonly direction: 'up' | 'down'; readonly label: string }>
}

export type Ux1cOverlaySources = {
  /** 预警线（只读当前标的有限价位监控规则）。缺省接入真实 GET /api/monitor-rules。 */
  alertLines?: (symbol: string, signal: AbortSignal) => Promise<Ux1cAlertLinesSourceResult>
  /** 观察计划位（只读；组件内部过滤 archived/superseded/strict_pit/跨 as_of）。未配置→诚实降级。 */
  watchPlans?: (symbol: string, signal: AbortSignal) => Promise<{ readonly plans: readonly unknown[] }>
  /** 事件证据锚点（只读；组件内部严格经 B-02 6 元组校验）。未配置→诚实降级。 */
  eventAnchors?: (symbol: string, signal: AbortSignal) => Promise<{ readonly anchors: readonly unknown[] }>
}

export interface Ux1cChartWorkspaceProps {
  /** 开关生效值（默认 OFF 时组件渲染 null，物理零挂载） */
  readonly enabled: boolean
  /** 股票列表（可含重复 symbol；以唯一行索引定位防串票） */
  readonly symbols: readonly string[]
  readonly initialSymbolIndex?: number
  /** 初始历史视图 as_of（null = 当日交互模式） */
  readonly initialAsOf?: string | null
  /** 初始 share_asof_mode（strict_pit 时分钟周期本地 unavailable 0 发 HTTP） */
  readonly initialShareAsofMode?: 'display_compat' | 'strict_pit' | null
  /** 高层弹窗/抽屉/命令面板打开状态（打开时快捷键全静默） */
  readonly shortcutSuppressed?: boolean
  /** 叠加层只读数据源（缺省：预警线接真实接口，计划位/事件锚点诚实降级） */
  readonly overlaySources?: Ux1cOverlaySources
}

interface Ux1cLayerState {
  readonly status: 'ready' | 'unavailable' | 'stale'
  readonly message_zh: string
}

const READY_LAYER: Ux1cLayerState = { status: 'ready', message_zh: '' }

function layerFromLoadState(state: Ux1cChartLoadState): Ux1cLayerState {
  if (state.kind === 'ready' || state.kind === 'loading') return READY_LAYER
  if (state.kind === 'aborted') return { status: 'unavailable', message_zh: '请求已中止，未改写任何可见状态。' }
  return { status: state.kind === 'stale' ? 'stale' : 'unavailable', message_zh: state.message_zh }
}

/** 主图 bars 归一化（日K行 / 分钟行 / rollup 桶通用；字段缺失诚实跳过该行）。 */
function toCandleBars(rows: readonly Record<string, unknown>[], timeKey: 'date' | 'datetime' | 'period_start'): Ux1cCandleDatum[] {
  const bars: Ux1cCandleDatum[] = []
  for (const row of rows) {
    const open = typeof row.open === 'number' ? row.open : Number(row.open)
    const high = typeof row.high === 'number' ? row.high : Number(row.high)
    const low = typeof row.low === 'number' ? row.low : Number(row.low)
    const close = typeof row.close === 'number' ? row.close : Number(row.close)
    if (![open, high, low, close].every(Number.isFinite)) continue
    const rawTime = row[timeKey]
    const time = typeof rawTime === 'string' ? rawTime : ''
    const volumeRaw = row.volume
    const volume = typeof volumeRaw === 'number' && Number.isFinite(volumeRaw) ? volumeRaw : null
    bars.push(Object.freeze({ time, open, high, low, close, volume }))
  }
  return bars
}

function defaultAlertLinesSource(symbol: string, signal: AbortSignal): Promise<Ux1cAlertLinesSourceResult> {
  return api.monitorRulesList().then((payload) => {
    void signal
    const lines = buildMonitorPriceLines(payload.rules ?? [], symbol)
    return {
      lines: lines.map(line => ({
        price: line.value,
        direction: line.label.startsWith('上穿') ? ('up' as const) : ('down' as const),
        label: `预警线 ${line.label}`,
      })),
    }
  })
}

const CONTAINER_STYLE: CSSProperties = {
  minWidth: 0,
  maxWidth: '100%',
  width: '100%',
  overflowX: 'hidden',
  paddingBottom: 'env(safe-area-inset-bottom)',
}

const INPUT_STYLE: CSSProperties = {
  fontSize: 16,
  minWidth: 0,
  maxWidth: '100%',
}

/** 稳定空引用：默认无叠加源时避免每渲染新 `{}` 触发 useEffect 无限重拉。 */
const DEFAULT_OVERLAY_SOURCES: Ux1cOverlaySources = Object.freeze({})

export function Ux1cChartWorkspace({
  enabled,
  symbols,
  initialSymbolIndex = 0,
  initialAsOf = null,
  initialShareAsofMode = null,
  shortcutSuppressed = false,
  overlaySources = DEFAULT_OVERLAY_SOURCES,
}: Ux1cChartWorkspaceProps) {
  const [symbolIndex, setSymbolIndex] = useState(Math.min(Math.max(initialSymbolIndex, 0), Math.max(symbols.length - 1, 0)))
  const [interval, setIntervalState] = useState<Ux1cWorkspaceInterval>('day')
  const [adjustment, setAdjustment] = useState<'none' | 'forward'>('none')
  const [asOf, setAsOf] = useState<string | null>(initialAsOf)
  const [excludeProvisional, setExcludeProvisional] = useState(false)
  const [overlaysVisible, setOverlaysVisible] = useState(true)
  const [crosshairLocked, setCrosshairLocked] = useState(false)
  const [crosshairIndex, setCrosshairIndex] = useState<number | null>(null)
  const [foldOpen, setFoldOpen] = useState({ chip: false, sub: false, lineage: false })
  const [alertLayer, setAlertLayer] = useState<Ux1cLayerState>(READY_LAYER)
  const [plansLayer, setPlansLayer] = useState<Ux1cLayerState>(READY_LAYER)
  const [eventsLayer, setEventsLayer] = useState<Ux1cLayerState>(READY_LAYER)
  const [alertLines, setAlertLines] = useState<ReadonlyArray<{ price: number; direction: 'up' | 'down'; label: string }>>([])
  const [planLines, setPlanLines] = useState<ReadonlyArray<{ price: number; plan_id: string; stale: boolean }>>([])
  const [eventMarkers, setEventMarkers] = useState<ReadonlyArray<Ux1cEventMarkerDatum>>([])
  const [eventAnchorNotice, setEventAnchorNotice] = useState('')

  /** ArrowUp/ArrowDown 切票后同步把焦点精准移至新选中行按钮（初始挂载不抢焦点）。 */
  const pendingFocusRowRef = useRef<number | null>(null)

  const symbol = symbolIndex >= 0 && symbolIndex < symbols.length ? symbols[symbolIndex]! : ''

  // ===== 模块 B：chart_state 唯一解析器（非法 as_of 等一律 fail-closed 显式错态，绝不静默修正） =====
  const shareAsofMode: 'display_compat' | 'strict_pit' | null = initialShareAsofMode ?? (asOf !== null ? 'display_compat' : null)
  const chartStateResult = useMemo(() => parseChartStateV1({
    schema_version: 'chart_state_v1',
    symbol: symbol || '000000',
    // chart_state_v1 的 interval 枚举仅 day/1m；week/month 走 rollup period 参数表达
    interval: interval === 'day' ? 'day' : '1m',
    trade_date: null,
    as_of: asOf,
    share_asof_mode: shareAsofMode,
    adjustment,
    source_snapshot_hash: null,
    source_page: 'ux1c_chart_workspace',
    latest_bar_time: null,
  }), [symbol, interval, asOf, adjustment, shareAsofMode])

  const capability = ux1cIntervalCapability(interval)
  const endpoint = ux1cSupportedEndpoint(interval)
  const pitContext: Partial<KlinePitRequestContext> | null = shareAsofMode !== null
    ? { as_of: asOf, share_asof_mode: shareAsofMode, adjustment, source_snapshot_hash: null }
    : { adjustment, source_snapshot_hash: null }
  const minutePermitted = isUx1cMinuteRequestPermitted(adjustment, asOf, shareAsofMode)
  // chart_state 解析失败（如非法 as_of）时不携带 PIT 上下文构造查询键，杜绝渲染期抛错；查询已被 enabled 门禁拦下 0 发 HTTP
  const effectivePitContext = chartStateResult.ok ? pitContext : null

  const dateRange = useMemo(() => getDefaultRange(), [])

  // ===== 主图查询（kline 族不在持久化白名单 → shouldPersistQuery 恒 false） =====
  const dailyQuery = useQuery({
    ...ux1cDailyQueryOptions(symbol, dateRange, chartStateResult.ok ? chartStateResult.value : null, effectivePitContext),
    enabled: enabled && capability.supported && endpoint === 'daily' && chartStateResult.ok && !!symbol,
  })
  const minuteQuery = useQuery({
    ...ux1cMinuteQueryOptions(symbol, asOf, chartStateResult.ok ? chartStateResult.value : null, effectivePitContext),
    enabled: enabled && capability.supported && endpoint === 'minute' && minutePermitted.permitted && chartStateResult.ok && !!symbol,
  })
  const rollupQuery = useQuery({
    ...ux1cRollupQueryOptions(symbol, {
      period: interval === 'week' ? 'week' : 'month',
      adjustment,
      as_of: chartStateResult.ok ? asOf : null,
      exclude_provisional: excludeProvisional,
    }),
    enabled: enabled && capability.supported && endpoint === 'rollup' && chartStateResult.ok && !!symbol,
  })

  // ===== 模块 B：三态归类（unavailable / stale / 空数据 严格互斥） =====
  const chartLoadState: Ux1cChartLoadState = useMemo(() => {
    if (!capability.supported) {
      return Object.freeze({ kind: 'unavailable', reason: capability.reason, message_zh: '' }) as Ux1cChartLoadState
    }
    if (!chartStateResult.ok) {
      return Object.freeze({ kind: 'unavailable', reason: 'invalid_params', message_zh: '' }) as Ux1cChartLoadState
    }
    if (endpoint === 'daily') {
      const rows = (dailyQuery.data as { rows?: unknown[] } | undefined)?.rows ?? []
      if (dailyQuery.isError) return classifyUx1cFetchError(dailyQuery.error)
      if (Array.isArray(rows) && rows.length === 0 && dailyQuery.isSuccess) {
        return Object.freeze({ kind: 'empty', reason: 'empty_bars', message_zh: '' })
      }
      return Object.freeze({ kind: 'ready' })
    }
    if (endpoint === 'minute') {
      if (!minutePermitted.permitted) {
        return Object.freeze({ kind: 'unavailable', reason: minutePermitted.reason!, message_zh: '' }) as Ux1cChartLoadState
      }
      if (minuteQuery.isError) return classifyUx1cFetchError(minuteQuery.error)
      if (minuteQuery.isSuccess) return classifyUx1cMinuteResponse(minuteQuery.data as { rows?: unknown; date?: unknown }, asOf)
      return Object.freeze({ kind: 'ready' })
    }
    if (rollupQuery.isError) return classifyUx1cFetchError(rollupQuery.error)
    if (rollupQuery.isSuccess) return classifyUx1cRollupResponse(rollupQuery.data as { bars?: unknown })
    return Object.freeze({ kind: 'ready' })
  }, [capability, endpoint, chartStateResult.ok, dailyQuery.isSuccess, dailyQuery.isError, dailyQuery.error, dailyQuery.data, minuteQuery.isSuccess, minuteQuery.isError, minuteQuery.error, minuteQuery.data, rollupQuery.isSuccess, rollupQuery.isError, rollupQuery.error, rollupQuery.data, minutePermitted, asOf])

  // ===== 模块 A：切票竞态防线（abort + 单调 seq + 唯一行上下文） =====
  const seqRef = useRef(0)
  const overlayAbortRef = useRef<AbortController | null>(null)
  const committedRowRef = useRef<{ rowIndex: number; symbol: string }>({ rowIndex: symbolIndex, symbol })

  const selectSymbolRow = useCallback((nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= symbols.length) return
    // 每次切票：先 abort 全部在途叠加层请求（主图请求由 react-query key 切换隔离并携带 abort signal）
    overlayAbortRef.current?.abort()
    overlayAbortRef.current = null
    seqRef.current += 1
    committedRowRef.current = { rowIndex: nextIndex, symbol: symbols[nextIndex]! }
    setSymbolIndex(nextIndex)
    setCrosshairIndex(null)
    setAlertLayer(READY_LAYER)
    setPlansLayer(READY_LAYER)
    setEventsLayer(READY_LAYER)
    setAlertLines([])
    setPlanLines([])
    setEventMarkers([])
    pendingFocusRowRef.current = nextIndex
  }, [symbols])

  // 切票后同步归还焦点到新选中行按钮（仅切票触发；初始挂载不抢焦点）
  useEffect(() => {
    if (pendingFocusRowRef.current === null) return
    const rowIndex = pendingFocusRowRef.current
    pendingFocusRowRef.current = null
    const rowButton = document.querySelector<HTMLElement>(`[data-testid="ux1c-symbol-row"][data-row-index="${rowIndex}"]`)
    rowButton?.focus()
  }, [symbolIndex])

  // ===== 模块 C：三类叠加层独立 fail-closed 拉取（overlaysVisible=false 零请求） =====
  useEffect(() => {
    if (!enabled || !overlaysVisible || !symbol) return
    overlayAbortRef.current?.abort()
    // 每次叠加层 effect 重跑（切票 / asOf 切变 / overlaysVisible 切变 / 外部 symbols 变化）
    // 都递增 seq 并同步唯一行上下文，保证全部旧在途响应物理丢弃
    seqRef.current += 1
    committedRowRef.current = { rowIndex: symbolIndex, symbol }
    const controller = new AbortController()
    overlayAbortRef.current = controller
    const seq = seqRef.current
    const committedRow = { rowIndex: symbolIndex, symbol }
    const canCommit = () => canCommitUx1cOverlayResponse({
      aborted: controller.signal.aborted,
      isCurrentSeq: seqRef.current === seq,
      rowMatches: assertUx1cRowContextMatches(committedRow, committedRowRef.current),
    })

    // 层1：预警线（默认真实接口；403/500/空 → 仅该层中文降级，不阻塞其他层）
    const alertSource = overlaySources.alertLines ?? defaultAlertLinesSource
    alertSource(symbol, controller.signal).then((result) => {
      if (!canCommit()) return
      setAlertLayer(READY_LAYER)
      setAlertLines(result.lines)
    }).catch((error: unknown) => {
      if (!canCommit()) return
      setAlertLines([])
      setAlertLayer(layerFromLoadState(classifyUx1cFetchError(error)))
    })

    // 层2：观察计划位（未配置 → source_not_configured 诚实降级）
    if (overlaySources.watchPlans) {
      overlaySources.watchPlans(symbol, controller.signal).then((result) => {
        if (!canCommit()) return
        const filtered = filterUx1cWatchPlans(result.plans ?? [], { symbol, viewAsOf: asOf })
        // 历史视图跨日合格计划保留展示且必带 stale 标记；层状态同步置 stale 中文提示
        setPlanLines([
          ...filtered.eligible.map(plan => ({ price: plan.price, plan_id: plan.plan_id, stale: false })),
          ...filtered.staleInHistoryView.map(plan => ({ price: plan.price, plan_id: plan.plan_id, stale: true })),
        ])
        setPlansLayer(filtered.staleInHistoryView.length > 0
          ? { status: 'stale', message_zh: UX1C_STALE_REASON_MESSAGES_ZH.cross_day_stale }
          : READY_LAYER)
      }).catch((error: unknown) => {
        if (!canCommit()) return
        setPlanLines([])
        setPlansLayer(layerFromLoadState(classifyUx1cFetchError(error)))
      })
    } else {
      setPlansLayer({ status: 'unavailable', message_zh: '观察计划位数据源未配置，已按诚实缺值展示，未伪造数据。' })
      setPlanLines([])
    }

    // 层3：事件证据锚点（未配置 → source_not_configured 诚实降级；6 元组 + 跨日 stale 门禁）
    if (overlaySources.eventAnchors) {
      overlaySources.eventAnchors(symbol, controller.signal).then((result) => {
        if (!canCommit()) return
        const states: Ux1cEventAnchorState[] = (result.anchors ?? []).map(anchor => classifyUx1cEventAnchor(anchor, { symbol, viewAsOf: asOf }))
        const unavailableCount = states.filter(s => s.status === 'unavailable').length
        const staleCount = states.filter(s => s.status === 'stale').length
        setEventsLayer(READY_LAYER)
        setEventAnchorNotice(
          unavailableCount === 0 && staleCount === 0
            ? ''
            : `事件证据锚点：${unavailableCount > 0 ? `${unavailableCount} 条因六元组校验未过或快照哈希缺失诚实标记不可用；` : ''}${staleCount > 0 ? `${staleCount} 条跨日过期，已标注过期提示，不猜坐标；` : ''}`,
        )
        setEventMarkers(states
          .filter((s): s is Extract<Ux1cEventAnchorState, { status: 'ready' }> => s.status === 'ready')
          .map(s => ({ time: s.target.bar_time, label: `事件锚点 ${s.target.bar_time}`, color: 'event' as const })))
      }).catch((error: unknown) => {
        if (!canCommit()) return
        setEventMarkers([])
        setEventAnchorNotice('')
        setEventsLayer(layerFromLoadState(classifyUx1cFetchError(error)))
      })
    } else {
      setEventsLayer({ status: 'unavailable', message_zh: '事件证据锚点数据源未配置，已按诚实缺值展示，未伪造数据。' })
      setEventMarkers([])
      setEventAnchorNotice('')
    }

    return () => {
      controller.abort()
    }
  }, [enabled, overlaysVisible, symbol, symbolIndex, asOf, overlaySources])

  // ===== 模块 A：受控快捷键（防抢焦点红线；OFF 态零监听） =====
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleUx1cShortcut(event, shortcutSuppressed)) return
      const key = event.key
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        event.preventDefault()
        const next = key === 'ArrowUp' ? symbolIndex - 1 : symbolIndex + 1
        selectSymbolRow(next)
        return
      }
      const intervalKey = UX1C_SHORTCUT_INTERVAL_KEYS[key]
      if (intervalKey) {
        event.preventDefault()
        setIntervalState(intervalKey)
        return
      }
      if (key === ' ') {
        event.preventDefault()
        setCrosshairLocked(prev => !prev)
        return
      }
      if (key === 'E' || key === 'e') {
        event.preventDefault()
        setOverlaysVisible(prev => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, shortcutSuppressed, symbolIndex, selectSymbolRow])

  // ===== 双哈希隔离视图（模块 B） =====
  const dualHash = useMemo(() => {
    if (endpoint === 'rollup' && rollupQuery.isSuccess) {
      const data = rollupQuery.data as Record<string, unknown>
      return isolateUx1cDualHash({ source_snapshot_hash: null, bar_data_hash: data.bar_data_hash })
    }
    if (endpoint === 'daily' && dailyQuery.isSuccess) {
      const data = dailyQuery.data as Record<string, unknown>
      return isolateUx1cDualHash({ source_snapshot_hash: data.source_snapshot_hash, bar_data_hash: data.bar_data_hash })
    }
    return isolateUx1cDualHash({})
  }, [endpoint, rollupQuery.isSuccess, rollupQuery.data, dailyQuery.isSuccess, dailyQuery.data])

  // ===== 渲染数据 =====
  const bars: Ux1cCandleDatum[] = useMemo(() => {
    if (endpoint === 'daily') {
      const rows = (dailyQuery.data as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? []
      return toCandleBars(rows, 'date')
    }
    if (endpoint === 'minute') {
      const rows = (minuteQuery.data as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? []
      return toCandleBars(rows, 'datetime')
    }
    if (endpoint === 'rollup') {
      const data = rollupQuery.data as { bars?: Record<string, unknown>[] } | undefined
      return toCandleBars(data?.bars ?? [], 'period_start')
    }
    return []
  }, [endpoint, dailyQuery.data, minuteQuery.data, rollupQuery.data])

  const rollupData = rollupQuery.data as { has_provisional_bar?: boolean; provisional_notice?: string | null } | undefined
  const showProvisionalBadge = endpoint === 'rollup'
    && rollupData?.has_provisional_bar === true
    && !excludeProvisional

  const crosshairDatum: Ux1cCrosshairBarDatum = useMemo(() => {
    const index = crosshairIndex !== null && crosshairIndex < bars.length ? crosshairIndex : bars.length - 1
    const bar = index >= 0 ? bars[index] : undefined
    if (!bar) return { time: '', open: null, high: null, low: null, close: null, volume: null }
    return bar
  }, [bars, crosshairIndex])

  const overlayLineData: Ux1cOverlayLineDatum[] = useMemo(() => {
    if (!overlaysVisible) return []
    return [
      ...alertLines.map(line => ({
        price: line.price,
        label: line.label,
        color: line.direction === 'up' ? ('up' as const) : ('down' as const),
      })),
      ...planLines.map(plan => ({
        price: plan.price,
        label: `观察计划位 ${plan.plan_id}${plan.stale ? '（跨日过期）' : ''}`,
        color: 'alert' as const,
      })),
    ]
  }, [overlaysVisible, alertLines, planLines])

  const visibleEventMarkers: readonly Ux1cEventMarkerDatum[] = overlaysVisible ? eventMarkers : []

  if (!enabled) return null

  const unavailableReasonZh = chartLoadState.kind === 'unavailable'
    ? (chartLoadState.message_zh || UX1C_UNAVAILABLE_REASON_MESSAGES_ZH[chartLoadState.reason] || '当前周期不可用。')
    : ''
  const staleZh = chartLoadState.kind === 'stale' ? chartLoadState.message_zh : ''
  const emptyZh = chartLoadState.kind === 'empty' ? chartLoadState.message_zh : ''

  const layerBadge = (layer: Ux1cLayerState, name: string): string => {
    if (layer.status === 'ready') return `${name}：正常`
    if (layer.status === 'stale') return `${name}：过期 — ${layer.message_zh}`
    return `${name}：不可用 — ${layer.message_zh}`
  }

  return (
    <div data-testid="ux1c-chart-workspace" className="ux1c-chart-workspace flex flex-col md:flex-row" style={CONTAINER_STYLE}>
      {/* 列表：<768px 全宽单列（无 48px 并排栏）；>=768px 左侧列表 */}
      <nav aria-label="标的列表" data-testid="ux1c-symbol-list" className="flex md:flex-col flex-row overflow-x-auto md:overflow-x-hidden md:w-56 md:shrink-0" style={{ minWidth: 0, maxWidth: '100%' }}>
        {symbols.map((sym, i) => (
          <button
            key={`${i}-${sym}`}
            type="button"
            data-testid="ux1c-symbol-row"
            data-row-index={i}
            aria-current={i === symbolIndex}
            onClick={() => selectSymbolRow(i)}
            className="px-3 py-2 text-left"
            style={{ minHeight: 44, minWidth: 44, whiteSpace: 'nowrap', overflowWrap: 'anywhere' }}
          >
            {sym}
          </button>
        ))}
      </nav>
      <div className="flex-1 flex flex-col" style={{ minWidth: 0, maxWidth: '100%' }}>
        {/* 周期 / 口径 / as_of 控制条 */}
        <div data-testid="ux1c-interval-bar" className="flex flex-wrap items-center gap-1" style={{ minWidth: 0, maxWidth: '100%' }}>
          {UX1C_WORKSPACE_INTERVALS.map((itv) => {
            const cap = ux1cIntervalCapability(itv)
            return (
              <button
                key={itv}
                type="button"
                data-testid="ux1c-interval-btn"
                data-interval={itv}
                data-supported={cap.supported}
                aria-pressed={itv === interval}
                onClick={() => setIntervalState(itv)}
                style={{ minHeight: 32, minWidth: 44, padding: '4px 8px' }}
                title={cap.supported ? undefined : '该周期后端未提供接口契约'}
              >
                {UX1C_INTERVAL_LABELS_ZH[itv]}
              </button>
            )
          })}
          <button
            type="button"
            data-testid="ux1c-adjustment-btn"
            onClick={() => setAdjustment(prev => (prev === 'none' ? 'forward' : 'none'))}
            style={{ minHeight: 32, minWidth: 44, padding: '4px 8px' }}
          >
            {adjustment === 'none' ? '不复权' : '前复权'}
          </button>
          <input
            data-testid="ux1c-asof-input"
            aria-label="历史时点"
            placeholder="历史时点（YYYY-MM-DD，留空=当日）"
            value={asOf ?? ''}
            onChange={(e) => {
              const v = e.target.value
              setAsOf(v.trim() === '' ? null : v.trim())
            }}
            style={INPUT_STYLE}
          />
          <button
            type="button"
            data-testid="ux1c-overlay-toggle"
            aria-pressed={overlaysVisible}
            onClick={() => setOverlaysVisible(prev => !prev)}
            style={{ minHeight: 32, minWidth: 44, padding: '4px 8px' }}
          >
            {overlaysVisible ? '隐藏叠加层' : '显示叠加层'}
          </button>
        </div>

        {/* 28px 十字星信息条（主图上方，防遮挡） */}
        <LaCrosshairBar datum={crosshairDatum} isLive={crosshairIndex === null} />

        {/* 主图 */}
        <div style={{ minWidth: 0, maxWidth: '100%' }}>
          <Ux1cCandleChart
            bars={bars}
            overlayLines={overlayLineData}
            eventMarkers={visibleEventMarkers}
            crosshairIndex={crosshairIndex}
            onCrosshairChange={(idx) => {
              // Space 锁定期间 pointerdown/move/up 一律不改写十字星（仅 pointercancel 或解锁后生效）
              if (crosshairLocked) return
              setCrosshairIndex(idx)
            }}
            onPointerCancelReset={() => setCrosshairIndex(null)}
          />
          {showProvisionalBadge ? (
            <div data-testid="ux1c-provisional-badge" role="status" style={{ fontSize: 12 }}>
              ⚠ 未收盘临时桶{rollupData?.provisional_notice ? `：${rollupData.provisional_notice}` : ''}
            </div>
          ) : null}
          <div className="flex items-center gap-2" style={{ fontSize: 12 }}>
            <button
              type="button"
              data-testid="ux1c-exclude-provisional-toggle"
              aria-pressed={excludeProvisional}
              onClick={() => setExcludeProvisional(prev => !prev)}
              style={{ minHeight: 32, minWidth: 44, padding: '4px 8px' }}
            >
              {excludeProvisional ? '已排除临时桶' : '排除临时桶'}
            </button>
            <span data-testid="ux1c-dual-hash" style={{ overflowWrap: 'anywhere', wordBreak: 'break-word', minWidth: 0 }}>
              {`快照哈希 ${dualHash.source_snapshot_hash === null ? 'null' : dualHash.source_snapshot_hash}｜柱哈希 ${dualHash.bar_data_hash === null ? 'null' : dualHash.bar_data_hash}`}
            </span>
          </div>
          {unavailableReasonZh ? (
            <div data-testid="ux1c-unavailable-note" role="alert" style={{ fontSize: 12 }}>{unavailableReasonZh}</div>
          ) : null}
          {staleZh ? <div data-testid="ux1c-stale-note" role="status" style={{ fontSize: 12 }}>{staleZh}</div> : null}
          {emptyZh ? <div data-testid="ux1c-empty-note" role="status" style={{ fontSize: 12 }}>{emptyZh}</div> : null}
        </div>

        {/* 三类叠加层状态（独立 fail-closed 中文降级标签） */}
        <div data-testid="ux1c-overlay-legend" style={{ fontSize: 12, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
          <div data-testid="ux1c-layer-alerts">{layerBadge(alertLayer, '预警线')}</div>
          <div data-testid="ux1c-layer-plans">{layerBadge(plansLayer, '观察计划位')}</div>
          <div data-testid="ux1c-layer-events">{layerBadge(eventsLayer, '事件证据锚点')}</div>
          {eventAnchorNotice ? <div data-testid="ux1c-event-anchor-notice">{eventAnchorNotice}</div> : null}
        </div>

        {/* 下置折叠折页（aria-expanded + 44px 热区） */}
        <div className="flex flex-col gap-2" style={{ minWidth: 0, maxWidth: '100%' }}>
          <Ux1cFoldPanel id="chip" title="筹码（只读）" open={foldOpen.chip} onToggle={open => setFoldOpen(prev => ({ ...prev, chip: open }))}>
            <span data-testid="ux1c-fold-chip-body">
              {bars.length > 0 ? `当前视图 ${bars.length} 根K线，仅只读展示，无写入。` : '暂无可展示的K线数据。'}
            </span>
          </Ux1cFoldPanel>
          <Ux1cFoldPanel id="sub" title="副图（只读）" open={foldOpen.sub} onToggle={open => setFoldOpen(prev => ({ ...prev, sub: open }))}>
            <span data-testid="ux1c-fold-sub-body">
              {bars.length > 0 ? `最近一根：收 ${String(bars[bars.length - 1]!.close)}　量 ${bars[bars.length - 1]!.volume ?? '—'}` : '暂无副图数据。'}
            </span>
          </Ux1cFoldPanel>
          <Ux1cFoldPanel id="lineage" title="数据血缘（只读）" open={foldOpen.lineage} onToggle={open => setFoldOpen(prev => ({ ...prev, lineage: open }))}>
            <span data-testid="ux1c-fold-lineage-body">
              {`周期 ${UX1C_INTERVAL_LABELS_ZH[interval]}｜复权 ${adjustment === 'none' ? '不复权' : '前复权'}｜as_of ${asOf ?? '当日'}｜快照哈希 ${dualHash.source_snapshot_hash === null ? 'null' : dualHash.source_snapshot_hash}｜柱哈希 ${dualHash.bar_data_hash === null ? 'null' : dualHash.bar_data_hash}`}
            </span>
          </Ux1cFoldPanel>
        </div>
      </div>
    </div>
  )
}

/** 供测试与宿主复用的 chart_state 构造器（唯一解析器入口）。 */
export function buildUx1cChartState(input: {
  symbol: string
  interval: Ux1cWorkspaceInterval
  asOf: string | null
  adjustment: 'none' | 'forward'
}): { ok: true; value: ChartStateV1 } | { ok: false } {
  const result = parseChartStateV1({
    schema_version: 'chart_state_v1',
    symbol: input.symbol,
    interval: input.interval === 'day' ? 'day' : '1m',
    trade_date: null,
    as_of: input.asOf,
    share_asof_mode: input.asOf !== null ? 'display_compat' : null,
    adjustment: input.adjustment,
    source_snapshot_hash: null,
    source_page: 'ux1c_chart_workspace',
    latest_bar_time: null,
  })
  return result.ok ? { ok: true, value: result.value } : { ok: false }
}

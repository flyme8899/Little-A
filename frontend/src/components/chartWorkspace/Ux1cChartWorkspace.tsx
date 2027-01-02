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
  parseUx1cFiniteNumber,
  shouldHandleUx1cShortcut,
  ux1cIntervalCapability,
  ux1cMarkerBarIndex,
  ux1cNormalizeMinuteStamp,
  ux1cSupportedEndpoint,
  computeUx1cDailyDateRange,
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
import type { Ux1cChartThemeOptions } from './ux1cChartThemeOptions'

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
  /**
   * 页面态受控同步（PR-UX4-4 共用挂载适配器注入；缺省不传 → 既有行为 100% 不变）：
   * 外部 URL / 页面状态变化时同步选中行 / as_of / 复权口径 / 周期 / share_asof_mode。
   */
  readonly activeSymbol?: string | null
  readonly activeAsOf?: string | null
  readonly activeAdjustment?: 'none' | 'forward' | null
  readonly activeShareAsofMode?: 'display_compat' | 'strict_pit' | null
  readonly activeInterval?: Ux1cWorkspaceInterval | null
  /** 选股来源快照哈希（收敛参数；缺省 null 保持既有 chart_state_v1 契约） */
  readonly sourceSnapshotHash?: string | null
  /** 上下文单帧同步回调（symbol/interval/as_of/adjustment/share_asof_mode/data_status） */
  readonly onContextChange?: (snapshot: Ux1cWorkspaceContextSnapshot) => void
  /** theme/options adapter 注入的图表主题（缺省 null → 既有默认外观零回归） */
  readonly themeOptions?: Ux1cChartThemeOptions | null
}

/** 工作区当前可观测量快照（供宿主单事务同步 canonical context 与 URL 收敛参数）。 */
export type Ux1cWorkspaceDataStatus = 'fresh' | 'stale' | 'reconnecting' | 'unavailable' | 'backfill'

export interface Ux1cWorkspaceContextSnapshot {
  readonly symbol: string
  readonly interval: Ux1cWorkspaceInterval
  readonly asOf: string | null
  readonly shareAsofMode: 'display_compat' | 'strict_pit' | null
  readonly adjustment: 'none' | 'forward'
  readonly sourceSnapshotHash: string | null
  readonly dataStatus: Ux1cWorkspaceDataStatus
}

interface Ux1cLayerState {
  readonly status: 'ready' | 'unavailable' | 'stale'
  readonly message_zh: string
}

const READY_LAYER: Ux1cLayerState = { status: 'ready', message_zh: '' }

/** P3-1：strict_pit 严格时点回放阻断实时叠加数据请求的统一中文文案。 */
const UX1C_STRICT_PIT_BLOCKED_ZH = '严格时点模式已阻断实时预警规则请求'

function layerFromLoadState(state: Ux1cChartLoadState): Ux1cLayerState {
  if (state.kind === 'ready' || state.kind === 'loading') return READY_LAYER
  if (state.kind === 'aborted') return { status: 'unavailable', message_zh: '请求已中止，未改写任何可见状态。' }
  return { status: state.kind === 'stale' ? 'stale' : 'unavailable', message_zh: state.message_zh }
}

/**
 * 主图 bars 归一化（P2-4 严格有限数字解析）：
 * OHLC 仅接受有限 number 或非空数字字符串；null/undefined/空串/布尔/NaN/Infinity 一律
 * 拒收并跳过该行（绝不 Number(null) 伪造成 0 价蜡烛），返回跳过条数供界面中文提示。
 * time 字段缺失同样跳过（无坐标不画）。
 */
function toCandleBars(
  rows: readonly Record<string, unknown>[],
  timeKey: 'date' | 'datetime' | 'period_start',
): { bars: Ux1cCandleDatum[]; skippedInvalid: number } {
  const bars: Ux1cCandleDatum[] = []
  let skippedInvalid = 0
  for (const row of rows) {
    const open = parseUx1cFiniteNumber(row.open)
    const high = parseUx1cFiniteNumber(row.high)
    const low = parseUx1cFiniteNumber(row.low)
    const close = parseUx1cFiniteNumber(row.close)
    const rawTime = row[timeKey]
    const time = typeof rawTime === 'string' && rawTime.trim() !== '' ? rawTime : null
    if (open === null || high === null || low === null || close === null || time === null) {
      skippedInvalid += 1
      continue
    }
    const volume = parseUx1cFiniteNumber(row.volume)
    bars.push(Object.freeze({ time, open, high, low, close, volume }))
  }
  return { bars, skippedInvalid }
}

/**
 * 周/月 rollup 桶映射（P2-2 对齐真实后端字段 first_bar_time / last_bar_time）：
 * 展示 time 取 first_bar_time（兼容 period_start），并保留 startTime/endTime 区间供
 * 十字星信息条与事件锚点按周期区间匹配。
 */
function toRollupBars(rows: readonly Record<string, unknown>[]): { bars: Ux1cCandleDatum[]; skippedInvalid: number } {
  const bars: Ux1cCandleDatum[] = []
  let skippedInvalid = 0
  for (const row of rows) {
    const open = parseUx1cFiniteNumber(row.open)
    const high = parseUx1cFiniteNumber(row.high)
    const low = parseUx1cFiniteNumber(row.low)
    const close = parseUx1cFiniteNumber(row.close)
    const startTime = typeof row.first_bar_time === 'string' && row.first_bar_time.trim() !== ''
      ? row.first_bar_time
      : (typeof row.period_start === 'string' ? row.period_start : null)
    const endTime = typeof row.last_bar_time === 'string' && row.last_bar_time.trim() !== ''
      ? row.last_bar_time
      : (typeof row.period_end === 'string' ? row.period_end : null)
    if (open === null || high === null || low === null || close === null || startTime === null || endTime === null) {
      skippedInvalid += 1
      continue
    }
    const volume = parseUx1cFiniteNumber(row.volume)
    bars.push(Object.freeze({ time: startTime, startTime, endTime, open, high, low, close, volume }))
  }
  return { bars, skippedInvalid }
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
  activeSymbol = null,
  activeAsOf,
  activeAdjustment = null,
  activeShareAsofMode,
  activeInterval = null,
  sourceSnapshotHash = null,
  onContextChange,
  themeOptions = null,
}: Ux1cChartWorkspaceProps) {
  const [symbolIndex, setSymbolIndex] = useState(Math.min(Math.max(initialSymbolIndex, 0), Math.max(symbols.length - 1, 0)))
  const [interval, setIntervalState] = useState<Ux1cWorkspaceInterval>(activeInterval ?? 'day')
  const [adjustment, setAdjustment] = useState<'none' | 'forward'>(activeAdjustment ?? 'none')
  const [asOf, setAsOf] = useState<string | null>(activeAsOf !== undefined ? activeAsOf : initialAsOf)
  // PR-UX4-4 页面受控同步：props 变化在渲染期同帧对齐内部状态（避免 effect 迟到一帧导致旧值回写）。
  const [prevActiveSymbol, setPrevActiveSymbol] = useState<string | null>(activeSymbol ?? null)
  const [prevSymbolsProp, setPrevSymbolsProp] = useState<readonly string[]>(symbols)
  const [prevActiveAsOf, setPrevActiveAsOf] = useState<string | null | undefined>(activeAsOf)
  const [prevActiveAdjustment, setPrevActiveAdjustment] = useState<'none' | 'forward' | null>(activeAdjustment ?? null)
  const [prevActiveInterval, setPrevActiveInterval] = useState<Ux1cWorkspaceInterval | null>(activeInterval ?? null)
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

  // ===== PR-UX4-4 受控 props 渲染期对齐（缺省不传 → 0 行为变化） =====
  const activeSymbolNorm = activeSymbol ?? null
  if (activeSymbolNorm !== prevActiveSymbol || symbols !== prevSymbolsProp) {
    const activeChanged = activeSymbolNorm !== prevActiveSymbol
    setPrevActiveSymbol(activeSymbolNorm)
    setPrevSymbolsProp(symbols)
    // activeSymbol 显式变化优先；否则保持当前 symbol（列表重排时跟随其新行索引）
    const desired = activeChanged && activeSymbolNorm !== null ? activeSymbolNorm : symbol
    if (desired) {
      const idx = symbols.indexOf(desired)
      if (idx >= 0 && idx !== symbolIndex) {
        setSymbolIndex(idx)
        setCrosshairIndex(null)
      }
    }
  }
  if (activeAsOf !== undefined && activeAsOf !== prevActiveAsOf) {
    setPrevActiveAsOf(activeAsOf)
    setAsOf(activeAsOf)
  }
  if (activeAdjustment != null && activeAdjustment !== prevActiveAdjustment) {
    setPrevActiveAdjustment(activeAdjustment)
    setAdjustment(activeAdjustment)
  }
  if ((activeInterval ?? null) !== prevActiveInterval) {
    setPrevActiveInterval(activeInterval ?? null)
    setIntervalState(activeInterval ?? 'day')
  }

  // ===== 模块 B：chart_state 唯一解析器（非法 as_of 等一律 fail-closed 显式错态，绝不静默修正） =====
  const shareAsofMode: 'display_compat' | 'strict_pit' | null = activeShareAsofMode ?? initialShareAsofMode ?? (asOf !== null ? 'display_compat' : null)
  const chartStateResult = useMemo(() => parseChartStateV1({
    schema_version: 'chart_state_v1',
    symbol: symbol || '000000',
    // chart_state_v1 的 interval 枚举仅 day/1m；week/month 走 rollup period 参数表达
    interval: interval === 'day' ? 'day' : '1m',
    trade_date: null,
    as_of: asOf,
    share_asof_mode: shareAsofMode,
    adjustment,
    source_snapshot_hash: sourceSnapshotHash,
    source_page: 'ux1c_chart_workspace',
    latest_bar_time: null,
  }), [symbol, interval, asOf, adjustment, shareAsofMode, sourceSnapshotHash])

  const capability = ux1cIntervalCapability(interval)
  const endpoint = ux1cSupportedEndpoint(interval)
  const pitContext: Partial<KlinePitRequestContext> | null = shareAsofMode !== null
    ? { as_of: asOf, share_asof_mode: shareAsofMode, adjustment, source_snapshot_hash: sourceSnapshotHash }
    : { adjustment, source_snapshot_hash: sourceSnapshotHash }
  const minutePermitted = isUx1cMinuteRequestPermitted(adjustment, asOf, shareAsofMode)
  // chart_state 解析失败（如非法 as_of）时不携带 PIT 上下文构造查询键，杜绝渲染期抛错；查询已被 enabled 门禁拦下 0 发 HTTP
  const effectivePitContext = chartStateResult.ok ? pitContext : null

  // ===== P2-1 历史日 K 防未来数据泄露 =====
  // strict_pit 下历史日K本地拦截 0 发 HTTP；display_compat 下 end_date 严格设为 asOf。
  const dailyHistoryStrictPitBlocked = endpoint === 'daily' && asOf !== null && shareAsofMode === 'strict_pit'
  // P2-2：日 K 区间统一经 computeUx1cDailyDateRange——历史 end=asOf、start 安全回推 6 个月（start<end 不倒挂）；
  // 实时态无 asOf 以今日（Asia/Shanghai）为终点前推 6 个月
  const dailyAsOf = chartStateResult.ok && !dailyHistoryStrictPitBlocked ? asOf : null
  const todayCst = useMemo(() => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }), [])
  const dailyRange = useMemo(
    () => computeUx1cDailyDateRange(dailyAsOf, todayCst),
    [dailyAsOf, todayCst],
  )

  // ===== 主图查询（kline 族不在持久化白名单 → shouldPersistQuery 恒 false） =====
  const dailyQuery = useQuery({
    ...ux1cDailyQueryOptions(symbol, dailyRange, chartStateResult.ok ? chartStateResult.value : null, effectivePitContext),
    enabled: enabled && capability.supported && endpoint === 'daily' && chartStateResult.ok && !dailyHistoryStrictPitBlocked && !!symbol,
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

  // ===== 主图 bars 归一化（严格数字解析 + 历史视图未来行客户端截断） =====
  const mappedBars = useMemo((): { bars: Ux1cCandleDatum[]; skippedInvalid: number; skippedFuture: number } => {
    if (endpoint === 'daily') {
      const rows = (dailyQuery.data as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? []
      if (asOf !== null && shareAsofMode !== 'strict_pit') {
        // P2-1：客户端严格截断/核验，绝不渲染 date > asOf 的未来蜡烛（含后端注入实时蜡烛）
        const past = rows.filter(row => {
          const date = typeof row.date === 'string' ? row.date.slice(0, 10) : null
          return date !== null && date <= asOf
        })
        const { bars, skippedInvalid } = toCandleBars(past, 'date')
        return { bars, skippedInvalid, skippedFuture: rows.length - past.length }
      }
      const { bars, skippedInvalid } = toCandleBars(rows, 'date')
      return { bars, skippedInvalid, skippedFuture: 0 }
    }
    if (endpoint === 'minute') {
      const rows = (minuteQuery.data as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? []
      // P3-2：1m 非法分钟行（无法规范化为真实公历分钟）严格跳过——不渲染、不参与匹配
      const validRows = rows.filter((row) => {
        const t = typeof row.datetime === 'string' ? row.datetime : ''
        return t !== '' && ux1cNormalizeMinuteStamp(t) !== null
      })
      const { bars, skippedInvalid } = toCandleBars(validRows, 'datetime')
      return { bars, skippedInvalid: skippedInvalid + (rows.length - validRows.length), skippedFuture: 0 }
    }
    if (endpoint === 'rollup') {
      const rows = (rollupQuery.data as { bars?: Record<string, unknown>[] } | undefined)?.bars ?? []
      const { bars, skippedInvalid } = toRollupBars(rows)
      return { bars, skippedInvalid, skippedFuture: 0 }
    }
    return { bars: [], skippedInvalid: 0, skippedFuture: 0 }
  }, [endpoint, dailyQuery.data, minuteQuery.data, rollupQuery.data, asOf, shareAsofMode])

  // ===== 模块 B：三态归类（unavailable / stale / 空数据 严格互斥） =====
  const chartLoadState: Ux1cChartLoadState = useMemo(() => {
    if (!capability.supported) {
      return Object.freeze({ kind: 'unavailable', reason: capability.reason, message_zh: '' }) as Ux1cChartLoadState
    }
    if (!chartStateResult.ok) {
      return Object.freeze({
        kind: 'unavailable',
        reason: 'invalid_as_of_local',
        message_zh: UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.invalid_as_of_local,
      }) as Ux1cChartLoadState
    }
    if (endpoint === 'daily') {
      if (dailyHistoryStrictPitBlocked) {
        return Object.freeze({
          kind: 'unavailable',
          reason: 'strict_pit_daily_unsupported',
          message_zh: UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.strict_pit_daily_unsupported,
        }) as Ux1cChartLoadState
      }
      if (dailyQuery.isError) return classifyUx1cFetchError(dailyQuery.error)
      // 过滤未来行后无行 → 空/不可用态（绝不渲染未来蜡烛冒充）
      if (dailyQuery.isSuccess && mappedBars.bars.length === 0) {
        return Object.freeze({
          kind: 'empty',
          reason: 'empty_bars',
          message_zh: UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.empty_bars,
        })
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
  }, [capability, endpoint, chartStateResult.ok, dailyHistoryStrictPitBlocked, mappedBars.bars.length, dailyQuery.isSuccess, dailyQuery.isError, dailyQuery.error, minuteQuery.isSuccess, minuteQuery.isError, minuteQuery.error, minuteQuery.data, rollupQuery.isSuccess, rollupQuery.isError, rollupQuery.error, rollupQuery.data, minutePermitted, asOf])

  // ===== 模块 A：切票竞态防线（abort + 单调 seq + 唯一行上下文） =====
  const seqRef = useRef(0)
  const overlayAbortRef = useRef<AbortController | null>(null)
  const committedRowRef = useRef<{ rowIndex: number; symbol: string }>({ rowIndex: symbolIndex, symbol })
  /** P2-3：叠加层可见数据所属唯一行上下文 owner（渲染前校验，杜绝外部替换 symbols 残留）。 */
  const overlayOwnerRef = useRef<{ rowIndex: number; symbol: string; interval: Ux1cWorkspaceInterval; asOf: string | null; shareAsofMode: 'display_compat' | 'strict_pit' | null } | null>({ rowIndex: symbolIndex, symbol, interval, asOf, shareAsofMode })

  /**
   * 切票统一入口：`focus=true` 为键盘/点击用户切票（焦点精准归还新行）；
   * `focus=false` 为页面受控同步（activeSymbol / symbols 对齐），不抢焦点。
   */
  const applySymbolRow = useCallback((nextIndex: number, focus: boolean) => {
    if (nextIndex < 0 || nextIndex >= symbols.length) return
    // P3-1：再点已选行仅恢复焦点即返回，不清空叠加层、不重发请求
    if (nextIndex === symbolIndex) {
      if (focus) {
        document.querySelector<HTMLElement>(`[data-testid="ux1c-symbol-row"][data-row-index="${nextIndex}"]`)?.focus()
      }
      return
    }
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
    setEventAnchorNotice('')
    if (focus) pendingFocusRowRef.current = nextIndex
  }, [symbols, symbolIndex])

  const selectSymbolRow = useCallback((nextIndex: number) => {
    applySymbolRow(nextIndex, true)
  }, [applySymbolRow])

  // 切票后同步归还焦点到新选中行按钮（仅切票触发；初始挂载不抢焦点）
  useEffect(() => {
    if (pendingFocusRowRef.current === null) return
    const rowIndex = pendingFocusRowRef.current
    pendingFocusRowRef.current = null
    const rowButton = document.querySelector<HTMLElement>(`[data-testid="ux1c-symbol-row"][data-row-index="${rowIndex}"]`)
    rowButton?.focus()
  }, [symbolIndex])

  // P2-3/P3-4 + P3-1：上下文变化（symbols/symbolIndex/asOf/interval/shareAsofMode）立即同步
  // 清空叠加层可见状态（覆盖叠加层 effect 被短路的情况），0 残留；
  // 三层状态重置归口叠加层 effect（P3-1），此处只失效 owner 供首帧门控；
  // P3-3：owner 立即失效，首帧渲染门控随即生效，旧提示/旧状态绝不闪出
  useEffect(() => {
    overlayOwnerRef.current = null
    setAlertLines([])
    setPlanLines([])
    setEventMarkers([])
    setEventAnchorNotice('')
  }, [symbol, symbolIndex, asOf, interval, shareAsofMode])

  // ===== 模块 C：三类叠加层独立 fail-closed 拉取（overlaysVisible=false 零请求） =====
  useEffect(() => {
    // P3-1：strict_pit 严格时点回放不拉当前态实时叠加数据（默认预警规则等）——0 发任何 HTTP
    if (shareAsofMode === 'strict_pit') {
      overlayAbortRef.current?.abort()
      overlayAbortRef.current = null
      overlayOwnerRef.current = { rowIndex: symbolIndex, symbol, interval, asOf, shareAsofMode }
      seqRef.current += 1
      setAlertLayer({ status: 'unavailable', message_zh: UX1C_STRICT_PIT_BLOCKED_ZH })
      setPlansLayer({ status: 'unavailable', message_zh: UX1C_STRICT_PIT_BLOCKED_ZH })
      setEventsLayer({ status: 'unavailable', message_zh: UX1C_STRICT_PIT_BLOCKED_ZH })
      setAlertLines([])
      setPlanLines([])
      setEventMarkers([])
      setEventAnchorNotice('')
      return
    }
    // P3-8：非法 as_of 同步阻断叠加层请求（0 发 /api/monitor-rules 等）
    if (!enabled || !overlaysVisible || !symbol || !chartStateResult.ok) return
    overlayAbortRef.current?.abort()
    // 每次叠加层 effect 重跑（切票 / asOf 切变 / overlaysVisible 切变 / 外部 symbols 变化）
    // 都递增 seq 并同步唯一行上下文，保证全部旧在途响应物理丢弃；
    // 同时 P2-3/P3-4 立即同步清空全部叠加层可见状态（0 残留）
    seqRef.current += 1
    committedRowRef.current = { rowIndex: symbolIndex, symbol }
    overlayOwnerRef.current = { rowIndex: symbolIndex, symbol, interval, asOf, shareAsofMode }
    // P3-1：发起新上下文请求时同步重置三层状态（挂起期间绝不显示旧失败/过期/阻断文案）
    setAlertLayer(READY_LAYER)
    setPlansLayer(READY_LAYER)
    setEventsLayer(READY_LAYER)
    setAlertLines([])
    setPlanLines([])
    setEventMarkers([])
    setEventAnchorNotice('')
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
  }, [enabled, overlaysVisible, symbol, symbolIndex, asOf, overlaySources, chartStateResult.ok, shareAsofMode, interval])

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
  const bars: Ux1cCandleDatum[] = mappedBars.bars

  // P2-3 + P3-3：渲染期统一归属门控（与 overlayOwnerRef 精确比对全部上下文维度）
  // 外部换票 / 周期 / asOf / 复权口径变化后的首帧：叠加线、锚点提示、层状态文案一律空/中立态
  const isOverlayOwnedByCurrentContext = useMemo(() => {
    const owner = overlayOwnerRef.current
    return owner !== null
      && owner.rowIndex === symbolIndex
      && owner.symbol === symbol
      && owner.interval === interval
      && owner.asOf === asOf
      && owner.shareAsofMode === shareAsofMode
    // eslint-disable-next-line react-hooks/exhaustive-deps -- overlayOwnerRef 为 ref，随归属 effect 内 setState 触发的重渲染自然刷新
  }, [symbolIndex, symbol, interval, asOf, shareAsofMode, alertLines, planLines, eventMarkers])
  // useMemo 包裹（lint：避免条件数组每渲染新引用导致下游 useMemo 依赖抖动）
  const shownAlertLines = useMemo(
    () => (isOverlayOwnedByCurrentContext ? alertLines : []),
    [isOverlayOwnedByCurrentContext, alertLines],
  )
  const shownPlanLines = useMemo(
    () => (isOverlayOwnedByCurrentContext ? planLines : []),
    [isOverlayOwnedByCurrentContext, planLines],
  )
  const shownEventMarkers = useMemo(
    () => (isOverlayOwnedByCurrentContext ? eventMarkers : []),
    [isOverlayOwnedByCurrentContext, eventMarkers],
  )
  const shownEventAnchorNotice = isOverlayOwnedByCurrentContext ? eventAnchorNotice : ''

  const rollupData = rollupQuery.data as { has_provisional_bar?: boolean; provisional_notice?: string | null } | undefined
  const showProvisionalBadge = endpoint === 'rollup'
    && rollupData?.has_provisional_bar === true
    && !excludeProvisional

  const crosshairDatum: Ux1cCrosshairBarDatum = useMemo(() => {
    const index = crosshairIndex !== null && crosshairIndex < bars.length ? crosshairIndex : bars.length - 1
    const bar = index >= 0 ? bars[index] : undefined
    if (!bar) return { time: '', startTime: null, endTime: null, open: null, high: null, low: null, close: null, volume: null }
    return bar
  }, [bars, crosshairIndex])

  const overlayLineData: Ux1cOverlayLineDatum[] = useMemo(() => {
    if (!overlaysVisible) return []
    return [
      ...shownAlertLines.map(line => ({
        price: line.price,
        label: line.label,
        color: line.direction === 'up' ? ('up' as const) : ('down' as const),
      })),
      ...shownPlanLines.map(plan => ({
        price: plan.price,
        label: `观察计划位 ${plan.plan_id}${plan.stale ? '（跨日过期）' : ''}`,
        color: 'alert' as const,
      })),
    ]
  }, [overlaysVisible, shownAlertLines, shownPlanLines])

  const visibleEventMarkers: readonly Ux1cEventMarkerDatum[] = overlaysVisible ? shownEventMarkers : []

  // P3-6：锚点未落在当前视图周期内（匹配不到 bar）不绘制并中文提示
  const unmatchedAnchorCount = overlaysVisible
    ? shownEventMarkers.filter(marker => ux1cMarkerBarIndex(bars, marker.time, interval) < 0).length
    : 0

  // ===== PR-UX4-4 上下文单帧回调（供宿主单事务同步 canonical context + URL 收敛参数） =====
  const workspaceDataStatus: Ux1cWorkspaceDataStatus = chartLoadState.kind === 'ready'
    ? 'fresh'
    : chartLoadState.kind === 'stale'
      ? 'stale'
      : chartLoadState.kind === 'loading'
        ? 'reconnecting'
        : 'unavailable'
  const contextSnapshot = useMemo<Ux1cWorkspaceContextSnapshot>(() => Object.freeze({
    symbol,
    interval,
    asOf,
    shareAsofMode,
    adjustment,
    sourceSnapshotHash: sourceSnapshotHash ?? null,
    dataStatus: workspaceDataStatus,
  }), [symbol, interval, asOf, shareAsofMode, adjustment, sourceSnapshotHash, workspaceDataStatus])
  const lastEmittedContextRef = useRef<string>('')
  useEffect(() => {
    if (!enabled) return
    const key = JSON.stringify(contextSnapshot)
    if (lastEmittedContextRef.current === key) return
    lastEmittedContextRef.current = key
    onContextChange?.(contextSnapshot)
  }, [enabled, contextSnapshot, onContextChange])

  if (!enabled) return null

  const unavailableReasonZh = chartLoadState.kind === 'unavailable'
    ? (chartLoadState.message_zh || UX1C_UNAVAILABLE_REASON_MESSAGES_ZH[chartLoadState.reason] || '当前周期不可用。')
    : ''
  const staleZh = chartLoadState.kind === 'stale' ? chartLoadState.message_zh : ''
  const emptyZh = chartLoadState.kind === 'empty' ? chartLoadState.message_zh : ''

  // P3-3：叠加层空数组显示独立中文空标签，不显示「正常」；归属不匹配时渲染中立态（首帧不闪旧状态）
  const layerBadge = (layer: Ux1cLayerState, name: string, emptyLabel: string, hasData: boolean): string => {
    if (!isOverlayOwnedByCurrentContext) return `${name}：—`
    if (layer.status === 'ready') return hasData ? `${name}：正常` : `${name}：${emptyLabel}`
    if (layer.status === 'stale') return `${name}：过期 — ${layer.message_zh}`
    return `${name}：不可用 — ${layer.message_zh}`
  }

  return (
    <div
      data-testid="ux1c-chart-workspace"
      data-ux1c-chart-theme={themeOptions === null ? undefined : themeOptions.mode}
      className="ux1c-chart-workspace flex flex-col md:flex-row"
      style={CONTAINER_STYLE}
    >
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
            interval={interval}
            overlayLines={overlayLineData}
            eventMarkers={visibleEventMarkers}
            crosshairIndex={crosshairIndex}
            theme={themeOptions}
            symbol={symbol}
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
          {mappedBars.skippedFuture > 0 ? (
            <div data-testid="ux1c-future-rows-note" role="alert" style={{ fontSize: 12 }}>
              {`已丢弃 ${mappedBars.skippedFuture} 条晚于历史时点 as_of 的未来K线行，绝不渲染未来蜡烛。`}
            </div>
          ) : null}
          {mappedBars.skippedInvalid > 0 ? (
            <div data-testid="ux1c-skipped-rows-note" role="status" style={{ fontSize: 12 }}>
              {`已跳过 ${mappedBars.skippedInvalid} 条缺失价格数据的K线行，未伪造 0 价蜡烛。`}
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

        {/* 三类叠加层状态（独立 fail-closed 中文降级标签；P3-3 空数组显示独立中文空标签） */}
        <div data-testid="ux1c-overlay-legend" style={{ fontSize: 12, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
          {!chartStateResult.ok ? (
            <div data-testid="ux1c-overlay-invalid-note" role="alert">
              {UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.invalid_as_of_local}叠加层请求已同步阻断。
            </div>
          ) : null}
          <div data-testid="ux1c-layer-alerts">{layerBadge(alertLayer, '预警线', '暂无预警', shownAlertLines.length > 0)}</div>
          <div data-testid="ux1c-layer-plans">{layerBadge(plansLayer, '观察计划位', '暂无观察计划', shownPlanLines.length > 0)}</div>
          <div data-testid="ux1c-layer-events">{layerBadge(eventsLayer, '事件证据锚点', '暂无事件锚点', shownEventMarkers.length > 0)}</div>
          {shownEventAnchorNotice ? <div data-testid="ux1c-event-anchor-notice">{shownEventAnchorNotice}</div> : null}
          {isOverlayOwnedByCurrentContext && unmatchedAnchorCount > 0 ? (
            <div data-testid="ux1c-event-unmatched-note" role="status">
              {`${unmatchedAnchorCount} 条事件锚点未落在当前视图周期内，已拒绝绘制，未猜坐标。`}
            </div>
          ) : null}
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

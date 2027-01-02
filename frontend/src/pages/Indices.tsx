import { useEffect, useMemo, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient, type UseQueryOptions } from '@tanstack/react-query'
import { Activity, Loader2, Lock, RefreshCw } from 'lucide-react'
import { api, type IndexInstrument, type KlineRow, type MinuteKlineRow } from '@/lib/api'
import { QK } from '@/lib/queryKeys'
import { useCapabilities } from '@/lib/useSharedQueries'
import { EChartsCandlestick, type OHLC } from '@/components/EChartsCandlestick'
import { EChartsIntraday } from '@/components/EChartsIntraday'
import { klineDailyQueryOptions } from '@/lib/kline'
import { chartStateQueryDimension } from '@/lib/chartStateV1'
import { useUx1cChartWorkspaceFlag } from '@/lib/ux1cChartWorkspaceFlag'
import {
  UX1C_UNAVAILABLE_REASON_MESSAGES_ZH,
  isUx1cMinuteRequestPermitted,
} from '@/lib/ux1cChartWorkspace'
import { getRawStorageItem, trySetRawStorageItem } from '@/lib/storage'
import type { KVStoreLike } from '@/lib/chartV9Flag'
import {
  extractUx1cHttpErrorDetail,
  resolveUx1cEffectiveMinuteDate,
  resolveUx1cBypassChartState,
  truncateUx1cBypassRowsAtAsOf,
  ux1cBypassTodayCst,
  type Ux1cBypassResolver,
} from '@/lib/ux1cBypassChartState'
import { Ux1cPageWorkspaceAdapter } from '@/components/chartWorkspace/Ux1cPageWorkspaceAdapter'
import { useUx1cPageWorkspaceEntry } from '@/components/chartWorkspace/ux1cPageWorkspaceEntry'

function defaultRange() {
  const now = new Date()
  const end = now.toISOString().slice(0, 10)
  const s = new Date(now)
  s.setMonth(s.getMonth() - 6)
  return { start: s.toISOString().slice(0, 10), end }
}

function toOHLC(rows: KlineRow[]): OHLC[] {
  return rows
    .filter(r => r?.date != null && r.open != null && r.close != null)
    .map(r => ({
      date: typeof r.date === 'string' ? r.date.slice(0, 10) : String(r.date),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume ?? 0),
      ma5: r.ma5 != null ? Number(r.ma5) : null,
      ma10: r.ma10 != null ? Number(r.ma10) : null,
      ma20: r.ma20 != null ? Number(r.ma20) : null,
      ma60: r.ma60 != null ? Number(r.ma60) : null,
      macd_dif: r.macd_dif != null ? Number(r.macd_dif) : null,
      macd_dea: r.macd_dea != null ? Number(r.macd_dea) : null,
      macd_hist: r.macd_hist != null ? Number(r.macd_hist) : null,
      rsi_6: r.rsi_6 != null ? Number(r.rsi_6) : null,
      rsi_14: r.rsi_14 != null ? Number(r.rsi_14) : null,
      rsi_24: r.rsi_24 != null ? Number(r.rsi_24) : null,
      kdj_k: r.kdj_k != null ? Number(r.kdj_k) : null,
      kdj_d: r.kdj_d != null ? Number(r.kdj_d) : null,
      kdj_j: r.kdj_j != null ? Number(r.kdj_j) : null,
      boll_upper: r.boll_upper != null ? Number(r.boll_upper) : null,
      boll_lower: r.boll_lower != null ? Number(r.boll_lower) : null,
    }))
}

function fmtPct(v: number | null | undefined) {
  if (v == null || !Number.isFinite(Number(v))) return '--'
  return `${Number(v).toFixed(2)}%`
}

function fmtNum(v: number | null | undefined, digits = 2) {
  if (v == null || !Number.isFinite(Number(v))) return '--'
  return Number(v).toFixed(digits)
}

const PINNED_INDEXES = [
  { symbol: '000001.SH', name: '上证指数' },
  { symbol: '399001.SZ', name: '深证成指' },
  { symbol: '399006.SZ', name: '创业板指' },
  { symbol: '000680.SH', name: '科创综指' },
]

/** 工作区标的列表：PINNED_INDEXES 核心四只（与当前 URL symbol 同步选中）。 */
const PINNED_INDEX_SYMBOLS: readonly string[] = PINNED_INDEXES.map(item => item.symbol)

/** UX-1C 图表工作区开关的本地存储适配器（经 @/lib/storage 集中封装；仅 ON 门内 hook 才读取） */
const chartWorkspaceStore: KVStoreLike = {
  getItem: (key) => getRawStorageItem(key),
  setItem: (key, value) => { trySetRawStorageItem(key, value) },
}

interface IndicesDailyData {
  symbol?: string
  name?: string
  index_info?: IndexInstrument
  rows?: KlineRow[]
  source?: string
}

export function Indices() {
  const location = useLocation()
  // PR-UX4-4 顶层入口门：chart 工作区 URL 参数 / ?ux_preview=1 / 有效存储预览记录任一命中才进入
  // WorkspaceGate；默认 OFF（无任何入口）不挂载开关 hook（0 chart 键读取、0 存储写入、0 新挂载、0 额外请求）
  const enterWorkspaceGate = useUx1cPageWorkspaceEntry(location.search)
  if (!enterWorkspaceGate) return <IndicesPage workspaceSearch={null} />
  return <IndicesWorkspaceGate search={location.search} />
}

function IndicesWorkspaceGate({ search }: { search: string }) {
  const flag = useUx1cChartWorkspaceFlag(chartWorkspaceStore)
  return <IndicesPage workspaceSearch={flag.enabled ? search : null} />
}

function IndicesPage({ workspaceSearch }: { workspaceSearch: string | null }) {
  const qc = useQueryClient()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const symbolParam = searchParams.get('symbol') ?? ''
  const [selected, setSelected] = useState<string>(symbolParam)
  const [chartView, setChartView] = useState<'workspace' | 'classic'>('workspace')
  const [range, setRange] = useState(defaultRange)
  // 经典面板上报的日K来源 / 指数信息（工作区视图下经典面板不挂载 → 诚实回落 '--'）
  const [classicDailySource, setClassicDailySource] = useState<string | null>(null)
  const [classicIndexInfo, setClassicIndexInfo] = useState<IndexInstrument | null>(null)

  // 分时数据依赖分钟K批量数据 (kline.minute.batch)
  const caps = useCapabilities()
  const hasMinuteCap = !!caps.data?.capabilities?.['kline.minute.batch']

  // 指数标的固定核心四只 (产品契约, 不再提供全指数搜索/浏览)
  const topRows: IndexInstrument[] = PINNED_INDEXES.map(p => ({
    symbol: p.symbol, name: p.name, asset_type: 'index' as const,
  }))

  const workspaceMode = workspaceSearch !== null
  // PR-UX4-4 R3：ON 态以 URL symbol 为唯一渲染键（与 StockAnalysis.tsx 同构），
  // 外部 URL 切指数 / 浏览器后退前进立即生效，杜绝本地 state 与 URL 回写互相覆盖的 ping-pong；
  // URL 暂无 symbol 时回落页面本地 state 与首只核心指数。
  const urlSymbol = symbolParam.trim()
  const activeSelected = workspaceMode ? (urlSymbol || selected) : selected
  const selectedSymbol = activeSelected || topRows[0]?.symbol || ''

  useEffect(() => {
    if (symbolParam && symbolParam !== selected) setSelected(symbolParam)
  }, [selected, symbolParam])

  const selectIndex = (symbol: string) => {
    setSelected(symbol)
    // [R2 P1] 切换指数只更新 symbol：基于当前 location.search 拷贝 URLSearchParams，完整保留
    // chart_workspace / tf-ui-v9-chart-workspace / chart_ws / chart_state / as_of /
    // share_asof_mode / adjustment / source_snapshot_hash 等全部收敛参数，绝不重写整个 URL。
    // 默认 OFF 且无额外参数时，结果与原 setSearchParams({ symbol }) 完全一致。
    setSearchParams(() => {
      const next = new URLSearchParams(location.search)
      next.set('symbol', symbol)
      return next
    })
  }

  // ===== UX-1C 模块 E（默认 OFF / ON 才生效）：唯一 parseChartStateV1 解析 + 四维 PIT 收敛 =====
  // 经典图表视图：默认 OFF（物理四零原样）或工作区 ON 后用户点「经典图表」胶囊切回；
  // 工作区视图下经典图表不挂载、经典侧日K/分时查询不注册（0 重复 K 线请求 / 0 空闲缓存键）。
  const classicActive = !workspaceMode || chartView === 'classic'
  const resolver = useMemo(
    () => workspaceSearch === null
      ? null
      : resolveUx1cBypassChartState({ search: workspaceSearch, symbol: selectedSymbol, todayCst: ux1cBypassTodayCst() }),
    [workspaceSearch, selectedSymbol],
  )
  const wsReady = resolver !== null
    && resolver.state === 'ready'
    && resolver.chartState !== null
    && resolver.pitContext !== null
    ? {
        chartState: resolver.chartState,
        pitContext: resolver.pitContext,
        dailyRange: resolver.dailyRange,
        asOf: resolver.asOf,
      }
    : null
  const wsDailyOptions = wsReady
    ? klineDailyQueryOptions(
        selectedSymbol,
        wsReady.dailyRange ?? range,
        undefined,
        wsReady.chartState,
        wsReady.pitContext,
      )
    : null
  // 页面层 R2 fail-closed 门控（invalid / strict_pit_blocked / interval_blocked 及任何非 ready）：
  // 两视图均不挂载工作区（0 K 线请求）并保留原 URL。
  const workspaceGateBlocked = workspaceMode
    && resolver !== null
    && resolver.state !== 'ready'
  // P3-2：指数页产品契约为固定核心四指数（PINNED_INDEXES）。ON 态 URL 显式传入非核心指数时，
  // 绝不静默改写 URL 或偷换成 000001.SH，而是显示不支持提示（列明四只 + 一键跳转）并阻断 K 线请求。
  const workspaceUnsupportedSymbol = workspaceMode
    && resolver !== null
    && resolver.state === 'ready'
    && !PINNED_INDEX_SYMBOLS.includes(selectedSymbol)
  const workspaceAdapterBlocked = workspaceGateBlocked || workspaceUnsupportedSymbol

  const quotes = useQuery({
    queryKey: QK.indexQuotes,
    queryFn: () => api.indexQuotes(),
    placeholderData: (prev) => prev,
  })

  const syncDaily = useMutation({
    mutationFn: () => api.syncIndexDaily(365),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.indexQuotes })
      qc.invalidateQueries({ queryKey: ['index-daily'] })
      // [R2 P3-1] ON 态日 K 走收敛后的 klineDailyQueryOptions（10 维四维 PIT 尾 key）：
      // 手动同步成功后同步失效该收敛 kline key，确保图表立即刷新；OFF 态 wsDailyOptions 为 null 零回归。
      if (wsDailyOptions !== null) {
        if (classicActive) {
          qc.invalidateQueries({ queryKey: wsDailyOptions.queryKey })
        } else {
          // PR-UX4-4 工作区视图：失效工作区当前激活的 kline 查询（前缀匹配，仅命中当前收敛 key）
          qc.invalidateQueries({ queryKey: ['kline'] })
        }
      }
    },
  })

  useEffect(() => {
    if (classicActive) return
    setClassicDailySource(null)
    setClassicIndexInfo(null)
  }, [classicActive])

  const quoteBySymbol = useMemo(() => {
    const m = new Map<string, any>()
    for (const q of quotes.data?.rows ?? []) m.set(q.symbol, q)
    return m
  }, [quotes.data?.rows])
  const selectedQuote = selectedSymbol ? quoteBySymbol.get(selectedSymbol) : null
  const selectedQuoteValue = selectedQuote?.last_price ?? selectedQuote?.price ?? selectedQuote?.close
  const selectedQuotePct = selectedQuote?.change_pct ?? selectedQuote?.pct
  const selectedInfo = topRows.find(r => r.symbol === selectedSymbol) || classicIndexInfo

  const rangeLocked = workspaceMode && (resolver?.asOf ?? null) !== null
  const showChartArea = classicActive
    && !workspaceUnsupportedSymbol
    && (!workspaceMode || resolver?.state === 'ready')

  // R2 本地错态提示（invalid / strict_pit_blocked / interval_blocked 原样中文）
  const blockedAlert = workspaceMode && resolver !== null && resolver.state !== 'ready' ? (
    <div
      role="alert"
      data-ux1c-chart-state={resolver.state}
      data-ux1c-chart-state-reason={resolver.reason ?? ''}
      className="rounded-card border border-danger/40 bg-danger/10 px-4 py-4 text-xs leading-5 text-danger"
    >
      {resolver.messageZh}
    </div>
  ) : null

  const unsupportedIndexAlert = workspaceUnsupportedSymbol ? (
    <div
      role="alert"
      data-testid="ux1c-indices-unsupported"
      data-ux1c-chart-state="unsupported_symbol"
      data-ux1c-symbol={selectedSymbol}
      className="space-y-2 rounded-card border border-danger/40 bg-danger/10 px-4 py-4 text-xs leading-5 text-danger"
    >
      <div>
        当前指数 {selectedSymbol} 不在本页支持的核心四指数范围内。已保留原 URL，未改写标的，也未发起任何 K 线请求。
      </div>
      <div>
        支持的指数：{PINNED_INDEXES.map(item => `${item.name}（${item.symbol}）`).join('、')}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {PINNED_INDEXES.map(item => (
          <button
            key={item.symbol}
            type="button"
            data-testid={`ux1c-indices-unsupported-jump-${item.symbol}`}
            onClick={() => selectIndex(item.symbol)}
            className="rounded-btn border border-danger/40 bg-base px-2 py-1 text-[11px] text-danger hover:bg-elevated"
          >
            切换到 {item.name} {item.symbol}
          </button>
        ))}
      </div>
    </div>
  ) : null

  const renderIndexItem = (item: IndexInstrument) => {
    const q = quoteBySymbol.get(item.symbol)
    const pct = q?.change_pct ?? q?.pct
    const current = q?.last_price ?? q?.price ?? q?.close
    const active = item.symbol === selectedSymbol
    return (
      <button
        key={item.symbol}
        onClick={() => selectIndex(item.symbol)}
        className={`w-full rounded-btn px-2 py-2 text-left transition-colors ${active ? 'bg-accent/15 text-foreground' : 'hover:bg-elevated text-secondary'}`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-medium">{item.name || item.symbol}</span>
          <span className={`text-[10px] font-mono ${Number(pct ?? 0) >= 0 ? 'text-bull' : 'text-bear'}`}>{fmtPct(pct)}</span>
        </div>
        <div className="mt-0.5 flex items-center justify-between text-[10px] font-mono text-muted">
          <span>{item.symbol}</span>
          <span>{fmtNum(current)}</span>
        </div>
      </button>
    )
  }

  return (
    <div
      className="h-full overflow-auto bg-base p-4"
      data-ux1c-bypass={workspaceMode ? 'indices' : undefined}
      data-ux1c-bypass-state={workspaceMode ? (resolver?.state ?? 'off') : undefined}
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-foreground">指数</h1>
          <p className="mt-1 text-xs text-muted">
            指数使用独立 kline_index_* parquet，不进入股票选股和策略链路。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => syncDaily.mutate()}
            disabled={syncDaily.isPending}
            className="inline-flex items-center gap-1.5 rounded-btn bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent/90 disabled:opacity-50"
          >
            {syncDaily.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            同步指数日K
          </button>
        </div>
      </div>

      <div className={workspaceMode ? 'grid grid-cols-1 gap-4 lg:grid-cols-[15rem_1fr]' : 'grid grid-cols-[15rem_1fr] gap-4'}>
        <aside className="rounded-card border border-border bg-surface p-3">
          <div className="mb-2 px-1 text-[11px] uppercase tracking-wider text-muted">核心指数</div>
          <div className="space-y-1">
            {topRows.map(renderIndexItem)}
          </div>
        </aside>

        <main className="min-w-0 rounded-card border border-border bg-surface p-3">
          <div className={workspaceMode ? 'mb-3 flex flex-wrap items-center justify-between gap-3' : 'mb-3 flex items-center justify-between gap-3'}>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-accent" />
                <h2 className="truncate text-sm font-semibold text-foreground">
                  {selectedInfo?.name || selectedSymbol || '未选择指数'}
                </h2>
                {selectedSymbol && <span className="font-mono text-xs text-muted">{selectedSymbol}</span>}
                {selectedSymbol && <span className="font-mono text-xs text-foreground">{fmtNum(selectedQuoteValue)}</span>}
                {selectedSymbol && <span className={`font-mono text-xs ${Number(selectedQuotePct ?? 0) >= 0 ? 'text-bull' : 'text-bear'}`}>{fmtPct(selectedQuotePct)}</span>}
              </div>
              <div className="mt-1 text-xs text-muted">
                实时缓存 {quotes.data?.count ?? 0} 只指数 · 日K来源 {classicActive ? (classicDailySource ?? '--') : '--'}
              </div>
            </div>
            {classicActive && (
              <div className="flex items-center gap-2 text-xs">
                <input
                  type="date"
                  value={range.start}
                  disabled={rangeLocked}
                  onChange={e => setRange(r => ({ ...r, start: e.target.value }))}
                  className="rounded-btn border border-border bg-base px-2 py-1 text-secondary outline-none focus:border-accent"
                />
                <span className="text-muted">至</span>
                <input
                  type="date"
                  value={range.end}
                  disabled={rangeLocked}
                  onChange={e => setRange(r => ({ ...r, end: e.target.value }))}
                  className="rounded-btn border border-border bg-base px-2 py-1 text-secondary outline-none focus:border-accent"
                />
              </div>
            )}
          </div>

          {workspaceMode ? (
            <Ux1cPageWorkspaceAdapter
              route="/indices"
              symbols={PINNED_INDEX_SYMBOLS}
              activeSymbol={selectedSymbol}
              onSelectSymbol={(symbol) => setSelected(symbol)}
              asOf={resolver?.asOf ?? null}
              shareAsofMode={resolver?.chartState?.share_asof_mode ?? null}
              adjustment={resolver?.chartState?.adjustment ?? 'none'}
              strictPit={resolver?.state === 'strict_pit_blocked'}
              sourceSnapshotHash={resolver?.chartState?.source_snapshot_hash ?? null}
              gateBlocked={workspaceAdapterBlocked}
              gateFallback={workspaceUnsupportedSymbol ? unsupportedIndexAlert : blockedAlert}
              view={chartView}
              onViewChange={setChartView}
              renderClassic={() => (
                <>
                  {blockedAlert}
                  {showChartArea && (
                    <IndicesClassicPanel
                      workspaceMode={workspaceMode}
                      resolver={resolver}
                      selectedSymbol={selectedSymbol}
                      range={range}
                      hasMinuteCap={hasMinuteCap}
                      wsDailyOptions={wsDailyOptions}
                      onDailySource={setClassicDailySource}
                      onIndexInfo={setClassicIndexInfo}
                    />
                  )}
                </>
              )}
            />
          ) : (
            <>
              {blockedAlert}
              {showChartArea && (
                <IndicesClassicPanel
                  workspaceMode={workspaceMode}
                  resolver={resolver}
                  selectedSymbol={selectedSymbol}
                  range={range}
                  hasMinuteCap={hasMinuteCap}
                  wsDailyOptions={wsDailyOptions}
                  onDailySource={setClassicDailySource}
                  onIndexInfo={setClassicIndexInfo}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  )
}

/**
 * 经典指数图表面板（K 线 + 分时 + R2 收敛查询/门控）：
 * 仅经典视图（默认 OFF 或工作区 ON 且用户点「经典图表」）挂载；工作区视图下 0 挂载、0 查询注册。
 */
function IndicesClassicPanel({
  workspaceMode,
  resolver,
  selectedSymbol,
  range,
  hasMinuteCap,
  wsDailyOptions,
  onDailySource,
  onIndexInfo,
}: {
  workspaceMode: boolean
  resolver: Ux1cBypassResolver | null
  selectedSymbol: string
  range: { start: string; end: string }
  hasMinuteCap: boolean
  wsDailyOptions: ReturnType<typeof klineDailyQueryOptions> | null
  onDailySource: (source: string | null) => void
  onIndexInfo: (info: IndexInstrument | null) => void
}) {
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [linkedPrice, setLinkedPrice] = useState<number | null>(null)

  const dailyOptions: UseQueryOptions<IndicesDailyData> = wsDailyOptions
    ? {
        queryKey: wsDailyOptions.queryKey,
        queryFn: wsDailyOptions.queryFn,
        placeholderData: wsDailyOptions.placeholderData,
        enabled: !!selectedSymbol,
      }
    : workspaceMode
      ? {
          // 非法 chart_state_v1 / strict_pit / 非日 K 周期：本地拦截，0 发 K 线 HTTP
          queryKey: ['ux1c-bypass-inactive', 'indices-daily'],
          queryFn: async () => { throw new Error('UX1C_BYPASS_INACTIVE') },
          enabled: false,
        }
      : {
          // 默认 OFF：既有查询键与行为 100% 原样
          queryKey: QK.indexDaily(selectedSymbol, range.start, range.end),
          queryFn: () => api.indexDaily(selectedSymbol, 180, range),
          enabled: !!selectedSymbol,
          placeholderData: (prev) => prev,
        }

  const daily = useQuery(dailyOptions)

  const wsMinutePermit = resolver !== null && resolver.chartState !== null
    ? isUx1cMinuteRequestPermitted(
        resolver.chartState.adjustment,
        resolver.chartState.as_of,
        resolver.chartState.share_asof_mode,
      )
    : null
  const wsMinuteAllowed = !workspaceMode
    ? true
    : resolver !== null && resolver.state === 'ready' && wsMinutePermit?.permitted === true

  // [R2 P2-2] 渲染期即计算有效分钟查询日期：as_of 向前收窄时，任何晚于当前 as_of 的旧
  // selectedDate（如 2026-06-02 > 2026-05-30）立即令分钟查询失活（enabled=false，0 次越界 HTTP），
  // 不等 effect 清态；随后 effect 再把 selectedDate 重置/钳位到合法日期。
  const effectiveMinuteDate = resolveUx1cEffectiveMinuteDate(
    workspaceMode,
    selectedDate,
    resolver?.asOf ?? null,
  )
  const wsMinuteDateBeyondAsOf = workspaceMode
    && selectedDate !== null
    && resolver?.asOf != null
    && selectedDate > resolver.asOf
  const wsMinuteChartState = workspaceMode && wsMinuteAllowed && effectiveMinuteDate !== null
    ? (resolver?.chartState ?? null)
    : null
  const minuteKey = wsMinuteChartState !== null
    ? [...QK.indexMinute(selectedSymbol, effectiveMinuteDate ?? ''), chartStateQueryDimension(wsMinuteChartState)] as const
    : workspaceMode
      ? (['ux1c-bypass-inactive', 'indices-minute'] as const)
      : QK.indexMinute(selectedSymbol, effectiveMinuteDate ?? '')

  const minute = useQuery({
    queryKey: minuteKey,
    queryFn: () => api.indexMinute(selectedSymbol, effectiveMinuteDate ?? undefined),
    enabled: !!selectedSymbol && !!effectiveMinuteDate && hasMinuteCap && wsMinuteAllowed,
  })

  const rawDailyRows = daily.data?.rows
  const truncateAfter = resolver?.truncateAfter ?? null
  const chartRows = useMemo(() => {
    const rows = rawDailyRows ?? []
    return toOHLC(truncateAfter !== null ? truncateUx1cBypassRowsAtAsOf(rows, truncateAfter) : rows)
  }, [rawDailyRows, truncateAfter])
  const minuteRows: MinuteKlineRow[] = minute.data?.symbol === selectedSymbol
    && minute.data?.date === effectiveMinuteDate && daily.data?.symbol === selectedSymbol
    ? minute.data.rows : []
  const selectedIdx = selectedDate ? chartRows.findIndex(r => r.date === selectedDate) : -1
  const prevClose = selectedIdx > 0
    ? chartRows[selectedIdx - 1].close
    : chartRows.length >= 2
      ? chartRows[chartRows.length - 2].close
      : undefined
  const dailyError = workspaceMode ? extractUx1cHttpErrorDetail(daily.error) : null

  useEffect(() => {
    setSelectedDate(null)
    setLinkedPrice(null)
  }, [selectedSymbol])

  // [R2 P2-2] 越界选中日期在主线程 effect 中重置；渲染期已由 effectiveMinuteDate 先行拦截请求
  useEffect(() => {
    if (!wsMinuteDateBeyondAsOf) return
    setSelectedDate(null)
    setLinkedPrice(null)
  }, [wsMinuteDateBeyondAsOf])

  useEffect(() => {
    if ((!selectedDate || !chartRows.some(r => r.date === selectedDate)) && chartRows.length > 0 && daily.data?.symbol === selectedSymbol) {
      setSelectedDate(chartRows[chartRows.length - 1].date)
    }
  }, [chartRows, daily.data?.symbol, selectedDate, selectedSymbol])

  const dailySource = daily.data?.source ?? null
  useEffect(() => { onDailySource(dailySource) }, [dailySource, onDailySource])
  const dailyIndexInfo = daily.data?.index_info ?? null
  useEffect(() => { onIndexInfo(dailyIndexInfo) }, [dailyIndexInfo, onIndexInfo])

  return (
    <>
      {daily.isLoading && <div className="py-10 text-center text-sm text-muted">日K加载中…</div>}
      {daily.isError && (workspaceMode ? (
        <div
          role="alert"
          data-ux1c-kline-error="indices-daily"
          data-ux1c-error-status={dailyError?.status != null ? String(dailyError.status) : ''}
          className="rounded-card border border-danger/40 bg-danger/10 px-4 py-3 text-sm leading-5 text-danger"
        >
          {dailyError?.detail ?? '指数日K加载失败'}
        </div>
      ) : (
        <div className="py-4 text-sm text-danger">指数日K加载失败</div>
      ))}
      {!daily.isLoading && !daily.isError && chartRows.length === 0 && (
        <div className="rounded-card bg-elevated p-6 text-center text-sm text-muted">
          暂无日K数据。可以先同步指数日K，或选择其他指数。
        </div>
      )}
      {chartRows.length > 0 && (
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <EChartsCandlestick
              data={chartRows}
              height={620}
              showMA={true}
              showInfoBar={true}
              showMarkers={false}
              symbol={selectedSymbol}
              linkedPrice={linkedPrice}
              onDateClick={(date) => {
                setSelectedDate(date)
                setLinkedPrice(null)
              }}
              visibleBars={48}
              activeIndicators={['vol', 'macd']}
            />
          </div>
          <div className="min-w-0 flex-1 border-l border-border pl-3" style={{ height: 620 }}>
            {!hasMinuteCap ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <Lock className="h-5 w-5 text-muted" />
                <div className="text-xs text-secondary">指数分时数据不可用</div>
                <div className="text-[10px] text-muted">分钟K(批量)数据不可用</div>
              </div>
            ) : workspaceMode && !wsMinuteAllowed ? (
              <div
                role="status"
                data-ux1c-minute-state="unavailable"
                className="flex h-full items-center justify-center px-3 text-center text-xs leading-5 text-muted"
              >
                {wsMinutePermit?.reason
                  ? UX1C_UNAVAILABLE_REASON_MESSAGES_ZH[wsMinutePermit.reason]
                  : UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.minute_adjustment_unsupported}
              </div>
            ) : (
              <>
                {minute.isLoading && <div className="py-2 text-xs text-muted">分时加载中…</div>}
                {!minute.isLoading && minuteRows.length === 0 && (
                  <div className="flex h-full items-center justify-center text-xs text-muted">
                    暂无分时数据
                  </div>
                )}
                {minuteRows.length > 0 && (
                  <EChartsIntraday
                    key={`${selectedSymbol}:${effectiveMinuteDate ?? ''}`}
                    data={minuteRows}
                    height={620}
                    prevClose={prevClose}
                    date={effectiveMinuteDate ?? undefined}
                    showLimitLines={false}
                    showAvgLine={false}
                    onPriceHover={setLinkedPrice}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}

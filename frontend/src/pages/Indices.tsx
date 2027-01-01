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
  readUx1cWorkspaceUrlParam,
} from '@/lib/ux1cChartWorkspace'
import { getRawStorageItem, trySetRawStorageItem } from '@/lib/storage'
import type { KVStoreLike } from '@/lib/chartV9Flag'
import {
  resolveUx1cBypassChartState,
  truncateUx1cBypassRowsAtAsOf,
  ux1cBypassTodayCst,
} from '@/lib/ux1cBypassChartState'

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
  // 默认 OFF 物理四零：无任何 chart 工作区 URL 参数时不挂载开关 hook（0 存储读/写、0 新请求、0 新挂载）
  const hasWorkspaceParam = readUx1cWorkspaceUrlParam(location.search) !== null
  if (!hasWorkspaceParam) return <IndicesPage workspaceSearch={null} />
  return <IndicesWorkspaceGate search={location.search} />
}

function IndicesWorkspaceGate({ search }: { search: string }) {
  const flag = useUx1cChartWorkspaceFlag(chartWorkspaceStore)
  return <IndicesPage workspaceSearch={flag.enabled ? search : null} />
}

function IndicesPage({ workspaceSearch }: { workspaceSearch: string | null }) {
  const qc = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const symbolParam = searchParams.get('symbol') ?? ''
  const [selected, setSelected] = useState<string>(symbolParam)
  const [range, setRange] = useState(defaultRange)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [linkedPrice, setLinkedPrice] = useState<number | null>(null)

  // 分时数据依赖分钟K批量数据 (kline.minute.batch)
  const caps = useCapabilities()
  const hasMinuteCap = !!caps.data?.capabilities?.['kline.minute.batch']

  // 指数标的固定核心四只 (产品契约, 不再提供全指数搜索/浏览)
  const topRows: IndexInstrument[] = PINNED_INDEXES.map(p => ({
    symbol: p.symbol, name: p.name, asset_type: 'index' as const,
  }))

  const selectedSymbol = selected || topRows[0]?.symbol || ''

  useEffect(() => {
    if (symbolParam && symbolParam !== selected) setSelected(symbolParam)
  }, [selected, symbolParam])

  const selectIndex = (symbol: string) => {
    setSelected(symbol)
    setSearchParams({ symbol })
  }

  // ===== UX-1C 模块 E（默认 OFF / ON 才生效）：唯一 parseChartStateV1 解析 + 四维 PIT 收敛 =====
  const workspaceMode = workspaceSearch !== null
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

  const quotes = useQuery({
    queryKey: QK.indexQuotes,
    queryFn: () => api.indexQuotes(),
    placeholderData: (prev) => prev,
  })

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

  const minuteKey = workspaceMode
    ? wsMinuteAllowed && resolver?.chartState
      ? [...QK.indexMinute(selectedSymbol, selectedDate ?? ''), chartStateQueryDimension(resolver.chartState)] as const
      : (['ux1c-bypass-inactive', 'indices-minute'] as const)
    : QK.indexMinute(selectedSymbol, selectedDate ?? '')

  const minute = useQuery({
    queryKey: minuteKey,
    queryFn: () => api.indexMinute(selectedSymbol, selectedDate ?? undefined),
    enabled: !!selectedSymbol && !!selectedDate && hasMinuteCap && wsMinuteAllowed,
  })

  const syncDaily = useMutation({
    mutationFn: () => api.syncIndexDaily(365),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.indexQuotes })
      qc.invalidateQueries({ queryKey: ['index-daily'] })
    },
  })

  const quoteBySymbol = useMemo(() => {
    const m = new Map<string, any>()
    for (const q of quotes.data?.rows ?? []) m.set(q.symbol, q)
    return m
  }, [quotes.data?.rows])
  const selectedQuote = selectedSymbol ? quoteBySymbol.get(selectedSymbol) : null
  const selectedQuoteValue = selectedQuote?.last_price ?? selectedQuote?.price ?? selectedQuote?.close
  const selectedQuotePct = selectedQuote?.change_pct ?? selectedQuote?.pct

  const rawDailyRows = daily.data?.rows
  const truncateAfter = resolver?.truncateAfter ?? null
  const chartRows = useMemo(() => {
    const rows = rawDailyRows ?? []
    return toOHLC(truncateAfter !== null ? truncateUx1cBypassRowsAtAsOf(rows, truncateAfter) : rows)
  }, [rawDailyRows, truncateAfter])
  const selectedInfo = topRows.find(r => r.symbol === selectedSymbol) || daily.data?.index_info
  const minuteRows: MinuteKlineRow[] = minute.data?.symbol === selectedSymbol
    && minute.data?.date === selectedDate && daily.data?.symbol === selectedSymbol
    ? minute.data.rows : []
  const selectedIdx = selectedDate ? chartRows.findIndex(r => r.date === selectedDate) : -1
  const prevClose = selectedIdx > 0
    ? chartRows[selectedIdx - 1].close
    : chartRows.length >= 2
      ? chartRows[chartRows.length - 2].close
      : undefined

  useEffect(() => {
    setSelectedDate(null)
    setLinkedPrice(null)
  }, [selectedSymbol])

  useEffect(() => {
    if ((!selectedDate || !chartRows.some(r => r.date === selectedDate)) && chartRows.length > 0 && daily.data?.symbol === selectedSymbol) {
      setSelectedDate(chartRows[chartRows.length - 1].date)
    }
  }, [chartRows, daily.data?.symbol, selectedDate, selectedSymbol])

  const rangeLocked = workspaceMode && (resolver?.asOf ?? null) !== null
  const showChartArea = !workspaceMode || resolver?.state === 'ready'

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

      <div className="grid grid-cols-[15rem_1fr] gap-4">
        <aside className="rounded-card border border-border bg-surface p-3">
          <div className="mb-2 px-1 text-[11px] uppercase tracking-wider text-muted">核心指数</div>
          <div className="space-y-1">
            {topRows.map(renderIndexItem)}
          </div>
        </aside>

        <main className="min-w-0 rounded-card border border-border bg-surface p-3">
          <div className="mb-3 flex items-center justify-between gap-3">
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
                实时缓存 {quotes.data?.count ?? 0} 只指数 · 日K来源 {daily.data?.source ?? '--'}
              </div>
            </div>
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
          </div>

          {workspaceMode && resolver !== null && resolver.state !== 'ready' && (
            <div
              role="alert"
              data-ux1c-chart-state={resolver.state}
              data-ux1c-chart-state-reason={resolver.reason ?? ''}
              className="rounded-card border border-danger/40 bg-danger/10 px-4 py-4 text-xs leading-5 text-danger"
            >
              {resolver.messageZh}
            </div>
          )}

          {showChartArea && (
            <>
              {daily.isLoading && <div className="py-10 text-center text-sm text-muted">日K加载中…</div>}
              {daily.isError && <div className="py-4 text-sm text-danger">指数日K加载失败</div>}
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
                            key={`${selectedSymbol}:${selectedDate}`}
                            data={minuteRows}
                            height={620}
                            prevClose={prevClose}
                            date={selectedDate ?? undefined}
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
          )}
        </main>
      </div>
    </div>
  )
}

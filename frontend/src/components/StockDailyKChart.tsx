import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api, type ChipDistribution, type KlineRow } from '@/lib/api'
import { klineDailyQueryOptions } from '@/lib/kline'
import { QK } from '@/lib/queryKeys'
import { storage } from '@/lib/storage'
import {
  UX1C_BYPASS_INVALID_MESSAGE_PREFIX,
  extractUx1cHttpErrorDetail,
  resolveUx1cConvergenceDailyGate,
  truncateUx1cBypassRowsAtAsOf,
  ux1cBypassHistoricalDailyRange,
  ux1cBypassTodayCst,
  type Ux1cChartConvergenceContext,
} from '@/lib/ux1cBypassChartState'
import {
  EChartsCandlestick,
  OVERLAY_INDICATORS,
  SUB_CHARTS,
  type ChartMarker,
  type ChipOverlay,
  type ChartPriceLine,
  type ChartRange,
  type OHLC,
  type VolumeCompareConfig,
} from '@/components/EChartsCandlestick'
import { selectPatternMarkers } from '@/components/patternMarkers'

const SUB_INFO_H = 16
const SUB_GAP = 4
const DEFAULT_VOLUME_COMPARE: VolumeCompareConfig = { enabled: true, days: 1 }

function normalizeVolumeCompare(config: VolumeCompareConfig): VolumeCompareConfig {
  return {
    enabled: config.enabled !== false,
    days: Math.max(1, Math.min(20, Math.round(Number(config.days) || 1))),
  }
}

interface Props {
  symbol: string
  height?: number
  className?: string
  dateRange?: { start: string; end: string }
  markers?: ChartMarker[]
  ranges?: ChartRange[]
  priceLines?: ChartPriceLine[]
  showLimitMarkers?: boolean
  showIndicatorControls?: boolean
  showMarkerToggle?: boolean
  showMA?: boolean
  showInfoBar?: boolean
  /** 初始可见蜡烛根数; 'all' = 适配显示全部数据 */
  visibleBars?: number | 'all'
  linkedPrice?: number | null
  onDateClick?: (date: string) => void
  onPriceDoubleClick?: (price: number, currentPrice: number) => void
  /** 扩展数据列参数（逗号分隔 config_id.field_name），透传给 klineDaily 接口 */
  extColumns?: string
  /** 加入自选日 (北京时间 YYYY-MM-DD); 有值时日K主图绘制「自选」竖虚线 */
  addedDate?: string | null
  onMarkerHover?: (markerId: string | null, point?: { x: number; y: number }) => void
  /**
   * UX-1C 模块 E 收敛上下文（可选；未传/ null = OFF 原样零回归）。
   * 传入后日 K 统一走 klineDailyQueryOptions(..., chartState, pitContext)：四维 PIT 尾 queryKey、
   * 历史 display_compat 安全回推 + 未来行截断、strict_pit/非法状态本地 fail-closed 0 HTTP。
   */
  ux1cContext?: Ux1cChartConvergenceContext | null
}

function isValidRow(r: any): boolean {
  return r && r.date != null && r.open != null && r.close != null
}

function isChipPayload(data: unknown): data is ChipDistribution {
  return !!data && typeof data === 'object' && Array.isArray((data as ChipDistribution).bins)
}

function useChipStripWidth(): number {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(max-width: 639px)')
    const apply = () => setNarrow(media.matches)
    apply()
    media.addEventListener?.('change', apply)
    return () => media.removeEventListener?.('change', apply)
  }, [])
  return narrow ? 48 : 72
}

export function toOHLC(rows: KlineRow[]): OHLC[] {
  return rows
    .filter(isValidRow)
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

function buildLimitUpMarkers(rows: KlineRow[]): ChartMarker[] {
  const markers: ChartMarker[] = []
  for (const r of rows) {
    const date = typeof r.date === 'string' ? r.date.slice(0, 10) : String(r.date)
    if (r.signal_broken_limit_up) {
      markers.push({ date, kind: 'neutral', above: true, color: '#8B5CF6', label: '炸' })
    } else if (r.signal_limit_up) {
      const boards: number = r.consecutive_limit_ups ?? 1
      markers.push({ date, kind: 'buy', above: true, color: '#FACC15', label: boards <= 1 ? '板' : String(boards) })
    }
  }
  return markers
}

export function getDefaultRange(): { start: string; end: string } {
  const now = new Date()
  const end = now.toISOString().slice(0, 10)
  const s = new Date(now)
  s.setMonth(s.getMonth() - 6)
  const start = s.toISOString().slice(0, 10)
  return { start, end }
}

/** 工具栏小胶囊开关（指标与标注开关共用一套尺寸/关闭态样式，激活色由调用方给字面量）。 */
function ChartPill({
  active, label, activeClass, title, onClick,
}: {
  active: boolean
  label: string
  activeClass: string
  title?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`px-2 py-0.5 rounded text-[10px] font-mono cursor-pointer transition-colors ${
        active ? activeClass : 'bg-elevated text-muted hover:text-secondary'
      }`}
    >
      {label}
    </button>
  )
}

export function StockDailyKChart({
  symbol,
  height = 520,
  className,
  dateRange: externalDateRange,
  markers,
  ranges,
  priceLines,
  showLimitMarkers = true,
  showIndicatorControls = true,
  showMarkerToggle = true,
  showMA = true,
  showInfoBar = true,
  visibleBars = 60,
  linkedPrice,
  onDateClick,
  onPriceDoubleClick,
  extColumns,
  addedDate,
  onMarkerHover,
  ux1cContext = null,
}: Props) {
  const [activeIndicators, setActiveIndicators] = useState<string[]>(['vol'])
  const [showMarkers, setShowMarkers] = useState(true)
  // 形态标签默认关闭，且不写入本地存储：首次进入和刷新后都是关的，要手动打开
  const [showPatternMarkers, setShowPatternMarkers] = useState(false)
  // 筹码柱默认打开。分布随悬停日期现算，不写入本地存储。
  const [showChip, setShowChip] = useState(true)
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const chipStripWidth = useChipStripWidth()
  // 加入自选日标注（与「异动」标记相互独立）
  const [showAddedMark, setShowAddedMark] = useState(true)
  const [volumeCompare, setVolumeCompare] = useState<VolumeCompareConfig>(() =>
    normalizeVolumeCompare(storage.stockVolumeCompare.get(DEFAULT_VOLUME_COMPARE)),
  )
  const hasUx1cConvergence = ux1cContext !== null
  const ux1cGate = hasUx1cConvergence
    ? resolveUx1cConvergenceDailyGate(ux1cContext, symbol)
    : null
  const ux1cConverged = ux1cGate?.allowed === true
    && ux1cContext?.chartState != null
    && ux1cContext.pitContext != null
  const baseDateRange = externalDateRange ?? getDefaultRange()
  const convergedAsOf = ux1cConverged ? (ux1cContext?.chartState?.as_of ?? null) : null
  // 历史 display_compat：优先用 resolver 回推区间；即便仅传 chartState 也按 as_of 安全回推（start<end）
  const convergedRange = ux1cConverged
    ? (ux1cContext?.dailyRange
        ?? (convergedAsOf !== null
          ? ux1cBypassHistoricalDailyRange(convergedAsOf, ux1cBypassTodayCst())
          : null))
    : null
  const dateRange = convergedRange ?? baseDateRange

  // 查询配置统一来自 klineDailyQueryOptions, 与 StockPanel 信息条/邻近预取共享同一 cache key (只发一次请求)
  const klineOptions = ux1cConverged
    ? klineDailyQueryOptions(
        symbol,
        dateRange,
        extColumns,
        ux1cContext!.chartState!,
        ux1cContext!.pitContext!,
      )
    : hasUx1cConvergence
      ? {
          queryKey: ['ux1c-bypass-inactive', 'stock-daily-k', symbol] as const,
          queryFn: async (): Promise<any> => ({ rows: [] as KlineRow[] }),
          placeholderData: () => undefined,
        }
      : klineDailyQueryOptions(symbol, dateRange, extColumns)
  const kline = useQuery({
    ...klineOptions,
    enabled: !!symbol && (!hasUx1cConvergence || ux1cConverged),
  })

  const rawRows = kline.data?.rows
  const ux1cTruncateAfter = ux1cConverged
    ? (ux1cContext?.truncateAfter ?? convergedAsOf)
    : null
  const filteredRows = useMemo(() => {
    const base = (rawRows ?? []) as KlineRow[]
    return ux1cTruncateAfter !== null
      ? truncateUx1cBypassRowsAtAsOf(base, ux1cTruncateAfter)
      : base
  }, [rawRows, ux1cTruncateAfter])
  const rows = useMemo(() => toOHLC(filteredRows), [filteredRows])
  const latestDate = rows.length > 0 ? rows[rows.length - 1].date : null
  const chipDate = hoveredDate ?? latestDate
  const chipQuery = useQuery({
    queryKey: QK.chip(symbol, chipDate ?? ''),
    queryFn: () => api.chipDistribution(symbol, chipDate),
    enabled: showChip && !!symbol && !!chipDate,
    staleTime: 5 * 60_000,
    placeholderData: (previous, previousQuery) => {
      if (!isChipPayload(previous)) return undefined
      if (previousQuery?.queryKey?.[1] !== symbol) return undefined
      return previous
    },
  })
  const chipView = isChipPayload(chipQuery.data) ? chipQuery.data : null
  const chipOverlay = useMemo<ChipOverlay | null>(() => {
    if (!showChip) return null
    return {
      width: chipStripWidth,
      bins: chipView?.computable ? chipView.bins : undefined,
      close: chipView?.close,
      avgCost: chipView?.avg_cost,
      cost90Low: chipView?.cost_90_low,
      cost90High: chipView?.cost_90_high,
      accuracy: chipView?.accuracy,
    }
  }, [chipStripWidth, chipView, showChip])
  const stockInfo = kline.data?.stock_info
  const limitMarkers = useMemo(() => buildLimitUpMarkers(filteredRows), [filteredRows])
  // [R2 P3-2] ON 态错误：原样展示后端中文 detail（无有效 detail 回退通用文案）；OFF 原样零回归
  const ux1cKlineError = hasUx1cConvergence && kline.isError
    ? extractUx1cHttpErrorDetail(kline.error)
    : null
  const patternMarkers = useMemo(
    () => selectPatternMarkers(kline.data?.candle_markers, rows),
    [kline.data?.candle_markers, rows],
  )
  const allMarkers = useMemo(() => [
    ...(markers ?? []),
    ...(showLimitMarkers && showMarkers ? limitMarkers : []),
    ...(showPatternMarkers ? patternMarkers : []),
  ], [limitMarkers, patternMarkers, markers, showLimitMarkers, showMarkers, showPatternMarkers])

  const toggleIndicator = useCallback((key: string) => {
    setActiveIndicators(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  }, [])

  useEffect(() => {
    setHoveredDate(null)
  }, [symbol])

  useEffect(() => () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
  }, [])

  const onHoverDate = useCallback((date: string | null) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
    hoverTimer.current = setTimeout(() => setHoveredDate(date), 80)
  }, [])

  const updateVolumeCompare = useCallback((patch: Partial<VolumeCompareConfig>) => {
    setVolumeCompare(prev => {
      const next = normalizeVolumeCompare({ ...prev, ...patch })
      storage.stockVolumeCompare.set(next)
      return next
    })
  }, [])

  const activeSubDefs = activeIndicators
    .map(key => SUB_CHARTS.find(s => s.key === key))
    .filter((d): d is typeof SUB_CHARTS[number] => !!d)
  let subExtraH = 0
  activeSubDefs.forEach(def => { subExtraH += SUB_INFO_H + def.height })
  if (activeSubDefs.length > 0) subExtraH += activeSubDefs.length * SUB_GAP + 14
  const chartHeight = height + subExtraH

  if (!symbol) return null

  if (hasUx1cConvergence && !ux1cConverged) {
    return (
      <div
        className={className}
        style={{ minHeight: chartHeight }}
        data-ux1c-bypass="stock-daily-k"
        data-ux1c-bypass-state={ux1cContext.state}
      >
        <div
          role="alert"
          data-ux1c-chart-state={ux1cContext.state}
          data-ux1c-chart-state-reason={ux1cGate?.reason ?? ''}
          className="rounded-card border border-danger/40 bg-danger/10 px-3 py-2 text-xs leading-5 text-danger"
        >
          {ux1cGate?.messageZh
            ?? `${UX1C_BYPASS_INVALID_MESSAGE_PREFIX}收敛上下文无效，未发出任何 K 线 HTTP 请求。`}
        </div>
      </div>
    )
  }

  return (
    <div
      className={className}
      style={{ minHeight: chartHeight }}
      data-ux1c-bypass={hasUx1cConvergence ? 'stock-daily-k' : undefined}
      data-ux1c-bypass-state={hasUx1cConvergence ? ux1cContext.state : undefined}
    >
      {showIndicatorControls && rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 px-1 pb-0.5">
          {SUB_CHARTS.map(ind => (
            <ChartPill
              key={ind.key}
              active={activeIndicators.includes(ind.key)}
              label={ind.label}
              activeClass="bg-accent/20 text-accent"
              onClick={() => toggleIndicator(ind.key)}
            />
          ))}
          {OVERLAY_INDICATORS.map(ind => (
            <ChartPill
              key={ind.key}
              active={activeIndicators.includes(ind.key)}
              label={ind.label}
              activeClass="bg-accent/20 text-accent"
              onClick={() => toggleIndicator(ind.key)}
            />
          ))}
          {activeIndicators.includes('vol') && (
            <div className="ml-0.5 flex h-5 items-center gap-1.5 border-l border-border/70 pl-2">
              <span className="text-[10px] text-muted">量比</span>
              <button
                type="button"
                role="switch"
                aria-checked={volumeCompare.enabled}
                aria-label="开启量能对比"
                title={volumeCompare.enabled ? '关闭量能对比' : '开启量能对比'}
                onClick={() => updateVolumeCompare({ enabled: !volumeCompare.enabled })}
                className={`relative h-3.5 w-6 shrink-0 rounded-full transition-colors ${
                  volumeCompare.enabled ? 'bg-accent' : 'bg-elevated'
                }`}
              >
                <span className={`absolute left-0 top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-transform ${
                  volumeCompare.enabled ? 'translate-x-3' : 'translate-x-0.5'
                }`} />
              </button>
              <select
                aria-label="量能对比周期"
                value={volumeCompare.days}
                disabled={!volumeCompare.enabled}
                onChange={event => updateVolumeCompare({ days: Number(event.target.value) })}
                className="h-5 rounded border border-border bg-base px-1 text-[10px] text-secondary outline-none disabled:opacity-40"
              >
                {Array.from({ length: 20 }, (_, index) => index + 1).map(days => (
                  <option key={days} value={days}>前{days}日均量</option>
                ))}
              </select>
            </div>
          )}
          {/* 两个标注开关统一右对齐 */}
          <div className="ml-auto flex items-center gap-1.5">
            {showMarkerToggle && showLimitMarkers && (
              <ChartPill
                active={showMarkers}
                label="异动"
                activeClass="text-[#FACC15] bg-[#FACC15]/10"
                onClick={() => setShowMarkers(v => !v)}
              />
            )}
          {showMarkerToggle && (
            <ChartPill
              active={showPatternMarkers}
              label="形态"
              activeClass="text-[#C74040] bg-[#C74040]/10"
              title={showPatternMarkers ? '隐藏K线形态标签' : '显示少数重要K线形态'}
              onClick={() => setShowPatternMarkers(v => !v)}
            />
          )}
            <ChartPill
              active={showChip}
              label="筹码"
              activeClass="text-[#C74040] bg-[#C74040]/10"
              title={showChip ? '隐藏筹码分布。本地计算（东财算法），估算' : '显示筹码分布。本地计算（东财算法），估算'}
              onClick={() => setShowChip(v => !v)}
            />
            {showChip && chipView?.computable && chipView.benefit_ratio != null && (
              <span className="text-[10px] font-mono text-muted whitespace-nowrap">
                获利 {(chipView.benefit_ratio * 100).toFixed(1)}%
                {chipView.avg_cost != null ? ` 成本 ${chipView.avg_cost.toFixed(2)}` : ''}
              </span>
            )}
            {/* 激活色与图表里的 ADDED_DATE_COLOR 一致; Tailwind 只认字面量类名, 故写死色值 */}
            {showMarkerToggle && addedDate && (
              <ChartPill
                active={showAddedMark}
                label="自选"
                activeClass="text-[#3B82F6] bg-[#3B82F6]/10"
                title={showAddedMark ? '隐藏K线上的加入自选日标注' : '显示K线上的加入自选日标注'}
                onClick={() => setShowAddedMark(v => !v)}
              />
            )}
          </div>
        </div>
      )}
      {kline.isLoading && <div className="text-sm text-muted py-4">加载中…</div>}
      {kline.isError && (ux1cKlineError !== null ? (
        <div
          role="alert"
          data-ux1c-kline-error="stock-daily-k"
          data-ux1c-error-status={ux1cKlineError.status != null ? String(ux1cKlineError.status) : ''}
          className="text-sm text-danger py-2"
        >
          {ux1cKlineError.detail ?? '日K加载失败'}
        </div>
      ) : (
        <div className="text-sm text-danger py-2">日K加载失败</div>
      ))}
      {!kline.isLoading && !kline.isError && filteredRows.length > 0 && rows.length === 0 && (
        <div className="text-sm text-danger py-2">数据格式异常，请刷新页面</div>
      )}
      {rows.length > 0 && (
        <EChartsCandlestick
          data={rows}
          markers={allMarkers}
          ranges={ranges}
          priceLines={priceLines}
          height={chartHeight - 22}
          showMA={showMA}
          showInfoBar={showInfoBar}
          stockInfo={stockInfo}
          onMarkerHover={onMarkerHover}
          symbol={symbol}
          linkedPrice={linkedPrice}
          onDateClick={onDateClick}
          onPriceDoubleClick={onPriceDoubleClick}
          visibleBars={visibleBars}
          activeIndicators={activeIndicators}
          volumeCompare={volumeCompare}
          addedDate={showAddedMark ? addedDate : null}
          chip={chipOverlay}
          onHoverDate={onHoverDate}
        />
      )}
    </div>
  )
}

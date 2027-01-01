import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { api, type MinuteKlineRow } from '@/lib/api'
import { klineMinuteQueryOptions, minuteRefetchInterval } from '@/lib/kline'
import { QK } from '@/lib/queryKeys'
import { buildKlinePitQueryTail } from '@/api/kline'
import {
  UX1C_BYPASS_INVALID_MESSAGE_PREFIX,
  extractUx1cHttpErrorDetail,
  resolveUx1cConvergenceMinuteGate,
  type Ux1cChartConvergenceContext,
} from '@/lib/ux1cBypassChartState'
import { EChartsIntraday } from '@/components/EChartsIntraday'
import type { DailySummary } from '@/lib/intraday-chart'
import { intradayTradeMarks, preferBarTMarks, type IntradayTradeMark } from '@/lib/trade-marks'

interface Props {
  symbol: string
  date: string | null
  height?: number
  prevClose?: number
  dailySummary?: DailySummary
  className?: string
  onPriceHover?: (price: number | null) => void
  onPriceDoubleClick?: (price: number, currentPrice: number) => void
  currentPrice?: number
  priceLines?: { value: number; label?: string; color?: string }[]
  /** 自动刷新间隔(ms)。undefined/0 = 不轮询(默认)。个股对话框盘中实时刷新时传入。 */
  refetchIntervalMs?: number
  vwapBand?: number | null
  /** 日K买卖点里的策略、模拟成交和做T。分时响应里的做T会盖过同日缓存。 */
  tradeMarks?: IntradayTradeMark[]
  showT?: boolean
  /**
   * UX-1C 模块 E 分钟收敛上下文（可选；未传/ null = OFF 原样零回归）。
   * ON 态进入必须经 isUx1cMinuteRequestPermitted + chartState 合法性校验：
   * 不允许时本地 fail-closed（中文原因 + 0 发分钟 HTTP）；允许时把 chartState 维度 + 四维 PIT 尾接入 queryKey。
   */
  ux1cContext?: Ux1cChartConvergenceContext | null
}

export function StockIntradayChart({
  symbol,
  date,
  height = 520,
  prevClose,
  dailySummary,
  className,
  onPriceHover,
  onPriceDoubleClick,
  currentPrice,
  priceLines,
  refetchIntervalMs,
  vwapBand,
  tradeMarks,
  showT = false,
  ux1cContext = null,
}: Props) {
  const qc = useQueryClient()
  const [minuteDismissed, setMinuteDismissed] = useState(false)
  const hasUx1cConvergence = ux1cContext !== null
  const ux1cGate = hasUx1cConvergence
    ? resolveUx1cConvergenceMinuteGate(ux1cContext, symbol)
    : null
  const ux1cConverged = ux1cGate?.allowed === true
    && ux1cContext?.chartState != null
    && ux1cContext.pitContext != null
  const live = refetchIntervalMs != null
  // 轮询上下文 (个股详情) 传 live: 当日盘中后端直接实时拉取最新K,
  // 避免读到分钟增量落盘的上一轮本地分区; 历史日期后端自行忽略 live。
  const minuteOptions: { queryKey: readonly unknown[]; queryFn: () => Promise<any> } = ux1cConverged
    ? {
        queryKey: [
          ...QK.klineMinute(symbol, date ?? '', ux1cContext!.chartState),
          ...buildKlinePitQueryTail(ux1cContext!.pitContext),
        ] as const,
        queryFn: (): Promise<any> => api.klineMinute(symbol, date ?? undefined, live),
      }
    : hasUx1cConvergence
      ? {
          queryKey: ['ux1c-bypass-inactive', 'stock-intraday', symbol] as const,
          queryFn: async (): Promise<any> => ({ rows: [] as MinuteKlineRow[], symbol, date: null }),
        }
      : klineMinuteQueryOptions(symbol, date ?? undefined, live)
  const minute = useQuery({
    ...minuteOptions,
    enabled: !!symbol && !!date && (!hasUx1cConvergence || ux1cConverged),
    refetchInterval: hasUx1cConvergence && !ux1cConverged
      ? false
      : minuteRefetchInterval(refetchIntervalMs),
  })

  const fetchMinute = useMutation({
    mutationFn: () => api.syncMinuteSingle(symbol),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['kline-minute', symbol] })
      // 用 3 位前缀失效（不带末尾 chart_state 维度），确保任意状态的分钟缓存都被命中
      qc.invalidateQueries({ queryKey: ['kline-minute', symbol, date ?? ''] })
      setMinuteDismissed(false)
    },
  })

  const minuteRows: MinuteKlineRow[] = useMemo(() => minute.data?.rows ?? [], [minute.data?.rows])
  // [R2 P3-2] ON 态分钟 422：不降级重发，原样展示后端中文 detail（无有效 detail 回退通用文案）；OFF 原样
  const ux1cMinuteError = hasUx1cConvergence && minute.isError
    ? extractUx1cHttpErrorDetail(minute.error)
    : null
  const drawnMarks = useMemo(() => {
    const base = (tradeMarks ?? []).filter(mark => !date || mark.date === date)
    if (!showT) return base.filter(mark => mark.source !== 't')
    const block = minute.data?.t_trade
    if (!block) return base
    const barMarks = intradayTradeMarks({
      tMarks: block.marks ?? [],
      showT: true,
      date,
      tDate: block.date || date,
    })
    return preferBarTMarks(base, barMarks, [date || block.date || ''])
  }, [date, minute.data?.t_trade, showT, tradeMarks])
  // source=none 表示本地无数据且 TickFlow 也拉不到 (停牌/复牌延迟/非交易日)
  // 此时不弹"是否获取"询问窗, 只做静态提示, 避免误导用户去拉明知拉不到的数据
  const sourceIsNone = minute.data?.source === 'none'
  // 指数分钟K无本地存储且不支持落库获取 (后端 sync_minute_single 显式拒绝), 不显示获取按钮
  const isIndex = minute.data?.asset_type === 'index'

  useEffect(() => {
    setMinuteDismissed(false)
    onPriceHover?.(null)
  }, [date, onPriceHover])

  if (!symbol || !date) return null

  if (hasUx1cConvergence && !ux1cConverged) {
    return (
      <div
        className={className}
        style={{ height, flexShrink: 0 }}
        data-ux1c-bypass="stock-intraday"
        data-ux1c-bypass-state={ux1cContext.state}
      >
        <div
          role="alert"
          data-ux1c-chart-state={ux1cContext.state}
          data-ux1c-chart-state-reason={ux1cGate?.reason ?? ''}
          className="flex h-full items-center justify-center rounded-card border border-danger/40 bg-danger/10 px-3 text-xs leading-5 text-danger"
        >
          {ux1cGate?.messageZh
            ?? `${UX1C_BYPASS_INVALID_MESSAGE_PREFIX}收敛上下文无效，未发出任何分钟 HTTP 请求。`}
        </div>
      </div>
    )
  }

  return (
    <div
      className={className}
      style={{ height, flexShrink: 0 }}
      data-ux1c-bypass={hasUx1cConvergence ? 'stock-intraday' : undefined}
      data-ux1c-bypass-state={hasUx1cConvergence ? ux1cContext.state : undefined}
    >
      {ux1cMinuteError !== null && (
        <div
          role="alert"
          data-ux1c-kline-error="stock-intraday"
          data-ux1c-error-status={ux1cMinuteError.status != null ? String(ux1cMinuteError.status) : ''}
          className="flex h-full items-center justify-center rounded-card border border-danger/40 bg-danger/10 px-3 text-xs leading-5 text-danger"
        >
          {ux1cMinuteError.detail ?? '分时数据加载失败'}
        </div>
      )}
      {ux1cMinuteError === null && minute.isLoading && <div className="text-xs text-muted py-2">分时加载中…</div>}
      {ux1cMinuteError === null && !minute.isLoading && minuteRows.length === 0 && (
        <>
          {fetchMinute.isPending ? (
            <div className="flex items-center justify-center h-full gap-2 text-xs text-accent">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>正在获取分钟K数据…</span>
            </div>
          ) : isIndex ? (
            // 指数: 分钟K仅支持实时读取, 无落库获取入口
            <div className="flex items-center justify-center h-full text-xs text-muted">指数暂无分钟数据</div>
          ) : sourceIsNone ? (
            // 数据源确认无此日分钟数据 (停牌/复牌延迟等): 静态提示 + 保留重试
            <div className="flex flex-col items-center justify-center h-full gap-3">
              <div className="text-xs text-muted">该日暂无分钟数据（数据源未提供）</div>
              <button
                onClick={() => fetchMinute.mutate()}
                className="px-4 py-1.5 rounded-btn bg-elevated text-secondary text-xs font-medium hover:bg-elevated/80 transition-colors duration-150"
              >
                重新获取
              </button>
            </div>
          ) : minuteDismissed ? (
            <div className="flex flex-col items-center justify-center h-full gap-3">
              <div className="text-xs text-muted">暂无分钟数据</div>
              <button
                onClick={() => setMinuteDismissed(false)}
                className="px-4 py-1.5 rounded-btn bg-accent/90 text-white text-xs font-medium hover:bg-accent transition-colors duration-150"
              >
                获取分钟K
              </button>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center h-full gap-4">
              <div className="text-sm text-foreground">是否立即获取最近5日分钟K？</div>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => fetchMinute.mutate()}
                  className="px-4 py-1.5 rounded-btn bg-accent/90 text-white text-xs font-medium hover:bg-accent transition-colors duration-150"
                >
                  确定
                </button>
                <button
                  onClick={() => setMinuteDismissed(true)}
                  className="px-4 py-1.5 rounded-btn bg-elevated text-secondary text-xs hover:bg-elevated/80 transition-colors duration-150"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {ux1cMinuteError === null && minuteRows.length > 0 && (
        <EChartsIntraday
          data={minuteRows}
          height={height}
          prevClose={minute.data?.prev_close ?? prevClose}
          dailySummary={dailySummary}
          date={date}
          priceLimit={minute.data?.price_limit ?? undefined}
          onPriceHover={onPriceHover}
          onPriceDoubleClick={onPriceDoubleClick}
          currentPrice={currentPrice}
          priceLines={priceLines}
          vwapBand={vwapBand}
          tradeMarks={drawnMarks}
        />
      )}
    </div>
  )
}

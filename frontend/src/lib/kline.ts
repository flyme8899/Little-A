/**
 * 默认 OFF 兼容层：保持 `frontend/src/lib/kline.ts` 既有全部导出签名 100% 不变，
 * 零额外请求、零读写任何功能开关、零持久化。PIT 全上下文与 rollup 能力见 `@/api/kline`（P2-1）。
 */
import { api, type KlineDailyLatestResponse, type KlineDailyResponse } from '@/lib/api'
import type { ChartStateV1 } from '@/lib/chartStateV1'
import { QK } from '@/lib/queryKeys'
import {
  buildKlineQueryKey,
  fetchKlineDailyPit,
  type KlinePitRequestContext,
} from '@/api/kline'

/** 分时 tab 多日分时默认周期 (StockPanel 预取与弹窗存储回退共用, 避免魔数两处漂移) */
export const DEFAULT_INTRADAY_DAYS = 10

export function klineDailyQueryOptions(
  symbol: string,
  dateRange: { start: string; end: string },
  extColumns?: string,
  chartState?: ChartStateV1 | null,
  pitContext?: Partial<KlinePitRequestContext> | null,
) {
  // P3-5：非法 pitContext（如 as_of='2026-02-31'）不得在 React render 期同步抛错炸 ErrorBoundary ——
  // 构造 queryKey 用安全包装降级为确定性不可持久化哨兵尾（仍不入 latest_bar_time、shouldPersistQuery 恒 false）；
  // 真正的 422 校验由 queryFn 内实际调用 fetchKlineDailyPit 时抛出，进入标准 Query error 状态。
  let queryKey: readonly unknown[]
  if (pitContext) {
    try {
      queryKey = buildKlineQueryKey(symbol, dateRange.start, dateRange.end, extColumns, chartState, pitContext)
    } catch {
      queryKey = [
        ...QK.kline(symbol, dateRange.start, dateRange.end, extColumns, chartState),
        '__invalid_pit__',
        String(pitContext.as_of ?? ''),
        String(pitContext.share_asof_mode ?? ''),
        String(pitContext.adjustment ?? ''),
      ] as const
    }
  } else {
    queryKey = QK.kline(symbol, dateRange.start, dateRange.end, extColumns, chartState)
  }
  // 统一查询函数类型，保持既有 useQuery 对 TQueryFnData=any 的推断（StockDailyKChart/StockPanel 零改动）
  const queryFn: (ctx: { signal?: AbortSignal }) => Promise<any> = pitContext
    ? ({ signal }) => fetchKlineDailyPit(symbol, {
      dateRange,
      extColumns,
      ...pitContext,
      ...(signal ? { signal } : {}),
    })
    : () => api.klineDaily(symbol, undefined, dateRange, extColumns)
  return {
    queryKey,
    queryFn,
    // 工厂无 TData 泛型, 参数用 any 以便 useQuery/prefetchQuery 共用
    placeholderData: (prev: any, prevQuery: any) => {
      const prevKey = prevQuery?.queryKey as readonly unknown[] | undefined
      // 同 symbol、同 chart_state 维度且同 PIT 尾部维度才允许占位，避免 none/forward/历史 as_of 间串显
      return prevKey?.[1] === symbol
        && prevKey?.[5] === queryKey[5]
        && prevKey?.[6] === queryKey[6]
        && prevKey?.[7] === queryKey[7]
        && prevKey?.[8] === queryKey[8]
        && prevKey?.[9] === queryKey[9]
        ? prev
        : undefined
    },
  }
}

export function klineDailyLatestQueryOptions(symbol: string) {
  return {
    queryKey: QK.klineLatest(symbol),
    queryFn: () => api.klineDailyLatest(symbol),
  }
}

export interface MergeLatestKlineGuard {
  /** 本次数据绑定的单调版本/事件时间戳（如 SSE quotes_updated 的 ts） */
  version: number
  /** 已接受写入的最大版本/事件时间戳；同日严格小于它时拒写并返回 current 原引用 */
  acceptedVersion?: number
}

export function mergeLatestKlineRow(
  current: KlineDailyResponse | undefined,
  latest: KlineDailyLatestResponse,
  guard?: MergeLatestKlineGuard,
): KlineDailyResponse | undefined {
  if (!current || !latest.row || current.symbol !== latest.symbol) return current

  const latestDate = String(latest.row.date).slice(0, 10)
  const last = current.rows.at(-1)
  if (!last) return { ...current, rows: [{ ...latest.row, date: latestDate }] }

  const lastDate = String(last.date).slice(0, 10)
  if (latestDate < lastDate) return current
  if (
    latestDate === lastDate
    && guard?.acceptedVersion !== undefined
    && (!Number.isFinite(guard.version) || guard.version < guard.acceptedVersion)
  ) {
    return current
  }
  if (latestDate === lastDate) {
    return {
      ...current,
      rows: [...current.rows.slice(0, -1), { ...last, ...latest.row, date: latestDate }],
    }
  }
  return { ...current, rows: [...current.rows, { ...latest.row, date: latestDate }] }
}

/**
 * 单日分时查询配置 — 与 klineDailyQueryOptions 同风格的单源 options (date 为空 = 最新日内)。
 *
 * live 仅当日盘中生效: 传 true 时后端实时拉取最新K, 不被分钟增量落盘(≥60s 一轮)拖慢;
 * 历史日期后端自行忽略 live, 故多日图与预取恒传 true 亦不影响历史读取。
 */
export function klineMinuteQueryOptions(
  symbol: string,
  date?: string,
  live?: boolean,
  chartState?: ChartStateV1 | null,
) {
  return {
    queryKey: QK.klineMinute(symbol, date ?? '', chartState),
    queryFn: () => api.klineMinute(symbol, date ?? undefined, live),
  }
}

/** 收盘分钟标签: 连续竞价全天最后一根分钟K的时间。 */
const CLOSE_MINUTE = '15:00'

/** 全天真正定版时刻: 15:00 收盘后仍可按收盘价成交 (盘后固定价) 至 15:30,
 * 其间成交量/额仍可能变化 —— 与后端 quote_service 定版重试窗口终点
 * (15:30) 同口径; 盘后管道默认 15:35 在此之后启动。 */
const MARKET_ALL_OVER = '15:30'

/** 北京时间今日 YYYY-MM-DD (与后端 cn_today 同口径; 不用 UTC toISOString, 避免傍晚错日)。 */
function cnToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

/** 北京时间此刻 'HH:MM'。 */
function cnNowHHMM(): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date())
}

/** 行 datetime ('YYYY-MM-DD HH:MM:SS' 北京墙钟契约) → 'HH:MM'; 非常规格式返回 ''。 */
function rowMinute(r: { datetime?: string } | undefined): string {
  const s = String(r?.datetime ?? '')
  return s.length >= 16 ? s.slice(11, 16) : ''
}

/**
 * 分时轮询停表 — 数据不可变时停止, 消除无效请求 (周末/盘后/翻看历史日期)。
 *
 * - 未传间隔 → 不轮询 (调用方默认关闭)
 * - 无数据 (source=none) → 停
 * - 响应日期 < 北京今天 → 停: 历史日的本地分钟K不可变 (周末"最新"会被
 *   后端回退到上一交易日, 同样命中此规则)
 * - 当日: 收盘根 (≥15:00 的K) 已出现 **且** 已过 15:30 → 停。
 *   完整性**只认收盘根, 不按根数** —— 实测本系统全天 241 根 (首根 09:30
 *   竞价根 + 15:00 收盘根), 按根数阈值会在第 240 根 (14:59) 到位时误停,
 *   恰好错过 15:00 收盘根; 收盘根判据还天然兼容盘中缺根与部分交易日。
 *   而 15:00 收盘根出现后**不能立即停**: 盘后按收盘价成交可持续到 15:30,
 *   其间量/额仍可能更新 (当前数据源分钟K止于 15:00, 此窗口为防御性保留,
 *   与后端"15:30 才允许定版/重建"的边界一致)。
 * - 其余 (当日 15:30 前) → 按间隔继续
 */
export function minuteRefetchInterval(ms?: number) {
  return (query: any): number | false => {
    if (ms == null) return false
    const d = query.state.data
    if (!d) return ms
    if (d.source === 'none') return false
    if (typeof d.date === 'string' && d.date < cnToday()) return false
    const closeBarArrived = (d.rows ?? []).some((r: { datetime?: string }) => rowMinute(r) >= CLOSE_MINUTE)
    if (closeBarArrived && cnNowHHMM() >= MARKET_ALL_OVER) return false
    return ms
  }
}

/** 多日分时查询配置 — 分时 tab 的 StockMultiDayIntradayChart 与 邻近预取 共用。
 * 内嵌「仅同 symbol 占位」守卫 (key 结构 ['kline-minute-range', symbol, days], index 1 为 symbol),
 * 与 klineDailyQueryOptions 同源, 调用点不再各自手写。 */
export function klineMinuteRangeQueryOptions(symbol: string, days: number) {
  return {
    queryKey: QK.klineMinuteRange(symbol, days),
    queryFn: () => api.klineMinuteRange(symbol, days),
    placeholderData: (prev: any, prevQuery: any) => {
      const prevKey = prevQuery?.queryKey as readonly unknown[] | undefined
      return prevKey?.[1] === symbol ? prev : undefined
    },
  }
}

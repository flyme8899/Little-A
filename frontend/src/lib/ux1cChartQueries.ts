/**
 * UX-1C 图表工作区查询工厂（模块 B）：全部只读，默认 OFF 零调用。
 *
 * 铁律（冻结规范）：
 * - 四维 PIT 状态严格追加在 queryKey 尾部；`latest_bar_time` 严禁进入任何 queryKey；
 * - 全部 kline / rollup / minute 查询排除持久化（`shouldPersistQuery === false`，
 *   kline 族不在 queryPersist 白名单内，并有契约测试锁定）；
 * - `source_snapshot_hash` 与 `bar_data_hash` 缺失均为严格 null（见 isolateUx1cDualHash）；
 * - 周/月严格复用 PR-UX1B-pit 的 fetchKlineRollup 与 buildKlineRollupQueryKey；
 * - 日 K 严格复用 klineDailyQueryOptions(..., chartState, pitContext)；
 * - HTTP 422 原样抛出，严禁静默降级。
 */
import { request } from '@/lib/api/core'
import { QK } from '@/lib/queryKeys'
import { klineDailyQueryOptions } from '@/lib/kline'
import type { ChartStateV1 } from '@/lib/chartStateV1'
import {
  buildKlinePitQueryTail,
  buildKlineRollupQueryKey,
  fetchKlineRollup,
  type FetchKlineRollupParams,
  type KlinePitRequestContext,
} from '@/api/kline'
import type { Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'

export type { FetchKlineRollupParams, KlinePitRequestContext }

/** 日 K 查询配置：透传 klineDailyQueryOptions（queryKey 尾部四维 PIT 上下文由其保证）。 */
export function ux1cDailyQueryOptions(
  symbol: string,
  dateRange: { start: string; end: string },
  chartState?: ChartStateV1 | null,
  pitContext?: Partial<KlinePitRequestContext> | null,
) {
  return klineDailyQueryOptions(symbol, dateRange, undefined, chartState, pitContext)
}

/** UX-1C 分钟只读响应（/api/kline/minute 契约仅 symbol/date，quiet 不弹全局错误 toast）。 */
export interface Ux1cMinuteResponse {
  readonly symbol: string
  readonly date: string | null
  readonly rows: readonly Record<string, unknown>[]
  readonly [key: string]: unknown
}

/**
 * 1m 分钟查询配置：真实 `GET /api/kline/minute?symbol&date`。
 * 分钟端点不接受 adjustment / as_of 查询参数（调用方必须先用
 * `isUx1cMinuteRequestPermitted` 前置判定，否则本地 unavailable 0 发 HTTP）。
 * queryKey = ['kline-minute', symbol, date, chartState 维度, 四维 PIT 尾]。
 */
export function ux1cMinuteQueryOptions(
  symbol: string,
  date: string | null,
  chartState?: ChartStateV1 | null,
  pitContext?: Partial<KlinePitRequestContext> | null,
) {
  const pitTail = buildKlinePitQueryTail(pitContext)
  return {
    queryKey: [
      ...QK.klineMinute(symbol, date ?? '', chartState),
      ...pitTail,
    ] as const,
    queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<Ux1cMinuteResponse> => {
      const query = new URLSearchParams({ symbol })
      if (date !== null) query.set('date', date)
      const payload = await request<Record<string, unknown>>(`/api/kline/minute?${query}`, {
        ...(signal ? { signal } : {}),
        quiet: true,
      })
      return Object.freeze({
        ...payload,
        symbol: String(payload.symbol ?? symbol),
        date: typeof payload.date === 'string' ? payload.date : null,
        rows: Array.isArray(payload.rows) ? payload.rows : [],
      }) as Ux1cMinuteResponse
    },
  }
}

/** 周/月 rollup 查询配置：严格复用 fetchKlineRollup + buildKlineRollupQueryKey（四维 PIT 尾已内置）。 */
export function ux1cRollupQueryOptions(
  symbol: string,
  params: FetchKlineRollupParams,
) {
  return {
    queryKey: buildKlineRollupQueryKey(symbol, params.period, params),
    queryFn: ({ signal }: { signal?: AbortSignal }) => fetchKlineRollup(symbol, params, signal),
  }
}

/** 工作区周期 → rollup period（仅 week/month 支持；其余周期不应调用本函数）。 */
export function ux1cIntervalToRollupPeriod(interval: Ux1cWorkspaceInterval): 'week' | 'month' {
  if (interval !== 'week' && interval !== 'month') {
    throw new Error('仅 week/month 周期可转换为 rollup period；未支持周期严禁发请求')
  }
  return interval
}

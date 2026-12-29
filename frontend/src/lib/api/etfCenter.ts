/**
 * V9-S3a ETF 中心（盘后日频）纯只读 API client。
 * 仅 4 个 GET 端点（由 main@0758ab07 的 `backend/app/api/etf_center.py` 冻结）：
 * - GET /api/etf-center/ranking
 * - GET /api/etf-center/hot
 * - GET /api/etf-center/compare
 * - GET /api/etf-center/coverage
 * 全部透传 `signal?: AbortSignal` 且 `quiet: true`（错误由抽屉/页签内状态机展示，不双弹全局 toast）；
 * 绝不调用 `/api/dsa/jobs/etf-rotation` 或任何写端点。
 */
import { request } from './core'

export type EtfSortBy = 'amount' | 'pct_chg' | 'shares' | 'change_1d' | 'change_5d' | 'change_20d'
export type EtfSortOrder = 'asc' | 'desc'

export interface EtfExchangeSharesPayload {
  shares: number | null
  change_1d: number | null
  change_5d: number | null
  change_20d: number | null
  as_of_trade_date: string | null
  source_kind: string
  missing_reason: string | null
}

export interface EtfDerivedEstimatePayload {
  inflow_1d_yi: number | null
  inflow_5d_yi: number | null
  inflow_20d_yi: number | null
  provenance: string
  source_kind: string
  missing_reason: string | null
}

export interface EtfArticleAuthoritativePayload {
  flow_net: number | null
  flow_net_5d: number | null
  flow_net_20d: number | null
  flow_diverged: boolean
  source_kind: string
  missing_reason: string | null
}

export interface EtfRankingItem {
  symbol: string
  name: string
  category: string | null
  close: number | null
  pct_chg: number | null
  amount: number | null
  volume: number | null
  kline_trade_date: string | null
  exchange_reported_shares: EtfExchangeSharesPayload
  derived_estimate: EtfDerivedEstimatePayload
  article_authoritative: EtfArticleAuthoritativePayload
}

export interface EtfCommonMeta {
  schema_version: string
  data_frequency: string
  as_of_trade_date: string | null
  deferred_capabilities: string[]
}

export interface EtfRankingResponse extends EtfCommonMeta {
  total: number
  covered_etf_count: number
  categories: string[]
  kline_as_of_trade_date: string | null
  shares_as_of_trade_date: string | null
  items: EtfRankingItem[]
}

export interface EtfHotItem {
  symbol: string
  name: string
  amount_percentile: number | null
  share_change_1d: number | null
  share_change_abs_rank_pct: number | null
  hot_score: number | null
  unobservable_reason: string | null
}

export interface EtfHotMethodology {
  formula?: string
  weights?: Record<string, number>
  min_history_days?: number
  missing_policy?: string
  sources?: string[]
  forbidden_sources?: string[]
}

export interface EtfHotResponse extends EtfCommonMeta {
  sample_window_days: number
  covered_etf_count: number
  minute_hot_status: string
  methodology: EtfHotMethodology
  items: EtfHotItem[]
}

export interface EtfCompareSeriesPoint {
  trade_date: string
  prices: Record<string, number | null>
  normalized_nav: Record<string, number | null>
  portfolio_nav: number | null
  shares: Record<string, number | null>
}

export interface EtfCompareSummaryRow {
  symbol: string
  name: string
  valid_days: number
  total_return_pct: number | null
  max_drawdown_pct: number | null
  avg_daily_amount: number | null
  share_change_period: number | null
}

export interface EtfCompareResponse extends EtfCommonMeta {
  symbols: string[]
  weights: number[] | null
  normalized_weights: Record<string, number>
  price_basis: string
  dividend_included: boolean
  cost_included: boolean
  rebalance_mode: string
  methodology_note: string
  base_trade_date: string | null
  missing_reason: string | null
  series: EtfCompareSeriesPoint[]
  summary: EtfCompareSummaryRow[]
}

export interface EtfCoverageDatasetStat {
  dataset: string
  exists: boolean
  latest_trade_date: string | null
  covered_days: number
  expected_days: number
  coverage_ratio: number | null
  missing_dates: string[]
  record_count: number
  note: string
}

export interface EtfCoverageResponse extends EtfCommonMeta {
  datasets: Record<string, EtfCoverageDatasetStat>
  minute_sample_status: string
  share_gap_dates: string[]
  missing_reason?: string
}

export interface EtfRankingQuery {
  trade_date?: string
  sort_by?: EtfSortBy
  order?: EtfSortOrder
  category?: string
  q?: string
  limit?: number
  offset?: number
  signal?: AbortSignal
}

export interface EtfHotQuery {
  trade_date?: string
  window_days?: number
  limit?: number
  signal?: AbortSignal
}

export interface EtfCompareQuery {
  symbols: string[]
  weights?: number[]
  days?: number
  signal?: AbortSignal
}

export interface EtfCoverageQuery {
  days?: number
  signal?: AbortSignal
}

function cleanParams(entries: Array<[string, string | number | undefined]>): string {
  const qs = new URLSearchParams()
  for (const [k, v] of entries) {
    if (v !== undefined && v !== '') qs.set(k, String(v))
  }
  const s = qs.toString()
  return s ? `?${s}` : ''
}

export const etfCenterApi = {
  ranking: (q: EtfRankingQuery = {}): Promise<EtfRankingResponse> => {
    const query = cleanParams([
      ['trade_date', q.trade_date],
      ['sort_by', q.sort_by ?? 'amount'],
      ['order', q.order ?? 'desc'],
      ['category', q.category],
      ['q', q.q],
      ['limit', q.limit ?? 50],
      ['offset', q.offset ?? 0],
    ])
    return request<EtfRankingResponse>(`/api/etf-center/ranking${query}`, { signal: q.signal, quiet: true })
  },

  hot: (q: EtfHotQuery = {}): Promise<EtfHotResponse> => {
    const query = cleanParams([
      ['trade_date', q.trade_date],
      ['window_days', q.window_days ?? 20],
      ['limit', q.limit ?? 30],
    ])
    return request<EtfHotResponse>(`/api/etf-center/hot${query}`, { signal: q.signal, quiet: true })
  },

  compare: (q: EtfCompareQuery): Promise<EtfCompareResponse> => {
    const params: Array<[string, string | number | undefined]> = [
      ['symbols', q.symbols.join(',')],
      ['days', q.days ?? 60],
    ]
    if (q.weights !== undefined) params.push(['weights', q.weights.join(',')])
    return request<EtfCompareResponse>(`/api/etf-center/compare${cleanParams(params)}`, { signal: q.signal, quiet: true })
  },

  coverage: (q: EtfCoverageQuery = {}): Promise<EtfCoverageResponse> => {
    const query = cleanParams([['days', q.days ?? 30]])
    return request<EtfCoverageResponse>(`/api/etf-center/coverage${query}`, { signal: q.signal, quiet: true })
  },
}

import { request } from './core'

export interface NewsHubV2BaseResponse {
  enabled?: boolean
  status: 'ok' | 'no_cache' | 'disabled' | string
  source?: string
  pub_time: string | null
  fetched_at_cst: string | null
  last_success_at: string | null
  freshness_status: 'live' | 'delayed' | 'stale_cache' | 'circuit_open' | 'error' | string
  freshness_label?: string
  refresh_error?: string | null
  readonly?: boolean
  no_push?: boolean
  reason?: string
  message?: string | null
}

export interface HealthResponse extends NewsHubV2BaseResponse {
  flags?: {
    news_hub_v2_enabled?: boolean
    jin10_mcp_enabled?: boolean
    default_off?: boolean
  }
  tables?: Record<string, { rows: number; bytes?: number } | number>
  evicted_count?: number
  evicted_by_table?: Record<string, number>
  quota?: {
    day_cst?: string
    daily_limit: number
    max_daily_calls?: number
    tool_bucket_limits?: Record<string, number>
    session_daily_limit?: number
    min_interval_seconds?: Record<string, number>
    cache_ttl_seconds?: Record<string, number>
    max_concurrency?: number
    timeout_seconds?: number
    used_today: number | Record<string, Record<string, number>> | null
  }
  circuit?: {
    is_open: boolean
    next_retry_at: string | null
    retry_after_seconds?: number
  }
  next_retry_at?: string | null
  source_state?: unknown
}

export interface QuoteItem {
  code: string
  name?: string
  open?: string | number | null
  close?: string | number | null
  high?: string | number | null
  low?: string | number | null
  ups_price?: string | number | null
  ups_percent?: string | number | null
  volume?: string | number | null
  time?: string | number | null
  time_cst?: string | null
  close_decimal?: string | null
  pub_time?: string | null
  source?: string
  fetched_at_cst?: string | null
  last_success_at?: string | null
  freshness_status?: string | null
}

export interface QuotesResponse extends NewsHubV2BaseResponse {
  items: QuoteItem[]
  missing_codes?: string[]
  refresh_errors?: Record<string, string>
  cached_only?: boolean
  main_pool?: string[]
  quote_names?: Record<string, string>
}

export interface CalendarHolidayItem {
  exchange: string
  reason: string
}

export interface CalendarEntry {
  entry_key?: string
  title: string
  pub_time: string | null
  pub_time_iso_cst?: string | null
  star: number
  actual?: string | null
  consensus?: string | null
  previous?: string | null
  revised?: string | null
  affect_txt?: string | null
  revision_id?: number | string | null
  fetched_at_cst?: string | null
  as_of_cst?: string | null
  source?: string
  last_success_at?: string | null
  freshness_status?: string | null
  country?: string | null
  region?: string | null
  exchange_closed?: boolean
  exchange_holidays?: CalendarHolidayItem[]
  pub_time_tz_note?: string | null
  affect_txt_disclaimer?: string | null
}

export interface CalendarResponse extends NewsHubV2BaseResponse {
  entries: CalendarEntry[]
  revision_max?: number
  latest_revision?: number
  revision_id_filter?: number | string | null
  is_historical?: boolean
  snapshot_kind?: string
  snapshot_identity?: string | null
  snapshot_label?: string | null
  as_of_cst?: string | null
  pub_time_tz_note?: string | null
  affect_txt_disclaimer?: string | null
  exchange_holidays?: Record<string, Array<{ exchange: string; reason: string }> | Record<string, string> | string>
}

export interface ClusterMemberRecord {
  source: string
  source_record_id?: string | number | null
  record_key: string
  cluster_id?: string
  normalized_url?: string | null
  url?: string | null
  normalized_title?: string | null
  body_fingerprint?: string | null
  entities?: unknown
  event_type?: string | null
  pub_time?: string | null
}

export interface ClusterItem {
  cluster_id: string
  first_pub_time?: string | null
  last_pub_time?: string | null
  member_count?: number
  members?: unknown[]
  member_records?: ClusterMemberRecord[]
  primary_record_key?: string | null
  event_type?: string | null
  sources?: string[] | null
  source?: string
  pub_time?: string | null
  fetched_at_cst?: string | null
  last_success_at?: string | null
  freshness_status?: string | null
}

export interface ClustersResponse extends NewsHubV2BaseResponse {
  clusters: ClusterItem[]
  source_to_cluster?: Record<string, string>
  canonical_digest?: string
}

export interface FlashItem {
  kind?: string
  id?: string | number
  title?: string
  url?: string | null
  raw_url?: string | null
  source_id?: string | number | null
  content?: string | null
  time?: string | null
  pub_time?: string | null
  pub_time_raw?: string | null
  source?: string
  quality_status?: string | null
  last_success_at?: string | null
  fetched_at_cst?: string | null
  freshness_status?: string | null
}

export interface FlashResponse extends NewsHubV2BaseResponse {
  items: FlashItem[]
  count?: number
  as_of_cst?: string | null
}

export interface KlineBar {
  time: number
  open: string
  high: string
  low: string
  close: string
  volume: number
}

export interface KlineResponse extends NewsHubV2BaseResponse {
  code: string
  anchor?: number | null
  count?: number
  bars: KlineBar[]
  status_marker?: 'UNFETCHED' | 'OUT_OF_24H_WINDOW_OR_EMPTY' | 'OK' | string
  window_note?: string | null
}

export type SearchScope = 'all' | 'flash' | 'news'

export interface SearchResponse extends NewsHubV2BaseResponse {
  keyword?: string
  scope?: string
  items: FlashItem[]
  count?: number
}

export interface NewsArticleDetail {
  id: string | number
  title: string
  url?: string | null
  time?: string | null
  introduction?: string | null
  content?: string | null
  quality_status?: string | null
  body_available?: boolean
  source?: string
  pub_time?: string | null
  fetched_at_cst?: string | null
  last_success_at?: string | null
  freshness_status?: string | null
}

export interface ArticleResponse extends NewsHubV2BaseResponse {
  article: NewsArticleDetail | null
  quality_status?: string | null
}

export const newsHubV2Api = {
  health(opts?: { signal?: AbortSignal }): Promise<HealthResponse> {
    return request<HealthResponse>('/api/news-hub-v2/health', { signal: opts?.signal, quiet: true })
  },

  quotes(opts?: { codes?: string[]; refresh?: boolean; signal?: AbortSignal }): Promise<QuotesResponse> {
    const params = new URLSearchParams()
    if (opts?.codes && opts.codes.length > 0) params.set('codes', opts.codes.join(','))
    params.set('refresh', String(opts?.refresh ?? false))
    return request<QuotesResponse>(`/api/news-hub-v2/quotes?${params.toString()}`, {
      signal: opts?.signal,
      quiet: true,
    })
  },

  calendar(opts?: {
    asOfCst?: string
    revisionId?: number
    refresh?: boolean
    signal?: AbortSignal
  }): Promise<CalendarResponse> {
    const params = new URLSearchParams()
    if (opts?.asOfCst && opts.asOfCst.trim() !== '') params.set('as_of_cst', opts.asOfCst.trim())
    if (opts?.revisionId != null) params.set('revision_id', String(opts.revisionId))
    params.set('refresh', String(opts?.refresh ?? false))
    return request<CalendarResponse>(`/api/news-hub-v2/calendar?${params.toString()}`, {
      signal: opts?.signal,
      quiet: true,
    })
  },

  clusters(opts?: { asOfCst?: string; limit?: number; signal?: AbortSignal }): Promise<ClustersResponse> {
    const params = new URLSearchParams()
    if (opts?.asOfCst) params.set('as_of_cst', opts.asOfCst)
    params.set('limit', String(opts?.limit ?? 200))
    return request<ClustersResponse>(`/api/news-hub-v2/clusters?${params.toString()}`, {
      signal: opts?.signal,
      quiet: true,
    })
  },

  flash(opts?: {
    limit?: number
    asOfCst?: string
    refresh?: boolean
    signal?: AbortSignal
  }): Promise<FlashResponse> {
    const rawLimit = opts?.limit ?? 50
    const limit = rawLimit === 100 || rawLimit === 200 ? rawLimit : 50
    const params = new URLSearchParams()
    params.set('refresh', String(opts?.refresh ?? false))
    params.set('limit', String(limit))
    if (opts?.asOfCst) params.set('as_of_cst', opts.asOfCst)
    return request<FlashResponse>(`/api/news-hub-v2/flash?${params.toString()}`, {
      signal: opts?.signal,
      quiet: true,
    })
  },

  kline(opts: {
    code: string
    count?: number
    anchorTime?: number
    refresh?: boolean
    signal?: AbortSignal
  }): Promise<KlineResponse> {
    const params = new URLSearchParams()
    params.set('code', opts.code)
    params.set('count', String(opts.count ?? 100))
    if (opts.anchorTime != null) params.set('anchor_time', String(opts.anchorTime))
    params.set('refresh', String(opts.refresh ?? false))
    return request<KlineResponse>(`/api/news-hub-v2/kline?${params.toString()}`, {
      signal: opts.signal,
      quiet: true,
    })
  },

  search(opts: {
    keyword: string
    scope?: SearchScope
    limit?: number
    refresh?: boolean
    signal?: AbortSignal
  }): Promise<SearchResponse> {
    const params = new URLSearchParams()
    params.set('keyword', opts.keyword)
    params.set('scope', opts.scope ?? 'all')
    params.set('limit', String(opts.limit ?? 20))
    params.set('refresh', String(opts.refresh ?? false))
    return request<SearchResponse>(`/api/news-hub-v2/search?${params.toString()}`, {
      signal: opts.signal,
      quiet: true,
    })
  },

  article(articleId: string, opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<ArticleResponse> {
    const params = new URLSearchParams()
    params.set('refresh', String(opts?.refresh ?? false))
    return request<ArticleResponse>(
      `/api/news-hub-v2/news/${encodeURIComponent(articleId)}?${params.toString()}`,
      { signal: opts?.signal, quiet: true },
    )
  },
}

/**
 * PIT 全上下文 HTTP 适配与单调请求序号守卫（PR-UX1B-pit / P2-1）。
 *
 * 设计边界：
 * - 全部导出均为纯前端只读/无副作用封装，默认 OFF 时零额外请求、零持久化、零开关读写。
 * - `source_snapshot_hash` 仅承接上游真实回显；缺失严格 `null` + `context_status: 'unavailable'`，
 *   严禁以空串、前端重算、或 `bar_data_hash` / `snapshot_version` 冒充回填。
 * - `latest_bar_time` 严禁进入任何 queryKey（仅为只读回执）。
 * - HTTP 422 由底层 ApiError 原样抛出，不降级重发。
 */
import { ApiError, request } from '@/lib/api/core'
import { isStrictCalendarDate } from '@/lib/chartStateV1'
import type {
  ChartStateAdjustment,
  ChartStateShareAsofMode,
} from '@/lib/chartStateV1'
import { QK } from '@/lib/queryKeys'

export type KlinePitAdjustment = ChartStateAdjustment
export type KlinePitShareAsofMode = ChartStateShareAsofMode
export type KlinePitContextStatus = 'verified' | 'unavailable'
export type KlineRollupInterval = 'week' | 'month'

export interface KlinePitRequestContext {
  readonly as_of?: string | null
  readonly share_asof_mode?: KlinePitShareAsofMode | null
  readonly adjustment?: KlinePitAdjustment | null
  readonly source_snapshot_hash?: string | null
}

export interface KlinePitContextResult {
  readonly context_status: KlinePitContextStatus
  readonly source_snapshot_hash: string | null
  readonly adjustment: KlinePitAdjustment | null
  readonly share_asof_mode: KlinePitShareAsofMode | null
  readonly as_of: string | null
  /** 仅承接 rollup/K 线内容哈希；绝不写入 source_snapshot_hash。 */
  readonly bar_data_hash: string | null
}

export interface KlineDailyPitResponse extends KlinePitContextResult {
  readonly symbol: string
  readonly rows: readonly Record<string, unknown>[]
  readonly [key: string]: unknown
}

export interface KlineRollupBar {
  readonly [key: string]: unknown
}

export interface KlineRollupResponse extends KlinePitContextResult {
  readonly symbol: string
  readonly interval: KlineRollupInterval
  readonly is_closed: boolean
  readonly data_synced_as_of: string | null
  readonly period_start: string | null
  readonly period_end: string | null
  readonly coverage: unknown
  readonly bars: readonly KlineRollupBar[]
  readonly [key: string]: unknown
}

export interface FetchKlinePitOptions extends KlinePitRequestContext {
  readonly days?: number
  readonly dateRange?: { start: string; end: string }
  readonly extColumns?: string
  readonly signal?: AbortSignal
}

export interface FetchKlineRollupParams extends KlinePitRequestContext {
  readonly interval: KlineRollupInterval
  readonly limit?: number
}

export interface KlineQueryTail {
  readonly as_of: string | null
  readonly share_asof_mode: string | null
  readonly adjustment: string | null
  readonly source_snapshot_hash: string | null
}

const VALID_ADJUSTMENTS: ReadonlySet<string> = new Set(['none', 'forward'])
const VALID_SHARE_ASOF_MODES: ReadonlySet<string> = new Set(['display_compat', 'strict_pit'])

/** 前置严格校验：仅允许 'none' | 'forward'，拒 'raw'/'qfq'/'hfq' 等一切非法值。 */
export function assertKlinePitAdjustment(value: unknown): asserts value is KlinePitAdjustment {
  if (value !== 'none' && value !== 'forward') {
    throw new ApiError('adjustment 仅支持 none 或 forward；非法口径已拒收', 422)
  }
}

function normalizeOptionalDate(value: string | null | undefined, fieldName: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (!isStrictCalendarDate(value)) {
    throw new ApiError(`${fieldName} 必须为真实公历 YYYY-MM-DD`, 422)
  }
  return value
}

function normalizeShareAsofMode(value: KlinePitShareAsofMode | null | undefined): KlinePitShareAsofMode | null {
  if (value === undefined || value === null) return null
  if (!VALID_SHARE_ASOF_MODES.has(value)) {
    throw new ApiError('share_asof_mode 仅支持 display_compat 或 strict_pit', 422)
  }
  return value
}

function normalizeSourceSnapshotHash(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ApiError('source_snapshot_hash 必须为非空字符串或 null', 422)
  }
  return value
}

/**
 * 规范化追加在 queryKey 末尾的四维 PIT 上下文。
 * 注意：`latest_bar_time` 绝不进入本维度，也不得进入 queryKey；本维度严禁进入 queryPersist。
 */
export function buildKlinePitQueryTail(context?: Partial<KlinePitRequestContext> | null): readonly [
  string | null,
  string | null,
  string | null,
  string | null,
] {
  const adjustment = context?.adjustment
  if (adjustment !== undefined && adjustment !== null) {
    assertKlinePitAdjustment(adjustment)
  }
  return [
    normalizeOptionalDate(context?.as_of, 'as_of'),
    normalizeShareAsofMode(context?.share_asof_mode),
    adjustment ?? null,
    normalizeSourceSnapshotHash(context?.source_snapshot_hash),
  ] as const
}

/** QK.kline 末尾追加四维 PIT 上下文（仅传入 pitContext 时追加；默认 OFF 时 key 与旧版逐字节一致）。 */
export function buildKlineQueryKey(
  symbol: string,
  start: string,
  end: string,
  extColumns?: string,
  chartState?: any,
  context?: Partial<KlinePitRequestContext> | null,
) {
  const base = QK.kline(symbol, start, end, extColumns, chartState)
  return context ? [...base, ...buildKlinePitQueryTail(context)] as const : base
}

/** 只读周/月 rollup 独立 queryKey（与前段分开，PIT 四维严格末尾追加）。 */
export function buildKlineRollupQueryKey(
  symbol: string,
  interval: KlineRollupInterval,
  params?: Partial<FetchKlineRollupParams> | null,
) {
  const limit = params?.limit === undefined || params.limit === null ? null : params.limit
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new ApiError('limit 必须为正整数', 422)
  }
  return [
    'kline-rollup',
    symbol,
    interval,
    limit,
    ...buildKlinePitQueryTail(params),
  ] as const
}

function appendContextParams(query: URLSearchParams, context: KlinePitRequestContext): void {
  const asOf = normalizeOptionalDate(context.as_of, 'as_of')
  const shareMode = normalizeShareAsofMode(context.share_asof_mode)
  const snapshot = normalizeSourceSnapshotHash(context.source_snapshot_hash)
  if (asOf !== null) query.set('as_of', asOf)
  if (shareMode !== null) query.set('share_asof_mode', shareMode)
  if (context.adjustment !== undefined && context.adjustment !== null) {
    query.set('adjustment', context.adjustment)
  }
  if (snapshot !== null) query.set('source_snapshot_hash', snapshot)
}

/**
 * 从响应中提取可验证上下文。只有 `adjustment` 与 `source_snapshot_hash` 均由后端真实回显，
 * 才标记 `context_status: 'verified'`；否则严格 `unavailable` + `source_snapshot_hash: null`。
 * `bar_data_hash` 单独保留，绝不冒充 `source_snapshot_hash`。
 */
function extractContextStatus(payload: Record<string, unknown>, expected: KlinePitRequestContext): KlinePitContextResult {
  const rawHash = payload.source_snapshot_hash
  const echoedHash = typeof rawHash === 'string' && rawHash.trim().length > 0 ? rawHash : null
  const echoedAdjustment = payload.adjustment
  const adjustmentOk = expected.adjustment === undefined || expected.adjustment === null
    ? typeof echoedAdjustment === 'string' && VALID_ADJUSTMENTS.has(echoedAdjustment)
    : echoedAdjustment === expected.adjustment
  const verified = adjustmentOk && echoedHash !== null
  const rawBarHash = payload.bar_data_hash
  return Object.freeze({
    context_status: verified ? 'verified' : 'unavailable',
    source_snapshot_hash: verified ? echoedHash : null,
    adjustment: typeof echoedAdjustment === 'string' && VALID_ADJUSTMENTS.has(echoedAdjustment)
      ? echoedAdjustment as KlinePitAdjustment
      : null,
    share_asof_mode: typeof payload.share_asof_mode === 'string' && VALID_SHARE_ASOF_MODES.has(payload.share_asof_mode)
      ? payload.share_asof_mode as KlinePitShareAsofMode
      : null,
    as_of: typeof payload.as_of === 'string' && isStrictCalendarDate(payload.as_of) ? payload.as_of : null,
    bar_data_hash: typeof rawBarHash === 'string' && rawBarHash.trim().length > 0 ? rawBarHash : null,
  })
}

/**
 * 全上下文日 K 只读请求：422 原样抛出，不静默降级重发。
 * 仅在 options 显式提供上下文参数时追加查询参数，默认调用零额外 query 参数。
 */
export async function fetchKlineDailyPit(
  symbol: string,
  options: FetchKlinePitOptions,
): Promise<KlineDailyPitResponse> {
  if (options.adjustment !== undefined && options.adjustment !== null) {
    assertKlinePitAdjustment(options.adjustment)
  }
  const query = new URLSearchParams({ symbol })
  if (options.dateRange) {
    query.set('start_date', options.dateRange.start)
    query.set('end_date', options.dateRange.end)
  } else if (options.days !== undefined) {
    query.set('days', String(options.days))
  }
  if (options.extColumns) query.set('ext_columns', options.extColumns)
  appendContextParams(query, options)

  const payload = await request<Record<string, unknown>>(`/api/kline/daily?${query}`, {
    ...(options.signal ? { signal: options.signal } : {}),
    quiet: true,
  })
  return Object.freeze({
    ...payload,
    symbol: String(payload.symbol ?? symbol),
    rows: Array.isArray(payload.rows) ? payload.rows : [],
    ...extractContextStatus(payload, options),
  }) as KlineDailyPitResponse
}

/**
 * 只读周/月 rollup 请求（严格对接 PR #351 `GET /api/kline/{symbol}/rollup`）。
 * `bar_data_hash` 只作为内容哈希独立透出，绝不回填 `source_snapshot_hash`。
 */
export async function fetchKlineRollup(
  symbol: string,
  params: FetchKlineRollupParams,
  signal?: AbortSignal,
): Promise<KlineRollupResponse> {
  if (params.adjustment !== undefined && params.adjustment !== null) {
    assertKlinePitAdjustment(params.adjustment)
  }
  if (params.interval !== 'week' && params.interval !== 'month') {
    throw new ApiError('interval 仅支持 week 或 month', 422)
  }
  const query = new URLSearchParams({ interval: params.interval })
  appendContextParams(query, params)
  if (params.limit !== undefined && params.limit !== null) {
    if (!Number.isSafeInteger(params.limit) || params.limit < 1) {
      throw new ApiError('limit 必须为正整数', 422)
    }
    query.set('limit', String(params.limit))
  }
  const payload = await request<Record<string, unknown>>(
    `/api/kline/${encodeURIComponent(symbol)}/rollup?${query}`,
    { ...(signal ? { signal } : {}), quiet: true },
  )
  return Object.freeze({
    ...payload,
    symbol: String(payload.symbol ?? symbol),
    interval: params.interval,
    is_closed: payload.is_closed === true,
    data_synced_as_of: typeof payload.data_synced_as_of === 'string' ? payload.data_synced_as_of : null,
    period_start: typeof payload.period_start === 'string' ? payload.period_start : null,
    period_end: typeof payload.period_end === 'string' ? payload.period_end : null,
    coverage: payload.coverage ?? null,
    bars: Array.isArray(payload.bars) ? payload.bars : [],
    ...extractContextStatus(payload, params),
  }) as KlineRollupResponse
}

/**
 * 单调请求序号守卫：快切 10 票时第 1 票晚返回绝不覆盖第 10 票结果。
 * 返回 `commit(seq, apply)`，仅当 `seq === current()` 时执行 apply；否则返回 false。
 */
export function createMonotonicRequestGuard(): {
  next: () => number
  current: () => number
  commit: (seq: number, apply: () => void) => boolean
  invalidate: () => void
} {
  let seq = 0
  return Object.freeze({
    next: () => ++seq,
    current: () => seq,
    commit: (candidate: number, apply: () => void) => {
      if (candidate !== seq) return false
      apply()
      return true
    },
    invalidate: () => { seq += 1 },
  })
}

/** 便捷序列：每次切换时主动 abort 旧请求并递增单调序号，防止迟到旧响应覆盖。 */
export function createKlineAbortSequence(): {
  begin: () => { seq: number; signal: AbortSignal }
  isCurrent: (seq: number) => boolean
  cancel: () => void
} {
  const guard = createMonotonicRequestGuard()
  let controller: AbortController | null = null
  return Object.freeze({
    begin: () => {
      controller?.abort()
      controller = new AbortController()
      return { seq: guard.next(), signal: controller.signal }
    },
    isCurrent: (seq: number) => guard.current() === seq,
    cancel: () => {
      controller?.abort()
      controller = null
      guard.invalidate()
    },
  })
}

/** 供 K 线缓存写入的纯判断：上下文是否可验证且非 unavailable。 */
export function isKlineContextVerified(result: Pick<KlinePitContextResult, 'context_status' | 'source_snapshot_hash'>): boolean {
  return result.context_status === 'verified'
    && typeof result.source_snapshot_hash === 'string'
    && result.source_snapshot_hash.trim().length > 0
}

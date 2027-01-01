/**
 * PIT 全上下文 HTTP 适配与单调请求序号守卫（PR-UX1B-pit / P2-1）。
 *
 * 设计边界：
 * - 全部导出均为纯前端只读/无副作用封装，默认 OFF 时零额外请求、零持久化、零开关读写。
 * - `source_snapshot_hash` 仅承接上游真实回显的选股快照原串；缺失严格 `null` + `context_status: 'unavailable'`，
 *   严禁以空串、前端重算、或 `bar_data_hash` / `snapshot_version` 冒充回填。
 * - rollup 端点 `source_snapshot_hash` 按 Item 181 实为 K 线柱内容哈希，一律显式映射为 `bar_data_hash`，
 *   并将 `source_snapshot_hash` 严格锁为 `null`。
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
export type KlineRollupPeriod = 'week' | 'month'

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
  readonly period_start: string | null
  readonly period_end: string | null
  readonly first_bar_time: string | null
  readonly last_bar_time: string | null
  readonly bar_count: number | null
  readonly expected_trading_days: number | null
  readonly is_closed: boolean
  readonly coverage: string | null
  readonly [key: string]: unknown
}

export interface KlineRollupResponse extends KlinePitContextResult {
  readonly symbol: string
  readonly period: KlineRollupPeriod
  readonly adjustment: KlinePitAdjustment | null
  readonly timezone: string | null
  readonly as_of: string | null
  readonly data_synced_as_of: string | null
  readonly has_provisional_bar: boolean
  readonly provisional_notice: string | null
  readonly exclude_provisional: boolean
  readonly excluded_provisional_bars: number | null
  readonly dropped_invalid_rows: number | null
  readonly bars: readonly KlineRollupBar[]
  readonly [key: string]: unknown
}

export interface FetchKlinePitOptions extends KlinePitRequestContext {
  readonly days?: number
  readonly dateRange?: { start: string; end: string }
  readonly extColumns?: string
  readonly signal?: AbortSignal
}

export interface FetchKlineRollupParams {
  readonly period: KlineRollupPeriod
  readonly adjustment: KlinePitAdjustment
  readonly as_of?: string | null
  readonly exclude_provisional?: boolean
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

function normalizePeriod(value: unknown): KlineRollupPeriod {
  if (value !== 'week' && value !== 'month') {
    throw new ApiError('period 仅支持 week 或 month', 422)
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

/** 只读周/月 rollup 独立 queryKey（严格按真实 period + exclude_provisional + 四维 PIT 尾构造）。 */
export function buildKlineRollupQueryKey(
  symbol: string,
  period: KlineRollupPeriod,
  params?: Partial<FetchKlineRollupParams> | null,
) {
  const p = normalizePeriod(period)
  return [
    'kline-rollup',
    symbol,
    p,
    params?.exclude_provisional === true,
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
 * 从响应中提取可验证上下文。请求中显式传入的 as_of / share_asof_mode / adjustment /
 * source_snapshot_hash 必须逐项精确回显一致；任一缺失或不一致一律
 * `context_status: 'unavailable'` + `source_snapshot_hash: null`。
 * `bar_data_hash` 单独保留，绝不冒充 `source_snapshot_hash`。
 */
function extractContextStatus(
  payload: Record<string, unknown>,
  expected: KlinePitRequestContext,
  options?: { readonly ignoreBarHashEcho?: boolean; readonly forceUnavailable?: boolean },
): KlinePitContextResult {
  const rawHash = payload.source_snapshot_hash
  const echoedHash = typeof rawHash === 'string' && rawHash.trim().length > 0 ? rawHash : null
  const echoedAdjustment = payload.adjustment
  const echoedShareMode = payload.share_asof_mode
  const echoedAsOf = payload.as_of
  const rawBarHash = payload.bar_data_hash

  // P2(a)：请求未显式指定 adjustment 时，仍要求后端确实回显合法 adjustment，
  // 杜绝「未回显却判 verified 且 adjustment: null」的自相矛盾。
  const checkAdjustment = expected.adjustment === undefined || expected.adjustment === null
    ? typeof echoedAdjustment === 'string' && VALID_ADJUSTMENTS.has(echoedAdjustment)
    : echoedAdjustment === expected.adjustment
  const checkShare = expected.share_asof_mode === undefined || expected.share_asof_mode === null
    ? true
    : echoedShareMode === expected.share_asof_mode
  const checkAsOf = expected.as_of === undefined || expected.as_of === null
    ? true
    : echoedAsOf === expected.as_of
  const checkHash = expected.source_snapshot_hash === undefined || expected.source_snapshot_hash === null
    ? true
    : !options?.ignoreBarHashEcho && echoedHash === expected.source_snapshot_hash

  const verified = checkAdjustment && checkShare && checkAsOf && checkHash && echoedHash !== null
    && !options?.forceUnavailable
  return Object.freeze({
    context_status: verified ? 'verified' : 'unavailable',
    source_snapshot_hash: verified ? echoedHash : null,
    adjustment: typeof echoedAdjustment === 'string' && VALID_ADJUSTMENTS.has(echoedAdjustment)
      ? echoedAdjustment as KlinePitAdjustment
      : null,
    share_asof_mode: typeof echoedShareMode === 'string' && VALID_SHARE_ASOF_MODES.has(echoedShareMode)
      ? echoedShareMode as KlinePitShareAsofMode
      : null,
    as_of: typeof echoedAsOf === 'string' && isStrictCalendarDate(echoedAsOf) ? echoedAsOf : null,
    bar_data_hash: typeof rawBarHash === 'string' && rawBarHash.trim().length > 0
      ? rawBarHash
      : options?.ignoreBarHashEcho && echoedHash !== null ? echoedHash : null,
  })
}

/**
 * 全上下文日 K 只读请求：422 原样抛出，不静默降级重发。
 * 仅在 options 显式提供上下文参数时追加查询参数，默认调用零额外 query 参数。
 *
 * P3-2 后端对接口径（main@148448ba 实测）：主仓 `GET /api/kline/daily` 当前仅接受
 * `symbol/days/start_date/end_date/ext_columns/adjustment`，不接受也不回显
 * `as_of` / `share_asof_mode` / `source_snapshot_hash`。在后端扩展回显之前，
 * 显式传入 PIT 上下文的请求 `context_status` 诚实保持 `unavailable`；
 * `verified` 仅在后端真实回显全部显式上下文时可达（不做任何前端伪造）。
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
    // P3-5：dateRange.start/end 必须为非空且严格合法公历 YYYY-MM-DD（空串/纯空白/2026-02-31 一律 422 且 0 发请求）
    for (const [name, value] of [['dateRange.start', options.dateRange.start], ['dateRange.end', options.dateRange.end]] as const) {
      if (typeof value !== 'string' || value.trim().length === 0 || !isStrictCalendarDate(value)) {
        throw new ApiError(`${name} 必须为非空且真实公历 YYYY-MM-DD`, 422)
      }
    }
    query.set('start_date', options.dateRange.start)
    query.set('end_date', options.dateRange.end)
  } else if (options.days !== undefined) {
    // P3-5：days 必须为正安全整数
    if (!Number.isSafeInteger(options.days) || options.days < 1) {
      throw new ApiError('days 必须为正安全整数', 422)
    }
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
 * 只读周/月 rollup 请求，严格对接真实 `GET /api/kline/{symbol}/rollup`：
 * 查询参数为 `period`('week'|'month') / `adjustment`('none'|'forward') / `as_of?` / `exclude_provisional?`。
 * 真实响应的 `source_snapshot_hash` 实为 K 线柱内容 sha256，按 Item 181 一律显式映射到
 * `bar_data_hash`，并将 `source_snapshot_hash` 严格保持 `null`（绝不混充选股快照哈希）。
 */
export async function fetchKlineRollup(
  symbol: string,
  params: FetchKlineRollupParams,
  signal?: AbortSignal,
): Promise<KlineRollupResponse> {
  const period = normalizePeriod(params.period)
  assertKlinePitAdjustment(params.adjustment)
  const asOf = normalizeOptionalDate(params.as_of, 'as_of')
  const query = new URLSearchParams({ period, adjustment: params.adjustment })
  if (asOf !== null) query.set('as_of', asOf)
  if (params.exclude_provisional === true) query.set('exclude_provisional', 'true')

  const payload = await request<Record<string, unknown>>(
    `/api/kline/${encodeURIComponent(symbol)}/rollup?${query}`,
    { ...(signal ? { signal } : {}), quiet: true },
  )
  const rawBars = Array.isArray(payload.bars) ? payload.bars : []
  const bars = rawBars.map((bar) => {
    const b = (bar && typeof bar === 'object' ? bar : {}) as Record<string, unknown>
    return Object.freeze({
      ...b,
      period_start: typeof b.period_start === 'string' ? b.period_start : null,
      period_end: typeof b.period_end === 'string' ? b.period_end : null,
      first_bar_time: typeof b.first_bar_time === 'string' ? b.first_bar_time : null,
      last_bar_time: typeof b.last_bar_time === 'string' ? b.last_bar_time : null,
      // P3-3：计数字段缺失/非法一律严格 null（零伪造 0）
      bar_count: typeof b.bar_count === 'number' && Number.isFinite(b.bar_count) ? b.bar_count : null,
      expected_trading_days: typeof b.expected_trading_days === 'number' && Number.isFinite(b.expected_trading_days)
        ? b.expected_trading_days
        : null,
      is_closed: b.is_closed === true,
      coverage: typeof b.coverage === 'string' ? b.coverage : null,
    }) as KlineRollupBar
  })
  const context = extractContextStatus(payload, {
    adjustment: params.adjustment,
    as_of: asOf,
  }, { ignoreBarHashEcho: true, forceUnavailable: true })
  return Object.freeze({
    ...payload,
    ...context,
    symbol: String(payload.symbol ?? symbol),
    period,
    timezone: typeof payload.timezone === 'string' ? payload.timezone : null,
    data_synced_as_of: typeof payload.data_synced_as_of === 'string' ? payload.data_synced_as_of : null,
    has_provisional_bar: payload.has_provisional_bar === true,
    provisional_notice: typeof payload.provisional_notice === 'string' ? payload.provisional_notice : null,
    // P2(b)：exclude_provisional 优先读后端真实回显，缺省时回退请求参数
    exclude_provisional: typeof payload.exclude_provisional === 'boolean'
      ? payload.exclude_provisional
      : params.exclude_provisional === true,
    // P3-3：计数字段缺失/非法一律严格 null（零伪造 0）
    excluded_provisional_bars: typeof payload.excluded_provisional_bars === 'number' && Number.isFinite(payload.excluded_provisional_bars)
      ? payload.excluded_provisional_bars
      : null,
    dropped_invalid_rows: typeof payload.dropped_invalid_rows === 'number' && Number.isFinite(payload.dropped_invalid_rows)
      ? payload.dropped_invalid_rows
      : null,
    bars: Object.freeze(bars),
    source_snapshot_hash: null,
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

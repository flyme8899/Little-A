export const MARKET_STATE_ENVELOPE_CONTRACT_VERSION = 'market_state_envelope_v1' as const

export type FreshnessStatus = 'fresh' | 'stale' | 'reconnecting' | 'unavailable' | 'backfill'

export interface MarketStateEnvelope {
  readonly contract_version: 'market_state_envelope_v1'
  readonly symbol: string | null
  readonly interval: 'day' | 'week' | 'month' | '1m' | '5m' | '15m' | '60m' | null
  readonly as_of: string | null
  readonly decision_cutoff: string | null
  readonly adjustment: 'none' | 'forward'
  readonly share_asof_mode: 'display_compat' | 'strict_pit'
  readonly source_snapshot_hash: string | null
  readonly input_snapshot_hash: string | null
  readonly rule_version: string | null
  readonly stale: boolean
  readonly freshness_status: FreshnessStatus
  readonly event_anchors_sha256: string | null
  readonly created_at: string
  readonly stale_after: string | null
}

export const MARKET_STATE_ENVELOPE_FIELDS: readonly (keyof MarketStateEnvelope)[] = [
  'contract_version',
  'symbol',
  'interval',
  'as_of',
  'decision_cutoff',
  'adjustment',
  'share_asof_mode',
  'source_snapshot_hash',
  'input_snapshot_hash',
  'rule_version',
  'stale',
  'freshness_status',
  'event_anchors_sha256',
  'created_at',
  'stale_after',
] as const

export const VALID_INTERVALS: readonly NonNullable<MarketStateEnvelope['interval']>[] = [
  'day', 'week', 'month', '1m', '5m', '15m', '60m',
] as const

export const VALID_ADJUSTMENTS: readonly MarketStateEnvelope['adjustment'][] = ['none', 'forward'] as const
export const VALID_SHARE_ASOF_MODES: readonly MarketStateEnvelope['share_asof_mode'][] = ['display_compat', 'strict_pit'] as const
export const VALID_FRESHNESS_STATUSES: readonly FreshnessStatus[] = [
  'fresh', 'stale', 'reconnecting', 'unavailable', 'backfill',
] as const

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value
}

function isIso8601(value: unknown): value is string {
  return typeof value === 'string'
    && ISO8601_RE.test(value)
    && !Number.isNaN(Date.parse(value))
    && isIsoDate(value.slice(0, 10))
}

function isFreshnessStatus(value: unknown): value is FreshnessStatus {
  return typeof value === 'string' && (VALID_FRESHNESS_STATUSES as readonly string[]).includes(value)
}

export interface EnvelopeValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

/**
 * 校验并递归冻结不可变 MarketStateEnvelope。
 *
 * 硬不变量：
 * - `source_snapshot_hash` / `input_snapshot_hash` 缺省严格 null，绝不伪造、
 *   重算、占位或用 `snapshot_version` / `bar_data_version` 冒充；
 * - `adjustment` 仅允许 'none' | 'forward'，拒 'raw' / 'qfq' / 'hfq'；
 * - `share_asof_mode` 仅允许 'display_compat' | 'strict_pit'；
 * - 全字段递归 Object.freeze。
 */
export function createMarketStateEnvelope(
  input: Omit<MarketStateEnvelope, 'contract_version'> & { contract_version?: 'market_state_envelope_v1' },
): MarketStateEnvelope {
  if (input.contract_version !== undefined && input.contract_version !== MARKET_STATE_ENVELOPE_CONTRACT_VERSION) {
    throw new Error('contract_version 必须为 market_state_envelope_v1')
  }
  const errors = validateMarketStateEnvelopeInput({
    ...input,
    contract_version: MARKET_STATE_ENVELOPE_CONTRACT_VERSION,
  }).errors
  if (errors.length > 0) throw new Error(`MarketStateEnvelope 校验失败: ${errors.join('; ')}`)
  const envelope: MarketStateEnvelope = {
    contract_version: MARKET_STATE_ENVELOPE_CONTRACT_VERSION,
    symbol: input.symbol,
    interval: input.interval,
    as_of: input.as_of,
    decision_cutoff: input.decision_cutoff,
    adjustment: input.adjustment,
    share_asof_mode: input.share_asof_mode,
    source_snapshot_hash: input.source_snapshot_hash,
    input_snapshot_hash: input.input_snapshot_hash,
    rule_version: input.rule_version,
    stale: input.stale,
    freshness_status: input.freshness_status,
    event_anchors_sha256: input.event_anchors_sha256,
    created_at: input.created_at,
    stale_after: input.stale_after,
  }
  return deepFreeze(envelope)
}

export function validateMarketStateEnvelopeInput(input: unknown): EnvelopeValidationResult {
  const errors: string[] = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['envelope 必须是对象'] }
  }
  const obj = input as Record<string, unknown>
  for (const field of MARKET_STATE_ENVELOPE_FIELDS) {
    if (!(field in obj)) errors.push(`缺失字段 ${field}`)
  }
  if (obj.contract_version !== undefined && obj.contract_version !== MARKET_STATE_ENVELOPE_CONTRACT_VERSION) {
    errors.push('contract_version 必须为 market_state_envelope_v1')
  }
  if (obj.symbol !== null && !isNonEmptyString(obj.symbol)) errors.push('symbol 必须为非空字符串或 null')
  if (obj.interval !== null && !(VALID_INTERVALS as readonly string[]).includes(String(obj.interval))) {
    errors.push('interval 非法')
  }
  if (obj.as_of !== null && !isIsoDate(obj.as_of)) errors.push('as_of 必须为 YYYY-MM-DD 或 null')
  if (obj.decision_cutoff !== null && !isIso8601(obj.decision_cutoff)) errors.push('decision_cutoff 必须为 ISO8601 或 null')
  if (!(VALID_ADJUSTMENTS as readonly string[]).includes(String(obj.adjustment))) {
    errors.push('adjustment 仅允许 none | forward')
  }
  if (!(VALID_SHARE_ASOF_MODES as readonly string[]).includes(String(obj.share_asof_mode))) {
    errors.push('share_asof_mode 仅允许 display_compat | strict_pit')
  }
  if (obj.source_snapshot_hash !== null && !isNonEmptyString(obj.source_snapshot_hash)) {
    errors.push('source_snapshot_hash 缺失时必须为 null，禁止伪造或占位')
  }
  if (obj.input_snapshot_hash !== null && !isNonEmptyString(obj.input_snapshot_hash)) {
    errors.push('input_snapshot_hash 缺失时必须为 null，禁止伪造或占位')
  }
  if (obj.rule_version !== null && !isNonEmptyString(obj.rule_version)) errors.push('rule_version 非法')
  if (typeof obj.stale !== 'boolean') errors.push('stale 必须为布尔值')
  if (!isFreshnessStatus(obj.freshness_status)) errors.push('freshness_status 非法')
  if (
    obj.freshness_status === 'fresh'
    && (obj.stale === true || obj.as_of === null || obj.source_snapshot_hash === null)
  ) {
    errors.push('freshness_status=fresh 与 stale=true / as_of=null / source_snapshot_hash=null 自相矛盾')
  }
  if (obj.event_anchors_sha256 !== null && !isNonEmptyString(obj.event_anchors_sha256)) {
    errors.push('event_anchors_sha256 非法')
  }
  if (!isIso8601(obj.created_at)) errors.push('created_at 必须为 ISO8601')
  if (obj.stale_after !== null && !isIso8601(obj.stale_after)) errors.push('stale_after 必须为 ISO8601 或 null')
  return { ok: errors.length === 0, errors }
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

export interface DeriveFreshnessInput {
  readonly as_of: string | null
  readonly hasValidData: boolean
  readonly reconnecting: boolean
  readonly backfilling: boolean
  readonly stale: boolean
  readonly stale_after: string | null
  readonly now?: string
  /** 仅在后端明确回显可验证的 source_snapshot_hash 时才传入；缺省严格 null。 */
  readonly source_snapshot_hash?: string | null
}

/**
 * 严格五态新鲜度推导，严禁乐观返回 'fresh'。
 * 任何缺数据、缺时间戳、重连中、补拉中、过期或未知状态均降级。
 */
export function deriveFreshnessStatus(input: DeriveFreshnessInput): FreshnessStatus {
  if (input.reconnecting) return 'reconnecting'
  if (input.backfilling) return 'backfill'
  if (input.stale) return 'stale'
  if (!input.hasValidData || !isIsoDate(input.as_of)) return 'unavailable'
  if (input.stale_after !== null) {
    if (!isIso8601(input.stale_after)) return 'unavailable'
    const nowMs = input.now !== undefined ? Date.parse(input.now) : Date.now()
    if (!Number.isFinite(nowMs) || Date.parse(input.stale_after) <= nowMs) return 'stale'
  }
  // 无 source_snapshot_hash 时绝不乐观宣称 fresh，保守降级为 stale（历史快照可核但不可证新鲜）
  if (input.source_snapshot_hash === null || input.source_snapshot_hash === undefined) return 'stale'
  return 'fresh'
}

import type { ReactNode } from 'react'
import {
  createMarketStateEnvelope,
  mapNewsHubFreshnessStatus,
  type MarketStateEnvelope,
  type NewsHubFreshnessMapped,
} from '@/lib/marketStateEnvelope'

export const DECISION_CUTOFF_EMPTY_TEXT = '截止时点：暂无（未接事件副基座）'

export type RedlistStatus = 'on_redlist' | 'not_on_redlist' | 'redlist_unavailable'

export interface RedlistState {
  readonly redlist_status: RedlistStatus
  readonly redlist_version: string | null
  readonly redlist_stale: boolean
  readonly redlist_stale_reason: string | null
  readonly query_snapshot_id: string | null
  readonly checked_at: string | null
  readonly symbol?: string | null
  readonly as_of?: string | null
  readonly source_snapshot_hash?: string | null
  readonly bar_data_hash?: string | null
  /** 原始 redlist_stale 缺失或非布尔时置 true 供诊断原因输出（已 fail-closed 降级不可用）。 */
  readonly redlist_stale_invalid?: boolean
}

export const REDLIST_STATUS_LABELS: Readonly<Record<RedlistStatus, string>> = {
  on_redlist: '在红榜内',
  not_on_redlist: '不在红榜',
  redlist_unavailable: '红榜不可用',
}

function nonEmptyOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

const CHECKED_AT_RE = /^(\d{4}-\d{2}-\d{2})(?:T|\s)(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/

/** 核对时间严格校验：ISO8601 带时区或 YYYY-MM-DD HH:MM(:SS)?，日期须通过真实日历回环且时分秒不越界。 */
export function isValidCheckedAt(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const m = CHECKED_AT_RE.exec(value.trim())
  if (!m) return false
  const day = m[1]
  const hh = Number(m[2])
  const mm = Number(m[3])
  const ss = m[4] === undefined ? 0 : Number(m[4])
  const tz = m[5]
  const d = new Date(`${day}T00:00:00Z`)
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== day) return false
  if (hh > 23 || mm > 59 || ss > 59) return false
  if (tz !== undefined && Number.isNaN(Date.parse(value))) return false
  return true
}

/** 未注入任何真实红榜源时的唯一默认态：严格 unavailable + version=null + stale=false（0 补零、0 猜测）。 */
export const DEFAULT_UNAVAILABLE_REDLIST: RedlistState = Object.freeze({
  redlist_status: 'redlist_unavailable',
  redlist_version: null,
  redlist_stale: false,
  redlist_stale_reason: null,
  query_snapshot_id: null,
  checked_at: null,
})

/**
 * 红榜「状态 / 过期」分离契约归一：
 * - redlist_unavailable：redlist_version 固定 null；
 * - not_on_redlist：redlist_version 固定 null，且必须携带有效 query_snapshot_id + checked_at，否则自动降级 redlist_unavailable；
 * - 非法枚举 / 空值输入一律降级 redlist_unavailable，绝不混淆为 not_on_redlist。
 */
export function normalizeRedlistState(input: unknown): RedlistState {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return DEFAULT_UNAVAILABLE_REDLIST
  const raw = input as Record<string, unknown>
  const status = raw.redlist_status
  if (status !== 'on_redlist' && status !== 'not_on_redlist' && status !== 'redlist_unavailable') {
    return DEFAULT_UNAVAILABLE_REDLIST
  }
  const staleValid = hasOwn(raw, 'redlist_stale') && typeof raw.redlist_stale === 'boolean'
  const stale = raw.redlist_stale === true
  const staleReason = nonEmptyOrNull(raw.redlist_stale_reason)
  const querySnapshotId = nonEmptyOrNull(raw.query_snapshot_id)
  const checkedAtValid = isValidCheckedAt(raw.checked_at)
  const checkedAt = checkedAtValid ? (raw.checked_at as string) : null
  const common = {
    redlist_stale_invalid: status !== 'redlist_unavailable' && !staleValid,
    redlist_stale: stale,
    redlist_stale_reason: staleReason,
    query_snapshot_id: querySnapshotId,
    checked_at: checkedAt,
    symbol: nonEmptyOrNull(raw.symbol),
    as_of: nonEmptyOrNull(raw.as_of),
    source_snapshot_hash: nonEmptyOrNull(raw.source_snapshot_hash),
    bar_data_hash: nonEmptyOrNull(raw.bar_data_hash),
  }
  if (status === 'redlist_unavailable') {
    return Object.freeze({ ...common, redlist_status: 'redlist_unavailable', redlist_version: null })
  }
  if (!staleValid) {
    // fail-closed：非 unavailable 状态必须显式携带布尔 redlist_stale，缺失或 'true'/1 绝不当作未过期放行。
    return Object.freeze({ ...common, redlist_status: 'redlist_unavailable', redlist_version: null })
  }
  if (status === 'not_on_redlist') {
    if (querySnapshotId === null || !checkedAtValid) {
      return Object.freeze({ ...common, redlist_status: 'redlist_unavailable', redlist_version: null })
    }
    return Object.freeze({ ...common, redlist_status: 'not_on_redlist', redlist_version: null })
  }
  const onListVersion = nonEmptyOrNull(raw.redlist_version)
  if (onListVersion === null) {
    // on_redlist 缺可追溯版本号无法核验来源，固定降级为不可用。
    return Object.freeze({ ...common, redlist_status: 'redlist_unavailable', redlist_version: null })
  }
  return Object.freeze({ ...common, redlist_status: 'on_redlist', redlist_version: onListVersion })
}

export interface RedlistCheckContext {
  readonly symbol: string
  readonly as_of: string | null
  readonly source_snapshot_hash: string | null
  readonly bar_data_hash: string | null
}

export interface RedlistGateResult {
  readonly executable: boolean
  readonly reasons: readonly string[]
  readonly state: RedlistState
}

/** 步骤 3 统一阻断门：stale=true 或 unavailable（或 not_on_redlist 缺有效快照）或 4 项核对不一致时一律不可执行。 */
export function evaluateRedlistGate(raw: unknown, ctx?: RedlistCheckContext): RedlistGateResult {
  const state = normalizeRedlistState(raw)
  const reasons: string[] = []
  if (state.redlist_stale === true) {
    reasons.push(`红榜已过期（redlist_stale=true），过期原因：${state.redlist_stale_reason ?? '未提供过期原因'}`)
  }
  if (state.redlist_status === 'redlist_unavailable') {
    reasons.push('红榜数据不可用（redlist_unavailable），无有效红榜源或有效查询快照，步骤 3 模拟盘核对不可执行')
  }
  if (state.redlist_stale_invalid === true) {
    reasons.push('redlist_stale 字段缺失或非布尔值，已按 fail-closed 阻断步骤 3')
  }
  if (state.redlist_status === 'not_on_redlist' && (state.query_snapshot_id === null || state.checked_at === null)) {
    reasons.push('不在红榜缺少有效查询快照或核对时间，已降级为不可用')
  }
  // 4 项严格核对：仅当非 unavailable 且传入 ctx 时逐项严格相等，字段缺失或为 null 不等时一律阻断。
  if (ctx && state.redlist_status !== 'redlist_unavailable' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rawObj = raw as Record<string, unknown>
    for (const key of ['symbol', 'as_of', 'source_snapshot_hash', 'bar_data_hash'] as const) {
      if (!hasOwn(rawObj, key)) reasons.push(`红榜原始记录缺少核对字段 ${key}，已阻断步骤 3`)
    }
    // 哈希原始值严格只能是 null 或非空非纯空白字符串：空串 "" 绝不悄悄归一成 null 去匹配 ctx 的 null。
    for (const hk of ['source_snapshot_hash', 'bar_data_hash'] as const) {
      if (hasOwn(rawObj, hk)) {
        const hv = rawObj[hk]
        if (hv !== null && !(typeof hv === 'string' && hv.trim().length > 0)) {
          reasons.push(`红榜原始 ${hk} 值非法（仅允许 null 或非空字符串，严禁空串）`)
        }
      }
    }
  }
  if (ctx && state.redlist_status !== 'redlist_unavailable') {
    if (state.symbol !== ctx.symbol) {
      reasons.push('核对不一致或缺失：红榜标的 symbol 与当前标的不符或未提供')
    }
    if (state.as_of !== ctx.as_of) {
      reasons.push('核对不一致或缺失：红榜数据日期 as_of 与当前 as_of 不符或未提供')
    }
    if (state.source_snapshot_hash !== ctx.source_snapshot_hash) {
      reasons.push('核对不一致或缺失：source_snapshot_hash 不符或未提供')
    }
    if (state.bar_data_hash !== ctx.bar_data_hash) {
      reasons.push('核对不一致或缺失：bar_data_hash 不符或未提供')
    }
  }
  return Object.freeze({ executable: reasons.length === 0, reasons: Object.freeze(reasons), state })
}

/** 预警内存草稿的七维上下文标识（plan_id 与 plan_version 分列，共 7 维）。 */
export interface DraftSevenDims {
  readonly symbol: string | null
  readonly as_of: string | null
  readonly decision_cutoff: string | null
  readonly source_snapshot_hash: string | null
  readonly bar_data_hash: string | null
  readonly plan_id: string | null
  readonly plan_version: number | null
}

export function computeDraftSevenDimsKey(dims: DraftSevenDims): string {
  return JSON.stringify([
    dims.symbol,
    dims.as_of,
    dims.decision_cutoff,
    dims.source_snapshot_hash,
    dims.bar_data_hash,
    dims.plan_id,
    dims.plan_version,
  ])
}

export function todayCstDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const pick = (t: string) => parts.find(p => p.type === t)?.value ?? '00'
  return `${pick('year')}-${pick('month')}-${pick('day')}`
}

export interface DecisionDrawerOpenInput {
  readonly symbol: string
  readonly name?: string | null
  readonly asOf: string | null
  readonly decisionCutoff?: string | null
  readonly sourceSnapshotHash?: string | null
  readonly barDataHash?: string | null
  readonly adjustment?: 'none' | 'forward'
  readonly shareAsofMode?: 'display_compat' | 'strict_pit'
  readonly interval?: MarketStateEnvelope['interval']
  readonly evidenceRefs?: readonly unknown[]
  readonly freshnessRaw?: unknown
  readonly sourceLabel?: string
  readonly isHistoricalView?: boolean
  /** 入口快照已失效（如选股条件变更触发 stale）时为 true：强制只读降级并显示中文原因。 */
  readonly snapshotStale?: boolean
  readonly chartNavigationSlot?: ReactNode
}

export interface BuiltDrawerEnvelope {
  readonly envelope: MarketStateEnvelope
  readonly mappedFreshness: NewsHubFreshnessMapped | null
}

/**
 * 从入口真实快照构造抽屉 MarketStateEnvelope：
 * - decision_cutoff 严格 null（本波入口均未跨墙接 event-attribution）；
 * - source_snapshot_hash / bar_data_hash 原样独立传入，绝不互填、空串由 createMarketStateEnvelope 拒绝；
 * - 缺哈希时新鲜度绝不乐观 fresh；显式 news freshness 映射原样保留 freshness_status_raw / stale_reason。
 */
export function buildDrawerEnvelope(input: DecisionDrawerOpenInput): BuiltDrawerEnvelope {
  const sourceSnapshotHash = input.sourceSnapshotHash === undefined ? null : input.sourceSnapshotHash
  const barDataHash = input.barDataHash === undefined ? null : input.barDataHash
  const asOf = input.asOf
  const mapped = input.freshnessRaw !== undefined ? mapNewsHubFreshnessStatus(input.freshnessRaw) : null
  let freshnessStatus: MarketStateEnvelope['freshness_status'] = asOf !== null ? 'stale' : 'unavailable'
  if (mapped) {
    if (mapped.freshness_status === 'fresh') {
      freshnessStatus = sourceSnapshotHash !== null ? 'fresh' : 'stale'
    } else {
      freshnessStatus = mapped.freshness_status
    }
  }
  const createdAt = new Date().toISOString()
  const envelope = createMarketStateEnvelope({
    symbol: input.symbol,
    interval: input.interval ?? 'day',
    as_of: asOf,
    decision_cutoff: null,
    adjustment: input.adjustment ?? 'none',
    share_asof_mode: input.shareAsofMode ?? 'display_compat',
    source_snapshot_hash: sourceSnapshotHash,
    bar_data_hash: barDataHash,
    input_snapshot_hash: null,
    rule_version: null,
    stale: freshnessStatus !== 'fresh',
    freshness_status: freshnessStatus,
    event_anchors_sha256: null,
    created_at: createdAt,
    stale_after: null,
  })
  return { envelope, mappedFreshness: mapped }
}

/** 历史日期（非当日 as_of，含 as_of 缺失不可证当日）或 strict_pit 或历史视图 → 三步强制纯只读。 */
export function isReadOnlyDrawerMode(
  envelope: MarketStateEnvelope,
  isHistoricalView?: boolean,
  now: Date = new Date(),
  snapshotStale?: boolean,
): boolean {
  if (isHistoricalView === true || snapshotStale === true) return true
  if (envelope.share_asof_mode === 'strict_pit') return true
  return envelope.as_of === null || envelope.as_of !== todayCstDate(now)
}

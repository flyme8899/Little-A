import { request } from './core'

/**
 * V9 I-1 观察计划与事件证据引用只读/受控客户端（/api/v9-flow/*）。
 * - 后端默认 OFF；开关开启时请求全部 quiet:true（不弹全局错误 toast），由面板内联展示。
 * - 严格白名单构造请求体：绝不发送 frozen_summary / auto_triggered_verified / 仓位交易字段。
 * - 所有请求均支持调用方传入 AbortSignal 取消。
 */

export type V9ShareAsofMode = 'display_compat' | 'strict_pit' | null
export type V9ResolutionStatus =
  | 'RESOLVED'
  | 'EXPIRED_PRUNED'
  | 'RULE_VERSION_MISMATCH'
  | 'NOT_FOUND_UNKNOWN'
  | 'STORAGE_READ_ERROR'
  | 'UNAVAILABLE'
export type V9LinkStatus = 'VERIFIED_LINK' | 'UNVERIFIED_LINK'

export interface V9DisabledResponse {
  enabled: false
  status: 'disabled'
  message?: string
  reason?: string
}

export interface WatchPlanSymbol {
  symbol: string
  read_only_note?: string | null
  frozen_context?: Record<string, unknown>
}

export interface WatchPlan {
  schema_version?: string
  plan_id: string
  plan_version: number
  status: 'draft' | 'confirmed' | 'superseded' | 'archived' | string
  effective_trade_date: string
  source_as_of: string | null
  source_page?: string | null
  source_strategy: string | null
  source_snapshot_hash: string | null
  share_asof_mode: 'display_compat' | 'strict_pit' | null
  symbols: WatchPlanSymbol[]
  frozen_context?: Record<string, unknown>
  carried_from_plan_id?: string | null
  carried_from_version?: number | null
  confirmed_at_ms?: number | null
  confirmed_at_cst?: string | null
  superseded_at_ms?: number | null
  superseded_at_cst?: string | null
}

export interface CandidatePlan {
  plan_id: string
  plan_version: number
  status: string
  effective_trade_date: string
  source_as_of: string | null
  source_snapshot_hash: string | null
}

export interface ClientEvidenceRef {
  schema_version: string
  uid: string | null
  event_time: number
  rule_version: string
  rule_id: string | null
  symbol: string | null
  plan_id: string | null
  plan_version: number | null
  link_origin: 'manual_reference'
}

export interface EvidenceResolution {
  schema_version?: string
  resolution_status: V9ResolutionStatus
  reason: string
  link_status: V9LinkStatus
  link_reason: string
  link_origin?: string
  candidate_plans: CandidatePlan[]
  evidence_card: Record<string, unknown> | null
  frozen_summary: Record<string, unknown>
  frozen_resolution_status?: V9ResolutionStatus | null
  event_record_found?: boolean
  current_rule_version?: string
  error_code: string | null
  missing_fields: string[]
}

export interface ReviewEvidenceRef extends ClientEvidenceRef {
  plan_effective_trade_date?: string | null
  source_as_of?: string | null
  source_snapshot_hash?: string | null
  review_report_id?: string
  review_report_date?: string
  saved_at_cst?: string
  was_ever_verified?: boolean
  link_status?: V9LinkStatus
  link_reason?: string
  frozen_resolution_status?: V9ResolutionStatus | null
  frozen_summary: Record<string, unknown> & {
    plan_effective_trade_date?: string
    source_as_of?: string | null
    source_snapshot_hash?: string | null
    review_report_date?: string
    validation_status?: string
    saved_at_cst?: string
    frozen_resolution_status?: string
  }
  resolution_status?: V9ResolutionStatus
  resolution_reason?: string
  candidate_plans?: CandidatePlan[]
  evidence_card?: Record<string, unknown> | null
  error_code?: string | null
  missing_fields?: string[]
  current_rule_version?: string
}

export interface V9Review {
  review_report_id: string
  review_report_date: string
  report_as_of?: string | null
  review_report_date_matches_report?: boolean | null
  saved_at_cst?: string
  evidence_refs: ReviewEvidenceRef[]
  resolved_refs?: ReviewEvidenceRef[]
  manual_references: ReviewEvidenceRef[]
  auto_triggered_verified: ReviewEvidenceRef[]
  resolution_counts: Record<string, number>
}

export type CreatePlanInput = {
  plan_id: string
  effective_trade_date: string
  source_as_of?: string | null
  source_strategy?: string | null
  source_snapshot_hash?: string | null
  share_asof_mode?: V9ShareAsofMode
  symbols: string[]
}

const BASE = '/api/v9-flow'
const jsonPost = (method: 'POST', body: unknown, signal?: AbortSignal) => ({
  method,
  body: JSON.stringify(body),
  signal,
  quiet: true as const,
})

/** 仅保留后端 validate_client_evidence_ref 白名单字段；强制 link_origin=manual_reference。 */
export function toClientEvidenceRef(raw: {
  uid?: string | null
  event_time: number
  rule_version?: string | null
  rule_id?: string | null
  symbol?: string | null
  plan_id?: string | null
  plan_version?: number | null
}): ClientEvidenceRef {
  return {
    schema_version: 'evidence_ref_v1',
    uid: typeof raw.uid === 'string' && raw.uid.trim() ? raw.uid.trim() : null,
    event_time: Math.trunc(raw.event_time),
    rule_version: typeof raw.rule_version === 'string' && raw.rule_version.trim() ? raw.rule_version.trim() : 'unknown',
    rule_id: typeof raw.rule_id === 'string' && raw.rule_id.trim() ? raw.rule_id.trim() : null,
    symbol: typeof raw.symbol === 'string' && raw.symbol.trim() ? raw.symbol.trim() : null,
    plan_id: typeof raw.plan_id === 'string' && raw.plan_id.trim() ? raw.plan_id.trim() : null,
    plan_version: typeof raw.plan_version === 'number' && Number.isInteger(raw.plan_version) && raw.plan_version >= 1
      ? raw.plan_version
      : null,
    link_origin: 'manual_reference',
  }
}

export function isV9FlowDisabled(value: unknown): value is V9DisabledResponse {
  if (!value || typeof value !== 'object') return false
  const v = value as { enabled?: unknown; status?: unknown }
  return v.enabled === false && v.status === 'disabled'
}

export const v9FlowApi = {
  health: (signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; alert_retention?: { days?: number; max_records?: number } }>(
      `${BASE}/health`, { signal, quiet: true },
    ),

  createPlan: (input: CreatePlanInput, signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; plan: WatchPlan }>(
      `${BASE}/plans`,
      jsonPost('POST', {
        plan_id: input.plan_id.trim(),
        effective_trade_date: input.effective_trade_date.trim(),
        source_page: 'stock-picker',
        source_as_of: input.source_as_of ?? null,
        source_strategy: input.source_strategy ?? null,
        source_snapshot_hash: input.source_snapshot_hash ?? null,
        share_asof_mode: input.share_asof_mode === 'display_compat' || input.share_asof_mode === 'strict_pit'
          ? input.share_asof_mode
          : null,
        symbols: input.symbols.map(symbol => ({ symbol, read_only_note: null, frozen_context: {} })),
        frozen_context: {},
      }, signal),
    ),

  listPlans: (params?: { plan_id?: string; trade_date?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams()
    if (params?.plan_id) qs.set('plan_id', params.plan_id)
    if (params?.trade_date) qs.set('trade_date', params.trade_date)
    const s = qs.toString()
    return request<V9DisabledResponse | { enabled: true; status: string; plans: WatchPlan[] }>(
      `${BASE}/plans${s ? `?${s}` : ''}`, { signal, quiet: true },
    )
  },

  getPlan: (planId: string, signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; plan_id: string; versions: WatchPlan[] }>(
      `${BASE}/plans/${encodeURIComponent(planId)}`, { signal, quiet: true },
    ),

  confirmPlan: (planId: string, planVersion: number, signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; plan: WatchPlan }>(
      `${BASE}/plans/${encodeURIComponent(planId)}/versions/${planVersion}/confirm`,
      { method: 'POST', signal, quiet: true },
    ),

  active: (tradeDate: string, signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; trade_date: string; active_plans: WatchPlan[] }>(
      `${BASE}/active?trade_date=${encodeURIComponent(tradeDate)}`, { signal, quiet: true },
    ),

  carryOver: (
    input: {
      source_plan_id: string
      source_plan_version: number
      base_trade_date?: string
      target_trade_date?: string
      idempotency_key?: string
    },
    signal?: AbortSignal,
  ) =>
    request<V9DisabledResponse | { enabled: true; status: string; plan: WatchPlan; idempotent: boolean }>(
      `${BASE}/carry-over`,
      jsonPost('POST', {
        source_plan_id: input.source_plan_id,
        source_plan_version: input.source_plan_version,
        ...(input.base_trade_date ? { base_trade_date: input.base_trade_date } : {}),
        ...(input.target_trade_date ? { target_trade_date: input.target_trade_date } : {}),
        ...(input.idempotency_key ? { idempotency_key: input.idempotency_key } : {}),
      }, signal),
    ),

  resolveEvidence: (ref: Parameters<typeof toClientEvidenceRef>[0], signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; resolution: EvidenceResolution }>(
      `${BASE}/evidence/resolve`,
      jsonPost('POST', toClientEvidenceRef(ref), signal),
    ),

  saveReview: (
    input: { review_report_id: string; review_report_date: string; evidence_refs: Parameters<typeof toClientEvidenceRef>[0][] },
    signal?: AbortSignal,
  ) =>
    request<V9DisabledResponse | { enabled: true; status: string; review: V9Review; idempotent: boolean }>(
      `${BASE}/reviews`,
      jsonPost('POST', {
        review_report_id: input.review_report_id,
        review_report_date: input.review_report_date,
        evidence_refs: input.evidence_refs.map(toClientEvidenceRef),
      }, signal),
    ),

  listReviews: (reviewDate?: string, signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; reviews: V9Review[] }>(
      `${BASE}/reviews${reviewDate ? `?review_date=${encodeURIComponent(reviewDate)}` : ''}`,
      { signal, quiet: true },
    ),

  getReview: (reviewReportId: string, signal?: AbortSignal) =>
    request<V9DisabledResponse | { enabled: true; status: string; review: V9Review }>(
      `${BASE}/reviews/${encodeURIComponent(reviewReportId)}`, { signal, quiet: true },
    ),
}

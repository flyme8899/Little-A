// @vitest-environment jsdom
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AlertEvent } from '@/lib/api'
import { Monitor } from '@/pages/Monitor'
import { Review } from '@/pages/Review'
import { StockPicker } from '@/pages/StockPicker'
import { StockPickerV9FlowPanel } from './StockPickerV9FlowPanel'
import { MonitorV9FlowPanel } from './MonitorV9FlowPanel'
import { ReviewV9FlowPanel } from './ReviewV9FlowPanel'
import { V9_FLOW_REFS_DRAFT_SESSION_KEY } from './v9FlowShared'
import { RESOLUTION_STATUSES } from './v9FlowShared'

const toastMock = vi.hoisted(() => vi.fn())

vi.mock('@/components/Toast', () => ({ toast: (...a: unknown[]) => toastMock(...a), ToastContainer: () => null }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))
vi.mock('@/components/monitor/RuleEditor', () => ({ RuleEditor: () => null }))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      pickerSources: async () => ({ groups: [{ id: 'technical', items: [{ id: 'ma_golden_cross', name: '均线金叉' }] }], industries: [] }),
      pickerRun: async () => ({
        rows: [{ symbol: '000001.SZ', strategies: [] }],
        summary: { total: 1, combine: 'or', combine_label: '并集', as_of: '2026-09-10', previous_as_of: null, added: 1, removed: 0, first_snapshot: true, profit_yoy_label: '扣非增速', hot_updated_at: null, warnings: [] },
      }),
      watchlistBatchAdd: async () => ({ added: 0 }),
      preferences: async () => ({}),
      dragonTiger: async () => ({}),
      overviewMarket: async () => ({ as_of: '2026-09-14', emotion: { label: '亢奋' } }),
      reviewReportsList: async () => ({ reports: [] }),
      alertsList: async () => ({ alerts: [], total: 0 }),
      quoteStatus: async () => ({ mode: 'websocket' }),
      monitorRulesList: async () => ({ rules: [] }),
      customSignalsList: async () => ({ signals: [] }),
      buySellHits: async () => ({ items: [], count: 0 }),
    },
  }
})

// ================================================================
// 单一连贯合成数据集（全部时间戳为 UTC 毫秒 epoch，CST = UTC+8）
// ================================================================
const D0 = '2026-09-10' // 周四：选股快照日
const D1 = '2026-09-11' // 周五：计划生效交易日（计划确认日早于 D1）
const D2 = '2026-09-14' // 下周一：D1 后的下一开放交易日（09-12/09-13 为周末）
const SNAPSHOT_VER = '{"sources":["[\\"technical\\",\\"ma_golden_cross\\"]"]}'
const SYMBOLS = ['000001.SZ', '600000.SH']

const cstMs = (d: string, hhmm = '00:00') => Date.parse(`${d}T${hhmm}:00+08:00`)
const cstDateOf = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)

type FakePlan = Record<string, any> & { ever_confirmed?: boolean }

type FakeBackend = {
  enabled: boolean
  nowMs: number
  plans: FakePlan[]
  retainedAlerts: Record<string, any>[]
  everVerifiedUids: Set<string>
  rules: Record<string, { rule_version: string }>
  ruleStorageAvailable: boolean
  alertsStorageError: boolean
  reviewStorageError: boolean
  calendarUnknown: boolean
  forceCarryConflict: boolean
  reports: { id: string; as_of: string }[]
  reviews: Record<string, any>
  requestLog: { method: string; path: string; body: any; status: number }[]
}

let be: FakeBackend

function resetBackend() {
  be = {
    enabled: true,
    nowMs: cstMs(D0, '09:00'),
    plans: [],
    retainedAlerts: [],
    everVerifiedUids: new Set<string>(),
    rules: { r_ok: { rule_version: 'rv1:ok111111111111' } },
    ruleStorageAvailable: true,
    alertsStorageError: false,
    reviewStorageError: false,
    calendarUnknown: false,
    forceCarryConflict: false,
    reports: [
      { id: 'mkr_d2_a', as_of: D2 },
      { id: 'mkr_d2_b', as_of: D2 },
      { id: 'mkr_d0_rep', as_of: D0 },
    ],
    reviews: {},
    requestLog: [],
  }
}

const isTradingDay = (iso: string): boolean | null => {
  if (be.calendarUnknown) return null
  const dt = new Date(`${iso}T00:00:00Z`)
  if (iso < '2026-09-01' || iso > '2026-10-31') return null
  const dow = dt.getUTCDay()
  return dow !== 0 && dow !== 6
}

const nextTradingDay = (baseIso: string): string => {
  const base = new Date(`${baseIso}T00:00:00Z`).getTime()
  for (let i = 1; i <= 30; i++) {
    const cand = new Date(base + i * 86400_000).toISOString().slice(0, 10)
    const v = isTradingDay(cand)
    if (v === null) throw { status: 422, detail: '交易日历未知，拒绝推断下一交易日' }
    if (v) return cand
  }
  throw { status: 422, detail: '交易日历缺口' }
}

const versionsInEffect = (eventTime: number, symbol: string | null) => {
  const tradeDate = cstDateOf(eventTime)
  return be.plans.filter(p =>
    p.effective_trade_date === tradeDate
    && (p.status === 'confirmed' || p.status === 'superseded')
    && p.ever_confirmed
    && (p.confirmed_at_ms ?? Infinity) <= eventTime
    && (p.status !== 'superseded' || eventTime < (p.superseded_at_ms ?? Infinity))
    && (!symbol || (p.symbols ?? []).some((s: any) => s.symbol === symbol)),
  )
}

function fakeResolve(ref: Record<string, any>): Record<string, any> {
  const { event_time: eventTime, symbol, uid, rule_version: refRv, rule_id: refRid } = ref
  const refRuleVer = refRv || 'unknown'
  const now = be.nowMs

  const linkFor = () => {
    const effective = versionsInEffect(eventTime, symbol)
    const candidates = effective.map(p => ({
      plan_id: p.plan_id,
      plan_version: p.plan_version,
      status: p.status,
      effective_trade_date: p.effective_trade_date,
      source_as_of: p.source_as_of,
      source_snapshot_hash: p.source_snapshot_hash,
    }))
    if (ref.plan_id && ref.plan_version != null) {
      const ok = effective.some(p => p.plan_id === ref.plan_id && p.plan_version === ref.plan_version)
      return {
        link_status: ok ? 'VERIFIED_LINK' : 'UNVERIFIED_LINK',
        link_reason: ok ? 'verified_explicit_binding' : 'bound_plan_version_not_effective_for_event',
        candidate_plans: candidates,
      }
    }
    const reason = candidates.length > 1
      ? 'ambiguous_plan_candidates'
      : candidates.length === 1
        ? 'explicit_plan_binding_required'
        : 'no_effective_plan_version_for_event'
    return { link_status: 'UNVERIFIED_LINK', link_reason: reason, candidate_plans: candidates }
  }

  const base = {
    schema_version: 'evidence_ref_v1',
    ref,
    frozen_summary: ref.frozen_summary ?? {},
    frozen_resolution_status: ref.frozen_resolution_status ?? null,
    link_origin: ref.link_origin ?? 'manual_reference',
    readonly: true,
    no_substitution: true,
    now_ms: now,
    error_code: null,
    missing_fields: [] as string[],
    event_record_found: false,
    evidence_card: null,
    current_rule_version: be.rules[refRid]?.rule_version ?? 'unknown',
  }

  // ① STORAGE_READ_ERROR
  if (be.alertsStorageError) {
    return { ...base, ...linkFor(), resolution_status: 'STORAGE_READ_ERROR', reason: 'storage_io_failed', error_code: 'ALERT_STORAGE_READ_FAILED' }
  }
  // ② UNAVAILABLE（缺 uid / rule_version=unknown / 规则存储未加载）
  const missing: string[] = []
  if (typeof uid !== 'string' || !uid) missing.push('uid')
  if (!refRv || refRv === 'unknown') missing.push('rule_version')
  if (!be.ruleStorageAvailable) {
    return { ...base, ...linkFor(), resolution_status: 'UNAVAILABLE', reason: 'rule_storage_unavailable', current_rule_version: 'unknown', missing_fields: ['current_rules'] }
  }
  if (missing.length > 0) {
    return { ...base, ...linkFor(), resolution_status: 'UNAVAILABLE', reason: 'missing_fields', missing_fields: missing }
  }

  const found = be.retainedAlerts.find(a => a.uid === uid && a.ts === eventTime)
  const rule = be.rules[refRid]
  // ③ RULE_VERSION_MISMATCH
  if (!rule || rule.rule_version !== refRuleVer) {
    if (found || !rule) {
      return {
        ...base,
        ...linkFor(),
        resolution_status: 'RULE_VERSION_MISMATCH',
        reason: !rule ? 'rule_deleted' : 'rule_version_changed',
        event_record_found: Boolean(found),
      }
    }
  }

  // ④ RESOLVED
  if (found) {
    be.everVerifiedUids.add(uid)
    return {
      ...base,
      ...linkFor(),
      resolution_status: 'RESOLVED',
      reason: 'exact_match',
      event_record_found: true,
      evidence_card: { rule_id: refRid, rule_version: refRuleVer, validation_status: 'reference_only', message: found.message },
    }
  }

  // ⑤ EXPIRED_PRUNED（需曾验证 + 查无 + 裁剪边界证明）
  const provenOld = eventTime < now - 7 * 86400_000
  const maxRetained = be.retainedAlerts.length >= 5000
    && eventTime < Math.min(...be.retainedAlerts.map(a => a.ts))
  if (be.everVerifiedUids.has(uid) && (provenOld || maxRetained)) {
    return { ...base, ...linkFor(), resolution_status: 'EXPIRED_PRUNED', reason: 'beyond_retention_window' }
  }

  // ⑥ NOT_FOUND_UNKNOWN
  return { ...base, ...linkFor(), resolution_status: 'NOT_FOUND_UNKNOWN', reason: be.everVerifiedUids.has(uid) ? 'deleted_or_unproven_missing' : 'unknown_uid' }
}

function fakeResolveReview(stored: any) {
  const merged = stored.evidence_refs.map((r: any) => {
    const live = fakeResolve(r)
    return {
      ...r,
      resolution_status: live.resolution_status,
      resolution_reason: live.reason,
      link_status: live.link_status,
      link_reason: live.link_reason,
      candidate_plans: live.candidate_plans,
      evidence_card: live.evidence_card,
      current_rule_version: live.current_rule_version,
      error_code: live.error_code,
      missing_fields: live.missing_fields,
    }
  })
  return {
    ...stored,
    evidence_refs: merged,
    resolved_refs: merged,
    manual_references: merged.filter((r: any) => r.link_origin === 'manual_reference'),
    auto_triggered_verified: merged.filter((r: any) => r.link_origin === 'auto_triggered_verified'),
    resolution_counts: Object.fromEntries(RESOLUTION_STATUSES.map(s => [s, merged.filter((r: any) => r.resolution_status === s).length])),
  }
}

const forbiddenKeys = ['limitprice', 'buyqty', 'sellqty', 'qty', 'quantity', 'shares', 'lots', 'position', 'orderid', 'entrustprice', 'side', 'price', 'amount']
function assertNoForbidden(obj: any) {
  if (!obj || typeof obj !== 'object') return
  for (const [k, v] of Object.entries(obj)) {
    const norm = k.toLowerCase().replace(/[\s._-]+/g, '')
    if (forbiddenKeys.includes(norm)) throw { status: 422, detail: `含禁止交易字段: ${k}` }
    assertNoForbidden(v)
  }
}

function handleV9(method: string, fullUrl: string, body: any): { status: number; json: any } {
  const url = new URL(fullUrl, 'http://local.test')
  const path = url.pathname
  const disabled = { enabled: false, status: 'disabled', endpoint: path, source: 'v9_flow', message: 'V9 观察计划与证据引用未启用（v9_watch_plan_enabled=false）', readonly: true, no_push: true }
  if (!be.enabled) return { status: 200, json: disabled }

  try {
    if (path === '/api/v9-flow/health' && method === 'GET') {
      return { status: 200, json: { enabled: true, status: 'ok', schema_version: 'watch_plan_v1', readonly: true, no_push: true, alert_retention: { days: 7, max_records: 5000 } } }
    }
    if (path === '/api/v9-flow/plans' && method === 'POST') {
      assertNoForbidden(body)
      if (body.frozen_summary != null || body.auto_triggered_verified != null) throw { status: 422, detail: '禁止自报冻结摘要/自动触发' }
      const id = String(body.plan_id || '')
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw { status: 422, detail: 'plan_id 格式非法' }
      const mode = body.share_asof_mode ?? null
      if (mode !== null && mode !== 'display_compat' && mode !== 'strict_pit') throw { status: 422, detail: 'share_asof_mode 非法' }
      if (body.source_page && body.source_page !== 'stock-picker' && body.source_page !== 'stock_picker') throw { status: 422, detail: 'source_page 非法' }
      if (!Array.isArray(body.symbols) || body.symbols.length === 0) throw { status: 422, detail: 'symbols 不能为空' }
      const prior = be.plans.filter(p => p.plan_id === id)
      const version = prior.length ? Math.max(...prior.map(p => p.plan_version)) + 1 : 1
      const plan: FakePlan = {
        schema_version: 'watch_plan_v1',
        plan_id: id,
        plan_version: version,
        status: 'draft',
        effective_trade_date: body.effective_trade_date,
        source_as_of: body.source_as_of ?? null,
        source_page: 'stock-picker',
        source_strategy: body.source_strategy ?? null,
        source_snapshot_hash: body.source_snapshot_hash ?? null,
        share_asof_mode: mode,
        symbols: body.symbols.map((s: any) => ({ symbol: s.symbol, read_only_note: null, frozen_context: {} })),
        carried_from_plan_id: body.carried_from_plan_id ?? null,
        carried_from_version: body.carried_from_version ?? null,
        confirmed_at_ms: null,
        confirmed_at_cst: null,
        superseded_at_ms: null,
        ever_confirmed: false,
      }
      be.plans.push(plan)
      return { status: 200, json: { enabled: true, status: 'ok', plan } }
    }
    if (path === '/api/v9-flow/plans' && method === 'GET') {
      const planId = url.searchParams.get('plan_id')
      const tradeDate = url.searchParams.get('trade_date')
      return {
        status: 200,
        json: {
          enabled: true,
          status: 'ok',
          plans: be.plans.filter(p => (!planId || p.plan_id === planId) && (!tradeDate || p.effective_trade_date === tradeDate)),
        },
      }
    }
    const getMatch = path.match(/^\/api\/v9-flow\/plans\/([^/]+)$/)
    if (getMatch && method === 'GET') {
      const id = decodeURIComponent(getMatch[1]!)
      return { status: 200, json: { enabled: true, status: 'ok', plan_id: id, versions: be.plans.filter(p => p.plan_id === id) } }
    }
    const confMatch = path.match(/^\/api\/v9-flow\/plans\/([^/]+)\/versions\/(\d+)\/confirm$/)
    if (confMatch && method === 'POST') {
      const id = decodeURIComponent(confMatch[1]!)
      const v = Number(confMatch[2])
      const target = be.plans.find(p => p.plan_id === id && p.plan_version === v)
      if (!target) throw { status: 404, detail: '计划版本不存在' }
      if (target.status === 'confirmed') throw { status: 409, detail: '该版本已确认，重复确认冲突' }
      if (target.status !== 'draft') throw { status: 409, detail: `仅 draft 可确认，当前状态=${target.status}` }
      const higherConfirmed = be.plans.some(p => p.plan_id === id && p.effective_trade_date === target.effective_trade_date && p.status === 'confirmed' && p.plan_version > v)
      if (higherConfirmed) throw { status: 409, detail: '同日已存在更高已确认版本，拒绝旧版本反向覆盖' }
      for (const p of be.plans) {
        if (p.plan_id === id && p.effective_trade_date === target.effective_trade_date && p.status === 'confirmed') {
          p.status = 'superseded'
          p.superseded_at_ms = be.nowMs
        }
      }
      target.status = 'confirmed'
      target.confirmed_at_ms = be.nowMs
      target.confirmed_at_cst = new Date(be.nowMs + 8 * 3600_000).toISOString()
      target.ever_confirmed = true
      return { status: 200, json: { enabled: true, status: 'ok', plan: target } }
    }
    if (path === '/api/v9-flow/active' && method === 'GET') {
      const td = url.searchParams.get('trade_date') ?? ''
      const list = be.plans.filter(p => p.status === 'confirmed' && p.effective_trade_date === td)
      return { status: 200, json: { enabled: true, status: 'ok', trade_date: td, active_plans: list } }
    }
    if (path === '/api/v9-flow/carry-over' && method === 'POST') {
      assertNoForbidden(body)
      const source = be.plans.find(p => p.plan_id === body.source_plan_id && p.plan_version === body.source_plan_version)
      if (!source) throw { status: 404, detail: '来源计划版本不存在' }
      if (be.forceCarryConflict) throw { status: 409, detail: '目标交易日已存在不同来源草稿或已确认版本' }
      const targetDate = body.target_trade_date || nextTradingDay(body.base_trade_date || source.effective_trade_date)
      const tVerdict = isTradingDay(targetDate)
      if (tVerdict === null) throw { status: 422, detail: '交易日历未知，拒绝推断交易日' }
      if (!tVerdict) throw { status: 422, detail: '目标日期不是交易日历中的有效交易日' }
      if (targetDate <= source.effective_trade_date) throw { status: 422, detail: '目标交易日必须晚于来源生效日' }
      const existing = be.plans.find(p => p.plan_id === source.plan_id && p.effective_trade_date === targetDate)
      if (existing) {
        if (existing.carried_from_plan_id === source.plan_id && existing.carried_from_version === source.plan_version) {
          return { status: 200, json: { enabled: true, status: 'ok', plan: existing, idempotent: true } }
        }
        throw { status: 409, detail: '目标交易日已存在不同来源草稿或已确认版本' }
      }
      const version = Math.max(...be.plans.filter(p => p.plan_id === source.plan_id).map(p => p.plan_version)) + 1
      const draft: FakePlan = {
        ...source,
        plan_version: version,
        status: 'draft',
        effective_trade_date: targetDate,
        symbols: source.symbols.map((s: any) => ({ ...s })),
        carried_from_plan_id: source.plan_id,
        carried_from_version: source.plan_version,
        confirmed_at_ms: null,
        confirmed_at_cst: null,
        superseded_at_ms: null,
        ever_confirmed: false,
      }
      be.plans.push(draft)
      return { status: 200, json: { enabled: true, status: 'ok', plan: draft, idempotent: false } }
    }
    if (path === '/api/v9-flow/evidence/resolve' && method === 'POST') {
      assertNoForbidden(body)
      if (body.frozen_summary != null) throw { status: 422, detail: 'frozen_summary 由服务端生成' }
      if (body.link_origin && body.link_origin !== 'manual_reference') throw { status: 422, detail: '拒绝前端自报 auto_triggered_verified' }
      if (typeof body.event_time !== 'number' || !Number.isFinite(body.event_time)) throw { status: 422, detail: 'event_time 非法' }
      return { status: 200, json: { enabled: true, status: 'ok', resolution: fakeResolve({ ...body, link_origin: 'manual_reference' }) } }
    }
    if (path === '/api/v9-flow/reviews' && method === 'POST') {
      assertNoForbidden(body)
      if (!Array.isArray(body.evidence_refs)) throw { status: 422, detail: 'evidence_refs 必须为列表' }
      for (const r of body.evidence_refs) {
        if (r.frozen_summary != null) throw { status: 422, detail: 'frozen_summary 由服务端核对后生成，不接受前端自报' }
        if (r.link_origin && r.link_origin !== 'manual_reference') throw { status: 422, detail: '拒绝自报 auto_triggered_verified' }
      }
      const rid = String(body.review_report_id || '')
      const existing = be.reviews[rid]
      if (existing) {
        const same = existing.review_report_date === body.review_report_date
          && JSON.stringify(existing.base_refs) === JSON.stringify(body.evidence_refs.map((r: any) => ({ ...r })))
        if (!same) throw { status: 409, detail: '该复盘报告引用清单已存在且不可变' }
        return { status: 200, json: { enabled: true, status: 'ok', review: fakeResolveReview(existing), idempotent: true } }
      }
      if (be.reviewStorageError) {
        return { status: 503, json: { detail: { code: 'REVIEW_REPORT_STORAGE_READ_FAILED', message: 'ai_market_recaps.json read failed' } } }
      }
      const report = be.reports.find(r => r.id === rid)
      if (!report) throw { status: 404, detail: 'review_report_id 在主仓复盘报告存储中不存在' }

      const savedAt = new Date(be.nowMs + 8 * 3600_000).toISOString()
      const frozenRefs = body.evidence_refs.map((r: any) => {
        const plan = be.plans.find(p => p.plan_id === r.plan_id && p.plan_version === r.plan_version)
        if (!plan || !plan.ever_confirmed) throw { status: 422, detail: '绑定的 (plan_id, plan_version) 不存在或未曾生效' }
        if (!r.symbol || !plan.symbols.some((s: any) => s.symbol === r.symbol)) throw { status: 422, detail: '绑定标的不属于该计划版本' }
        if (cstDateOf(r.event_time) !== plan.effective_trade_date) throw { status: 422, detail: '事件所属交易日与计划生效交易日不一致' }
        const clean = { ...r, link_origin: 'manual_reference' }
        const pre = fakeResolve(clean)
        const wasVerified = pre.event_record_found === true
        const planDate = plan.effective_trade_date
        return {
          ...clean,
          plan_effective_trade_date: planDate,
          source_as_of: plan.source_as_of,
          source_snapshot_hash: plan.source_snapshot_hash,
          review_report_id: rid,
          review_report_date: body.review_report_date,
          saved_at_cst: savedAt,
          was_ever_verified: wasVerified,
          frozen_resolution_status: pre.resolution_status,
          frozen_summary: {
            uid: r.uid, event_time: r.event_time, rule_id: r.rule_id, rule_version: r.rule_version,
            symbol: r.symbol, plan_id: plan.plan_id, plan_version: plan.plan_version,
            plan_effective_trade_date: planDate, source_as_of: plan.source_as_of,
            source_snapshot_hash: plan.source_snapshot_hash, review_report_date: body.review_report_date,
            saved_at_cst: savedAt, validation_status: pre.evidence_card?.validation_status ?? 'unknown',
            message: 'server_verified_summary', frozen_resolution_status: pre.resolution_status,
          },
        }
      })
      const stored = {
        review_report_id: rid,
        review_report_date: body.review_report_date,
        report_as_of: report.as_of ?? null,
        review_report_date_matches_report: report.as_of ? report.as_of === body.review_report_date : null,
        saved_at_cst: savedAt,
        base_refs: body.evidence_refs.map((r: any) => ({ ...r })),
        evidence_refs: frozenRefs,
      }
      be.reviews[rid] = stored
      return { status: 200, json: { enabled: true, status: 'ok', review: fakeResolveReview(stored), idempotent: false } }
    }
    if (path === '/api/v9-flow/reviews' && method === 'GET') {
      const rd = url.searchParams.get('review_date')
      const list = Object.values(be.reviews).filter(r => !rd || r.review_report_date === rd).map(r => fakeResolveReview(r))
      return { status: 200, json: { enabled: true, status: 'ok', reviews: list } }
    }
    const revMatch = path.match(/^\/api\/v9-flow\/reviews\/([^/]+)$/)
    if (revMatch && method === 'GET') {
      const rid = decodeURIComponent(revMatch[1]!)
      const stored = be.reviews[rid]
      if (!stored) throw { status: 404, detail: '该复盘报告引用绑定不存在' }
      return { status: 200, json: { enabled: true, status: 'ok', review: fakeResolveReview(stored) } }
    }
    return { status: 404, json: { detail: `unhandled ${method} ${path}` } }
  } catch (err: any) {
    return { status: err?.status ?? 500, json: { detail: err?.detail ?? String(err) } }
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false })))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  resetBackend()
  window.sessionStorage.clear()
  toastMock.mockClear()
  fetchMock = vi.fn(async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    const res = handleV9(method, url, body)
    be.requestLog.push({ method, path: url, body, status: res.status })
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      statusText: String(res.status),
      text: async () => JSON.stringify(res.json),
      json: async () => res.json,
    }
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
  }
}

function clickBtn(scope: ParentNode, label: string) {
  const b = [...scope.querySelectorAll('button')].find(x => x.textContent?.trim() === label)
  if (!b) throw new Error(`button not found: ${label}`)
  return b as HTMLButtonElement
}

function setInput(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

let locSearch = ''
function LocProbe() {
  locSearch = useLocation().search
  return null
}

// ================================================================
// 1. 页面级默认 OFF 零侵入 & 后端 disabled 优雅降级
// ================================================================
describe('PR-I1C 页面级开关与后端降级', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  async function mountPage(node: ReactElement, url = '/') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[url]}>
            {node}
            <LocProbe />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    return client
  }

  it('OFF 时 StockPicker/Monitor/Review 三页 0 挂载面板、0 请求 /api/v9-flow/*、不改地址栏；URL 打开后后端 disabled 优雅降级且 0 全局 toast', async () => {
    for (const [node, testId] of [
      [<StockPicker />, 'v9-picker-flow-panel'],
      [<Monitor />, 'v9-monitor-flow-panel'],
      [<Review />, 'v9-review-flow-panel'],
    ] as const) {
      const client = await mountPage(node, '/review')
      expect(host.querySelector(`[data-testid="${testId}"]`)).toBeNull()
      expect(be.requestLog.filter(r => r.path.startsWith('/api/v9-flow/'))).toHaveLength(0)
      expect(locSearch).toBe('')
      await act(async () => { root.unmount(); client.clear() })
      root = createRoot(host)
    }

    // 后端未开启 v9_watch_plan_enabled：前端 ?v9_flow=1 开启面板后优雅降级
    be.enabled = false
    const pickerClient = await mountPage(<StockPicker />, '/stock-picker?v9_flow=1')
    expect(host.querySelector('[data-testid="v9-picker-flow-panel"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="v9-flow-disabled"]')?.textContent).toContain('后端观察计划接口未启用')
    expect(locSearch).toBe('?v9_flow=1')
    expect(window.sessionStorage.getItem('tf-ui-v9-watch-plan-flow')).toBeNull()
    await act(async () => { root.unmount(); pickerClient.clear() })
    root = createRoot(host)

    const monClient = await mountPage(<Monitor />, '/monitor?v9_flow=1')
    expect(host.querySelector('[data-testid="v9-monitor-flow-panel"] [data-testid="v9-flow-disabled"]')?.textContent).toContain('后端观察计划接口未启用')
    await act(async () => { root.unmount(); monClient.clear() })
    root = createRoot(host)

    const revClient = await mountPage(<Review />, '/review?v9_flow=1')
    expect(host.querySelector('[data-testid="v9-review-flow-panel"] [data-testid="v9-flow-disabled"]')?.textContent).toContain('后端观察计划接口未启用')
    await act(async () => { revClient.clear() })
    expect(toastMock).not.toHaveBeenCalled()
    expect(be.requestLog.every(r => !r.path.startsWith('/api/lots') && !r.path.startsWith('/api/paper'))).toBe(true)
  })
})

// ================================================================
// 2. 模块 D：单一连贯数据集跨日端到端集成测试（全部走真实 UI + API 客户端 + fetch）
// ================================================================
describe('PR-I1C 模块 D 连续跨日单一数据集集成', () => {
  let host: HTMLDivElement
  let root: Root

  const D1_1005 = cstMs(D1, '10:05')
  const alerts: AlertEvent[] = [
    { uid: 'u_ok', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:ok111111111111', source: 'rule', type: 'price', symbol: '000001.SZ', message: '突破触发事件U_OK' } as AlertEvent,
    { uid: 'u_ambig', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:ok111111111111', source: 'rule', type: 'price', symbol: '600000.SH', message: '双计划候选事件U_AMBIG' } as AlertEvent,
    { uid: 'u_mismatch', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:old00000000000', source: 'rule', type: 'price', symbol: '000001.SZ', message: '旧版本事件U_MM' } as AlertEvent,
    { uid: 'u_unknown', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:ok111111111111', source: 'rule', type: 'price', symbol: '000001.SZ', message: '未知UID事件' } as AlertEvent,
    { uid: 'u_norv', ts: D1_1005, rule_id: 'r_ok', rule_version: 'unknown', source: 'rule', type: 'price', symbol: '000001.SZ', message: '无规则版本事件' } as AlertEvent,
    { uid: 'u_old_pruned', ts: cstMs('2026-09-01', '10:00'), rule_id: 'r_ok', rule_version: 'rv1:ok111111111111', source: 'rule', type: 'price', symbol: '000001.SZ', message: '已裁剪旧事件' } as AlertEvent,
  ]

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    // 初始化留存告警与历史已验证集合
    be.retainedAlerts = [
      { uid: 'u_ok', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:ok111111111111', symbol: '000001.SZ', message: '突破触发事件U_OK' },
      { uid: 'u_ambig', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:ok111111111111', symbol: '600000.SH', message: '双计划候选事件U_AMBIG' },
      { uid: 'u_mismatch', ts: D1_1005, rule_id: 'r_ok', rule_version: 'rv1:old00000000000', symbol: '000001.SZ', message: '旧版本事件U_MM' },
    ]
    // u_old_pruned 曾精确核验过但已被 7 天窗口裁剪（now 设为 D1 时 09-01 距今 >7 天？09-01→09-11 已 10 天）
    be.everVerifiedUids.add('u_old_pruned')
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('D0 冻结选股建草稿/确认 → D1 仅加载生效版 → 六态与 UNVERIFIED_LINK 候选禁预选 → 复盘跨日保存/回读/裁剪 → D2 显式沿用与 422/409', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/flow']}>
            <StockPickerV9FlowPanel localStore={null} symbols={SYMBOLS} asOf={D0} snapshotVer={SNAPSHOT_VER} sourceStrategy="ma_golden_cross" />
            <MonitorV9FlowPanel localStore={null} alerts={alerts} />
            <ReviewV9FlowPanel localStore={null} reports={be.reports.map(r => ({ id: r.id, as_of: r.as_of }))} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()

    const picker = host.querySelector('[data-testid="v9-picker-flow-panel"]') as HTMLElement
    const monitor = host.querySelector('[data-testid="v9-monitor-flow-panel"]') as HTMLElement
    const reviewPanel = host.querySelector('[data-testid="v9-review-flow-panel"]') as HTMLElement
    expect(picker && monitor && reviewPanel).toBeTruthy()

    // ---------------- D0：冻结选股名单创建独立草稿 → 显式确认 ----------------
    be.nowMs = cstMs(D0, '15:30')
    const pidInput = picker.querySelector('[data-testid="v9-plan-id-input"]') as HTMLInputElement
    const dateInput = picker.querySelector('[data-testid="v9-plan-date-input"]') as HTMLInputElement
    const modeSelect = picker.querySelector('[data-testid="v9-plan-share-mode-select"]') as HTMLSelectElement

    // 计划 1：plan_alpha（含两只标的，口径默认 null）
    await act(async () => {
      setInput(pidInput, 'plan_alpha')
      setInput(dateInput, D1)
      clickBtn(picker, '创建观察计划草稿').click()
    })
    await flush()
    expect(picker.querySelector('[data-testid="v9-current-plan"]')?.textContent).toContain('状态：draft')
    expect(be.requestLog.filter(r => r.path.includes('/confirm'))).toHaveLength(0) // 绝不自动确认
    const alphaDraftBody = be.requestLog.filter(r => r.method === 'POST' && r.path === '/api/v9-flow/plans')[0]!.body
    expect(alphaDraftBody).toMatchObject({
      plan_id: 'plan_alpha', effective_trade_date: D1, source_page: 'stock-picker',
      source_as_of: D0, source_snapshot_hash: SNAPSHOT_VER, source_strategy: 'ma_golden_cross', share_asof_mode: null,
    })
    expect(alphaDraftBody).not.toHaveProperty('frozen_summary')
    expect(alphaDraftBody.symbols.map((s: any) => s.symbol)).toEqual(SYMBOLS)

    await act(async () => { (picker.querySelector('[data-testid="v9-confirm-plan-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(picker.querySelector('[data-testid="v9-current-plan"]')?.textContent).toContain('状态：confirmed')

    // 计划 2：plan_beta（同组标的子集 600000.SH，显式 strict_pit，用于同股多计划候选）
    await act(async () => {
      setInput(pidInput, 'plan_beta')
      setInput(modeSelect, 'strict_pit')
      clickBtn(picker, '创建观察计划草稿').click()
    })
    await flush()
    await act(async () => { (picker.querySelector('[data-testid="v9-confirm-plan-btn"]') as HTMLButtonElement).click() })
    await flush()

    // 其他日期计划（D2 生效）+ 未确认 D1 草稿：用于证明 D1 只加载当日 confirmed
    await act(async () => {
      setInput(pidInput, 'plan_d2_other')
      setInput(dateInput, D2)
      clickBtn(picker, '创建观察计划草稿').click()
    })
    await flush()
    await act(async () => { (picker.querySelector('[data-testid="v9-confirm-plan-btn"]') as HTMLButtonElement).click() })
    await flush()
    await act(async () => {
      setInput(pidInput, 'plan_d1_draft')
      setInput(dateInput, D1)
      clickBtn(picker, '创建观察计划草稿').click()
    })
    await flush()

    // ---------------- D1：仅加载当日已确认版 + 溯源 + 六态解析 ----------------
    be.nowMs = D1_1005
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-active-date-input"]') as HTMLInputElement, D1) })
    await flush()
    const activeBox = monitor.querySelector('[data-testid="v9-active-plans"]') as HTMLElement
    expect(activeBox.textContent).toContain('plan_alpha v1')
    expect(activeBox.textContent).toContain('plan_beta v1')
    expect(activeBox.textContent).not.toContain('plan_d2_other')
    expect(activeBox.textContent).not.toContain('plan_d1_draft')
    expect(activeBox.textContent).toContain('source_as_of=2026-09-10')
    expect(activeBox.textContent).toContain(SNAPSHOT_VER)
    expect(be.requestLog.some(r => r.path === `/api/v9-flow/active?trade_date=${D1}`)).toBe(true)

    const statusOf = () => monitor.querySelector('[data-testid="v9-resolve-result"] [data-testid="v9-resolution-status"]')?.getAttribute('data-status')
    const linkOf = () => monitor.querySelector('[data-testid="v9-resolve-result"] [data-testid="v9-link-status"]')?.getAttribute('data-link-status')
    const clickResolveAlert = async (idx: number) => {
      await act(async () => { (monitor.querySelector(`[data-testid="v9-resolve-btn-${idx}"]`) as HTMLButtonElement).click() })
      await flush()
    }

    // RESOLVED（绑定 plan_alpha 显式核验）
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-resolve-bind-select"]') as HTMLSelectElement, 'plan_alpha::1') })
    await clickResolveAlert(0)
    expect(statusOf()).toBe('RESOLVED')
    expect(linkOf()).toBe('VERIFIED_LINK')
    expect(monitor.querySelector('[data-testid="v9-evidence-card-box"]')).toBeTruthy()

    // UNAVAILABLE（rule_version=unknown）与 RULE_VERSION_MISMATCH 与 NOT_FOUND_UNKNOWN
    await clickResolveAlert(4)
    expect(statusOf()).toBe('UNAVAILABLE')
    expect(monitor.querySelector('[data-testid="v9-resolve-result"]')?.textContent).toContain('missing_fields=rule_version')

    await clickResolveAlert(2)
    expect(statusOf()).toBe('RULE_VERSION_MISMATCH')
    expect(monitor.querySelector('[data-testid="v9-resolve-result"]')?.textContent).toContain('reason=rule_version_changed')
    expect(monitor.querySelector('[data-testid="v9-evidence-card-box"]')).toBeNull()

    await clickResolveAlert(3)
    expect(statusOf()).toBe('NOT_FOUND_UNKNOWN')

    // STORAGE_READ_ERROR（结构化不抛裸 500、不弹全局 toast）
    be.alertsStorageError = true
    await clickResolveAlert(0)
    expect(statusOf()).toBe('STORAGE_READ_ERROR')
    expect(monitor.querySelector('[data-testid="v9-resolve-result"]')?.textContent).toContain('ALERT_STORAGE_READ_FAILED')
    be.alertsStorageError = false

    // EXPIRED_PRUNED（Monitor 直接解析已超 7 天且曾核验的旧事件，绝不展示替代证据卡）
    await clickResolveAlert(5)
    expect(statusOf()).toBe('EXPIRED_PRUNED')
    expect(monitor.querySelector('[data-testid="v9-expired-notice"]')).toBeTruthy()
    expect(monitor.querySelector('[data-testid="v9-evidence-card-box"]')).toBeNull()

    // UNVERIFIED_LINK + RESOLVED 正交组合 + candidate_plans 禁预选 + 含溯源字段
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-resolve-bind-select"]') as HTMLSelectElement, '') })
    await clickResolveAlert(1)
    expect(statusOf()).toBe('RESOLVED')
    expect(linkOf()).toBe('UNVERIFIED_LINK')
    const candBox = monitor.querySelector('[data-testid="v9-candidate-plans"]') as HTMLElement
    expect(candBox.textContent).toContain('plan_alpha v1')
    expect(candBox.textContent).toContain('plan_beta v1')
    expect(candBox.textContent).toContain('source_as_of=2026-09-10')
    expect(candBox.textContent).toContain('source_snapshot_hash=')
    expect(candBox.textContent).toContain(SNAPSHOT_VER)
    expect(candBox.querySelectorAll('input[type="radio"]:checked')).toHaveLength(0)
    // 解析请求未预选计划（plan_id=null）
    const lastUnboundReq = [...be.requestLog].reverse().find(r => r.path === '/api/v9-flow/evidence/resolve')!
    expect(lastUnboundReq.body.plan_id).toBeNull()
    expect(lastUnboundReq.body.plan_version).toBeNull()

    // 迟到事件绑定事后确认计划版本 → UNVERIFIED_LINK + bound_plan_version_not_effective_for_event
    be.nowMs = cstMs(D1, '10:30') // 晚于 10:05 事件时刻
    await act(async () => {
      setInput(pidInput, 'plan_late')
      setInput(dateInput, D1)
      clickBtn(picker, '创建观察计划草稿').click()
    })
    await flush()
    await act(async () => { (picker.querySelector('[data-testid="v9-confirm-plan-btn"]') as HTMLButtonElement).click() })
    await flush()
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-resolve-bind-select"]') as HTMLSelectElement, 'plan_late::1') })
    await clickResolveAlert(1)
    expect(linkOf()).toBe('UNVERIFIED_LINK')
    expect(monitor.querySelector('[data-testid="v9-resolve-result"]')?.textContent).toContain('bound_plan_version_not_effective_for_event')
    be.nowMs = D1_1005

    // 显式点击候选版本 → VERIFIED_LINK
    await act(async () => { (monitor.querySelector('[data-testid="v9-bind-candidate-plan_beta-1"]') as HTMLButtonElement).click() })
    await flush()
    expect(linkOf()).toBe('VERIFIED_LINK')
    const boundReq = [...be.requestLog].reverse().find(r => r.path === '/api/v9-flow/evidence/resolve')!
    expect(boundReq.body).toMatchObject({ plan_id: 'plan_beta', plan_version: 1, link_origin: 'manual_reference' })

    // ---------------- 复盘跨日绑定保存：u_ok(plan_alpha) 与 u_ambig(plan_beta) ----------------
    // 先交接 u_ambig（当前已绑定 plan_beta 的结果）
    await act(async () => { (monitor.querySelector('[data-testid="v9-add-to-review-draft-btn"]') as HTMLButtonElement).click() })
    await flush()
    // 再交接 u_ok（绑定 plan_alpha）
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-resolve-bind-select"]') as HTMLSelectElement, 'plan_alpha::1') })
    await clickResolveAlert(0)
    expect(linkOf()).toBe('VERIFIED_LINK')
    await act(async () => { (monitor.querySelector('[data-testid="v9-add-to-review-draft-btn"]') as HTMLButtonElement).click() })
    await flush()
    const draftRaw = JSON.parse(window.sessionStorage.getItem(V9_FLOW_REFS_DRAFT_SESSION_KEY) || '[]')
    expect(draftRaw).toHaveLength(2)

    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-refresh-draft-refs-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(reviewPanel.querySelector('[data-testid="v9-pending-refs"]')?.textContent).toContain('u_ambig')
    expect(reviewPanel.querySelector('[data-testid="v9-pending-refs"]')?.textContent).toContain('u_ok')

    // 选择真实持久化报告 mkr_d2_a（D2 日期 2026-09-14，晚于计划生效日 D1）
    be.nowMs = cstMs(D2, '16:00')
    await act(async () => {
      setInput(reviewPanel.querySelector('[data-testid="v9-review-report-select"]') as HTMLSelectElement, 'mkr_d2_a')
      ;(reviewPanel.querySelector('[data-testid="v9-save-review-btn"]') as HTMLButtonElement).click()
    })
    await flush()
    const saveReq = [...be.requestLog].reverse().find(r => r.method === 'POST' && r.path === '/api/v9-flow/reviews')!
    expect(saveReq.status).toBe(200)
    for (const r of saveReq.body.evidence_refs) {
      expect(r).not.toHaveProperty('frozen_summary')
      expect(r.link_origin).toBe('manual_reference')
    }
    const detail = () => reviewPanel.querySelector('[data-testid="v9-review-detail"]') as HTMLElement
    expect(detail().textContent).toContain('review_report_date=2026-09-14')
    expect(reviewPanel.querySelector('[data-testid="v9-cross-day-diff-0"]')?.textContent).toContain(`计划生效日 ${D1} ≠ 复盘报告日 ${D2}`)
    expect(reviewPanel.querySelector('[data-testid="v9-frozen-source-as-of-0"]')?.textContent).toBe(D0)
    expect(reviewPanel.querySelector('[data-testid="v9-frozen-hash-0"]')?.textContent).toBe(SNAPSHOT_VER)
    expect(reviewPanel.querySelector('[data-testid="v9-manual-references"]')?.textContent).toContain('（人工引用，2 条）')
    expect(reviewPanel.querySelector('[data-testid="v9-auto-triggered-verified"]')?.textContent).toContain('0 条')

    // 幂等重试：同内容重复保存返回 idempotent=true，不重算
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-save-review-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(reviewPanel.querySelector('[data-testid="v9-review-save-notice"]')?.textContent).toContain('idempotent=true')

    // 409 不可变冲突：内容变更拒绝覆盖
    const planVerInput = reviewPanel.querySelector('[data-testid="v9-ref-plan-version-0"]') as HTMLInputElement
    await act(async () => { setInput(planVerInput, '9') })
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-save-review-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(reviewPanel.querySelector('[data-testid="v9-review-action-error"]')?.textContent).toContain('409 冲突')
    await act(async () => { setInput(planVerInput, '1') })

    // 404 报告未持久化
    await act(async () => { setInput(reviewPanel.querySelector('[data-testid="v9-review-report-id-input"]') as HTMLInputElement, 'mkr_not_persisted') })
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-save-review-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(reviewPanel.querySelector('[data-testid="v9-review-action-error"]')?.textContent).toContain('404')

    // 503 REVIEW_REPORT_STORAGE_READ_FAILED 结构化透传（另一未保存报告 id）
    be.reviewStorageError = true
    await act(async () => { setInput(reviewPanel.querySelector('[data-testid="v9-review-report-id-input"]') as HTMLInputElement, 'mkr_d2_b') })
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-save-review-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(reviewPanel.querySelector('[data-testid="v9-review-action-error"]')?.textContent).toContain('503')
    expect(reviewPanel.querySelector('[data-testid="v9-review-action-error"]')?.textContent).toContain('REVIEW_REPORT_STORAGE_READ_FAILED')
    be.reviewStorageError = false

    // 保存第二份同日报告 mkr_d2_b → 按日查询列出 2 份且不自动选最新 → 显式回读 mkr_d2_a
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-save-review-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(be.reviews['mkr_d2_b']).toBeTruthy()
    const detailBeforeList = reviewPanel.querySelector('[data-testid="v9-review-detail"]')!.innerHTML
    await act(async () => {
      setInput(reviewPanel.querySelector('[data-testid="v9-review-date-query-input"]') as HTMLInputElement, D2)
      ;(reviewPanel.querySelector('[data-testid="v9-list-reviews-btn"]') as HTMLButtonElement).click()
    })
    await flush()
    const listBox = reviewPanel.querySelector('[data-testid="v9-review-list"]') as HTMLElement
    expect(listBox.textContent).toContain('mkr_d2_a')
    expect(listBox.textContent).toContain('mkr_d2_b')
    expect(reviewPanel.querySelector('[data-testid="v9-review-detail"]')!.innerHTML).toBe(detailBeforeList) // 列表查询未静默切换当前报告
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-load-review-mkr_d2_a"]') as HTMLButtonElement).click() })
    await flush()

    // 7 天窗口裁剪后精确回读：u_ok 实时 EXPIRED_PRUNED，冻结摘要保持 RESOLVED 不可变；u_ambig 仍 RESOLVED；
    // 同时 mkr_d2_a 从 20 份窗口模拟移出，已保存绑定仍可回读
    be.nowMs = cstMs('2026-09-23', '12:00')
    be.retainedAlerts = be.retainedAlerts.filter(a => a.uid !== 'u_ok')
    be.reports = be.reports.filter(r => r.id !== 'mkr_d2_a')
    await act(async () => { (reviewPanel.querySelector('[data-testid="v9-get-review-btn"]') as HTMLButtonElement).click() })
    await flush()
    // index 0 为先交接的 u_ambig（仍在留存窗口内 RESOLVED），index 1 为 u_ok（已裁剪 EXPIRED_PRUNED）
    expect(reviewPanel.querySelector('[data-testid="v9-live-ref-1"] [data-testid="v9-resolution-status"]')?.getAttribute('data-status')).toBe('EXPIRED_PRUNED')
    expect(reviewPanel.querySelector('[data-testid="v9-live-expired-notice-1"]')).toBeTruthy()
    expect(reviewPanel.querySelector('[data-testid="v9-frozen-ref-1"]')?.textContent).toContain('frozen_resolution_status=RESOLVED')
    expect(reviewPanel.querySelector('[data-testid="v9-live-ref-0"] [data-testid="v9-resolution-status"]')?.getAttribute('data-status')).toBe('RESOLVED')
    expect(reviewPanel.querySelector('[data-testid="v9-count-EXPIRED_PRUNED"]')?.textContent).toContain('1')
    expect(reviewPanel.querySelector('[data-testid="v9-count-RESOLVED"]')?.textContent).toContain('1')

    // ---------------- D2 次日显式沿用草稿 + 422（周末/日历未知）与 409 冲突 ----------------
    be.nowMs = cstMs(D1, '17:00') // 从 D1 已确认版发起次日沿用
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-active-date-input"]') as HTMLInputElement, D1) })
    await flush()
    await act(async () => { (monitor.querySelector('[data-testid="v9-carryover-btn-plan_alpha"]') as HTMLButtonElement).click() })
    await flush()
    const carryRes = monitor.querySelector('[data-testid="v9-carryover-result"]') as HTMLElement
    expect(carryRes.textContent).toContain('plan_alpha v2')
    expect(carryRes.textContent).toContain('status=draft')
    expect(carryRes.textContent).toContain(`effective_trade_date=${D2}`) // 周五 09-11 → 下周一 09-14（跳过周末）
    expect(carryRes.textContent).toContain('未自动生效')
    expect(be.plans.find(p => p.plan_id === 'plan_alpha' && p.plan_version === 2)?.carried_from_version).toBe(1)
    expect(be.plans.find(p => p.plan_id === 'plan_alpha' && p.plan_version === 2)?.source_snapshot_hash).toBe(SNAPSHOT_VER)

    // D2 生效列表只显示 D2 已确认版（plan_d2_other），不显示沿用草稿 plan_alpha v2
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-active-date-input"]') as HTMLInputElement, D2) })
    await flush()
    const d2Active = monitor.querySelector('[data-testid="v9-active-plans"]') as HTMLElement
    expect(d2Active.textContent).toContain('plan_d2_other')
    expect(d2Active.textContent).not.toContain('plan_alpha')

    // 重复沿用同键 → 幂等返回已有草稿（不新建第 3 版）
    await act(async () => { setInput(monitor.querySelector('[data-testid="v9-active-date-input"]') as HTMLInputElement, D1) })
    await flush()
    await act(async () => { (monitor.querySelector('[data-testid="v9-carryover-btn-plan_alpha"]') as HTMLButtonElement).click() })
    await flush()
    expect(monitor.querySelector('[data-testid="v9-carryover-result"]')?.textContent).toContain('幂等命中已有草稿')
    expect(be.plans.filter(p => p.plan_id === 'plan_alpha')).toHaveLength(2)

    // 422 非交易日（周六 2026-09-12）
    await act(async () => {
      setInput(monitor.querySelector('[data-testid="v9-carryover-target-date"]') as HTMLInputElement, '2026-09-12')
      ;(monitor.querySelector('[data-testid="v9-carryover-btn-plan_beta"]') as HTMLButtonElement).click()
    })
    await flush()
    expect(monitor.querySelector('[data-testid="v9-carryover-error"]')?.textContent).toContain('422')
    expect(monitor.querySelector('[data-testid="v9-carryover-error"]')?.textContent).toContain('不是交易日历中的有效交易日')

    // 422 交易日历未知（留空目标日期走下一交易日解析但日历未知）
    be.calendarUnknown = true
    await act(async () => {
      setInput(monitor.querySelector('[data-testid="v9-carryover-target-date"]') as HTMLInputElement, '')
      ;(monitor.querySelector('[data-testid="v9-carryover-btn-plan_beta"]') as HTMLButtonElement).click()
    })
    await flush()
    expect(monitor.querySelector('[data-testid="v9-carryover-error"]')?.textContent).toContain('422')
    expect(monitor.querySelector('[data-testid="v9-carryover-error"]')?.textContent).toContain('交易日历未知')
    be.calendarUnknown = false

    // 409 目标已有不同来源草稿/版本冲突
    be.forceCarryConflict = true
    await act(async () => { (monitor.querySelector('[data-testid="v9-carryover-btn-plan_beta"]') as HTMLButtonElement).click() })
    await flush()
    expect(monitor.querySelector('[data-testid="v9-carryover-error"]')?.textContent).toContain('409 冲突')
    be.forceCarryConflict = false

    // 红线：全程 0 请求 /api/lots 与 /api/paper，0 全局错误 toast
    expect(be.requestLog.every(r => !r.path.startsWith('/api/lots') && !r.path.startsWith('/api/paper'))).toBe(true)
    expect(toastMock).not.toHaveBeenCalled()
    client.clear()
  })
})

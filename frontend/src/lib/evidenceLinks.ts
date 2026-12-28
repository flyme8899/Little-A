/**
 * V9-S2 只读证据抽屉深链 URL 协议（纯函数，零副作用、零网络请求）。
 *
 * 参数契约：
 * - `evidence_rule`：必填；安全字符 `/^[A-Za-z0-9_.:-]{1,128}$/`（非法/空字符串视为未打开，不发请求）；
 * - 可选：`evidence_uid`、`evidence_symbol`、`evidence_source`、`evidence_type`（安全字符且非空才采信）；
 * - `evidence_ts`：仅认正有限毫秒时间戳（纯数字字符串且 Number.isFinite > 0）。
 * 清除深链时只删本协议的 6 个 `evidence_*` 键，完整保留 `evidence_card` 开关参数与其它 query。
 */

export const EVIDENCE_DRAWER_PARAM_KEYS = [
  'evidence_rule',
  'evidence_uid',
  'evidence_ts',
  'evidence_symbol',
  'evidence_source',
  'evidence_type',
] as const

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/

export interface EvidenceDrawerTarget {
  ruleId: string
  eventUid?: string
  eventTs?: number
  symbol?: string
  source?: string
  type?: string
}

export function isValidEvidenceRuleId(value: string | null | undefined): value is string {
  return typeof value === 'string' && SAFE_ID_RE.test(value)
}

function safeOptionalParam(params: URLSearchParams, key: string): string | undefined {
  const raw = params.get(key)
  if (raw == null) return undefined
  return SAFE_ID_RE.test(raw) ? raw : undefined
}

export const MAX_SAFE_TS_MS = 8.64e15

export function isValidEvidenceTs(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= MAX_SAFE_TS_MS
}

function parsePositiveTs(raw: string | null): number | undefined {
  if (raw == null || raw.trim() === '') return undefined
  const t = raw.trim()
  if (!/^\d+$/.test(t)) return undefined
  const n = Number(t)
  return isValidEvidenceTs(n) ? n : undefined
}

/** 解析深链参数：rule 非法/缺失返回 null（视为抽屉未打开，绝不发请求）。 */
export function parseEvidenceDrawerParams(search: string): EvidenceDrawerTarget | null {
  const params = new URLSearchParams(search)
  const ruleId = params.get('evidence_rule')
  if (!isValidEvidenceRuleId(ruleId)) return null

  const target: EvidenceDrawerTarget = { ruleId }
  const eventUid = safeOptionalParam(params, 'evidence_uid')
  if (eventUid) target.eventUid = eventUid
  const ts = parsePositiveTs(params.get('evidence_ts'))
  if (ts !== undefined) target.eventTs = ts
  const symbol = safeOptionalParam(params, 'evidence_symbol')
  if (symbol) target.symbol = symbol
  const source = safeOptionalParam(params, 'evidence_source')
  if (source) target.source = source
  const type = safeOptionalParam(params, 'evidence_type')
  if (type) target.type = type
  return target
}

/** 在保留现有 search 全部参数的基础上写入/覆盖深链目标。 */
export function buildEvidenceDrawerSearch(currentSearch: string, target: EvidenceDrawerTarget): string {
  const params = new URLSearchParams(currentSearch)
  params.set('evidence_rule', target.ruleId)
  for (const [param, val] of [
    ['evidence_uid', target.eventUid],
    ['evidence_ts', target.eventTs],
    ['evidence_symbol', target.symbol],
    ['evidence_source', target.source],
    ['evidence_type', target.type],
  ] as const) {
    if (param === 'evidence_ts') {
      if (isValidEvidenceTs(val)) params.set(param, String(val))
      else params.delete(param)
    } else if (val !== undefined && val !== null && val !== '') params.set(param, String(val))
    else params.delete(param)
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

/** 仅剥离 6 个深链参数（保留 evidence_card 开关、其它业务 query 由调用方配合 pathname/hash replace）。 */
export function stripEvidenceDrawerParams(search: string): string {
  const params = new URLSearchParams(search)
  for (const k of EVIDENCE_DRAWER_PARAM_KEYS) params.delete(k)
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

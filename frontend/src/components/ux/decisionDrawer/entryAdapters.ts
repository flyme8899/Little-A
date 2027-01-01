import type { DecisionDrawerOpenInput } from './contract'
import { todayCstDate } from './contract'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 非空字符串去首尾空白后返回；空串/纯空白/非字符串一律严格 null。 */
export function entryTextOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/** 严格 YYYY-MM-DD 且通过日历回环；空串、纯空白或非法日期一律 null（防 createMarketStateEnvelope 抛错）。 */
export function entryAsOfOrNull(value: unknown): string | null {
  const s = entryTextOrNull(value)
  if (!s || !ISO_DATE_RE.test(s)) return null
  const d = new Date(`${s}T00:00:00Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null
}

const NO_TZ_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/
const TZ_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/**
 * 严格三路提取日期：① 纯 YYYY-MM-DD；② 无时区本地日期时间（不跨日转换）；③ 带显式时区转 CST 日期。
 * 日历回环与时分秒/时区偏移边界全验，其余垃圾串一律 null。
 */
export function entryDateFromTimestamp(value: unknown): string | null {
  const s = entryTextOrNull(value)
  if (!s) return null
  if (ISO_DATE_RE.test(s)) return entryAsOfOrNull(s)
  const local = NO_TZ_DATETIME_RE.exec(s)
  if (local) {
    if (Number(local[2]) > 23 || Number(local[3]) > 59 || Number(local[4] ?? 0) > 59) return null
    return entryAsOfOrNull(local[1])
  }
  const withTz = TZ_DATETIME_RE.exec(s)
  if (withTz) {
    if (Number(withTz[2]) > 23 || Number(withTz[3]) > 59 || Number(withTz[4] ?? 0) > 59) return null
    const tz = withTz[5] ?? 'Z'
    const tzH = tz === 'Z' ? 0 : Number(tz.slice(1, 3))
    const tzM = tz === 'Z' ? 0 : Number(tz.slice(4, 6))
    if (tzH > 23 || tzM > 59 || !entryAsOfOrNull(withTz[1])) return null
    const ms = Date.parse(s)
    return Number.isFinite(ms) ? todayCstDate(new Date(ms)) : null
  }
  return null
}

export function entryAsOfFromEpochMs(ts: unknown): string | null {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? todayCstDate(new Date(ts)) : null
}

/** A 股（60/68/00/30）与场内基金/ETF（SH 50/51/52/56/58、SZ 15/16，含显式北交所 43/83/87/88/92）合法 6 位代码归一。 */
export function normalizeAshareSymbolCode(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const s = String(value).trim().toUpperCase()
  const m = /^(?:(SH|SZ|BJ)\.?)?(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(s)
  if (!m) return null
  const [, prefixEx, digits, suffixEx] = m
  if (prefixEx && suffixEx) return null
  const sh = /^(60|68|50|51|52|56|58)/.test(digits)
  const sz = /^(00|30|15|16)/.test(digits)
  const bj = /^(43|83|87|88|92)/.test(digits)
  const inferred = sh ? 'SH' : sz ? 'SZ' : bj ? 'BJ' : null
  if (!inferred) return null
  const ex = suffixEx ?? prefixEx ?? inferred
  return ex === inferred ? `${digits}.${ex}` : null
}

const NEWS_CODE_KEYS = ['symbol', 'thscode', 'stock_code', 'code', 'secu_code'] as const
const NEWS_CODE_ARRAY_KEYS = ['symbols', 'stock_codes'] as const

function symbolFromEntityLike(value: unknown): string | null {
  const direct = normalizeAshareSymbolCode(value)
  if (direct) return direct
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  for (const key of NEWS_CODE_KEYS) {
    const hit = normalizeAshareSymbolCode(obj[key])
    if (hit) return hit
  }
  return null
}

/**
 * 仅在后端资讯/事件簇的显式标的代码字段（symbol/code/thscode/symbols/entities 等）中寻找明确合法 A 股/ETF 代码；
 * 绝不从正文数字中猜测，绝不伪造代码。宏观或无明确代码条目返回 null。
 */
export function extractNewsEntrySymbol(source: unknown): string | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null
  const obj = source as Record<string, unknown>
  const scalarCodes: string[] = []
  for (const key of NEWS_CODE_KEYS) {
    const raw = obj[key]
    const hasValue = (typeof raw === 'string' && raw.trim().length > 0) || (typeof raw === 'number' && Number.isFinite(raw))
    if (!hasValue) continue
    const norm = normalizeAshareSymbolCode(raw)
    if (norm === null) return null
    scalarCodes.push(norm)
  }
  if (new Set(scalarCodes).size > 1) return null
  if (scalarCodes.length > 0) return scalarCodes[0]
  for (const key of NEWS_CODE_ARRAY_KEYS) {
    if (Array.isArray(obj[key])) {
      for (const v of obj[key]) {
        const hit = symbolFromEntityLike(v)
        if (hit) return hit
      }
    }
  }
  if (Array.isArray(obj.entities)) {
    for (const e of obj.entities) {
      const hit = symbolFromEntityLike(e)
      if (hit) return hit
    }
  }
  if (Array.isArray(obj.member_records)) {
    for (const rec of obj.member_records) {
      const hit = extractNewsEntrySymbol(rec)
      if (hit) return hit
    }
  }
  return null
}

function nonEmptyId(v: unknown): string | null {
  if (typeof v === 'string' && v.trim().length > 0) return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return null
}

/**
 * 只读证据引用透传：优先原样透传后端 `evidence_refs[]`；
 * 否则仅从后端已有的 `uid`/`id` 构造最小引用（附带当前 symbol 供上下文过滤），缺失固定 `[]`，绝不自造序号或哈希。
 */
export function buildNewsEntryEvidenceRefs(source: unknown, symbol: string, title?: unknown): readonly unknown[] {
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const obj = source as Record<string, unknown>
    if (Array.isArray(obj.evidence_refs)) return obj.evidence_refs
    const ownId = nonEmptyId(obj.uid) ?? nonEmptyId(obj.id)
    if (ownId !== null) {
      return [{ uid: ownId, symbol, ...(entryTextOrNull(title) ? { title: entryTextOrNull(title) } : {}) }]
    }
    if (Array.isArray(obj.member_records)) {
      const refs: Array<Record<string, unknown>> = []
      for (const rec of obj.member_records) {
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue
        const r = rec as Record<string, unknown>
        const rid = nonEmptyId(r.uid) ?? nonEmptyId(r.id)
        if (rid === null) continue
        const recSymbol = extractNewsEntrySymbol(r)
        if (recSymbol === null) continue
        const refAsOf = entryAsOfOrNull(r.as_of) ?? entryDateFromTimestamp(r.as_of) ?? entryDateFromTimestamp(r.pub_time)
        refs.push({
          uid: rid,
          symbol: recSymbol,
          ...(refAsOf !== null ? { as_of: refAsOf } : {}),
        })
      }
      if (refs.length > 0) return refs
    }
  }
  return []
}

export function buildMonitorEntryEvidenceRefs(ev: unknown, symbol: string, title?: unknown): readonly unknown[] {
  if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
    const obj = ev as Record<string, unknown>
    if (Array.isArray(obj.evidence_refs)) return obj.evidence_refs
    const uid = entryTextOrNull(obj.uid)
    if (uid !== null) {
      return [{ uid, symbol, ...(entryTextOrNull(title) ? { title: entryTextOrNull(title) } : {}) }]
    }
  }
  return []
}

export function buildEtfDrawerInput(
  item: { symbol: string; name?: string | null; kline_trade_date?: string | null },
  respMeta?: { kline_as_of_trade_date?: string | null; as_of_trade_date?: string | null } | null,
): DecisionDrawerOpenInput | null {
  const symbol = normalizeAshareSymbolCode(item.symbol)
  if (symbol === null) return null
  const asOf = entryAsOfOrNull(item.kline_trade_date)
    ?? entryAsOfOrNull(respMeta?.kline_as_of_trade_date)
    ?? entryAsOfOrNull(respMeta?.as_of_trade_date)
  return {
    symbol,
    name: entryTextOrNull(item.name),
    asOf,
    decisionCutoff: null,
    sourceSnapshotHash: null,
    barDataHash: null,
    adjustment: 'none',
    shareAsofMode: 'display_compat',
    evidenceRefs: [],
    sourceLabel: 'ETF 中心',
  }
}

export function buildNewsDrawerInput(item: Record<string, unknown>, sourceLabel = '金十资讯工作台 v2'): DecisionDrawerOpenInput | null {
  const symbol = extractNewsEntrySymbol(item)
  if (!symbol) return null
  const asOf = entryAsOfOrNull(item.as_of)
    ?? entryDateFromTimestamp(item.pub_time)
    ?? entryDateFromTimestamp(item.last_pub_time)
    ?? entryDateFromTimestamp(item.first_pub_time)
  const title = item.title ?? item.normalized_title ?? item.content
  return {
    symbol,
    name: entryTextOrNull(item.name),
    asOf,
    decisionCutoff: null,
    sourceSnapshotHash: null,
    barDataHash: null,
    adjustment: 'none',
    shareAsofMode: 'display_compat',
    evidenceRefs: buildNewsEntryEvidenceRefs(item, symbol, title),
    freshnessRaw: item.freshness_status,
    sourceLabel,
    isHistoricalView: asOf !== null && asOf !== todayCstDate(),
  }
}

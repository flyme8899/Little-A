/**
 * Wave UX-3 本机只读桥接（PR-UX3A）纯只读客户端 × Asia/Shanghai 交易日历四时段 × 强同源闸门。
 *
 * 契约来源：`backend/app/api/local_briefing.py` 与 `backend/app/services/local_briefing_bridge.py`（main@69ba0a53）。
 * - 仅 3 个纯 GET（quiet + AbortSignal），0 POST / 0 重算红榜 / 0 补零 / 0 把失败降级为 fresh；
 * - 强同源闸门严格对齐规范 §3.2：`bar_data_hash` 绝不替代 `source_snapshot_hash`，双 null 必阻断；
 * - 交易日历对齐 `backend/app/services/cn_trading_calendar.py`（2026–2027，窗外 fail-closed 落深度复盘）。
 */
import { ApiError, request } from '@/lib/api/core'
import {
  DEFAULT_UNAVAILABLE_REDLIST,
  isValidCheckedAt,
  type RedlistState,
  type RedlistStatus,
} from '@/components/ux/decisionDrawer/contract'

// ---------------------------------------------------------------------------
// 与后端 Pydantic 模型精确对齐的 TS 类型
// ---------------------------------------------------------------------------
export interface LocalBriefingStatusResponse {
  status: 'available' | 'unavailable'
  available_dates: string[]
  latest_date: string | null
  as_of: string | null
  checked_at: string
  query_snapshot_id: string | null
  source_snapshot_hash: string | null
  tier0_holdings_included: false
  reason_code: string
}

export interface LocalBriefingComparisonItem {
  report_date: string | null
  previous_trade_date: string | null
  gap_days: number | null
  as_of: string | null
  metric_key: string | null
  current_value: number | null
  previous_value: number | null
  delta: number | null
  unit: string | null
  comparison_status: string | null
  missing_reason: string | null
  source_ref: string | null
}

export interface LocalBriefingEtfQuote {
  symbol: string
  name: string | null
  pct_chg: number | null
  amount_yi: number | null
  vr_med20: number | null
  tail30_share_pct: number | null
}

export interface LocalBriefingRiskItem {
  symbol: string | null
  name: string | null
  severity: string | null
  status: string | null
  trigger: string
  event_time: string | null
  as_of: string | null
  evidence_ref: string | null
}

export interface LocalBriefingCandidateItem {
  symbol: string
  name: string | null
  pool: string | null
  line1: string | null
  line2: string | null
  close: number | null
  pct_chg: number | null
  evidence_refs: string[]
}

export interface LocalBriefingDailyResponse {
  status: 'available' | 'unavailable'
  reason_code: string
  date: string | null
  as_of: string | null
  checked_at: string
  query_snapshot_id: string | null
  source_snapshot_hash: string | null
  gap_days: number | null
  summary_lines: string[]
  previous_day_comparison: LocalBriefingComparisonItem[]
  etf_510300: LocalBriefingEtfQuote | null
  etf_510310: LocalBriefingEtfQuote | null
  risk_announcement_regulatory: LocalBriefingRiskItem[]
  risk_market_anomaly: LocalBriefingRiskItem[]
  selected_candidates: LocalBriefingCandidateItem[]
  markdown: string | null
  tier0_holdings_included: false
}

export interface LocalBriefingRedlistResponse {
  redlist_status: RedlistStatus
  redlist_version: string | null
  redlist_stale: boolean
  redlist_stale_reason: string | null
  as_of: string | null
  checked_at: string
  query_snapshot_id: string | null
  symbol: string
  decision_cutoff: string | null
  data_status: string
  source_snapshot_hash: string | null
  bar_data_hash: null
  tier0_holdings_included: false
}

export type LocalBriefingErrorKind = 'disabled' | 'forbidden' | 'offline' | 'unavailable'

/** 中文诚实降级文案（404 / 401 / 403 / 断网 / unavailable 共用，绝不伪装 fresh）。 */
export const LOCAL_BRIEFING_DEGRADED_TEXT = '本机盘后复盘桥接未启用或当前环境无本地复盘文件'

export function classifyLocalBriefingError(err: unknown): LocalBriefingErrorKind {
  const status = err instanceof ApiError
    ? err.status
    : (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : null)
  if (status === 404) return 'disabled'
  if (status === 401 || status === 403) return 'forbidden'
  if (status === 0 || status === null) return 'offline'
  return 'unavailable'
}

export function fetchLocalBriefingStatus(signal?: AbortSignal): Promise<LocalBriefingStatusResponse> {
  return request<LocalBriefingStatusResponse>('/api/local-briefing/status', { method: 'GET', signal, quiet: true })
}

export function fetchLocalBriefingDaily(date?: string | null, signal?: AbortSignal): Promise<LocalBriefingDailyResponse> {
  const qs = date ? `?date=${encodeURIComponent(date)}` : ''
  return request<LocalBriefingDailyResponse>(`/api/local-briefing/daily${qs}`, { method: 'GET', signal, quiet: true })
}

export function fetchLocalBriefingRedlist(symbol: string, date?: string | null, signal?: AbortSignal): Promise<LocalBriefingRedlistResponse> {
  const params = new URLSearchParams()
  params.set('symbol', symbol)
  if (date) params.set('date', date)
  return request<LocalBriefingRedlistResponse>(`/api/local-briefing/redlist?${params.toString()}`, { method: 'GET', signal, quiet: true })
}

// ---------------------------------------------------------------------------
// Asia/Shanghai 2026–2027 交易日历（与 cn_trading_calendar.py 完全一致）与四时段
// ---------------------------------------------------------------------------
export const CN_CALENDAR_COVERAGE_START = '2026-01-01'
export const CN_CALENDAR_COVERAGE_END = '2027-12-31'

/** 2026 年 19 天 + 2027 年 18 天落在周一至周五的官方休市日（周末恒休市不重复列入）。 */
export const CN_WEEKDAY_HOLIDAYS: readonly string[] = Object.freeze([
  '2026-01-01', '2026-01-02',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23',
  '2026-04-06',
  '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19',
  '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
  '2027-01-01',
  '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12',
  '2027-04-05',
  '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
])

const HOLIDAY_SET = new Set<string>(CN_WEEKDAY_HOLIDAYS)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function isStrictIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value
}

/** 与后端 `is_cn_trading_day_offline` 对齐：true/false，窗外返回 null（绝不外推）。 */
export function isCnTradingDayOffline(dateStr: string): boolean | null {
  if (!isStrictIsoDate(dateStr)) return null
  if (dateStr < CN_CALENDAR_COVERAGE_START || dateStr > CN_CALENDAR_COVERAGE_END) return null
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay()
  if (dow === 0 || dow === 6) return false
  return !HOLIDAY_SET.has(dateStr)
}

export type Ux3MarketPeriod = 'pre_market' | 'intraday' | 'post_market' | 'deep_review'

export const UX3_PERIOD_LABELS: Readonly<Record<Ux3MarketPeriod, string>> = Object.freeze({
  pre_market: '盘前准备',
  intraday: '盘中看盘',
  post_market: '盘后复盘',
  deep_review: '深度复盘',
})

export const UX3_PERIOD_ORDER: readonly Ux3MarketPeriod[] = Object.freeze(['pre_market', 'intraday', 'post_market', 'deep_review'])

export interface ShanghaiClockParts {
  readonly date: string
  readonly secondsOfDay: number
  readonly hhmm: string
}

/** 将任意 Date 转为 Asia/Shanghai 的日期与当日秒数（与运行机器本地时区无关）。 */
export function toShanghaiClockParts(now: Date): ShanghaiClockParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const pick = (t: string) => parts.find(p => p.type === t)?.value ?? '00'
  const hh = pick('hour') === '24' ? '00' : pick('hour')
  const mm = pick('minute')
  const ss = pick('second')
  return {
    date: `${pick('year')}-${pick('month')}-${pick('day')}`,
    secondsOfDay: Number(hh) * 3600 + Number(mm) * 60 + Number(ss),
    hhmm: `${hh}:${mm}`,
  }
}

/**
 * 四时段判定（CST 非重叠半开区间 + 交易日历）：
 * - 非交易日 / 周末 / 法定节假日 / 日历窗外：一律 `deep_review`（绝不落盘中）；
 * - 交易日：`[08:30, 09:30)` pre_market、`[09:30, 15:00)` intraday、`[15:00, 18:30)` post_market、其余 deep_review。
 */
export function resolveUx3MarketPeriod(now: Date): Ux3MarketPeriod {
  const cst = toShanghaiClockParts(now)
  if (isCnTradingDayOffline(cst.date) !== true) return 'deep_review'
  const s = cst.secondsOfDay
  if (s >= 8 * 3600 + 30 * 60 && s < 9 * 3600 + 30 * 60) return 'pre_market'
  if (s >= 9 * 3600 + 30 * 60 && s < 15 * 3600) return 'intraday'
  if (s >= 15 * 3600 && s < 18 * 3600 + 30 * 60) return 'post_market'
  return 'deep_review'
}

/** 缺值显示「暂无」：null / undefined / 非有限数一律「暂无」，绝不补 0。 */
export function formatNullableMetric(value: number | null | undefined, digits = 2, suffix = ''): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '暂无'
  return `${value.toFixed(digits)}${suffix}`
}

// ---------------------------------------------------------------------------
// 强同源红榜核验闸门（规范 §3.2）
// ---------------------------------------------------------------------------
export const UX3_SAME_SOURCE_FAIL_TEXT = '无法完成同源核验'

export type Ux3RedlistGateCode =
  | 'ok'
  | 'source_mismatch_or_missing'
  | 'redlist_unavailable'

export interface Ux3DrawerRedlistContext {
  readonly symbol?: string | null
  readonly as_of?: string | null
  readonly decision_cutoff?: string | null
  readonly data_status?: string | null
  readonly source_snapshot_hash?: string | null
  /** 仅原样传给 UX-2 既有 ctx 核对，绝不参与替代 source_snapshot_hash。 */
  readonly bar_data_hash?: string | null
}

export interface Ux3RedlistGateResult {
  readonly allowed: boolean
  readonly code: Ux3RedlistGateCode
  readonly reasons: readonly string[]
  readonly message: string | null
}

/** 严格非空且无首尾空白：含前导/尾随空白一律判非法（原样返回不篡改）。 */
function strictToken(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 && v === v.trim() ? v : null
}

/** 合法同源哈希：原始串严格 64 位十六进制 SHA-256（含首尾空白一律判格式非法拒收，逐字节 ===）。 */
export function validSourceSnapshotHash(v: unknown): string | null {
  if (typeof v !== 'string') return null
  return /^[0-9a-fA-F]{64}$/.test(v) ? v : null
}

/** 严格 ISO8601 时间戳且时区固定 +08:00（与后端 PR-UX3A `_valid_iso_plus8` 对齐；拒 Z / 无时区 / 垃圾串）。 */
export function isValidIsoPlus8(value: unknown): value is string {
  return isValidCheckedAt(value) && /\+08:00$/.test(value)
}

const VALID_DATA_STATUSES = new Set(['ok', 'fresh', 'ready'])

/**
 * §3.2 必要且充分强同源闸门（纯函数，唯一判定来源）：
 * 1) 双边 source_snapshot_hash 均非空合法且逐字节原样相等（===，绝不去空白）；
 * 2) 双边 as_of / symbol / decision_cutoff 非空且完全一致，双边数据状态均有效（ok/fresh/ready）且一致；
 * 3) redlist_stale === false 且 redlist_status ∈ {on_redlist, not_on_redlist}；
 * 另：not_on_redlist 缺 query_snapshot_id/checked_at 或 on_redlist 缺 redlist_version 同样阻断。
 */
export function evaluateUx3RedlistSameSourceGate(
  drawer: Ux3DrawerRedlistContext | null | undefined,
  redlist: unknown,
): Ux3RedlistGateResult {
  const reasons: string[] = []
  const d = drawer ?? {}

  const raw = redlist && typeof redlist === 'object' && !Array.isArray(redlist)
    ? (redlist as Record<string, unknown>)
    : null

  // 1. source_snapshot_hash 独立核验（绝不读 bar_data_hash 兜底；双 null 同样失败）
  const dHash = validSourceSnapshotHash(d.source_snapshot_hash)
  const rHash = raw ? validSourceSnapshotHash(raw.source_snapshot_hash) : null
  const hashesOk = dHash !== null && rHash !== null && dHash === rHash
  if (!hashesOk) {
    reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：source_snapshot_hash 缺失、格式非法或两边不一致（严禁双 null 或 bar_data_hash 替代）`)
  }

  // 2. 标的、as_of、decision_cutoff 与数据状态：非空 + 完全一致
  const dSymbol = strictToken(d.symbol)
  const rSymbol = raw ? strictToken(raw.symbol) : null
  if (!dSymbol || !rSymbol || dSymbol !== rSymbol) {
    reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：两边 symbol 非空一致性不满足`)
  }
  const dAsOf = strictToken(d.as_of)
  const rAsOf = raw ? strictToken(raw.as_of) : null
  if (!dAsOf || !rAsOf || dAsOf !== rAsOf) {
    reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：两边 as_of 非空一致性不满足`)
  }
  const dCutoff = isValidIsoPlus8(d.decision_cutoff) ? d.decision_cutoff : null
  const rCutoff = raw && isValidIsoPlus8(raw.decision_cutoff) ? raw.decision_cutoff : null
  if (!dCutoff || !rCutoff || dCutoff !== rCutoff) {
    reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：两边 decision_cutoff 缺失、非严格 +08:00 ISO8601 或不一致`)
  }
  const dStatus = strictToken(d.data_status)
  const rStatus = raw ? strictToken(raw.data_status) : null
  if (
    !dStatus || !rStatus || dStatus !== rStatus
    || !VALID_DATA_STATUSES.has(dStatus) || !VALID_DATA_STATUSES.has(rStatus)
  ) {
    reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：两边数据状态非 ok/fresh/ready 或不一致`)
  }

  // 3. 红榜状态与过期状态
  const rRedlistStatus = raw ? raw.redlist_status : undefined
  if (rRedlistStatus === 'redlist_unavailable') {
    reasons.push('红榜数据不可用（redlist_unavailable），步骤 3 严格阻断')
  } else if (rRedlistStatus !== 'on_redlist' && rRedlistStatus !== 'not_on_redlist') {
    reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：红榜状态非法或缺失`)
  }

  if (raw && raw.redlist_stale !== false) {
    if (raw.redlist_stale === true) {
      reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：红榜快照已过期（redlist_stale=true），步骤 3 阻断`)
    } else {
      reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：redlist_stale 非布尔 false，fail-closed 阻断`)
    }
  }

  if (raw && rRedlistStatus === 'not_on_redlist') {
    if (strictToken(raw.query_snapshot_id) === null || !isValidCheckedAt(raw.checked_at)) {
      reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：not_on_redlist 缺少有效 query_snapshot_id 或 checked_at`)
    }
  }
  if (raw && rRedlistStatus === 'on_redlist') {
    if (strictToken(raw.redlist_version) === null) {
      reasons.push(`${UX3_SAME_SOURCE_FAIL_TEXT}：on_redlist 缺少 redlist_version`)
    }
  }

  if (reasons.length === 0) {
    return Object.freeze({ allowed: true, code: 'ok' as const, reasons: Object.freeze([]), message: null })
  }
  const code: Ux3RedlistGateCode = rRedlistStatus === 'redlist_unavailable' && hashesOk
    ? 'redlist_unavailable'
    : 'source_mismatch_or_missing'
  return Object.freeze({ allowed: false, code, reasons: Object.freeze(reasons), message: reasons[0] })
}

/**
 * 单向只读适配到 UX-2 `RedlistState`：
 * - 未通过强同源闸门：返回 `redlist_unavailable`（UX-2 `evaluateRedlistGate` 双保险必阻断步 3），
 *   并在 `redlist_stale_reason` 携带「无法完成同源核验」供抽屉既有字段展示；
 * - 通过强同源闸门：原样输出真实红榜字段供 UX-2 再做自身 4 项核对（绝不绕过 UX-2 门）。
 */
export function adaptUx3RedlistForDrawer(
  drawer: Ux3DrawerRedlistContext | null | undefined,
  redlist: unknown,
): { state: RedlistState; gate: Ux3RedlistGateResult } {
  const gate = evaluateUx3RedlistSameSourceGate(drawer, redlist)
  if (!gate.allowed || !redlist || typeof redlist !== 'object') {
    return {
      state: Object.freeze({
        ...DEFAULT_UNAVAILABLE_REDLIST,
        redlist_stale_reason: gate.message ?? `${UX3_SAME_SOURCE_FAIL_TEXT}（source_mismatch_or_missing）`,
      }),
      gate,
    }
  }
  const r = redlist as Record<string, unknown>
  return {
    state: Object.freeze({
      redlist_status: r.redlist_status as RedlistStatus,
      redlist_version: strictToken(r.redlist_version),
      redlist_stale: false,
      redlist_stale_reason: null,
      query_snapshot_id: strictToken(r.query_snapshot_id),
      checked_at: typeof r.checked_at === 'string' ? r.checked_at : null,
      symbol: strictToken(r.symbol),
      as_of: strictToken(r.as_of),
      source_snapshot_hash: validSourceSnapshotHash(r.source_snapshot_hash),
      // 红榜源真实 bar_data_hash 固定 null（后端 PR-UX3A 契约），绝不从 drawer 抄写 K 线哈希。
      bar_data_hash: null,
    }),
    gate,
  }
}

/** 从 `DecisionDrawerOpenInput` 派生抽屉侧强同源上下文（不编造 decision_cutoff 或 data_status）。 */
export function buildDrawerRedlistContextFromInput(input: {
  readonly symbol?: string | null
  readonly asOf?: string | null
  readonly decisionCutoff?: string | null
  readonly sourceSnapshotHash?: string | null
  readonly barDataHash?: string | null
  readonly freshnessRaw?: unknown
}): Ux3DrawerRedlistContext {
  let dataStatus: string | null = null
  if (typeof input.freshnessRaw === 'string' && VALID_DATA_STATUSES.has(input.freshnessRaw)) {
    dataStatus = input.freshnessRaw
  } else if (input.freshnessRaw === 'live') {
    dataStatus = 'fresh'
  }
  return {
    symbol: input.symbol ?? null,
    as_of: input.asOf ?? null,
    decision_cutoff: input.decisionCutoff ?? null,
    data_status: dataStatus,
    source_snapshot_hash: input.sourceSnapshotHash ?? null,
    bar_data_hash: input.barDataHash ?? null,
  }
}

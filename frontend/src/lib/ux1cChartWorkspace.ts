/**
 * Wave UX-1C 图表工作区核心纯逻辑（PR-UX1C-core，模块 A–B–C）。
 *
 * 边界（冻结规范 ux1c-chart-workspace-exec-spec-v1.md）：
 * - 100% 纯函数 / 纯前端只读：不读写 window.location、localStorage / sessionStorage、不发任何 HTTP。
 * - 静态周期 capability allowlist：仅声明 main@f678a514 后端真实存在契约的周期；
 *   未支持周期本地标 `unavailable + unsupported_interval`，0 发 HTTP，严禁前端聚合。
 *   （后端真实契约：GET /api/kline/daily（含 adjustment）、GET /api/kline/minute（仅 symbol/date/live，
 *   不接受 adjustment / as_of 查询参数）、GET /api/kline/{symbol}/rollup（week/month，含
 *   adjustment / as_of / exclude_provisional）。5m / 15m / 60m 无任何聚合端点。）
 * - 三态严格互斥：unavailable / stale / 空数据原因严禁互相替代。
 * - 双哈希隔离：source_snapshot_hash 与 bar_data_hash 缺失均为严格 null，禁空串、禁互填。
 * - 观察计划位排除 archived / superseded / strict_pit / 跨 as_of 错配；事件证据锚点
 *   严格经 B-02 resolveChartNavigationTarget 6 元组校验，缺 source_snapshot_hash 或跨日
 *   stale 诚实标 unavailable / 过期，绝不猜坐标。
 * - 快捷键不抢焦点红线：defaultPrevented / 输入类焦点 / Ctrl|Meta|Alt / 高层浮层打开一律静默跳过。
 */

import { resolveChartNavigationTarget, type ChartNavigationTarget } from '@/lib/chartNavigationContract'
import { ApiError } from '@/lib/api/core'

// ===== 开关 URL 参数（显式 0 永久优先） =====

export const UX1C_CHART_WORKSPACE_URL_PARAMS = [
  'chart_workspace',
  'tf-ui-v9-chart-workspace',
] as const

/**
 * 读取 UX-1C 图表工作区 URL 显式覆盖（三个参数任一参与）。
 * - 任一参数任一值显式 `0`（精确字面量）→ `false`（显式关闭永久优先，压过一切 `1` 与存储偏好）；
 * - 全部无 `0` 且至少一参数显式 `1` → `true`；
 * - 非法值（true / yes / 2 / 空串 / 乱码等）一律忽略；全部非法或未出现 → `null`（回落存储偏好）。
 */
export function readUx1cWorkspaceUrlParam(search: string): boolean | null {
  const params = new URLSearchParams(search)
  let sawOn = false
  for (const name of [...UX1C_CHART_WORKSPACE_URL_PARAMS, 'chart_ws']) {
    const values = params.getAll(name)
    for (const value of values) {
      if (value === '0') return false
      if (value === '1') sawOn = true
    }
  }
  return sawOn ? true : null
}

/** 仅剥离 UX-1C 两个显式 URL 参数与既有 chart_ws，保留 pathname 之外其它 query 与 hash。 */
export function stripUx1cWorkspaceParams(search: string): string {
  const next = new URLSearchParams(search)
  for (const name of UX1C_CHART_WORKSPACE_URL_PARAMS) next.delete(name)
  next.delete('chart_ws')
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

/**
 * UX-1C 图表工作区最终生效值（纯函数）：
 * 三个 URL 参数（chart_workspace / tf-ui-v9-chart-workspace / chart_ws）任一显式 `0` → false（永久优先）；
 * 全部无 `0` 且任一合法 `1` → true；否则回落既有 resolveChartV9Enabled 语义：
 * 合法 `chart_ws` > session 预览 > localStorage 偏好 > 默认 false（本函数内联该回落链）。
 * `localPref` / `sessionPreview` 由调用方注入（遵守 localStorage 集中存储 lint 规则）。
 */
export function resolveUx1cChartWorkspaceEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const explicit = readUx1cWorkspaceUrlParam(search)
  if (explicit !== null) return explicit
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

// ===== 周期与静态 capability allowlist =====

export type Ux1cWorkspaceInterval = '1m' | '5m' | '15m' | '60m' | 'day' | 'week' | 'month'

/** 快捷键 1–7 对应周期（规范模块 A）。 */
export const UX1C_WORKSPACE_INTERVALS: readonly Ux1cWorkspaceInterval[] = [
  '1m', '5m', '15m', '60m', 'day', 'week', 'month',
] as const

export const UX1C_INTERVAL_LABELS_ZH: Readonly<Record<Ux1cWorkspaceInterval, string>> = Object.freeze({
  '1m': '1分',
  '5m': '5分',
  '15m': '15分',
  '60m': '60分',
  day: '日K',
  week: '周K',
  month: '月K',
})

export const UX1C_SHORTCUT_INTERVAL_KEYS: Readonly<Record<string, Ux1cWorkspaceInterval>> = Object.freeze({
  '1': '1m',
  '2': '5m',
  '3': '15m',
  '4': '60m',
  '5': 'day',
  '6': 'week',
  '7': 'month',
})

/**
 * 静态周期能力白名单（仅声明 main@f678a514 后端真实存在契约的周期）：
 * - `day` → GET /api/kline/daily（接受 adjustment，不接受 as_of / share_asof_mode）；
 * - `1m` → GET /api/kline/minute（仅 symbol / date / live；不接受 adjustment / as_of 查询参数）；
 * - `week` / `month` → GET /api/kline/{symbol}/rollup（period / adjustment / as_of / exclude_provisional）；
 * - `5m` / `15m` / `60m` → 后端无任何聚合端点契约：本地 unavailable + unsupported_interval，0 发 HTTP，
 *   严禁前端把 1m 静默聚合成未承诺周期。
 */
export type Ux1cIntervalCapability =
  | { readonly supported: true; readonly endpoint: 'daily' | 'minute' | 'rollup' }
  | { readonly supported: false; readonly reason: 'unsupported_interval' }

export const UX1C_INTERVAL_CAPABILITY_ALLOWLIST: Readonly<Record<Ux1cWorkspaceInterval, Ux1cIntervalCapability>> = Object.freeze({
  '1m': { supported: true, endpoint: 'minute' },
  '5m': { supported: false, reason: 'unsupported_interval' },
  '15m': { supported: false, reason: 'unsupported_interval' },
  '60m': { supported: false, reason: 'unsupported_interval' },
  day: { supported: true, endpoint: 'daily' },
  week: { supported: true, endpoint: 'rollup' },
  month: { supported: true, endpoint: 'rollup' },
})

export function ux1cIntervalCapability(interval: Ux1cWorkspaceInterval): Ux1cIntervalCapability {
  return UX1C_INTERVAL_CAPABILITY_ALLOWLIST[interval]
}

/** 已支持周期返回真实端点类别；未支持周期返回 null（严禁据此发请求）。 */
export function ux1cSupportedEndpoint(interval: Ux1cWorkspaceInterval): 'daily' | 'minute' | 'rollup' | null {
  const cap = UX1C_INTERVAL_CAPABILITY_ALLOWLIST[interval]
  return cap.supported ? cap.endpoint : null
}

// ===== 显式中文原因枚举（unavailable / stale / 空数据 三态严格互斥） =====

export type Ux1cChartUnavailableReason =
  | 'unsupported_interval'
  | 'minute_adjustment_unsupported'
  | 'history_minute_unavailable'
  | 'strict_pit_daily_unsupported'
  | 'invalid_as_of_local'
  | 'empty_bars'
  | 'forbidden'
  | 'invalid_params'
  | 'fetch_failed'
  | 'source_not_configured'

export type Ux1cChartStaleReason = 'cross_day_stale' | 'response_stale'

export const UX1C_UNAVAILABLE_REASON_MESSAGES_ZH: Readonly<Record<Ux1cChartUnavailableReason, string>> = Object.freeze({
  unsupported_interval: '该周期后端未提供接口契约，已本地标记不可用，未发任何请求，也未做前端聚合。',
  minute_adjustment_unsupported: '分钟线接口不支持该复权口径，已按不可用诚实展示，未静默降级到其他周期。',
  history_minute_unavailable: '该历史时点的分钟数据不可用，已按不可用诚实展示，未回退日K或伪造补齐。',
  strict_pit_daily_unsupported: 'strict_pit 模式下历史日K接口契约不可用，已本地拦截，未发任何请求，也未回退其他口径。',
  invalid_as_of_local: '历史时点参数非法（非真实公历日期），已本地拦截，未发任何请求。',
  empty_bars: '接口返回为空数据集，已按空数据诚实展示，未回退其他周期。',
  forbidden: '接口返回 403 无权限，已按不可用诚实展示，未回退其他数据源。',
  invalid_params: '接口返回 422 参数非法，已按原样错误展示，未静默降级或重发。',
  fetch_failed: '接口请求失败，已按不可用诚实展示，未回退其他数据源。',
  source_not_configured: '该叠加层数据源未配置，已按诚实缺值展示，未伪造数据。',
})

export const UX1C_STALE_REASON_MESSAGES_ZH: Readonly<Record<Ux1cChartStaleReason, string>> = Object.freeze({
  cross_day_stale: '数据来自其他交易日，与当前视图时点不一致，已标注过期，未替代当前时点数据。',
  response_stale: '接口返回值与请求时点不一致（延迟/过期），已按过期诚实展示，未当作最新数据。',
})

export type Ux1cChartLoadState =
  | { readonly kind: 'unavailable'; readonly reason: Ux1cChartUnavailableReason; readonly message_zh: string }
  | { readonly kind: 'stale'; readonly reason: Ux1cChartStaleReason; readonly message_zh: string }
  | { readonly kind: 'empty'; readonly reason: 'empty_bars'; readonly message_zh: string }
  | { readonly kind: 'ready' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'aborted' }

function unavailableState(reason: Ux1cChartUnavailableReason): Ux1cChartLoadState {
  return Object.freeze({ kind: 'unavailable', reason, message_zh: UX1C_UNAVAILABLE_REASON_MESSAGES_ZH[reason] })
}

function staleState(reason: Ux1cChartStaleReason): Ux1cChartLoadState {
  return Object.freeze({ kind: 'stale', reason, message_zh: UX1C_STALE_REASON_MESSAGES_ZH[reason] })
}

/** HTTP / 传输错误 → 显式中文原因（403→forbidden、422→invalid_params、中止→aborted、其余→fetch_failed）。 */
export function classifyUx1cFetchError(error: unknown): Ux1cChartLoadState {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return Object.freeze({ kind: 'aborted' })
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return Object.freeze({ kind: 'aborted' })
  }
  if (error instanceof ApiError) {
    if (error.status === 403) return unavailableState('forbidden')
    if (error.status === 422) return unavailableState('invalid_params')
    return unavailableState('fetch_failed')
  }
  return unavailableState('fetch_failed')
}

/**
 * 分钟接口不接受 adjustment / as_of 查询参数的前置判定（不满足 → 本地 unavailable，0 发 HTTP）。
 * strict_pit 分钟契约不存在：shareAsofMode === 'strict_pit' 时同样本地 unavailable，0 发 HTTP。
 */
export function isUx1cMinuteRequestPermitted(
  adjustment: 'none' | 'forward',
  asOf: string | null,
  shareAsofMode?: 'display_compat' | 'strict_pit' | null,
): { permitted: boolean; reason: Ux1cChartUnavailableReason | null } {
  if (adjustment !== 'none') return { permitted: false, reason: 'minute_adjustment_unsupported' }
  if (shareAsofMode === 'strict_pit') return { permitted: false, reason: 'history_minute_unavailable' }
  // as_of 仅作为历史 `date` 查询口径使用（display_compat）；strict_pit 分钟契约不存在。
  void asOf
  return { permitted: true, reason: null }
}

/**
 * 分钟响应三态归类：stale（返回日期与请求日期不一致）严格区分于 empty（空集）与 unavailable。
 * @param requestedDate 请求口径日期（null = 最新交易日）
 */
export function classifyUx1cMinuteResponse(
  payload: { rows?: unknown; date?: unknown },
  requestedDate: string | null,
): Ux1cChartLoadState {
  const rows = Array.isArray(payload.rows) ? payload.rows : []
  if (rows.length === 0) {
    return Object.freeze({ kind: 'empty', reason: 'empty_bars', message_zh: UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.empty_bars })
  }
  const returnedDate = typeof payload.date === 'string' ? payload.date.slice(0, 10) : null
  if (requestedDate !== null && returnedDate !== null && returnedDate < requestedDate) {
    return staleState('response_stale')
  }
  return Object.freeze({ kind: 'ready' })
}

/** rollup 响应空集归类（临时桶不算空集，由 has_provisional_bar 独立角标表达）。 */
export function classifyUx1cRollupResponse(payload: { bars?: unknown }): Ux1cChartLoadState {
  const bars = Array.isArray(payload.bars) ? payload.bars : []
  if (bars.length === 0) {
    return Object.freeze({ kind: 'empty', reason: 'empty_bars', message_zh: UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.empty_bars })
  }
  return Object.freeze({ kind: 'ready' })
}

// ===== 双哈希隔离 =====

export interface Ux1cDualHash {
  readonly source_snapshot_hash: string | null
  readonly bar_data_hash: string | null
}

/**
 * 双哈希严格隔离：缺失 / 空串 / 空白一律严格 `null`；两者绝不互填。
 * （周/月 rollup 响应的 `source_snapshot_hash` 上游已严格锁 null，仅透出 bar_data_hash。）
 */
export function isolateUx1cDualHash(input: {
  source_snapshot_hash?: unknown
  bar_data_hash?: unknown
}): Ux1cDualHash {
  const pick = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value : null
  return Object.freeze({
    source_snapshot_hash: pick(input.source_snapshot_hash),
    bar_data_hash: pick(input.bar_data_hash),
  })
}

// ===== 模块 C：观察计划位（只读）资格过滤 =====

export type Ux1cWatchPlanExclusionReason =
  | 'missing_field'
  | 'invalid_price'
  | 'archived'
  | 'superseded'
  | 'strict_pit'
  | 'as_of_mismatch'
  | 'symbol_mismatch'

export interface Ux1cWatchPlan {
  readonly plan_id: string
  readonly symbol: string
  readonly price: number
  readonly as_of: string | null
  readonly share_asof_mode: string | null
  readonly status: string
}

export interface Ux1cWatchPlanFilterResult {
  readonly eligible: readonly Ux1cWatchPlan[]
  readonly excluded: ReadonlyArray<{ readonly plan_id: string; readonly reason: Ux1cWatchPlanExclusionReason }>
  /** 历史只读视图下与视图 as_of 跨日的合格计划（展示时必须带中文 stale 标签）。 */
  readonly staleInHistoryView: readonly Ux1cWatchPlan[]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 观察计划位资格过滤（纯只读零写入）：
 * - 当日交互模式（viewAsOf === null）：排除 archived / superseded / strict_pit /
 *   跨 as_of 错配（计划绑定历史日期）；
 * - 历史只读视图（viewAsOf 非空）：同上排除项仍然排除；计划 as_of 与视图 as_of 跨日不一致的
 *   合格计划进入 staleInHistoryView（展示必须带「跨日过期」中文提示），绝不冒充当日计划。
 */
export function filterUx1cWatchPlans(
  plans: readonly unknown[],
  view: { readonly symbol: string; readonly viewAsOf: string | null },
): Ux1cWatchPlanFilterResult {
  const eligible: Ux1cWatchPlan[] = []
  const excluded: { plan_id: string; reason: Ux1cWatchPlanExclusionReason }[] = []
  const staleInHistoryView: Ux1cWatchPlan[] = []
  for (const raw of plans) {
    if (typeof raw !== 'object' || raw === null) {
      excluded.push({ plan_id: '', reason: 'missing_field' })
      continue
    }
    const plan = raw as Record<string, unknown>
    const planId = typeof plan.plan_id === 'string' && plan.plan_id.trim().length > 0 ? plan.plan_id : ''
    if (!planId) {
      excluded.push({ plan_id: '', reason: 'missing_field' })
      continue
    }
    const planSymbol = typeof plan.symbol === 'string' ? plan.symbol.trim() : ''
    if (planSymbol !== view.symbol) {
      excluded.push({ plan_id: planId, reason: 'symbol_mismatch' })
      continue
    }
    if (!isFiniteNumber(plan.price)) {
      excluded.push({ plan_id: planId, reason: 'invalid_price' })
      continue
    }
    if (plan.status === 'archived') {
      excluded.push({ plan_id: planId, reason: 'archived' })
      continue
    }
    if (plan.status === 'superseded') {
      excluded.push({ plan_id: planId, reason: 'superseded' })
      continue
    }
    if (plan.share_asof_mode === 'strict_pit') {
      excluded.push({ plan_id: planId, reason: 'strict_pit' })
      continue
    }
    const planAsOf = typeof plan.as_of === 'string' && plan.as_of.trim().length > 0 ? plan.as_of : null
    // 历史视图下 as_of=null 的「当前」观察计划不属于该历史时点，显式排除（不冒充历史计划）
    if (view.viewAsOf !== null && planAsOf === null) {
      excluded.push({ plan_id: planId, reason: 'as_of_mismatch' })
      continue
    }
    if (view.viewAsOf === null && planAsOf !== null) {
      excluded.push({ plan_id: planId, reason: 'as_of_mismatch' })
      continue
    }
    const normalized: Ux1cWatchPlan = Object.freeze({
      plan_id: planId,
      symbol: planSymbol,
      price: plan.price,
      as_of: planAsOf,
      share_asof_mode: typeof plan.share_asof_mode === 'string' ? plan.share_asof_mode : null,
      status: typeof plan.status === 'string' ? plan.status : '',
    })
    if (view.viewAsOf !== null && planAsOf !== null && planAsOf !== view.viewAsOf) {
      staleInHistoryView.push(normalized)
      continue
    }
    eligible.push(normalized)
  }
  return Object.freeze({ eligible: Object.freeze(eligible), excluded: Object.freeze(excluded), staleInHistoryView: Object.freeze(staleInHistoryView) })
}

// ===== 模块 C：事件证据锚点（B-02 6 元组门禁 + 跨日 stale） =====

export type Ux1cEventAnchorState =
  | { readonly status: 'ready'; readonly target: ChartNavigationTarget }
  | { readonly status: 'stale'; readonly message_zh: string; readonly target: null }
  | { readonly status: 'unavailable'; readonly reason_code: string; readonly message_zh: string; readonly target: null }

/**
 * 事件证据锚点校验：严格走 B-02 `resolveChartNavigationTarget` 6 元组；
 * 任一字段缺失/非法（含 source_snapshot_hash === null）→ unavailable（全中文，不猜坐标）；
 * 6 元组合法但标的与当前视图不一致 → unavailable（异标锚点拒绝绘制，不猜坐标）；
 * 6 元组合法但 as_of（或 bar_time 日期段）与当前视图时点跨日不一致 → stale 过期提示。
 */
export function classifyUx1cEventAnchor(
  input: unknown,
  view: { readonly symbol: string; readonly viewAsOf: string | null },
): Ux1cEventAnchorState {
  const resolved = resolveChartNavigationTarget(input)
  if (resolved.status === 'unavailable') {
    return Object.freeze({
      status: 'unavailable',
      reason_code: resolved.reason_code,
      message_zh: resolved.message_zh,
      target: null,
    })
  }
  const target = resolved.target
  // 异标锚点拒绝绘制：绝不把 A 标的锚点画到 B 标的主图上
  if (target.symbol !== view.symbol) {
    return Object.freeze({
      status: 'unavailable',
      reason_code: 'symbol_mismatch',
      message_zh: '事件锚点标的不匹配，已拒绝绘制，未猜坐标。',
      target: null,
    })
  }
  const anchorAsOf = target.as_of
  const anchorDate = target.bar_time.slice(0, 10)
  // 所有视图（含当日 viewAsOf=null）先校验锚点内部一致性：as_of 必须等于 bar_time 日期段
  if (anchorAsOf !== anchorDate) {
    return Object.freeze({
      status: 'stale',
      message_zh: `${UX1C_STALE_REASON_MESSAGES_ZH.cross_day_stale}`,
      target: null,
    })
  }
  if (view.viewAsOf !== null && anchorAsOf !== view.viewAsOf) {
    return Object.freeze({
      status: 'stale',
      message_zh: `${UX1C_STALE_REASON_MESSAGES_ZH.cross_day_stale}`,
      target: null,
    })
  }
  void anchorDate
  return Object.freeze({ status: 'ready', target })
}

// ===== 模块 A：受控快捷键防抢焦点红线 =====

const FOCUSABLE_EDIT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

export interface Ux1cShortcutEventLike {
  readonly defaultPrevented: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly target: unknown
}

/** 高层弹窗/抽屉/命令面板打开时静默跳过（调用方传入浮层打开状态）。 */
export function shouldHandleUx1cShortcut(event: Ux1cShortcutEventLike, overlayOpen: boolean): boolean {
  if (event.defaultPrevented) return false
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  if (overlayOpen) return false
  const target = event.target
  if (target && typeof (target as HTMLElement).tagName === 'string') {
    const el = target as HTMLElement
    if (FOCUSABLE_EDIT_TAGS.has(el.tagName)) return false
    if (el.isContentEditable) return false
  }
  return true
}

// ===== 模块 A：切票唯一行上下文（重复 symbol 防串票） =====

/** 列表行上下文：以唯一行索引（而非 symbol 字符串）定位，重复 symbol 行互不串票。 */
export interface Ux1cSymbolRowContext {
  readonly rowIndex: number
  readonly symbol: string
}

export function assertUx1cRowContextMatches(
  committed: Ux1cSymbolRowContext,
  current: Ux1cSymbolRowContext,
): boolean {
  return committed.rowIndex === current.rowIndex && committed.symbol === current.symbol
}

/**
 * 叠加层响应提交守卫（模块 A 三重门）：已中止 / 非当前 seq（晚到响应）/ 行上下文不匹配，
 * 任一不满足即物理丢弃。导出纯函数以便变异自证单测独立锁定每一道门。
 */
export function canCommitUx1cOverlayResponse(input: {
  readonly aborted: boolean
  readonly isCurrentSeq: boolean
  readonly rowMatches: boolean
}): boolean {
  return input.aborted === false && input.isCurrentSeq === true && input.rowMatches === true
}

// ===== 严格有限数字解析（P2-4：null/undefined/''/boolean/NaN/Infinity 一律拒收） =====

/**
 * 仅接受有限 number 或非空数字字符串；其余（含 null/undefined/空串/布尔/NaN/Infinity）
 * 一律返回 null，调用方据此跳过该行，绝不 Number(null) 伪造成 0 价蜡烛。
 */
export function parseUx1cFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

// ===== 事件锚点按周期精确匹配（P3-6 + P3-2 分钟时间戳规范化） =====

/**
 * 分钟时间戳规范化（P3-2）：兼容空格与 'T' 分隔、有无秒数、带 Z / +08:00 / 合法时区偏移；
 * 带时区一律换算为 Asia/Shanghai（+08:00）口径；无时区按 CST 本地分钟处理。
 * 输出 'YYYY-MM-DD HH:MM'；非法时间返回 null。
 */
export function ux1cNormalizeMinuteStamp(raw: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(raw.trim())
  if (!m) return null
  const [, y, mo, d, hh, mm, ss, tz] = m
  const p = (n: number): string => String(n).padStart(2, '0')
  // P3-2 严格校验：真实公历日期（Date.UTC 回环，拒绝 2026-02-29/2026-02-30）+ 时分秒范围
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(hh)
  const minute = Number(mm)
  const second = ss === undefined ? 0 : Number(ss)
  if (month < 1 || month > 12) return null
  if (day < 1 || day > 31) return null
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (month < 1 || month > 12 || day > daysInMonth || day < 1) return null
  if (hour > 23 || minute > 59 || second > 59) return null
  // 无时区：按 CST 本地分钟处理，原样输出（不偏移）
  if (!tz) {
    return `${y}-${mo}-${d} ${hh}:${mm}`
  }
  if (tz !== 'Z') {
    // P3-2 时区偏移范围：0<=tzH<=14、0<=tzM<=59、tzH===14 则 tzM===0（拒绝 +99:99/+25:00/+08:60）
    const sign = tz[0] === '+' ? 1 : -1
    const digits = tz.slice(1).replace(':', '')
    const tzH = Number(digits.slice(0, 2))
    const tzM = Number(digits.slice(2, 4))
    if (!Number.isFinite(tzH) || !Number.isFinite(tzM)) return null
    if (tzH < 0 || tzH > 14 || tzM < 0 || tzM > 59) return null
    if (tzH === 14 && tzM !== 0) return null
    let utcMs = Date.UTC(year, month - 1, day, hour, minute)
    utcMs -= sign * (tzH * 60 + tzM) * 60000
    const cst = new Date(utcMs + 8 * 3600000)
    if (Number.isNaN(cst.getTime())) return null
    return `${cst.getUTCFullYear()}-${p(cst.getUTCMonth() + 1)}-${p(cst.getUTCDate())} ${p(cst.getUTCHours())}:${p(cst.getUTCMinutes())}`
  }
  // Z（UTC）→ CST +8h
  const utcMs = Date.UTC(year, month - 1, day, hour, minute) + 8 * 3600000
  const cst = new Date(utcMs)
  if (Number.isNaN(cst.getTime())) return null
  return `${cst.getUTCFullYear()}-${p(cst.getUTCMonth() + 1)}-${p(cst.getUTCDate())} ${p(cst.getUTCHours())}:${p(cst.getUTCMinutes())}`
}

/**
 * 事件锚点在主图 bars 中的精确落点：
 * - 1m：分钟时间戳规范化后精确匹配 YYYY-MM-DD HH:MM（CST 口径，绝不把 14:59 画到 09:30）；
 * - day：匹配日历日期；
 * - week/month：匹配 [startTime, endTime] 周期区间（真实 first_bar_time/last_bar_time）。
 * 匹配不到返回 -1（调用方不绘制并提示）。
 */
export function ux1cMarkerBarIndex(
  bars: ReadonlyArray<{ readonly time: string; readonly startTime?: string | null; readonly endTime?: string | null }>,
  markerTime: string,
  interval: '1m' | '5m' | '15m' | '60m' | 'day' | 'week' | 'month',
): number {
  if (bars.length === 0) return -1
  if (interval === '1m') {
    const key = ux1cNormalizeMinuteStamp(markerTime)
    if (key === null) return -1
    return bars.findIndex((bar) => {
      const barKey = ux1cNormalizeMinuteStamp(bar.time)
      return barKey !== null && barKey === key
    })
  }
  if (interval === 'day') {
    const key = markerTime.slice(0, 10)
    return bars.findIndex(bar => bar.time.slice(0, 10) === key)
  }
  const day = markerTime.slice(0, 10)
  return bars.findIndex((bar) => {
    const start = (bar.startTime ?? bar.time).slice(0, 10)
    const end = (bar.endTime ?? bar.time).slice(0, 10)
    return start.length === 10 && end.length === 10 && start <= day && day <= end
  })
}

// ===== 历史日 K 日期区间（P2-2：start_date 以 as_of 为终点安全回推 6 个月） =====

/** 月份安全回推：月底不跨月溢出（2026-08-31 回推 6 个月 → 2026-02-28）。 */
export function ux1cShiftMonthsBack(date: string, months: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return date
  let year = Number(m[1])
  let month = Number(m[2]) - months
  const day = Number(m[3])
  while (month <= 0) {
    month += 12
    year -= 1
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const safeDay = Math.min(day, daysInMonth)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${year}-${p(month)}-${p(safeDay)}`
}

/**
 * 日 K 查询区间（P2-2）：
 * - 历史 display_compat（asOf 合法）：endDate=asOf，startDate 以 as_of 为终点安全回推 6 个月（start<end，绝不倒挂）；
 * - 实时态（无 asOf）：以 todayCst 为终点前推 6 个月。
 */
export function computeUx1cDailyDateRange(asOf: string | null, todayCst: string): { start: string; end: string } {
  const end = asOf ?? todayCst
  return { start: ux1cShiftMonthsBack(end, 6), end }
}

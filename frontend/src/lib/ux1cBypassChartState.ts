/**
 * PR-UX1C-bypass（模块 E）纯函数底座 —— Indices.tsx / StockAnalysis.tsx 双旁路收敛。
 *
 * 硬边界：
 * - 仅消费调用方传入的 search 字符串、symbol 与 todayCst；不读取 window.location / localStorage /
 *   sessionStorage / queryPersist，不发起任何网络请求，默认 OFF 时页面根本不会调用本模块；
 * - 唯一解析入口为 parseChartStateV1（@/lib/chartStateV1）：interval / as_of / share_asof_mode /
 *   adjustment 全部经其规范化；非法 adjustment / as_of 等原样返回解析器中文错误，绝不静默降级或忽略；
 * - 历史 strict_pit 日 K 本地拦截（0 HTTP，中文不可用提示）；历史 display_compat（有合法 as_of）
 *   以 as_of 为终点安全回推 start_date（start_date < end_date，绝不到挂）；
 * - 四维 PIT 状态（as_of / share_asof_mode / adjustment / source_snapshot_hash）恒为非空 pitContext，
 *   确保 klineDailyQueryOptions(..., chartState, pitContext) 的 queryKey 尾部恒为 4 维；
 *   latest_bar_time 仅留在 chartState 只读回执中，绝不进入 queryKey（chartStateQueryDimension 已排除）。
 */
import {
  parseChartStateV1,
  type ChartStateValidationError,
  type ChartStateV1,
} from '@/lib/chartStateV1'
import { buildKlinePitQueryTail, type KlinePitRequestContext } from '@/api/kline'
import {
  UX1C_UNAVAILABLE_REASON_MESSAGES_ZH,
  computeUx1cDailyDateRange,
  isUx1cMinuteRequestPermitted,
  ux1cShiftMonthsBack,
  type Ux1cChartUnavailableReason,
} from '@/lib/ux1cChartWorkspace'

/** chart_state_v1 固定 schema 版本（URL 参数本身不携带时由页面注入，保证 parseChartStateV1 严格校验） */
export const UX1C_BYPASS_SCHEMA_VERSION = 'chart_state_v1' as const
/** 历史 display_compat 的日期回推窗口（与 computeUx1cDailyDateRange 同源） */
export const UX1C_BYPASS_HISTORY_MONTHS_BACK = 6
/** 实时态页面默认展示窗口（StockAnalysis 原 250 交易日在收敛态约等于 12 个月） */
export const UX1C_BYPASS_LIVE_MONTHS_BACK = 12
/** 非法 chart_state_v1 参数时的中文错态前缀（后接解析器逐字段中文错误原文） */
export const UX1C_BYPASS_INVALID_MESSAGE_PREFIX =
  'chart_state_v1 参数非法：已本地拒绝，未发出任何 K 线 HTTP 请求；'
/** strict_pit 历史日 K 本地拦截中文提示（与模块 B/C 同源，不另造文案） */
export const UX1C_BYPASS_STRICT_PIT_MESSAGE_ZH =
  UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.strict_pit_daily_unsupported

export type Ux1cBypassReasonCode =
  | 'invalid_chart_state'
  | 'strict_pit_daily_unsupported'
  | 'interval_not_supported'

export type Ux1cConvergenceGateReason =
  | Ux1cBypassReasonCode
  | Ux1cChartUnavailableReason

export type Ux1cBypassResolverState = 'ready' | 'invalid' | 'strict_pit_blocked' | 'interval_blocked'

export interface Ux1cBypassDailyRange {
  readonly start: string
  readonly end: string
}

export interface Ux1cBypassResolver {
  /** 解析结论：ready=可发收敛查询；invalid/strict_pit_blocked/interval_blocked=本地拦截（0 请求） */
  readonly state: Ux1cBypassResolverState
  /** 统一解析后的 chart_state_v1（非 ready 态也保留，供只读展示；invalid 时为 null） */
  readonly chartState: ChartStateV1 | null
  /** 四维 PIT 上下文（恒为非空对象；invalid 时为 null） */
  readonly pitContext: KlinePitRequestContext | null
  readonly asOf: string | null
  /** 历史 as_of（display_compat/strict_pit）时的安全日 K 区间；实时态为 null（由页面选定区间） */
  readonly dailyRange: Ux1cBypassDailyRange | null
  /** 客户端未来行截断阈值（= as_of）；实时态为 null（不截断） */
  readonly truncateAfter: string | null
  readonly reason: Ux1cBypassReasonCode | null
  /** 中文错态/不可用提示；ready 态为 null */
  readonly messageZh: string | null
  readonly errors: readonly ChartStateValidationError[]
}

export interface Ux1cBypassResolveInput {
  readonly search: string
  readonly symbol: string
  readonly todayCst: string
}

/**
 * 组件级收敛上下文（Chart 组件 / StockPanel / StockPreviewDialog 透传用）：
 * 为 `Ux1cBypassResolver` 的最小结构投影，调用方可直接无损传入完整 resolver。
 * - `state === 'ready'` 且 `chartState` / `pitContext` 非空才允许发收敛查询；
 * - 任一非 ready / 非法 / 口径不匹配一律由组件本地 fail-closed（0 发 K 线 HTTP）。
 */
export type Ux1cChartConvergenceContext = Pick<
  Ux1cBypassResolver,
  'state' | 'chartState' | 'pitContext' | 'dailyRange' | 'truncateAfter' | 'reason' | 'messageZh'
>

export interface Ux1cConvergenceGate {
  readonly allowed: boolean
  readonly reason: Ux1cConvergenceGateReason | null
  readonly messageZh: string | null
}

const UX1C_CONVERGENCE_MISSING_STATE_MESSAGE_ZH =
  'chart_state_v1 收敛状态缺失或非法，已本地拦截，未发出任何 K 线 HTTP 请求。'

function blockedGate(
  reason: Ux1cConvergenceGateReason | null,
  messageZh: string | null,
): Ux1cConvergenceGate {
  return Object.freeze({
    allowed: false,
    reason: reason ?? 'invalid_chart_state',
    messageZh: messageZh ?? UX1C_CONVERGENCE_MISSING_STATE_MESSAGE_ZH,
  })
}

const ALLOWED_GATE: Ux1cConvergenceGate = Object.freeze({
  allowed: true,
  reason: null,
  messageZh: null,
})

function invalidChartStateGate(errors: readonly ChartStateValidationError[]): Ux1cConvergenceGate {
  const detail = errors.map(error => error.message).join('；')
  return blockedGate(
    'invalid_chart_state',
    `${UX1C_BYPASS_INVALID_MESSAGE_PREFIX}${detail}`,
  )
}

function isPitContextAlignedWithChartState(
  chartState: ChartStateV1,
  pitContext: KlinePitRequestContext,
): boolean {
  return (pitContext.as_of ?? null) === chartState.as_of
    && (pitContext.share_asof_mode ?? null) === chartState.share_asof_mode
    && (pitContext.adjustment ?? null) === chartState.adjustment
    && (pitContext.source_snapshot_hash ?? null) === chartState.source_snapshot_hash
}

function validateConvergedState(
  context: Ux1cChartConvergenceContext,
  symbol: string,
): { readonly ok: true; readonly chartState: ChartStateV1; readonly pitContext: KlinePitRequestContext }
  | { readonly ok: false; readonly gate: Ux1cConvergenceGate } {
  if (context.chartState === null || context.pitContext === null) {
    return { ok: false, gate: blockedGate(context.reason ?? 'invalid_chart_state', context.messageZh) }
  }
  const parsed = parseChartStateV1(context.chartState)
  if (!parsed.ok) {
    return { ok: false, gate: invalidChartStateGate(parsed.errors) }
  }
  const chartState = parsed.value
  if (chartState.symbol !== symbol) {
    return {
      ok: false,
      gate: blockedGate(
        'invalid_chart_state',
        `chart_state_v1.symbol（${chartState.symbol}）与当前图表标的（${symbol}）不一致，`
        + '已本地拦截，未发出任何 K 线 HTTP 请求。',
      ),
    }
  }
  if (!isPitContextAlignedWithChartState(chartState, context.pitContext)) {
    return {
      ok: false,
      gate: blockedGate(
        'invalid_chart_state',
        'chart_state_v1 与 PIT 上下文四维口径不一致（as_of / share_asof_mode / adjustment / '
        + 'source_snapshot_hash 任一不匹配），已本地拦截，未发出任何 K 线 HTTP 请求。',
      ),
    }
  }
  try {
    buildKlinePitQueryTail(context.pitContext)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      gate: blockedGate(
        'invalid_chart_state',
        `${UX1C_BYPASS_INVALID_MESSAGE_PREFIX}PIT 上下文非法（${detail}）`,
      ),
    }
  }
  return { ok: true, chartState, pitContext: context.pitContext }
}

/**
 * 组件级日 K 收敛闸门：
 * - resolver 非 ready / chartState 或 pitContext 缺失 / parseChartStateV1 失败 / 标的不一致 /
 *   chartState 与 PIT 上下文口径不一致 → 本地 fail-closed（0 发 K 线 HTTP，中文原因）；
 * - 仅 ready 且全部校验通过才允许调用 klineDailyQueryOptions(..., chartState, pitContext)。
 */
export function resolveUx1cConvergenceDailyGate(
  context: Ux1cChartConvergenceContext,
  symbol: string,
): Ux1cConvergenceGate {
  if (context.state !== 'ready') {
    return blockedGate(context.reason ?? 'invalid_chart_state', context.messageZh)
  }
  const validated = validateConvergedState(context, symbol)
  return validated.ok ? ALLOWED_GATE : validated.gate
}

/**
 * 组件级分钟收敛闸门（ON 态进入分钟图必须经 `isUx1cMinuteRequestPermitted`）：
 * - chartState 缺失 / 非法 / 标的不一致 → fail-closed；
 * - `adjustment !== 'none'` → minute_adjustment_unsupported（中文原因，0 发分钟 HTTP）；
 * - `share_asof_mode === 'strict_pit'` → history_minute_unavailable（0 发分钟 HTTP）；
 * - 历史 `as_of`（display_compat / 任一历史时点）→ history_minute_unavailable（0 发分钟 HTTP）；
 * - resolver 非 ready / PIT 口径不一致 / 非法 PIT → fail-closed；
 * - 仅全部通过才允许把 chartStateQueryDimension 接入分钟 queryKey。
 */
export function resolveUx1cConvergenceMinuteGate(
  context: Ux1cChartConvergenceContext,
  symbol: string,
): Ux1cConvergenceGate {
  if (context.chartState === null) {
    return blockedGate(context.reason ?? 'invalid_chart_state', context.messageZh)
  }
  const parsed = parseChartStateV1(context.chartState)
  if (!parsed.ok) {
    return invalidChartStateGate(parsed.errors)
  }
  const chartState = parsed.value
  if (chartState.symbol !== symbol) {
    return blockedGate(
      'invalid_chart_state',
      `chart_state_v1.symbol（${chartState.symbol}）与当前分时标的（${symbol}）不一致，`
      + '已本地拦截，未发出任何分钟 HTTP 请求。',
    )
  }
  // 任务硬门：ON 态分钟请求必须经统一 isUx1cMinuteRequestPermitted 判定
  const permitted = isUx1cMinuteRequestPermitted(
    chartState.adjustment,
    chartState.as_of,
    chartState.share_asof_mode,
  )
  if (!permitted.permitted && permitted.reason !== null) {
    return blockedGate(
      permitted.reason,
      UX1C_UNAVAILABLE_REASON_MESSAGES_ZH[permitted.reason],
    )
  }
  // 历史时点（含 strict_pit 以外任何历史 as_of）分钟数据不可用：本地 fail-closed，绝不回退日 K
  if (chartState.as_of !== null || (context.pitContext?.as_of ?? null) !== null) {
    return blockedGate(
      'history_minute_unavailable',
      UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.history_minute_unavailable,
    )
  }
  if (context.state !== 'ready') {
    return blockedGate(context.reason ?? 'invalid_chart_state', context.messageZh)
  }
  if (context.pitContext === null) {
    return blockedGate('invalid_chart_state', context.messageZh)
  }
  if (!isPitContextAlignedWithChartState(chartState, context.pitContext)) {
    return blockedGate(
      'invalid_chart_state',
      'chart_state_v1 与 PIT 上下文四维口径不一致（as_of / share_asof_mode / adjustment / '
      + 'source_snapshot_hash 任一不匹配），已本地拦截，未发出任何分钟 HTTP 请求。',
    )
  }
  try {
    buildKlinePitQueryTail(context.pitContext)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return blockedGate(
      'invalid_chart_state',
      `${UX1C_BYPASS_INVALID_MESSAGE_PREFIX}PIT 上下文非法（${detail}）`,
    )
  }
  return ALLOWED_GATE
}

/** 上海时区「今天」（YYYY-MM-DD）：仅依赖传入时刻，便于测试注入固定时钟 */
export function ux1cBypassTodayCst(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const pick = (type: string): string => parts.find(p => p.type === type)?.value ?? ''
  return `${pick('year')}-${pick('month')}-${pick('day')}`
}

function earlierSafeStart(end: string, monthsBack: number): string {
  const shifted = ux1cShiftMonthsBack(end, monthsBack)
  if (shifted < end) return shifted
  // 保底（正常公历日期不会走到）：任何情况下都不允许 start_date >= end_date 倒挂
  const year = Number(end.slice(0, 4))
  const prevYear = Number.isFinite(year) && year > 1 ? year - 1 : 1
  return `${String(prevYear).padStart(4, '0')}-01-01`
}

/** 实时态日 K 安全回推窗口（start_date < end_date） */
export function ux1cBypassLiveDailyRange(
  todayCst: string,
  monthsBack: number = UX1C_BYPASS_LIVE_MONTHS_BACK,
): Ux1cBypassDailyRange {
  return { start: earlierSafeStart(todayCst, monthsBack), end: todayCst }
}

/** 历史 as_of 日 K 安全区间：end_date = as_of，start_date 以 as_of 为终点安全回推且严格小于 end_date */
export function ux1cBypassHistoricalDailyRange(asOf: string, todayCst: string): Ux1cBypassDailyRange {
  const range = computeUx1cDailyDateRange(asOf, todayCst)
  if (range.start < range.end) return range
  return { start: earlierSafeStart(asOf, UX1C_BYPASS_HISTORY_MONTHS_BACK), end: asOf }
}

/** 四维 PIT 上下文（恒为非空对象）：strictly as_of / share_asof_mode / adjustment / source_snapshot_hash */
export function ux1cBypassPitContext(chartState: ChartStateV1): KlinePitRequestContext {
  return {
    as_of: chartState.as_of,
    share_asof_mode: chartState.share_asof_mode,
    adjustment: chartState.adjustment,
    source_snapshot_hash: chartState.source_snapshot_hash,
  }
}

/** 客户端安全截断：as_of 非空时丢弃晚于 as_of 的未来行（实时态 null 时原样浅拷贝） */
export function truncateUx1cBypassRowsAtAsOf<T extends { date?: unknown }>(
  rows: readonly T[],
  asOf: string | null | undefined,
): T[] {
  if (asOf == null) return rows.slice()
  return rows.filter((row) => {
    const date = String(row?.date ?? '').slice(0, 10)
    return date !== '' && date <= asOf
  })
}

/**
 * 渲染期分钟查询有效日期（R2 P2-2）：
 * - OFF（workspaceMode=false）：原样返回 selectedDate（零回归）；
 * - ON 态任何晚于当前 as_of 的选中日期 → 立即返回 null（渲染期即 enabled=false，0 越界分钟 HTTP），
 *   不等 effect 清态；
 * - 其余（无 as_of / 实时态 / 合法历史日期）原样返回 selectedDate。
 */
export function resolveUx1cEffectiveMinuteDate(
  workspaceMode: boolean,
  selectedDate: string | null,
  asOf: string | null,
): string | null {
  if (!workspaceMode) return selectedDate
  if (selectedDate === null) return null
  if (asOf !== null && selectedDate > asOf) return null
  return selectedDate
}

export interface Ux1cHttpErrorDetail {
  /** HTTP 状态码（无可用状态码时为 null） */
  readonly status: number | null
  /** 后端原始 detail / message 原文；无有效 detail 时为 null（调用方回退通用中文错误） */
  readonly detail: string | null
}

function nonEmptyDetail(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/** core.ts 无后端 detail 时会以 `"422 Unprocessable Entity"` 形式兜底，不得误当后端原文展示 */
function looksLikeHttpStatusLine(message: string): boolean {
  return /^\d{3}\s+[A-Za-z]/.test(message.trim())
}

/**
 * ON 态 HTTP 错误原文提取（R2 P3-2 · PR-UX4-2 收紧）：
 * - 仅 `status === 422` 才原样返回后端 `detail` 中文原文（422 是后端参数校验失败，原文对用户可操作）；
 * - 非 422（403/404/5xx/无状态码的网络错误等）一律返回 `detail: null`，由调用方回退各自既有中文
 *   友好通用提示文案，绝不透传英文网络错误原文（如 `Failed to fetch`）或非 422 后端 detail；
 * - 兼容既有 `ApiError`（`message` 即 core.ts 已解析的后端 `detail`，`status` 为 HTTP 状态码）与
 *   松散错误对象（`detail` / `data.detail` / `message`）；
 * - 422 时优先原样返回后端 `detail` 中文原文（不 trim / 不改写）；无有效 detail（空串、纯状态行等）返回
 *   null，由调用方回退各自既有通用中文错误文案。
 */
export function extractUx1cHttpErrorDetail(error: unknown): Ux1cHttpErrorDetail {
  if (error !== null && typeof error === 'object') {
    const record = error as {
      status?: unknown
      detail?: unknown
      message?: unknown
      data?: unknown
    }
    const status = typeof record.status === 'number' && Number.isFinite(record.status)
      ? record.status
      : null
    // PR-UX4-2：仅 422 允许展示后端原始 detail；其余状态码与无状态码网络错误统一回退中文通用文案
    if (status !== 422) return { status, detail: null }
    const direct = nonEmptyDetail(record.detail)
    if (direct !== null) return { status, detail: direct }
    if (record.data !== null && typeof record.data === 'object') {
      const nested = nonEmptyDetail((record.data as { detail?: unknown }).detail)
      if (nested !== null) return { status, detail: nested }
    }
    const message = nonEmptyDetail(record.message)
    if (message !== null && !looksLikeHttpStatusLine(message)) {
      return { status, detail: message }
    }
    return { status, detail: null }
  }
  // 非对象错误（含浏览器 `TypeError('Failed to fetch')` 等）无 422 状态码，绝不能透传原文
  return { status: null, detail: null }
}

/**
 * 把当前 URL search 解析为模块 E 的查询闸门：
 * - schema_version / symbol 由页面注入（URL 只提供 interval/as_of/share_asof_mode/adjustment 等 chart_state 字段）；
 * - 任何解析错误 → invalid（中文错态 + 0 请求，绝不静默降级）；
 * - share_asof_mode=strict_pit → strict_pit_blocked（本地拦截，绝不走 /daily 泄露未来数据）；
 * - interval !== 'day' → interval_blocked（本页仅收敛日 K，不静默降级为日 K）；
 * - 其余 → ready（dailyRange 历史按 as_of 回推；实时为 null 由页面选定）。
 */
export function resolveUx1cBypassChartState(input: Ux1cBypassResolveInput): Ux1cBypassResolver {
  const params = new URLSearchParams(input.search)
  params.set('schema_version', UX1C_BYPASS_SCHEMA_VERSION)
  params.set('symbol', input.symbol)
  // 这两页是日 K 页：URL 未显式携带 interval 时以 day 作为页面默认值（parseChartStateV1 在 URLSearchParams
  // 路径下要求 interval 显式出现；显式传入其它值仍由解析器原样报错，绝不降级）
  if (!params.has('interval')) params.set('interval', 'day')
  const parsed = parseChartStateV1(params)
  if (!parsed.ok) {
    const detail = parsed.errors.map(error => error.message).join('；')
    return {
      state: 'invalid',
      chartState: null,
      pitContext: null,
      asOf: null,
      dailyRange: null,
      truncateAfter: null,
      reason: 'invalid_chart_state',
      messageZh: `${UX1C_BYPASS_INVALID_MESSAGE_PREFIX}${detail}`,
      errors: parsed.errors,
    }
  }
  const chartState = parsed.value
  const pitContext = ux1cBypassPitContext(chartState)
  if (chartState.share_asof_mode === 'strict_pit') {
    return {
      state: 'strict_pit_blocked',
      chartState,
      pitContext,
      asOf: chartState.as_of,
      dailyRange: chartState.as_of === null
        ? null
        : ux1cBypassHistoricalDailyRange(chartState.as_of, input.todayCst),
      truncateAfter: chartState.as_of,
      reason: 'strict_pit_daily_unsupported',
      messageZh: UX1C_BYPASS_STRICT_PIT_MESSAGE_ZH,
      errors: [],
    }
  }
  if (chartState.interval !== 'day') {
    return {
      state: 'interval_blocked',
      chartState,
      pitContext,
      asOf: chartState.as_of,
      dailyRange: null,
      truncateAfter: null,
      reason: 'interval_not_supported',
      messageZh:
        `chart_state_v1.interval=${chartState.interval} 不在本页（日 K 旁路收敛）支持范围：`
        + '已本地拦截，未发出任何 K 线 HTTP 请求，也未降级展示为日 K。',
      errors: [],
    }
  }
  const asOf = chartState.as_of
  return {
    state: 'ready',
    chartState,
    pitContext,
    asOf,
    dailyRange: asOf === null ? null : ux1cBypassHistoricalDailyRange(asOf, input.todayCst),
    truncateAfter: asOf,
    reason: null,
    messageZh: null,
    errors: [],
  }
}

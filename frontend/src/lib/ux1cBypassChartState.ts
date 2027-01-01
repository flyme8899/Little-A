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
import type { KlinePitRequestContext } from '@/api/kline'
import {
  UX1C_UNAVAILABLE_REASON_MESSAGES_ZH,
  computeUx1cDailyDateRange,
  ux1cShiftMonthsBack,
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

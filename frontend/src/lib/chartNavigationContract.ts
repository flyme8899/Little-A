/**
 * B-02 6 元组图表定位契约（PR-UX1B-pit）。
 *
 * 硬不变量：
 * - 六项 `{ symbol, bar_time, adjustment, as_of, source_snapshot_hash, rule_version }` 全部必填并严格校验；
 * - `bar_time` / `as_of` 均过真实公历日历回环校验，拒 `2026-02-31` 等非真实日期；
 * - `source_snapshot_hash` 严格不得为 null / 空串 / 空白，且不接受 `bar_data_hash` 冒充；
 * - 缺任一项或任一非法 → `{ status: 'unavailable', reason_code, message_zh, target: null }`（全中文、0 英文 unknown），
 *   供调用方直接渲染 `LaStatePlaceholder`；严禁猜坐标、严禁回填最近 bar。
 */
import { isStrictCalendarDate } from '@/lib/chartStateV1'

export const CHART_NAVIGATION_TARGET_VERSION = 'chart_navigation_target_v1' as const

export type ChartNavigationAdjustment = 'none' | 'forward'

export interface ChartNavigationTarget {
  readonly symbol: string
  readonly bar_time: string
  readonly adjustment: ChartNavigationAdjustment
  readonly as_of: string
  readonly source_snapshot_hash: string
  readonly rule_version: string
}

export type ChartNavigationReasonCode =
  | 'missing_target'
  | 'missing_field'
  | 'invalid_symbol'
  | 'invalid_bar_time'
  | 'invalid_as_of'
  | 'invalid_adjustment'
  | 'invalid_source_snapshot_hash'
  | 'bar_data_hash_not_accepted'
  | 'invalid_rule_version'

export type ChartNavigationResult =
  | { readonly status: 'ready'; readonly target: ChartNavigationTarget }
  | {
      readonly status: 'unavailable'
      readonly reason_code: ChartNavigationReasonCode
      readonly message_zh: string
      readonly target: null
    }

const REASON_MESSAGES: Readonly<Record<ChartNavigationReasonCode, string>> = Object.freeze({
  missing_target: '缺少图表定位入参，已按诚实缺值展示，未推测坐标或回填最近行情。',
  missing_field: '六元组定位信息不完整，已按诚实缺值展示，未推测坐标或回填最近行情。',
  invalid_symbol: '标的代码不合法，无法完成可核验的图表定位。',
  invalid_bar_time: 'K 线时间不是真实日历合法时间，已拒收且未回填最近行情。',
  invalid_as_of: '时点日期不是真实日历合法日期，已拒收且未推测定位。',
  invalid_adjustment: '复权口径不合法，仅支持不复权或前复权，已拒收。',
  invalid_source_snapshot_hash: '缺少可核验的选股快照哈希，已按诚实缺值展示，未伪造或用 K 线内容哈希冒充。',
  bar_data_hash_not_accepted: '仅提供了 K 线内容哈希，不能冒充选股快照哈希，已按诚实缺值展示。',
  invalid_rule_version: '规则版本缺失或不合法，无法完成可核验的图表定位。',
})

const REQUIRED_FIELDS = [
  'symbol',
  'bar_time',
  'adjustment',
  'as_of',
  'source_snapshot_hash',
  'rule_version',
] as const

function unavailable(reason_code: ChartNavigationReasonCode): ChartNavigationResult {
  return Object.freeze({
    status: 'unavailable',
    reason_code,
    message_zh: REASON_MESSAGES[reason_code],
    target: null,
  })
}

/** 严格 `YYYY-MM-DD` 且为真实公历日期（含闰年判断）；用于 as_of 与 bar_time 的日期段。 */
export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && isStrictCalendarDate(value)
}

/** 校验真实日历时间：YYYY-MM-DD / YYYY-MM-DD HH:MM(:SS)? / ISO8601 日期时间。 */
export function isValidBarTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return isStrictCalendarDate(value)
  const spaced = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (spaced) {
    return isStrictCalendarDate(spaced[1]!)
      && Number(spaced[2]) <= 23 && Number(spaced[3]) <= 59
      && (spaced[4] === undefined || Number(spaced[4]) <= 59)
  }
  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value)
  if (!iso) return false
  if (!isStrictCalendarDate(iso[1]!)) return false
  if (Number(iso[2]) > 23 || Number(iso[3]) > 59) return false
  if (iso[4] !== undefined && Number(iso[4]) > 59) return false
  if (iso[6] && iso[6] !== 'Z') {
    const [h, m] = iso[6].slice(1).split(':')
    if (Number(h) > 23 || Number(m) > 59) return false
  }
  return true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 递归冻结六元组，确保契约对象不可原地篡改。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/**
 * 严格解析 6 元组图表定位目标。
 * 默认只接受真实 `source_snapshot_hash`；`bar_data_hash` 一律不得冒充。
 * `symbol` / `source_snapshot_hash` / `rule_version` 统一非空非纯空白校验并在冻结输出中 trim。
 */
export function resolveChartNavigationTarget(
  input: unknown,
): ChartNavigationResult {
  if (!isPlainObject(input)) return unavailable('missing_target')

  // 显式拒绝 bar_data_hash 冒充 source_snapshot_hash（缺失、null、空串/空白均不得用 K 线哈希顶替）
  const rawHash = input.source_snapshot_hash
  const hashMissing = !('source_snapshot_hash' in input)
    || rawHash === undefined || rawHash === null
    || (typeof rawHash === 'string' && rawHash.trim().length === 0)
  if (hashMissing && 'bar_data_hash' in input) {
    return unavailable('bar_data_hash_not_accepted')
  }

  for (const field of REQUIRED_FIELDS) {
    if (!(field in input) || input[field] === undefined || input[field] === null) {
      return unavailable('missing_field')
    }
  }

  const { symbol, bar_time, adjustment, as_of, source_snapshot_hash, rule_version } = input

  const symbolTrimmed = typeof symbol === 'string' ? symbol.trim() : ''
  if (symbolTrimmed.length === 0) return unavailable('invalid_symbol')
  if (!isValidBarTime(bar_time)) return unavailable('invalid_bar_time')
  if (!isIsoDate(as_of)) return unavailable('invalid_as_of')
  if (adjustment !== 'none' && adjustment !== 'forward') return unavailable('invalid_adjustment')
  const hashTrimmed = typeof source_snapshot_hash === 'string' ? source_snapshot_hash.trim() : ''
  if (hashTrimmed.length === 0) {
    return unavailable('invalid_source_snapshot_hash')
  }
  const ruleTrimmed = typeof rule_version === 'string' ? rule_version.trim() : ''
  if (ruleTrimmed.length === 0) {
    return unavailable('invalid_rule_version')
  }

  return Object.freeze({
    status: 'ready',
    target: deepFreeze<ChartNavigationTarget>({
      symbol: symbolTrimmed,
      bar_time,
      adjustment,
      as_of,
      source_snapshot_hash: hashTrimmed,
      rule_version: ruleTrimmed,
    }),
  })
}

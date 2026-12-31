/**
 * V9 图表工作区状态 `chart_state_v1` —— 纯前端类型、严格校验解析器与
 * 规范化 queryKey 状态维度构造器。
 *
 * 边界（P0 硬约束）：
 * - 纯内存 / 入参解析：本文件只接收 plain object 或 URLSearchParams（已在内存中的查询参数），
 *   不读写 window.location，不触碰 localStorage / sessionStorage / queryPersist。
 * - 严格失败：任何枚举外值、非法日历日期、空 symbol、越界 latest_bar_time 都返回显式
 *   可判别错误态 `{ ok: false, errors }`，绝不静默降级 / 补默认值掩盖错误。
 * - 口径分离：`trade_date` 与 `effective_trade_date` 概念分离；`as_of` 与 I-1 的
 *   `source_as_of` 分离，解析器不回写任何外部状态。
 * - V2.1-1：严禁 `visible_range` 字段，出现即显式报错。
 * - `source_snapshot_hash` 主字段仅承接选股 `source_snapshot_hash` 原串（不是 K 线数据版本）；
 *   解析入参兼容旧别名 `snapshot_version` 并显式映射（双传冲突显式报错）；
 *   `bar_data_version` 本 P0 暂不实现（预留，不进入字段白名单）。
 */

export const CHART_STATE_V1_SCHEMA = 'chart_state_v1' as const

/**
 * DF-06 / CF-15 只读契约前置声明（纯声明、无运行时副作用）。
 *
 * adjustment='none' 的盘中 live 行缺 raw_close / raw_high / raw_low 属后端 DF-06 缺陷（CF-15）；
 * adjustment='none' 的盘中 live 行展示依赖后端 DF-06 先决修补，未修前不得判复权展示通过；
 * 本纯前端 PR 不改后端、未解决该缺陷。
 */
export const CHART_V9_DF06_PREREQUISITE = Object.freeze({
  code: 'DF-06',
  cf: 'CF-15',
  adjustment: 'none',
  missingLiveColumns: Object.freeze(['raw_close', 'raw_high', 'raw_low'] as const),
  backendFixRequired: true,
  resolvedInThisPr: false,
  statement: "DF-06 / CF-15：adjustment='none' 的盘中 live 行缺 raw_close / raw_high / raw_low 属后端 DF-06 缺陷（CF-15）。adjustment='none' 的盘中 live 行展示依赖后端 DF-06 先决修补，未修前不得判复权展示通过。本纯前端 PR 不改后端、未解决该缺陷。",
} as const)

export const CHART_STATE_V1_INTERVALS = ['day', '1m'] as const
export type ChartStateInterval = (typeof CHART_STATE_V1_INTERVALS)[number]

export const CHART_STATE_V1_SHARE_ASOF_MODES = ['display_compat', 'strict_pit'] as const
export type ChartStateShareAsofMode = (typeof CHART_STATE_V1_SHARE_ASOF_MODES)[number]

export const CHART_STATE_V1_ADJUSTMENTS = ['none', 'forward'] as const
export type ChartStateAdjustment = (typeof CHART_STATE_V1_ADJUSTMENTS)[number]

export type ChartStateLatestBarTime = string | number

/** 精确 10 字段（顺序即 queryKey 规范化序列化顺序）。 */
export interface ChartStateV1 {
  readonly schema_version: typeof CHART_STATE_V1_SCHEMA
  readonly symbol: string
  readonly interval: ChartStateInterval
  readonly trade_date: string | null
  readonly as_of: string | null
  readonly share_asof_mode: ChartStateShareAsofMode | null
  readonly adjustment: ChartStateAdjustment
  readonly source_snapshot_hash: string | null
  readonly source_page: string | null
  readonly latest_bar_time: ChartStateLatestBarTime | null
}

export type ChartStateValidationErrorCode =
  | 'invalid_input'
  | 'missing_schema_version'
  | 'invalid_schema_version'
  | 'invalid_symbol'
  | 'invalid_interval'
  | 'invalid_trade_date'
  | 'invalid_as_of'
  | 'invalid_share_asof_mode'
  | 'invalid_adjustment'
  | 'invalid_source_snapshot_hash'
  | 'conflicting_snapshot_hash_alias'
  | 'invalid_source_page'
  | 'invalid_latest_bar_time'
  | 'forbidden_field'
  | 'unknown_field'
  | 'duplicate_field'

export interface ChartStateValidationError {
  readonly field: string
  readonly code: ChartStateValidationErrorCode
  readonly message: string
}

export type ChartStateV1ParseResult =
  | { readonly ok: true; readonly value: ChartStateV1 }
  | { readonly ok: false; readonly errors: ChartStateValidationError[] }

/** 输出字段白名单（精确 10 项）；`visible_range` / `bar_data_version` 均不在此列。 */
const CHART_STATE_V1_FIELDS = [
  'schema_version',
  'symbol',
  'interval',
  'trade_date',
  'as_of',
  'share_asof_mode',
  'adjustment',
  'source_snapshot_hash',
  'source_page',
  'latest_bar_time',
] as const

/** 解析入参兼容别名：仅显式映射到 `source_snapshot_hash`，不进入输出字段集。 */
const CHART_STATE_V1_ALIAS_FIELDS = ['snapshot_version'] as const

const CHART_STATE_V1_INPUT_FIELDS = [
  ...CHART_STATE_V1_FIELDS,
  ...CHART_STATE_V1_ALIAS_FIELDS,
] as const

const CHART_STATE_V1_ACCEPTED_FIELD_SET: ReadonlySet<string> = new Set(CHART_STATE_V1_INPUT_FIELDS)

function formatValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === undefined) return 'undefined'
  try {
    const json = JSON.stringify(value)
    if (json !== undefined) return json
  } catch {
    // fallthrough
  }
  return String(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 严格 `YYYY-MM-DD` 且为真实日历日（含闰年判断）。 */
export function isStrictCalendarDate(value: string): boolean {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!matched) return false
  const year = Number(matched[1])
  const month = Number(matched[2])
  const day = Number(matched[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return day <= daysInMonth
}

function isValidLatestBarClock(hh: string, mm: string, ss?: string): boolean {
  const hour = Number(hh)
  const minute = Number(mm)
  const second = ss === undefined ? 0 : Number(ss)
  return hour >= 0 && hour <= 23
    && minute >= 0 && minute <= 59
    && second >= 0 && second <= 59
}

/**
 * latest_bar_time 字符串严格格式：
 * - `YYYY-MM-DD`
 * - `YYYY-MM-DD HH:MM(:SS)?`
 * - `YYYY-MM-DDTHH:MM(:SS(.sss)?)?(Z|[+-]HH:MM)?`
 * 同时校验真实公历日期、合法时分秒（00–23 / 00–59 / 00–59）与合法时区偏移（±HH 00–23、MM 00–59）。
 */
function isValidLatestBarTimeString(value: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return isStrictCalendarDate(value)

  const spaced = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (spaced) {
    return isStrictCalendarDate(spaced[1]!)
      && isValidLatestBarClock(spaced[2]!, spaced[3]!, spaced[4])
  }

  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value)
  if (!iso) return false
  if (!isStrictCalendarDate(iso[1]!) || !isValidLatestBarClock(iso[2]!, iso[3]!, iso[4])) return false
  const timezone = iso[6]
  if (timezone && timezone !== 'Z') {
    const [tzHourText, tzMinuteText] = timezone.slice(1).split(':')
    const tzHour = Number(tzHourText)
    const tzMinute = Number(tzMinuteText)
    if (tzHour > 23 || tzMinute > 59) return false
  }
  return true
}

function parseNullableDate(
  raw: unknown,
  field: 'trade_date' | 'as_of',
  errors: ChartStateValidationError[],
): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || !isStrictCalendarDate(raw)) {
    errors.push({
      field,
      code: field === 'trade_date' ? 'invalid_trade_date' : 'invalid_as_of',
      message: `${field} 必须为日历合法的 YYYY-MM-DD 或 null，收到 ${formatValue(raw)}；禁止降级`,
    })
    return null
  }
  return raw
}

function pushDistinctErrors(errors: ChartStateValidationError[]): ChartStateValidationError[] {
  const seen = new Set<string>()
  const out: ChartStateValidationError[] = []
  for (const error of errors) {
    const key = `${error.field}:${error.code}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(error)
  }
  return out
}

function parseRawFields(
  raw: Record<string, unknown>,
  errors: ChartStateValidationError[],
): ChartStateV1ParseResult {
  // 1) schema_version：严格字面量，缺失/其他值均报错
  const schemaRaw = raw.schema_version
  if (schemaRaw === undefined) {
    errors.push({
      field: 'schema_version',
      code: 'missing_schema_version',
      message: `schema_version 必填且必须严格为 '${CHART_STATE_V1_SCHEMA}'，收到 undefined`,
    })
  } else if (schemaRaw !== CHART_STATE_V1_SCHEMA) {
    errors.push({
      field: 'schema_version',
      code: 'invalid_schema_version',
      message: `schema_version 必须严格为 '${CHART_STATE_V1_SCHEMA}'，收到 ${formatValue(schemaRaw)}`,
    })
  }

  // 2) symbol：非空字符串，去首尾空格后不得为空
  let symbol = ''
  const symbolRaw = raw.symbol
  if (typeof symbolRaw !== 'string') {
    errors.push({
      field: 'symbol',
      code: 'invalid_symbol',
      message: `symbol 必须为非空字符串，收到 ${formatValue(symbolRaw)}`,
    })
  } else {
    const trimmed = symbolRaw.trim()
    if (trimmed.length === 0) {
      errors.push({
        field: 'symbol',
        code: 'invalid_symbol',
        message: 'symbol 去首尾空格后不得为空',
      })
    } else {
      symbol = trimmed
    }
  }

  // 3) interval：仅 day / 1m，其他一律显式报错（week/month/5m/60m 等绝不降级）
  let interval: ChartStateInterval = 'day'
  const intervalRaw = raw.interval
  if (intervalRaw === 'day' || intervalRaw === '1m') {
    interval = intervalRaw
  } else {
    errors.push({
      field: 'interval',
      code: 'invalid_interval',
      message: `interval 仅支持 'day' | '1m'，收到 ${formatValue(intervalRaw)}；禁止降级`,
    })
  }

  // 4) trade_date / 5) as_of：日历合法 YYYY-MM-DD 或 null（缺省 null）
  const tradeDate = parseNullableDate(raw.trade_date, 'trade_date', errors)
  const asOf = parseNullableDate(raw.as_of, 'as_of', errors)

  // 6) share_asof_mode：仅 display_compat / strict_pit / null；未传/null/空串 -> null，
  //    绝不静默默认补成某一口径
  let shareAsofMode: ChartStateShareAsofMode | null = null
  const shareRaw = raw.share_asof_mode
  if (shareRaw === undefined || shareRaw === null || shareRaw === '') {
    shareAsofMode = null
  } else if (shareRaw === 'display_compat' || shareRaw === 'strict_pit') {
    shareAsofMode = shareRaw
  } else {
    errors.push({
      field: 'share_asof_mode',
      code: 'invalid_share_asof_mode',
      message: `share_asof_mode 仅支持 'display_compat' | 'strict_pit' | null，收到 ${formatValue(shareRaw)}；禁止降级`,
    })
  }

  // 7) adjustment：仅 none / forward，缺省 'none'，仅显式 'forward' 才为 'forward'；
  //    其它任何值（含旧口径枚举）一律显式报错，绝不静默降级或映射
  let adjustment: ChartStateAdjustment = 'none'
  const adjustmentRaw = raw.adjustment
  if (adjustmentRaw === undefined) {
    adjustment = 'none'
  } else if (adjustmentRaw === 'none' || adjustmentRaw === 'forward') {
    adjustment = adjustmentRaw
  } else {
    errors.push({
      field: 'adjustment',
      code: 'invalid_adjustment',
      message: `adjustment 仅支持 'none' | 'forward'（缺省默认 'none'），收到 ${formatValue(adjustmentRaw)}；禁止降级或映射`,
    })
  }

  // 8) source_snapshot_hash：仅承接选股 source_snapshot_hash 原串，不 trim、不改写；
  //    输入兼容别名 snapshot_version 并显式映射到同一字段；双传不一致必须报冲突，绝不静默覆盖
  let sourceSnapshotHash: string | null = null
  const hasMainSnapshotHash = Object.prototype.hasOwnProperty.call(raw, 'source_snapshot_hash')
    && raw.source_snapshot_hash !== undefined
  const hasAliasSnapshotVersion = Object.prototype.hasOwnProperty.call(raw, 'snapshot_version')
    && raw.snapshot_version !== undefined
  if (hasMainSnapshotHash && hasAliasSnapshotVersion && raw.source_snapshot_hash !== raw.snapshot_version) {
    errors.push({
      field: 'source_snapshot_hash',
      code: 'conflicting_snapshot_hash_alias',
      message: `source_snapshot_hash 与兼容别名 snapshot_version 同时传入但值不一致（${formatValue(raw.source_snapshot_hash)} vs ${formatValue(raw.snapshot_version)}）；禁止静默覆盖`,
    })
  } else if (hasMainSnapshotHash || hasAliasSnapshotVersion) {
    const snapshotRaw = hasMainSnapshotHash ? raw.source_snapshot_hash : raw.snapshot_version
    if (snapshotRaw === null) {
      sourceSnapshotHash = null
    } else if (typeof snapshotRaw === 'string' && snapshotRaw.trim().length > 0) {
      sourceSnapshotHash = snapshotRaw
    } else {
      errors.push({
        field: 'source_snapshot_hash',
        code: 'invalid_source_snapshot_hash',
        message: `source_snapshot_hash（兼容别名 snapshot_version）必须为非空字符串或 null（仅承接选股 source_snapshot_hash 原串，不 trim/不改写），收到 ${formatValue(snapshotRaw)}`,
      })
    }
  }

  // 9) source_page：可选来源页标识，严格类型校验
  let sourcePage: string | null = null
  const sourcePageRaw = raw.source_page
  if (sourcePageRaw === undefined || sourcePageRaw === null) {
    sourcePage = null
  } else if (typeof sourcePageRaw === 'string' && sourcePageRaw.trim().length > 0) {
    sourcePage = sourcePageRaw
  } else {
    errors.push({
      field: 'source_page',
      code: 'invalid_source_page',
      message: `source_page 必须为非空字符串或 null，收到 ${formatValue(sourcePageRaw)}`,
    })
  }

  // 10) latest_bar_time：只读回执 string | number | null；
  //     数字须有限安全非负整数；字符串须规范日期/日期时间且真实日历、时刻、时区合法
  let latestBarTime: ChartStateLatestBarTime | null = null
  const latestRaw = raw.latest_bar_time
  if (latestRaw === undefined || latestRaw === null) {
    latestBarTime = null
  } else if (typeof latestRaw === 'number') {
    if (Number.isFinite(latestRaw) && Number.isSafeInteger(latestRaw) && latestRaw >= 0) {
      latestBarTime = latestRaw
    } else {
      errors.push({
        field: 'latest_bar_time',
        code: 'invalid_latest_bar_time',
        message: `latest_bar_time 数字必须为有限安全非负整数（拒绝 NaN/Infinity/负数/小数/非安全整数），收到 ${formatValue(latestRaw)}`,
      })
    }
  } else if (typeof latestRaw === 'string') {
    if (isValidLatestBarTimeString(latestRaw)) {
      latestBarTime = latestRaw
    } else {
      errors.push({
        field: 'latest_bar_time',
        code: 'invalid_latest_bar_time',
        message: `latest_bar_time 字符串必须为规范日期或日期时间（YYYY-MM-DD / YYYY-MM-DD HH:MM(:SS)? / YYYY-MM-DDTHH:MM(:SS(.sss)?)?(Z|[+-]HH:MM)?），且真实日历/时刻/时区合法，收到 ${formatValue(latestRaw)}`,
      })
    }
  } else {
    errors.push({
      field: 'latest_bar_time',
      code: 'invalid_latest_bar_time',
      message: `latest_bar_time 仅支持 string | number | null，收到 ${formatValue(latestRaw)}`,
    })
  }

  if (errors.length > 0) {
    return { ok: false, errors: pushDistinctErrors(errors) }
  }

  const value: ChartStateV1 = Object.freeze({
    schema_version: CHART_STATE_V1_SCHEMA,
    symbol,
    interval,
    trade_date: tradeDate,
    as_of: asOf,
    share_asof_mode: shareAsofMode,
    adjustment,
    source_snapshot_hash: sourceSnapshotHash,
    source_page: sourcePage,
    latest_bar_time: latestBarTime,
  })
  return { ok: true, value }
}

function parseFromObject(
  input: Record<string, unknown>,
  errors: ChartStateValidationError[],
): ChartStateV1ParseResult {
  const keys = Object.keys(input)
  const unknownKeys = keys.filter(key => !CHART_STATE_V1_ACCEPTED_FIELD_SET.has(key))
  for (const key of unknownKeys) {
    if (key === 'visible_range') {
      errors.push({
        field: 'visible_range',
        code: 'forbidden_field',
        message: 'chart_state_v1 严禁包含 visible_range 字段（V2.1-1）',
      })
    } else {
      errors.push({
        field: key,
        code: 'unknown_field',
        message: `chart_state_v1 仅允许 10 个固定字段（兼容别名 snapshot_version 不算未知字段），未知字段 ${formatValue(key)} 被拒绝`,
      })
    }
  }
  return parseRawFields(input, errors)
}

function parseFromParams(
  params: URLSearchParams,
  errors: ChartStateValidationError[],
): ChartStateV1ParseResult {
  // URL 查询串可能同时携带页面其它无关参数：白名单外参数忽略；但 V2.1-1 禁字段仍显式报错。
  if (params.has('visible_range')) {
    errors.push({
      field: 'visible_range',
      code: 'forbidden_field',
      message: 'chart_state_v1 严禁包含 visible_range 字段（V2.1-1）',
    })
  }
  const raw: Record<string, unknown> = {}
  for (const field of CHART_STATE_V1_INPUT_FIELDS) {
    const values = params.getAll(field)
    if (values.length === 0) continue
    if (values.length > 1) {
      errors.push({
        field,
        code: 'duplicate_field',
        message: `URL 查询参数 ${field} 重复出现 ${values.length} 次，拒绝歧义解析`,
      })
      // 仍取第一个继续收集其它字段错误
    }
    raw[field] = values[0] ?? ''
  }
  return parseRawFields(raw, errors)
}

/**
 * 严格解析 `chart_state_v1`。
 *
 * 支持两种纯内存输入：
 * - plain object（字段值保留原始 JS 类型）；
 * - `URLSearchParams`（全部按字符串读取；未出现与出现空串的语义差异由各字段规则处理）。
 *
 * 返回可判别联合：`{ ok: true, value }` 或 `{ ok: false, errors }`。
 */
export function parseChartStateV1(input: unknown): ChartStateV1ParseResult {
  const errors: ChartStateValidationError[] = []
  if (input instanceof URLSearchParams) {
    return parseFromParams(input, errors)
  }
  if (!isPlainObject(input)) {
    errors.push({
      field: '_input',
      code: 'invalid_input',
      message: `chart_state_v1 输入须为 plain object 或 URLSearchParams，收到 ${formatValue(input)}`,
    })
    return { ok: false, errors }
  }
  return parseFromObject(input, errors)
}

/**
 * 规范化 queryKey 状态维度（确定性序列化）：
 * - `null` / `undefined`（无激活 chart state）→ 空串 `''`，保持默认 OFF 行为零漂移；
 * - 有状态 → 按固定字段顺序序列化为 JSON 数组字符串，字段/类型任一不同均产生不同 key。
 * - `latest_bar_time` 是只读回执，不参与 queryKey 序列化（防缓存键抖动）；
 *   仅 `latest_bar_time` 变化时复用同一 queryKey，其余字段变更均严格隔离。
 */
export function chartStateQueryDimension(state: ChartStateV1 | null | undefined): string {
  if (!state) return ''
  return JSON.stringify([
    state.schema_version,
    state.symbol,
    state.interval,
    state.trade_date ?? null,
    state.as_of ?? null,
    state.share_asof_mode ?? null,
    state.adjustment,
    state.source_snapshot_hash ?? null,
    state.source_page ?? null,
  ])
}

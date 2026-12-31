import type { ShareAsofMode } from '@/lib/api'

export const SHARE_ASOF_MODES: readonly ShareAsofMode[] = ['display_compat', 'strict_pit']

export const PICKER_SOURCE_ID = 'stock-picker'

/** 严格校验 YYYY-MM-DD 且为真实存在的日历日期（拒绝 2026-02-30 等）。 */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const d = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value
}

function isShareAsofMode(value: string): value is ShareAsofMode {
  return (SHARE_ASOF_MODES as readonly string[]).includes(value)
}

export interface BuildPickerBacktestInput {
  symbols: readonly string[]
  strategy?: string | null
  asOf?: string | null
  snapshotVer?: string | null
  shareAsofMode?: ShareAsofMode | null
}

/**
 * 构造选股页「一键回测」查询串（不含前导 ?）。
 * 只透传调用方快照中真实存在的 as_of / signature / share_asof_mode，缺失即省略，绝不编造。
 */
export function buildPickerBacktestSearch(input: BuildPickerBacktestInput): string {
  const symbols = input.symbols.map(s => s.trim()).filter(Boolean)
  const params = new URLSearchParams()
  params.set('symbols', symbols.join(','))
  params.set('source', PICKER_SOURCE_ID)
  if (input.strategy) params.set('strategy', input.strategy)
  if (input.asOf && isValidIsoDate(input.asOf)) params.set('as_of', input.asOf)
  if (input.snapshotVer && input.snapshotVer.trim()) params.set('snapshot_ver', input.snapshotVer)
  if (input.shareAsofMode && isShareAsofMode(input.shareAsofMode)) {
    params.set('share_asof_mode', input.shareAsofMode)
  }
  return params.toString()
}

export interface ParsedPickerBacktestContext {
  /** URL 中是否携带任何来源上下文参数 */
  hasContext: boolean
  source: string | null
  sourceLabel: string
  asOf: string | null
  snapshotVer: string | null
  /** null 表示未传该参数（沿用页面默认/保存值）；非法枚举时降级为 display_compat */
  shareAsofMode: ShareAsofMode | null
  /** share_asof_mode 参数存在但值非法 */
  shareAsofModeInvalid: boolean
  symbolCount: number
  warnings: string[]
}

export function parsePickerBacktestContext(searchParams: URLSearchParams): ParsedPickerBacktestContext {
  const rawSource = searchParams.get('source')
  const source = rawSource && rawSource.trim() ? rawSource.trim() : null
  const rawAsOf = searchParams.get('as_of')
  const rawVer = searchParams.get('snapshot_ver')
  const rawMode = searchParams.get('share_asof_mode')
  const symbolCount = (searchParams.get('symbols') ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean).length

  const hasContext = rawSource !== null || rawAsOf !== null || rawVer !== null || rawMode !== null
  const warnings: string[] = []

  let asOf: string | null = null
  if (rawAsOf !== null) {
    if (isValidIsoDate(rawAsOf)) {
      asOf = rawAsOf
    } else {
      warnings.push(`来源选股时点 as_of「${rawAsOf}」格式非法，已忽略（需为 YYYY-MM-DD 有效日期）`)
    }
  }

  let shareAsofMode: ShareAsofMode | null = null
  let shareAsofModeInvalid = false
  if (rawMode !== null) {
    if (isShareAsofMode(rawMode)) {
      shareAsofMode = rawMode
    } else {
      shareAsofMode = 'display_compat'
      shareAsofModeInvalid = true
      warnings.push(`share_asof_mode「${rawMode}」不在白名单内，已安全降级为默认 display_compat`)
    }
  }

  const snapshotVer = rawVer && rawVer.trim() ? rawVer : null
  if (hasContext && symbolCount === 0) {
    warnings.push('来源上下文未携带有效标的（symbols 为空），请手动确认回测标的池后再运行')
  }

  return {
    hasContext,
    source,
    sourceLabel: source === PICKER_SOURCE_ID ? '选股页（StockPicker）' : (source ?? '外部上下文链接'),
    asOf,
    snapshotVer,
    shareAsofMode,
    shareAsofModeInvalid,
    symbolCount,
    warnings,
  }
}

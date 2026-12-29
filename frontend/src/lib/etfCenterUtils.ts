/**
 * V9-S3a ETF 中心（盘后日频）纯函数工具集：
 * 格式化、单位换算、真零 vs 缺失、代码/权重参数校验、组合缺日断线与契约一致性检查。
 * 纯函数零 IO、零存储访问；界面绝不输出英文 `unknown` 或 `UNOBSERVABLE_SAMPLING_GAP`。
 */
import type { EtfCompareResponse, EtfRankingItem } from './api/etfCenter'

export type WindowPeriod = 1 | 5 | 20

export function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** 带正负号的数字（正数加 +，负数自带 -，真 0 显示 0 不带 +）。 */
export function formatSigned(v: unknown, digits = 2, suffix = ''): string {
  if (!isFiniteNum(v)) return '—'
  const rounded = Number(v.toFixed(digits))
  const zeroFixed = Object.is(rounded, -0) ? 0 : rounded
  const sign = zeroFixed > 0 ? '+' : ''
  return `${sign}${zeroFixed.toFixed(digits)}${suffix}`
}

export function formatUnsigned(v: unknown, digits = 2, suffix = ''): string {
  if (!isFiniteNum(v)) return '—'
  const rounded = Number(v.toFixed(digits))
  const clean = Object.is(rounded, -0) ? 0 : rounded
  return `${clean.toFixed(digits)}${suffix}`
}

/** 份额变动：原始单位为「份」，换算为「万份」。真实 0 显 0，缺失显 —。 */
export function formatShareChangeWan(v: unknown, digits = 2): string {
  if (!isFiniteNum(v)) return '—'
  return formatSigned(v / 1e4, digits)
}

/** 总份额：原始「份」换算为「亿份」。 */
export function formatTotalSharesYi(v: unknown, digits = 2): string {
  if (!isFiniteNum(v)) return '—'
  return formatUnsigned(v / 1e8, digits)
}

/** 成交额：原始「元」换算为「亿元」。 */
export function formatAmountYi(v: unknown, digits = 2): string {
  if (!isFiniteNum(v)) return '—'
  return formatUnsigned(v / 1e8, digits)
}

/** 净流入（亿元口径）：带正负号；真 0 显 0.00 或 0。 */
export function formatInflowYi(v: unknown, digits = 2): string {
  if (!isFiniteNum(v)) return '—'
  return formatSigned(v, digits)
}

/** A 股涨跌幅：后端 `pct_chg` 为百分数原值（如 1.23 = +1.23%）。 */
export function formatPctChg(v: unknown, digits = 2): string {
  if (!isFiniteNum(v)) return '—'
  return formatSigned(v, digits, '%')
}

export function pctToneClass(v: unknown): string {
  if (!isFiniteNum(v) || v === 0) return 'text-muted'
  return v > 0 ? 'text-bull' : 'text-bear'
}

export const MISSING_REASON_LABELS: Record<string, string> = {
  no_etf_shares_partition: '该统计日无实披份额落盘分区',
  shares_value_missing: '该标的实披份额字段缺失',
  no_derived_inflow_sample: '无可计算的按份额变化估算样本（缺基线或实披份额）',
  no_article_authoritative_flow: '该统计日无权威稿件数据',
  no_common_valid_trade_date: '所选标的无共同有效交易日',
  no_trading_date_reference: '尚无落盘交易日可作统计参照',
}

export function missingReasonLabel(code: string | null | undefined): string {
  if (!code || code === 'unknown' || code.toLowerCase() === 'unknown') return '未知原因'
  return MISSING_REASON_LABELS[code] ?? '数据暂未提供'
}

export function sanitizeUiText(value: unknown): string {
  if (value == null) return '未知'
  const s = String(value).trim()
  if (!s) return '未知'
  if (s.toLowerCase() === 'unknown') return '未知'
  return s
    .replace(/UNOBSERVABLE_SAMPLING_GAP/g, '分钟级不可评（缺连续分钟样本）')
    .replace(/\bunknown\b/gi, '未知')
}

export function minuteStatusLabel(status: unknown): string {
  const s = String(status ?? '')
  if (s === 'UNOBSERVABLE_SAMPLING_GAP') return '分钟级不可评（缺连续分钟样本）'
  if (s.startsWith('partial_continuous_minute_partitions:')) {
    const n = s.split(':')[1]
    return `仅有部分分钟分区（${n} 日连续样本仍不足）`
  }
  return s ? sanitizeUiText(s) : '未知'
}

export function priceBasisLabel(v: unknown): string {
  if (v === 'unadjusted_close') return '未复权收盘价'
  return '口径未提供'
}

export function rebalanceModeLabel(v: unknown): string {
  if (v === 'fixed_weight_daily_normalized') return '固定权重每日归一（不再平衡回原权重）'
  return '口径未提供'
}

// ===== 代码与权重参数校验 =====

export function normalizeEtfCode(raw: string): string {
  const t = raw.trim().toUpperCase()
  return t.includes('.') ? t.split('.')[0] : t
}

export function isValidEtfCode6(raw: string): boolean {
  return /^\d{6}$/.test(normalizeEtfCode(raw))
}

/** 按 6 位代码去重加入已选列表：重复静默忽略返回原数组引用标记，超过 8 只返回 limitExceeded。 */
export function addSymbolToSelection(
  current: string[],
  rawCode: string,
  max = 8,
): { next: string[]; added: boolean; duplicate: boolean; limitExceeded: boolean; code: string } {
  const code = normalizeEtfCode(rawCode)
  if (!isValidEtfCode6(code)) return { next: current, added: false, duplicate: false, limitExceeded: false, code }
  if (current.includes(code)) return { next: current, added: false, duplicate: true, limitExceeded: false, code }
  if (current.length >= max) return { next: current, added: false, duplicate: false, limitExceeded: true, code }
  return { next: [...current, code], added: true, duplicate: false, limitExceeded: false, code }
}

export interface WeightValidationResult {
  valid: boolean
  errors: Record<string, string>
  orderedErrors: Array<{ symbol: string; message: string }>
  weights?: number[]
}

/** 权重按代码绑定正有限数；返回按 symbols 顺序的错误列表以便聚焦首错。 */
export function validateWeights(symbols: string[], rawWeights: Record<string, string>): WeightValidationResult {
  const errors: Record<string, string> = {}
  const orderedErrors: Array<{ symbol: string; message: string }> = []
  const weights: number[] = []
  for (const sym of symbols) {
    const raw = (rawWeights[sym] ?? '').trim()
    const n = raw === '' ? NaN : Number(raw)
    let msg = ''
    if (raw === '') msg = `${sym} 的权重不能为空`
    else if (!Number.isFinite(n)) msg = `${sym} 的权重必须为有限数值`
    else if (n <= 0) msg = `${sym} 的权重必须大于 0`
    if (msg) {
      errors[sym] = msg
      orderedErrors.push({ symbol: sym, message: msg })
    } else {
      weights.push(n)
    }
  }
  return { valid: orderedErrors.length === 0, errors, orderedErrors, weights: orderedErrors.length === 0 ? weights : undefined }
}

// ===== 排行取值（三套来源物理独立，不跨列回填） =====

export function pickExchangeChange(item: EtfRankingItem, w: WindowPeriod): number | null {
  const e = item.exchange_reported_shares
  const v = w === 1 ? e.change_1d : w === 5 ? e.change_5d : e.change_20d
  return isFiniteNum(v) ? v : null
}

export function pickDerivedInflowYi(item: EtfRankingItem, w: WindowPeriod): number | null {
  const d = item.derived_estimate
  const v = w === 1 ? d.inflow_1d_yi : w === 5 ? d.inflow_5d_yi : d.inflow_20d_yi
  return isFiniteNum(v) ? v : null
}

export function pickArticleFlowYi(item: EtfRankingItem, w: WindowPeriod): number | null {
  const a = item.article_authoritative
  const v = w === 1 ? a.flow_net : w === 5 ? a.flow_net_5d : a.flow_net_20d
  return isFiniteNum(v) ? v : null
}

export function sortByLabel(sortBy: string): string {
  const map: Record<string, string> = {
    amount: '成交额',
    pct_chg: '涨跌幅',
    shares: '总份额',
    change_1d: '份额变动（1 期）',
    change_5d: '份额变动（5 期）',
    change_20d: '份额变动（20 期）',
  }
  return map[sortBy] ?? sortBy
}

// ===== 组合缺日断线与契约一致性 =====

export interface PortfolioGapAnalysis {
  /** 是否存在任何成分曲线或组合值在断线日仍返回了非空组合值（后端契约差异） */
  contractAnomaly: boolean
  anomalyDates: string[]
  commonValidDates: string[]
  gapDates: string[]
  appliedStart: string | null
  appliedEnd: string | null
}

export function analyzePortfolioGaps(data: EtfCompareResponse): PortfolioGapAnalysis {
  const series = Array.isArray(data.series) ? data.series : []
  const symbols = Array.isArray(data.symbols) ? data.symbols : []
  const anomalyDates: string[] = []
  const gapDates: string[] = []
  const commonValidDates: string[] = []

  for (const row of series) {
    const allPresent = symbols.every(sym => {
      const nav = row.normalized_nav?.[sym]
      return isFiniteNum(nav)
    })
    if (allPresent && isFiniteNum(row.portfolio_nav)) {
      commonValidDates.push(row.trade_date)
    } else {
      gapDates.push(row.trade_date)
      if (isFiniteNum(row.portfolio_nav)) anomalyDates.push(row.trade_date)
    }
  }

  return {
    contractAnomaly: anomalyDates.length > 0,
    anomalyDates,
    commonValidDates,
    gapDates,
    appliedStart: series[0]?.trade_date ?? data.base_trade_date,
    appliedEnd: series[series.length - 1]?.trade_date ?? null,
  }
}

export interface ChartSegment {
  points: Array<{ x: number; y: number }>
}

/** 把连续非空点切成线段（遇 null 断线，不插值不重配权），用于 SVG path。 */
export function splitContiguousSegments(
  series: Array<{ trade_date: string }>,
  valueAt: (row: { trade_date: string }) => number | null,
): Array<Array<{ trade_date: string; value: number }>> {
  const segs: Array<Array<{ trade_date: string; value: number }>> = []
  let cur: Array<{ trade_date: string; value: number }> = []
  for (const row of series) {
    const v = valueAt(row)
    if (isFiniteNum(v)) {
      cur.push({ trade_date: row.trade_date, value: v })
    } else if (cur.length > 0) {
      segs.push(cur)
      cur = []
    }
  }
  if (cur.length > 0) segs.push(cur)
  return segs
}

/** 将后端英文 methodology 字段名与表达式清洗为中文可读说明，不外露原字段名或 =null。 */
export function formatMethodologyFormula(formula: string | undefined): string {
  if (!formula) return ''
  return formula
    .replace(/amount_percentile/g, '成交额分位')
    .replace(/share_change_abs_rank_pct/g, '份额绝对变化分位')
    .replace(/hot_score/g, '综合分位')
    .replace(/\s*\*\s*/g, ' × ')
    .replace(/\s*\+\s*/g, ' + ')
}

export function formatMethodologyPolicy(policy: string | undefined): string {
  if (!policy) return ''
  return policy
    .replace(/hot_score\s*=\s*null/g, '综合分位暂缺')
    .replace(/=\s*null/g, '暂缺')
    .replace(/unobservable_reason\s*=/g, '不可观测原因：')
    .replace(/unobservable_reason/g, '不可观测原因')
    .replace(/UNOBSERVABLE_SAMPLING_GAP/g, '样本不足不可评')
    .replace(/hot_score/g, '综合分位')
    .replace(/amount_percentile/g, '成交额分位')
    .replace(/share_change_abs_rank_pct/g, '份额绝对变化分位')
}

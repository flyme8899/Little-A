/**
 * S4 模拟盘与观察计划护栏 — 纯函数模型（零 React、零后端改动、零实盘路径）。
 *
 * 口径对齐 backend/app/strategy/paper.py 与 backend/app/api/paper.py（只读核对，不修改后端）：
 * - LOT_SIZE = 100 股整数手；amount 模式按参考价（未传则后端取最近日线收盘价）向下折算整手；
 * - 佣金双边默认万 2.5 且单笔最低 5 元，印花税默认万 5 仅卖出，滑点默认 5 bps（买加卖减）；
 * - ETF 即时单自动转次日开盘；T+1 当日买入次一交易日可卖。
 * 本文件绝不直接访问 localStorage（遵守 ESLint 集中存储规则）；会话留痕通过 KVStoreLike 注入读写 sessionStorage。
 */
import type { KVStoreLike } from './uiV9Flags'

export const PAPER_GUARD_LOT_SIZE = 100
export const PAPER_PRICE_DEVIATION_THRESHOLD_PCT = 10
export const PAPER_AUDIT_STORAGE_KEY = 'tf-ui-v9-paper-plan-guard-audit-v1'
export const PAPER_AUDIT_MAX_ENTRIES = 100

export interface PaperFeeParams {
  commission_pct: number
  stamp_tax_pct: number
  slippage_bps: number
}

export const PAPER_FEE_DEFAULTS: PaperFeeParams = {
  commission_pct: 0.00025,
  stamp_tax_pct: 0.0005,
  slippage_bps: 5,
}

// ===== 护栏 1：本地草案校验与本地/服务端边界 =====

export interface DraftValidation {
  valid: boolean
  errors: string[]
  /** 非阻断预估提醒（如按前端参考价估算不足一手，最终由后端最近日线收盘价折算） */
  warnings?: string[]
}

export interface OrderDraftInput {
  symbol: string
  side: 'buy' | 'sell'
  qtyMode: 'qty' | 'amount'
  qty: string
  amount: string
  orderType: 'market' | 'next_open' | 'close'
  /** 护栏核价用的本地可选委托价文本（绝不随原接口 payload 提交） */
  orderPriceText?: string
}

function parseStrictNumber(raw: string): { empty: boolean; num: number } {
  const t = raw.trim()
  if (t === '') return { empty: true, num: NaN }
  return { empty: false, num: Number(t) }
}

export function validateOrderDraft(input: OrderDraftInput, refPrice?: number | null): DraftValidation {
  const errors: string[] = []
  const warnings: string[] = []
  const sym = (input.symbol ?? '').trim()
  if (!sym) errors.push('标的代码不能为空')
  else if (sym.length < 6) errors.push('标的代码格式非法（至少 6 位代码）')
  if (input.side !== 'buy' && input.side !== 'sell') errors.push('买卖方向非法')
  if (!['market', 'next_open', 'close'].includes(input.orderType)) errors.push('订单类型非法')

  if (input.qtyMode === 'qty') {
    const { empty, num } = parseStrictNumber(input.qty)
    if (empty) errors.push('委托数量不能为空')
    else if (!Number.isFinite(num)) errors.push('委托数量必须为有限数值（不能为 NaN/Infinity）')
    else if (num <= 0) errors.push('委托数量必须为正数')
    else if (num % PAPER_GUARD_LOT_SIZE !== 0) errors.push(`委托数量必须为整手（${PAPER_GUARD_LOT_SIZE} 股的整数倍）`)
  } else if (input.qtyMode === 'amount') {
    const { empty, num } = parseStrictNumber(input.amount)
    if (empty) errors.push('委托金额不能为空')
    else if (!Number.isFinite(num)) errors.push('委托金额必须为有限数值（不能为 NaN/Infinity）')
    else if (num <= 0) errors.push('委托金额必须为正数')
    else if (refPrice != null && Number.isFinite(refPrice) && refPrice > 0 && num / refPrice < PAPER_GUARD_LOT_SIZE) {
      warnings.push(`按当前参考价 ${refPrice} 预估金额折算不足一手（${PAPER_GUARD_LOT_SIZE} 股）；后端将按最近日线收盘价折算，若仍不足一手可能被拒`)
    }
  } else {
    errors.push('数量/金额模式非法')
  }

  if (input.orderPriceText != null && input.orderPriceText.trim() !== '') {
    const { num } = parseStrictNumber(input.orderPriceText)
    if (!Number.isFinite(num) || num <= 0) errors.push('委托核价必须为正有限数值')
  }

  return { valid: errors.length === 0, errors, warnings }
}

export interface AutoRuleDraftInput {
  name: string
  matchId: string
  sizeMode: 'fixed_amount' | 'pct_equity'
  sizeValue: string
  cooldownDays: string
}

export function validateAutoRuleDraft(input: AutoRuleDraftInput): DraftValidation {
  const errors: string[] = []
  if (!(input.name ?? '').trim()) errors.push('规则名称不能为空')
  if (!(input.matchId ?? '').trim()) errors.push('匹配目标（策略或监控规则 ID）不能为空')

  const size = parseStrictNumber(input.sizeValue)
  if (size.empty) errors.push('仓位数值不能为空')
  else if (!Number.isFinite(size.num)) errors.push('仓位数值必须为有限数值')
  else if (size.num <= 0) errors.push('仓位数值必须为正数')
  else if (input.sizeMode === 'pct_equity' && size.num > 100) errors.push('权益百分比仓位不能超过 100%')

  const cd = parseStrictNumber(input.cooldownDays)
  if (cd.empty) errors.push('冷却天数不能为空')
  else if (!Number.isFinite(cd.num) || !Number.isInteger(cd.num) || cd.num < 0) errors.push('冷却天数必须为非负整数')

  return { valid: errors.length === 0, errors, warnings: [] }
}

export type PlanItemScope = 'local_draft' | 'server_persisted'

export const DRAFT_BOUNDARY_MODEL = {
  localDraft: {
    scope: 'local_draft' as PlanItemScope,
    label: '本地输入草案',
    persisted: false,
    description: '仅保存在当前页面内存中的未提交输入；刷新或关闭页面即丢失。',
  },
  serverPlan: {
    scope: 'server_persisted' as PlanItemScope,
    label: '服务端已保存计划',
    persisted: true,
    description: '已由模拟盘后端持久化的订单或自动跟单规则；只能通过撤单/删除规则等显式接口变更。',
  },
} as const

export const RESET_DRAFT_IMPACT = {
  clearsLocalInputs: true,
  clearsServerOrders: false,
  clearsServerRules: false,
  notice: '已清空本地输入草案（仅重置当前页面本地表单，不影响服务端已保存的模拟订单与自动规则）。',
} as const

// ===== 护栏 2：费率与成交假设摘要 =====

export interface FeeFillAssumptions {
  commissionText: string
  stampTaxText: string
  slippageText: string
  matchRuleText: string
  tPlusOneText: string
  isolationText: string
  lines: string[]
}

const ORDER_TYPE_CN: Record<'market' | 'next_open' | 'close', string> = {
  market: '即时',
  next_open: '次日开盘',
  close: '当日收盘',
}

export function buildFeeFillAssumptions(params: {
  fees?: PaperFeeParams | null
  side?: 'buy' | 'sell'
  orderType?: 'market' | 'next_open' | 'close'
}): FeeFillAssumptions {
  const fees = params.fees ?? PAPER_FEE_DEFAULTS
  const side = params.side ?? 'buy'
  const orderType = params.orderType ?? 'next_open'

  const commissionText = `佣金 ${(fees.commission_pct * 10000).toFixed(2)}‱（万${(fees.commission_pct * 10000).toFixed(2)}，买卖双边收取，单笔最低 5 元）`
  const stampTaxText = `印花税 ${(fees.stamp_tax_pct * 1000).toFixed(2)}‰（千${(fees.stamp_tax_pct * 1000).toFixed(2)}，仅卖出收取）`
  const slippageText = `滑点 ${fees.slippage_bps} bps（买方向上滑 ${fees.slippage_bps} bps、卖方向下滑 ${fees.slippage_bps} bps）`

  let matchRuleText: string
  if (orderType === 'market') {
    matchRuleText = side === 'buy'
      ? '即时（market）单：交易时段按最新快照价加滑点撮合；ETF 即时单自动转次日开盘撮合'
      : '即时（market）单：交易时段按最新快照价减滑点撮合；ETF 即时单自动转次日开盘撮合'
  } else if (orderType === 'next_open') {
    matchRuleText = `次日开盘（next_open）单：以真实开盘价为基准按买卖方向加减滑点撮合（${ORDER_TYPE_CN.next_open}）`
  } else {
    matchRuleText = `当日收盘（close）单：以真实收盘价为基准按买卖方向加减滑点撮合（${ORDER_TYPE_CN.close}）`
  }
  const tPlusOneText = 'T+1 规则：当日买入次一交易日方可卖出，超可卖数量或超可用资金将被后端拒绝'
  const isolationText = '仅模拟盘（虚拟资金撮合），与实盘持仓及真实 holdings.json 物理隔离，绝不触发任何实盘下单'

  return {
    commissionText,
    stampTaxText,
    slippageText,
    matchRuleText,
    tPlusOneText,
    isolationText,
    lines: [commissionText, stampTaxText, slippageText, matchRuleText, tPlusOneText, isolationText],
  }
}

// ===== 护栏 3：异常价格偏离判断与审计留痕 =====

export type RefPriceStatus = 'valid' | 'missing' | 'invalid'

export interface PriceAnomalyResult {
  abnormal: boolean
  reasons: string[]
  deviationPct: number | null
  refStatus: RefPriceStatus
  /** 非异常的信息提示（如未指定委托核价且缺参考现价时按撮合规则模拟成交） */
  notices?: string[]
}

export function evaluatePriceAnomaly(params: {
  orderPrice?: number | null
  refPrice?: number | null
  thresholdPct?: number
}): PriceAnomalyResult {
  const threshold = params.thresholdPct ?? PAPER_PRICE_DEVIATION_THRESHOLD_PCT
  const ref = params.refPrice
  const refStatus: RefPriceStatus = ref == null ? 'missing' : (!Number.isFinite(ref) || ref <= 0 ? 'invalid' : 'valid')
  const reasons: string[] = []
  const notices: string[] = []

  // ① 参考报价本身非法（0/负值/NaN/Infinity）：始终判异常
  if (refStatus === 'invalid') reasons.push('参考报价为 0、负值或非有限数值（报价异常）')

  // ② 缺参考现价：区分「用户明确填了委托核价需比对」与「未填核价常规建仓按撮合规则成交」
  if (refStatus === 'missing') {
    if (params.orderPrice != null) {
      reasons.push('已填写委托核价但无可用参考现价可比对，无法校验核价偏离')
    } else {
      notices.push('未获取到参考现价，按所选撮合价模拟成交')
    }
  }

  const op = params.orderPrice
  let deviationPct: number | null = null
  if (op != null) {
    if (!Number.isFinite(op) || op <= 0) {
      reasons.push('委托核价为 0、负值或非有限数值')
    } else if (refStatus === 'valid' && ref != null) {
      deviationPct = ((op - ref) / ref) * 100
      // ③ 浮点容差 1e-9：避免 0.33/0.3 恰 ±10% 边界被浮点尾差误判
      if (Math.abs(deviationPct) > threshold + 1e-9) {
        reasons.push(`委托价偏离参考现价 ${deviationPct > 0 ? '+' : ''}${deviationPct.toFixed(2)}%，超出 ±${threshold}% 阈值`)
      }
    }
  }

  return { abnormal: reasons.length > 0, reasons, deviationPct, refStatus, notices }
}

export interface PaperPlanAuditEntry {
  id: string
  ts: string
  account: string
  symbol: string
  side: string
  orderType: string
  orderPrice: number | null
  refPrice: number | null
  refStatus: RefPriceStatus
  deviationPct: number | null
  reasons: string[]
  basisNote: string
  summary: string
}

export function createAuditEntry(
  input: Omit<PaperPlanAuditEntry, 'id' | 'ts' | 'summary'>,
  now: Date = new Date(),
): PaperPlanAuditEntry {
  const ts = now.toISOString()
  const id = `${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`
  const sideLabel = input.side === 'buy' ? '买入' : input.side === 'sell' ? '卖出' : input.side
  const orderText = input.orderPrice != null ? String(input.orderPrice) : '市价/撮合价'
  const refText = input.refPrice != null && Number.isFinite(input.refPrice) ? String(input.refPrice) : `无有效参考价(${input.refStatus})`
  const summary = `[${ts.slice(0, 19).replace('T', ' ')}] 账户${input.account} ${input.symbol} ${sideLabel} 委托价${orderText} 参考价${refText}｜异常原因：${input.reasons.join('；')}｜依据：${input.basisNote}`
  return { ...input, id, ts, summary }
}

export function appendAuditEntry(
  list: PaperPlanAuditEntry[],
  entry: PaperPlanAuditEntry,
  max: number = PAPER_AUDIT_MAX_ENTRIES,
): PaperPlanAuditEntry[] {
  return [entry, ...list].slice(0, Math.max(1, max))
}

function defaultSessionStore(): KVStoreLike | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null
    const s = window.sessionStorage
    return { getItem: k => s.getItem(k), setItem: (k, v) => s.setItem(k, v) }
  } catch {
    return null
  }
}

function isAuditEntry(x: unknown): x is PaperPlanAuditEntry {
  return !!x && typeof x === 'object' && typeof (x as PaperPlanAuditEntry).id === 'string'
    && typeof (x as PaperPlanAuditEntry).summary === 'string'
}

export function loadAuditTrail(store?: KVStoreLike | null): PaperPlanAuditEntry[] {
  const target = store !== undefined ? store : defaultSessionStore()
  if (!target) return []
  try {
    const raw = target.getItem(PAPER_AUDIT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(isAuditEntry) : []
  } catch {
    return []
  }
}

export function saveAuditTrail(list: PaperPlanAuditEntry[], store?: KVStoreLike | null): boolean {
  const target = store !== undefined ? store : defaultSessionStore()
  if (!target) return false
  try {
    target.setItem(PAPER_AUDIT_STORAGE_KEY, JSON.stringify(list.slice(0, PAPER_AUDIT_MAX_ENTRIES)))
    return true
  } catch {
    return false
  }
}

export function clearAuditTrail(store?: KVStoreLike | null): void {
  saveAuditTrail([], store)
}

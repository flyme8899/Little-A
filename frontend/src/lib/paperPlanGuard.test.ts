import { describe, expect, it } from 'vitest'
import type { KVStoreLike } from './uiV9Flags'
import {
  DRAFT_BOUNDARY_MODEL,
  PAPER_AUDIT_STORAGE_KEY,
  RESET_DRAFT_IMPACT,
  appendAuditEntry,
  buildFeeFillAssumptions,
  clearAuditTrail,
  createAuditEntry,
  evaluatePriceAnomaly,
  loadAuditTrail,
  saveAuditTrail,
  validateAutoRuleDraft,
  validateOrderDraft,
  type PaperPlanAuditEntry,
} from './paperPlanGuard'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const store: KVStoreLike = {
    getItem: k => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v) },
  }
  return { store, data }
}

function makeAuditInput(over: Partial<Omit<PaperPlanAuditEntry, 'id' | 'ts' | 'summary'>> = {}) {
  return {
    account: 'acc_a',
    symbol: '600519.SH',
    side: 'buy',
    orderType: 'market',
    orderPrice: 12,
    refPrice: 10,
    refStatus: 'valid' as const,
    deviationPct: 20,
    reasons: ['委托价偏离参考现价 +20.00%，超出 ±10% 阈值'],
    basisNote: '人工复核定价依据',
    ...over,
  }
}

describe('paperPlanGuard 纯函数护栏模型', () => {
  it('订单草案校验：合法整手通过；空值/非有限/负值/非整手全部拦截并报中文原因', () => {
    expect(validateOrderDraft({ symbol: '600519.SH', side: 'buy', qtyMode: 'qty', qty: '100', amount: '10000', orderType: 'market' }).valid).toBe(true)
    expect(validateOrderDraft({ symbol: '  ', side: 'buy', qtyMode: 'qty', qty: '100', amount: '', orderType: 'market' }).errors).toContain('标的代码不能为空')

    for (const [qty, frag] of [['', '不能为空'], ['abc', '有限数值'], ['Infinity', '有限数值'], ['0', '正数'], ['-100', '正数'], ['150', '整数倍']] as const) {
      const r = validateOrderDraft({ symbol: '600519.SH', side: 'buy', qtyMode: 'qty', qty, amount: '', orderType: 'market' })
      expect(r.valid).toBe(false)
      expect(r.errors.some(e => e.includes(frag))).toBe(true)
    }
  })

  it('金额模式与委托核价校验：不足一手拦截、核价非正有限拦截', () => {
    const base = { symbol: '600519.SH', side: 'buy' as const, qtyMode: 'amount' as const, qty: '', orderType: 'market' as const }
    expect(validateOrderDraft({ ...base, amount: '10000' }, 10).valid).toBe(true)
    const critical = validateOrderDraft({ ...base, amount: '500' }, 10)
    expect(critical.valid).toBe(true)
    expect(critical.warnings?.some(w => w.includes('不足一手'))).toBe(true)
    expect(validateOrderDraft({ ...base, amount: '-100' }, 10).valid).toBe(false)
    expect(validateOrderDraft({ ...base, amount: '' }, 10).valid).toBe(false)
    expect(validateOrderDraft({ ...base, amount: '-20' }, 10).valid).toBe(false)
    expect(validateOrderDraft({ ...base, amount: 'NaN' }, 10).valid).toBe(false)
    expect(validateOrderDraft({ ...base, amount: '10000', orderPriceText: '0' }, 10).valid).toBe(false)
    expect(validateOrderDraft({ ...base, amount: '10000', orderPriceText: '12.5' }, 10).valid).toBe(true)
  })

  it('自动规则草案校验：名称/目标/仓位百分比/冷却天数边界', () => {
    const ok = validateAutoRuleDraft({ name: '规则A', matchId: 's1', sizeMode: 'fixed_amount', sizeValue: '10000', cooldownDays: '5' })
    expect(ok.valid).toBe(true)
    expect(validateAutoRuleDraft({ name: ' ', matchId: 's1', sizeMode: 'fixed_amount', sizeValue: '10000', cooldownDays: '5' }).valid).toBe(false)
    expect(validateAutoRuleDraft({ name: 'A', matchId: '', sizeMode: 'fixed_amount', sizeValue: '10000', cooldownDays: '5' }).valid).toBe(false)
    expect(validateAutoRuleDraft({ name: 'A', matchId: 's1', sizeMode: 'pct_equity', sizeValue: '120', cooldownDays: '5' }).valid).toBe(false)
    expect(validateAutoRuleDraft({ name: 'A', matchId: 's1', sizeMode: 'pct_equity', sizeValue: '100', cooldownDays: '0' }).valid).toBe(true)
    for (const cd of ['-1', '1.5', 'NaN', '']) {
      expect(validateAutoRuleDraft({ name: 'A', matchId: 's1', sizeMode: 'fixed_amount', sizeValue: '100', cooldownDays: cd }).valid).toBe(false)
    }
  })

  it('本地草案与服务端计划边界模型清晰且重置不影响服务端', () => {
    expect(DRAFT_BOUNDARY_MODEL.localDraft.persisted).toBe(false)
    expect(DRAFT_BOUNDARY_MODEL.serverPlan.persisted).toBe(true)
    expect(RESET_DRAFT_IMPACT.clearsServerOrders).toBe(false)
    expect(RESET_DRAFT_IMPACT.clearsServerRules).toBe(false)
    expect(RESET_DRAFT_IMPACT.notice).toContain('不影响服务端已保存')
  })

  it('费率与成交假设摘要使用真实账户费率并写明最低 5 元/T+1/物理隔离/ETF 口径', () => {
    const a = buildFeeFillAssumptions({ fees: { commission_pct: 0.0003, stamp_tax_pct: 0.0005, slippage_bps: 8 }, side: 'sell', orderType: 'market' })
    expect(a.commissionText).toContain('3.00‱')
    expect(a.commissionText).toContain('最低 5 元')
    expect(a.stampTaxText).toContain('0.50‰')
    expect(a.stampTaxText).toContain('仅卖出')
    expect(a.slippageText).toContain('8 bps')
    expect(a.matchRuleText).toContain('ETF 即时单自动转次日开盘')
    expect(a.tPlusOneText).toContain('T+1')
    expect(a.isolationText).toContain('物理隔离')
    expect(a.isolationText).toContain('holdings.json')

    const nextOpen = buildFeeFillAssumptions({ fees: null, orderType: 'next_open' })
    expect(nextOpen.commissionText).toContain('2.50‱')
    expect(nextOpen.matchRuleText).toContain('开盘价')
  })

  it('异常价格判断：缺参考价/0报价/非有限报价/超 ±10% 均判异常，恰 ±10% 不误报', () => {
    // P1-1: 未填委托核价且缺参考现价 → 信息提示非阻断；填了核价但缺参考价 → 异常阻断
    const infoOnly = evaluatePriceAnomaly({ orderPrice: null, refPrice: null })
    expect(infoOnly.refStatus).toBe('missing')
    expect(infoOnly.abnormal).toBe(false)
    expect(infoOnly.notices?.some(n => n.includes('未获取到参考现价，按所选撮合价模拟成交'))).toBe(true)
    expect(evaluatePriceAnomaly({ orderPrice: 10, refPrice: null }).abnormal).toBe(true)
    expect(evaluatePriceAnomaly({ orderPrice: 10, refPrice: undefined }).abnormal).toBe(true)
    // 参考报价 0/非有限即使不填核价也异常
    expect(evaluatePriceAnomaly({ orderPrice: null, refPrice: 0 }).abnormal).toBe(true)
    for (const bad of [0, -2, NaN, Infinity]) {
      const r = evaluatePriceAnomaly({ refPrice: bad, orderPrice: 10 })
      expect(r.abnormal).toBe(true)
      expect(r.refStatus).toBe('invalid')
    }
    const exact = evaluatePriceAnomaly({ refPrice: 10, orderPrice: 11 })
    expect(exact.abnormal).toBe(false)
    expect(exact.deviationPct).toBeCloseTo(10, 8)
    const over = evaluatePriceAnomaly({ refPrice: 10, orderPrice: 11.2 })
    expect(over.abnormal).toBe(true)
    expect(over.reasons[0]).toContain('+12.00%')
    expect(evaluatePriceAnomaly({ refPrice: 10, orderPrice: 8.9 }).abnormal).toBe(true)
    expect(evaluatePriceAnomaly({ refPrice: 10, orderPrice: null }).abnormal).toBe(false)
    expect(evaluatePriceAnomaly({ refPrice: 10, orderPrice: 0 }).abnormal).toBe(true)
    expect(evaluatePriceAnomaly({ refPrice: 10, orderPrice: 15, thresholdPct: 50 }).abnormal).toBe(false)
  })

  it('审计留痕：创建、前插与上限截断、KVStoreLike 读写与清空、坏数据/异常容错', () => {
    const now = new Date('2026-12-28T08:30:00.000Z')
    const e1 = createAuditEntry(makeAuditInput(), now)
    expect(e1.ts).toBe('2026-12-28T08:30:00.000Z')
    expect(e1.summary).toContain('600519.SH')
    expect(e1.summary).toContain('人工复核定价依据')
    expect(e1.summary).toContain('+20.00%')

    const e2 = createAuditEntry(makeAuditInput({ symbol: '000001.SZ', basisNote: '第二条依据' }), new Date('2026-12-28T09:00:00.000Z'))
    let list = appendAuditEntry([e1], e2, 2)
    expect(list.map(x => x.id)).toEqual([e2.id, e1.id])
    const e3 = createAuditEntry(makeAuditInput({ symbol: '000002.SZ' }), new Date('2026-12-28T10:00:00.000Z'))
    list = appendAuditEntry(list, e3, 2)
    expect(list.length).toBe(2)
    expect(list[0].symbol).toBe('000002.SZ')

    const { store, data } = makeMemStore()
    expect(loadAuditTrail(store)).toEqual([])
    expect(saveAuditTrail(list, store)).toBe(true)
    expect(loadAuditTrail(store)).toHaveLength(2)

    data[PAPER_AUDIT_STORAGE_KEY] = '{broken json'
    expect(loadAuditTrail(store)).toEqual([])
    clearAuditTrail(store)
    expect(loadAuditTrail(store)).toEqual([])

    const throwing: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    expect(loadAuditTrail(throwing)).toEqual([])
    expect(saveAuditTrail(list, throwing)).toBe(false)
    expect(() => clearAuditTrail(throwing)).not.toThrow()
  })
})

describe('P2-2 / P1-1 对抗边界补测', () => {
  it('±10% 恰边界浮点容差不误报，超出 1e-9 容差即报', () => {
    expect(evaluatePriceAnomaly({ refPrice: 0.3, orderPrice: 0.33 }).abnormal).toBe(false)
    expect(evaluatePriceAnomaly({ refPrice: 0.3, orderPrice: 0.27 }).abnormal).toBe(false)
    expect(evaluatePriceAnomaly({ refPrice: 0.3, orderPrice: 0.3301 }).abnormal).toBe(true)
    expect(evaluatePriceAnomaly({ refPrice: 0.3, orderPrice: 0.2699 }).abnormal).toBe(true)
  })

  it('持仓参考价 0/NaN/Infinity 一律严格异常，委托核价缺失参考价严格异常', () => {
    for (const bad of [0, NaN, Infinity, -Infinity, -1]) {
      expect(evaluatePriceAnomaly({ refPrice: bad, orderPrice: null }).abnormal).toBe(true)
      expect(evaluatePriceAnomaly({ refPrice: bad, orderPrice: 12 }).abnormal).toBe(true)
    }
    const noRefWithPrice = evaluatePriceAnomaly({ refPrice: null, orderPrice: 15 })
    expect(noRefWithPrice.abnormal).toBe(true)
    expect(noRefWithPrice.reasons.some(r => r.includes('无法校验') || r.includes('无法比对'))).toBe(true)
  })
})

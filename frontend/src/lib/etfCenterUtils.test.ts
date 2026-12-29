import { describe, expect, it } from 'vitest'
import type { EtfCompareResponse, EtfRankingItem } from './api/etfCenter'
import {
  addSymbolToSelection,
  analyzePortfolioGaps,
  formatAmountYi,
  formatInflowYi,
  formatPctChg,
  formatShareChangeWan,
  formatTotalSharesYi,
  formatUnsigned,
  isValidEtfCode6,
  missingReasonLabel,
  minuteStatusLabel,
  normalizeEtfCode,
  pickArticleFlowYi,
  pickDerivedInflowYi,
  pickExchangeChange,
  rebalanceModeLabel,
  sanitizeUiText,
  splitContiguousSegments,
  validateWeights,
} from './etfCenterUtils'

function makeItem(over: Partial<EtfRankingItem> = {}): EtfRankingItem {
  return {
    symbol: '510300', name: '沪深300ETF', category: '沪深300', close: 4.0, pct_chg: 0, amount: 1.2e9, volume: 1e6,
    kline_trade_date: '2026-12-26',
    exchange_reported_shares: {
      shares: 1.5e10, change_1d: 0, change_5d: -2000000, change_20d: 5000000,
      as_of_trade_date: '2026-12-25', source_kind: 'exchange_reported_shares', missing_reason: null,
    },
    derived_estimate: {
      inflow_1d_yi: 0, inflow_5d_yi: -0.08, inflow_20d_yi: 0.2,
      provenance: 'fund_flow_shares_x_close', source_kind: 'derived_estimate', missing_reason: null,
    },
    article_authoritative: {
      flow_net: 0.05, flow_net_5d: null, flow_net_20d: -0.2, flow_diverged: true,
      source_kind: 'article_authoritative', missing_reason: null,
    },
    ...over,
  }
}

describe('etfCenterUtils 格式化与真零/缺失区分', () => {
  it('真实 0 显示 0 且不补 + 号；缺失/非有限显示 — 不补零', () => {
    expect(formatShareChangeWan(0)).toBe('0.00')
    expect(formatShareChangeWan(null)).toBe('—')
    expect(formatShareChangeWan(NaN)).toBe('—')
    expect(formatInflowYi(0)).toBe('0.00')
    expect(formatInflowYi(null)).toBe('—')
    expect(formatPctChg(0)).toBe('0.00%')
    expect(formatPctChg(1.25)).toBe('+1.25%')
    expect(formatPctChg(-0.8)).toBe('-0.80%')
    expect(formatPctChg(undefined)).toBe('—')
    expect(formatTotalSharesYi(1.5e10)).toBe('150.00')
    expect(formatAmountYi(1.2e9)).toBe('12.00')
    expect(formatUnsigned(0)).toBe('0.00')
  })

  it('三套来源按窗口独立取值绝不跨列回填；缺 5 期稿件返回 null 不沿用 1 期', () => {
    const item = makeItem()
    expect(pickExchangeChange(item, 1)).toBe(0)
    expect(pickExchangeChange(item, 5)).toBe(-2000000)
    expect(pickExchangeChange(item, 20)).toBe(5000000)
    expect(pickDerivedInflowYi(item, 5)).toBe(-0.08)
    expect(pickArticleFlowYi(item, 1)).toBe(0.05)
    // 5 期稿件缺失 → null（调用方显示「该窗口未提供」），绝不回落到 flow_net 0.05
    expect(pickArticleFlowYi(item, 5)).toBeNull()
    expect(pickArticleFlowYi(item, 20)).toBe(-0.2)
  })

  it('错误码与分钟状态全部中文呈现，零英文 unknown / UNOBSERVABLE_SAMPLING_GAP', () => {
    expect(missingReasonLabel('no_etf_shares_partition')).not.toContain('no_etf')
    expect(missingReasonLabel(null)).toBe('未知原因')
    expect(missingReasonLabel('unknown')).toBe('未知原因')
    expect(minuteStatusLabel('UNOBSERVABLE_SAMPLING_GAP')).toBe('分钟级不可评（缺连续分钟样本）')
    expect(minuteStatusLabel('partial_continuous_minute_partitions:12')).toContain('12')
    expect(sanitizeUiText('状态 UNKNOWN 且 UNOBSERVABLE_SAMPLING_GAP')).toBe('状态 未知 且 分钟级不可评（缺连续分钟样本）')
    expect(rebalanceModeLabel('fixed_weight_daily_normalized')).toContain('固定权重')
    expect(rebalanceModeLabel('other')).toBe('口径未提供')
  })

  it('代码规范化与按代码去重 2-8 只：同名异码允许、重复忽略、第 9 只拒绝保留原 8 只', () => {
    expect(normalizeEtfCode('510300.sh')).toBe('510300')
    expect(isValidEtfCode6('510300.SH')).toBe(true)
    expect(isValidEtfCode6('abc')).toBe(false)

    let sel: string[] = []
    const a = addSymbolToSelection(sel, '510300')
    expect(a.added).toBe(true)
    sel = a.next
    // 同名不同码允许
    const b = addSymbolToSelection(sel, '159915')
    expect(b.added).toBe(true)
    sel = b.next
    expect(addSymbolToSelection(sel, '510300').duplicate).toBe(true)
    expect(addSymbolToSelection(sel, '510300').next).toBe(sel)

    for (const code of ['510001', '510002', '510003', '510004', '510005', '510006']) {
      sel = addSymbolToSelection(sel, code).next
    }
    expect(sel).toHaveLength(8)
    const ninth = addSymbolToSelection(sel, '159999')
    expect(ninth.limitExceeded).toBe(true)
    expect(ninth.added).toBe(false)
    expect(ninth.next).toEqual(sel)
  })

  it('自定义权重按代码绑定正有限数：报错带 symbol 定位首错', () => {
    const ok = validateWeights(['510300', '159915'], { '510300': '2', '159915': '1' })
    expect(ok.valid).toBe(true)
    expect(ok.weights).toEqual([2, 1])
    const bad = validateWeights(['510300', '159915', '510500'], { '510300': '1', '159915': '0', '510500': '-2' })
    expect(bad.valid).toBe(false)
    expect(bad.orderedErrors[0].symbol).toBe('159915')
    expect(bad.orderedErrors[1].symbol).toBe('510500')
  })
})

describe('组合缺日断线与契约差异检测', () => {
  function makeCompare(series: EtfCompareResponse['series']): EtfCompareResponse {
    return {
      schema_version: 'etf_center_v1', data_frequency: 'daily', as_of_trade_date: '2026-12-26', deferred_capabilities: [],
      symbols: ['510300', '159915'], weights: null, normalized_weights: { '510300': 0.5, '159915': 0.5 },
      price_basis: 'unadjusted_close', dividend_included: false, cost_included: false,
      rebalance_mode: 'fixed_weight_daily_normalized', methodology_note: '',
      base_trade_date: '2026-12-24', missing_reason: null, series, summary: [],
    }
  }

  it('中间缺日：成分与组合曲线严格断线，断线日不纳入共同有效日', () => {
    const data = makeCompare([
      { trade_date: 'd1', prices: { '510300': 4, '159915': 2 }, normalized_nav: { '510300': 1, '159915': 1 }, portfolio_nav: 1, shares: {} },
      { trade_date: 'd2', prices: { '510300': null, '159915': 2.1 }, normalized_nav: { '510300': null, '159915': 1.05 }, portfolio_nav: null, shares: {} },
      { trade_date: 'd3', prices: { '510300': 4.2, '159915': 2.2 }, normalized_nav: { '510300': 1.05, '159915': 1.1 }, portfolio_nav: 1.075, shares: {} },
    ])
    const g = analyzePortfolioGaps(data)
    expect(g.contractAnomaly).toBe(false)
    expect(g.commonValidDates).toEqual(['d1', 'd3'])
    expect(g.gapDates).toEqual(['d2'])
    const segs = splitContiguousSegments(data.series.map(r => ({ trade_date: r.trade_date })), row => { const orig = data.series.find(x => x.trade_date === row.trade_date)!; return orig.normalized_nav['510300'] })
    expect(segs.map(s => s.length)).toEqual([1, 1])
  })

  it('缺成分但组合仍有值 → 判 contractAnomaly 触发前端暂停展示异常组合', () => {
    const data = makeCompare([
      { trade_date: 'd1', prices: { '510300': 4, '159915': 2 }, normalized_nav: { '510300': 1, '159915': 1 }, portfolio_nav: 1, shares: {} },
      { trade_date: 'd2', prices: { '510300': null, '159915': 2.1 }, normalized_nav: { '510300': null, '159915': 1.05 }, portfolio_nav: 0.525, shares: {} },
    ])
    expect(analyzePortfolioGaps(data).contractAnomaly).toBe(true)
  })
})

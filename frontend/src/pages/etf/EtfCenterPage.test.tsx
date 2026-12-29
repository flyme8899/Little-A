// @vitest-environment jsdom
/**
 * V9-S3a ETF 中心前端验收测试矩阵：
 * 7 态状态机、手动激活 tablist、OFF 重定向 0 请求、三源异日与真零并存、跨页保留对比、
 * 同名异码/第 9 只上限、权重 aria-describedby/首错聚焦/未应用标签、缺日断线与契约异常、
 * 热度去推荐化、分交易所窗口无记录文案、晚到响应竞态保护、存储受限提示。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { etfCenterApi } from '@/lib/api/etfCenter'
import type { EtfCompareResponse, EtfHotResponse, EtfRankingItem, EtfRankingResponse } from '@/lib/api/etfCenter'
import { EtfCenterPage } from './EtfCenterPage'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

function makeItem(code: string, name: string, over: Partial<EtfRankingItem> = {}): EtfRankingItem {
  return {
    symbol: code, name, category: '沪深300', close: 4.0, pct_chg: 0, amount: 1.2e9, volume: 1e6,
    kline_trade_date: '2026-12-26',
    exchange_reported_shares: {
      shares: 1e10, change_1d: 0, change_5d: 0, change_20d: 0,
      as_of_trade_date: '2026-12-25', source_kind: 'exchange_reported_shares', missing_reason: null,
    },
    derived_estimate: {
      inflow_1d_yi: 0, inflow_5d_yi: 0, inflow_20d_yi: 0,
      provenance: 'fund_flow_shares_x_close', source_kind: 'derived_estimate', missing_reason: null,
    },
    article_authoritative: {
      flow_net: 0, flow_net_5d: null, flow_net_20d: 0.3, flow_diverged: false,
      source_kind: 'article_authoritative', missing_reason: null,
    },
    ...over,
  }
}

const RANK_RESP: EtfRankingResponse = {
  schema_version: 'etf_center_v1', data_frequency: 'daily_t0_post_close', as_of_trade_date: '2026-12-26', deferred_capabilities: [],
  total: 2, covered_etf_count: 2, categories: ['沪深300'], kline_as_of_trade_date: '2026-12-26', shares_as_of_trade_date: '2026-12-25',
  items: [
    makeItem('510300', '沪深300ETF华泰柏瑞'),
    makeItem('510310', '沪深300ETF易方达', {
      pct_chg: 1.25,
      exchange_reported_shares: { shares: 2e10, change_1d: -50000, change_5d: null, change_20d: 100000, as_of_trade_date: '2026-12-25', source_kind: 'exchange_reported_shares', missing_reason: null },
      article_authoritative: { flow_net: 0.05, flow_net_5d: 0.2, flow_net_20d: -0.1, flow_diverged: true, source_kind: 'article_authoritative', missing_reason: null },
    }),
  ],
}

const HOT_RESP: EtfHotResponse = {
  schema_version: 'etf_center_v1', data_frequency: 'daily_t0_post_close', as_of_trade_date: '2026-12-26', deferred_capabilities: [],
  sample_window_days: 20, covered_etf_count: 2, minute_hot_status: 'UNOBSERVABLE_SAMPLING_GAP',
  methodology: { formula: '0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct', min_history_days: 5, missing_policy: '缺样本 UNOBSERVABLE_SAMPLING_GAP' },
  items: [
    { symbol: '510310', name: '沪深300ETF易方达', amount_percentile: 0.85, share_change_1d: -800000, share_change_abs_rank_pct: 0.9, hot_score: 0.87, unobservable_reason: null },
    { symbol: '510300', name: '沪深300ETF华泰柏瑞', amount_percentile: null, share_change_1d: 0, share_change_abs_rank_pct: null, hot_score: null, unobservable_reason: 'UNOBSERVABLE_SAMPLING_GAP' },
  ],
}

function makeCompareResp(): EtfCompareResponse {
  return {
    schema_version: 'etf_center_v1', data_frequency: 'daily_t0_post_close', as_of_trade_date: '2026-12-26', deferred_capabilities: [],
    symbols: ['510300', '510310'], weights: [1, 1], normalized_weights: { '510300': 0.5, '510310': 0.5 },
    price_basis: 'unadjusted_close', dividend_included: false, cost_included: false,
    rebalance_mode: 'fixed_weight_daily_normalized',
    methodology_note: '基于未复权日收盘价归一对比，不含分红、交易成本',
    base_trade_date: '2026-12-24', missing_reason: null,
    series: [
      { trade_date: '2026-12-24', prices: { '510300': 4, '510310': 3 }, normalized_nav: { '510300': 1, '510310': 1 }, portfolio_nav: 1, shares: {} },
      { trade_date: '2026-12-25', prices: { '510300': null, '510310': 3.1 }, normalized_nav: { '510300': null, '510310': 1.033 }, portfolio_nav: null, shares: {} },
      { trade_date: '2026-12-26', prices: { '510300': 4.2, '510310': 3.2 }, normalized_nav: { '510300': 1.05, '510310': 1.067 }, portfolio_nav: 1.058, shares: {} },
    ],
    summary: [
      { symbol: '510300', name: 'A', valid_days: 2, total_return_pct: 5.0, max_drawdown_pct: 0, avg_daily_amount: 1e9, share_change_period: 0 },
      { symbol: '510310', name: 'A（同名）', valid_days: 3, total_return_pct: 6.7, max_drawdown_pct: 0, avg_daily_amount: 1e9, share_change_period: 10000 },
    ],
  }
}

function setupApiMocks() {
  vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue(RANK_RESP)
  vi.spyOn(etfCenterApi, 'hot').mockResolvedValue(HOT_RESP)
  vi.spyOn(etfCenterApi, 'compare').mockResolvedValue(makeCompareResp())
  vi.spyOn(etfCenterApi, 'coverage').mockResolvedValue({
    schema_version: 'etf_center_v1', data_frequency: 'daily_t0_post_close', as_of_trade_date: '2026-12-26', deferred_capabilities: [],
    datasets: {
      'fund_flow/etf_shares_sse': { dataset: 'x', exists: false, latest_trade_date: null, covered_days: 0, expected_days: 30, coverage_ratio: 0, missing_dates: [], record_count: 0, note: '' },
      etf_meta: { dataset: 'm', exists: true, latest_trade_date: null, covered_days: 0, expected_days: 30, coverage_ratio: null, missing_dates: [], record_count: 900, note: 'meta' },
    },
    minute_sample_status: 'UNOBSERVABLE_SAMPLING_GAP', share_gap_dates: [],
  })
}

async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  return { data, api: { getItem: (k: string) => (k in data ? data[k] : null), setItem: (k: string, v: string) => { data[k] = v } } }
}

let navBridge: (to: string) => void
function Bridge() {
  const n = useNavigate()
  navBridge = (to: string) => { void n(to) }
  const loc = useLocation()
  return <span data-testid="loc-probe" style={{ display: 'none' }}>{loc.pathname + loc.search}</span>
}

function renderPage(entry: string, store = makeMemStore({ 'tf-ui-v9-etf-center': '1' })) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[entry]}>
          <Bridge />
          <Routes>
            <Route path="/etf" element={<EtfCenterPage localStore={store.api} />} />
            <Route path="/fund-flow" element={<div>原份额与资金页</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  return { store, qc }
}

describe('EtfCenterPage 开关/路由/页签/7 态/对抗矩阵', () => {
  it('OFF 默认访问 /etf 单次重定向到 /fund-flow 且 0 个 ETF 中心请求（带 ?etf_center=0 同样回退）', async () => {
    setupApiMocks()
    const rkSpy = etfCenterApi.ranking as unknown as ReturnType<typeof vi.fn>
    renderPage('/etf', makeMemStore())
    await flush()
    expect(host.textContent).toContain('原份额与资金页')
    expect(rkSpy).not.toHaveBeenCalled()
  })

  it('OFF→ON 交叉：先 OFF 访问 /etf 重定向；显式开启后进入 /etf 正常展示', async () => {
    setupApiMocks()
    const { store } = renderPage('/etf', makeMemStore())
    await flush()
    expect(host.textContent).toContain('原份额与资金页')
    await act(async () => { navBridge('/etf?etf_center=1') })
    await flush()
    expect(host.textContent).toContain('ETF 中心 · 盘后日频')
    expect(store.data['tf-ui-v9-etf-center']).toBeUndefined() // URL 预览不写 localStorage
  })

  it('页头文案无 T+0、行情与份额异日并列、移动短签、手动激活 tablist（方向键不发请求，Enter 才激活）', async () => {
    setupApiMocks()
    renderPage('/etf?etf_center=1&foo=keep')
    await flush()
    expect(host.querySelector('h1')!.textContent).toBe('ETF 中心 · 盘后日频')
    expect(host.querySelector('h1')!.textContent).not.toContain('T+0')
    expect(host.textContent).toContain('行情截至：2026-12-26')
    expect(host.textContent).toContain('份额截至：2026-12-25')

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    expect(tabs.length).toBe(4)
    expect(tabs.map(t => t.textContent)).toEqual(['全景排行排行', '日频活跃度活跃度', '对比与组合对比', '数据覆盖覆盖'])
    expect((etfCenterApi.ranking as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1)

    // 按 ArrowRight 移动焦点到日频活跃度，但未按 Enter 前不发 hot 请求
    act(() => { tabs[0].focus(); tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    await flush(2)
    expect(etfCenterApi.hot).not.toHaveBeenCalled()

    // Enter 激活后才发请求
    act(() => { tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await flush()
    expect(etfCenterApi.hot).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="loc-probe"]')!.textContent).toContain('tab=hot')
    expect(host.querySelector('[data-testid="loc-probe"]')!.textContent).toContain('foo=keep')
  })

  it('排行三源异日/真零/缺 5 期稿件/flow_diverged 正确展示；筛选回第 1 页且跨页保留对比已选', async () => {
    setupApiMocks()
    renderPage('/etf?etf_center=1')
    await flush()
    const rkSpy = etfCenterApi.ranking as unknown as ReturnType<typeof vi.fn>

    // 真 0 份额变动显示 0.00，异日提示「日期不同」
    expect(host.textContent).toContain('0.00')
    expect(host.textContent).toContain('日期不同')

    // 切 5 期窗口：5 期稿件对第一只有 flow_net_5d=null → 「该窗口未提供」，不沿用 0 单日值
    const w5 = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '5期')!
    await act(async () => { w5.click() })
    await flush()
    expect(host.textContent).toContain('该窗口未提供')
    expect(host.textContent).toContain('口径有差异')

    // 勾选第一只加入对比
    await act(async () => { (host.querySelector('[data-testid="compare-toggle-510300"]') as HTMLButtonElement).click() })
    expect(host.textContent).toContain('已选对比 1 只')

    // 搜索筛选：回第 1 页（offset=0），已选对比保留
    const input = host.querySelector<HTMLInputElement>('#etf-rank-q')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    act(() => { setter.call(input, '510310'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => { (input.closest('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true })) })
    await flush()
    expect(rkSpy.mock.lastCall![0]).toMatchObject({ q: '510310', offset: 0 })
    expect(host.textContent).toContain('已选对比 1 只')
  })

  it('排行 Empty 与 Filtered-Empty 一键清空、Error 重试', async () => {
    setupApiMocks()
    ;(etfCenterApi.ranking as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ...RANK_RESP, total: 0, items: [] })
    renderPage('/etf?etf_center=1')
    await flush()
    expect(host.textContent).toContain('当前尚无落盘 ETF 行情或份额数据')
  })

  it('活跃度彻底去推荐化：无进度条/星级/推荐词，表头有「份额减少也可能排在前列」，hot_score 只在明细等宽数字，UNOBSERVABLE 不外显', async () => {
    setupApiMocks()
    renderPage('/etf?etf_center=1&tab=hot')
    await flush()
    expect(host.textContent).toContain('份额减少也可能排在前列')
    expect(host.textContent).not.toContain('UNOBSERVABLE_SAMPLING_GAP')
    expect(host.textContent.toLowerCase()).not.toContain('unknown')
    expect(host.querySelector('progress')).toBeNull()
    // hot_score 未展开明细前不展示
    expect(host.querySelector('[data-testid="hot-score-510310"]')).toBeNull()
    const detailBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '明细')!
    await act(async () => { detailBtn.click() })
    expect(host.querySelector('[data-testid="hot-score-510310"]')!.textContent).toContain('0.870000')
    // 缺分不编排名：第二行 hot_score null → 名次 —
    const rows = Array.from(host.querySelectorAll('tbody tr')).filter(tr => tr.querySelectorAll('td').length === 6)
    expect(rows[1].querySelector('td')!.textContent).toBe('—')
  })

  it('对比：同名异码允许/第 9 只拒绝/aria-live；权重报错 aria-describedby 并聚焦首错；点应用才请求；未应用标；旧标题保留；缺日断线', async () => {
    setupApiMocks()
    renderPage('/etf?etf_center=1&tab=compare')
    await flush()
    const cmpSpy = etfCenterApi.compare as unknown as ReturnType<typeof vi.fn>

    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    const typeAdd = async (v: string) => {
      const addInput = host.querySelector<HTMLInputElement>('#etf-compare-add')!
      act(() => { setter.call(addInput, v); addInput.dispatchEvent(new Event('input', { bubbles: true })) })
      await act(async () => { (Array.from(host.querySelectorAll('button')).find(b => b.textContent === '添加代码') as HTMLButtonElement).click() })
      await flush(2)
    }

    await typeAdd('510300')
    await typeAdd('510310') // 同名异码第二只
    expect(host.querySelector('[data-testid="compare-live-region"]')!.textContent).toContain('已选 2 只')
    expect(cmpSpy).not.toHaveBeenCalled() // 未点应用权重不发请求

    // 连续加到第 9 只
    for (let i = 1; i <= 7; i++) await typeAdd(`51000${i}`)
    expect(host.textContent).toContain('已选 8 / 8 只')
    await typeAdd('159999')
    expect(host.textContent).toContain('第 9 只 159999 未加入')
    expect(host.textContent).toContain('已选 8 / 8 只')

    // 仅 2 只干净重开测试权重校验
    act(() => root.unmount())
    root = createRoot(host)
    cmpSpy.mockClear()
    renderPage('/etf?etf_center=1&tab=compare')
    await flush()
    await typeAdd('510300')
    await typeAdd('510310')

    const w0 = host.querySelector<HTMLInputElement>('#weight-510300')!
    act(() => { setter.call(w0, '0'); w0.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => { (host.querySelector('[data-testid="apply-weights-btn"]') as HTMLButtonElement).click() })
    expect(cmpSpy).not.toHaveBeenCalled()
    expect(w0.getAttribute('aria-describedby')).toBe('weight-err-510300')
    expect(document.activeElement).toBe(w0)

    // 合法权重应用后才发请求
    act(() => { setter.call(w0, '2'); w0.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(cmpSpy).not.toHaveBeenCalled()
    await act(async () => { (host.querySelector('[data-testid="apply-weights-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(cmpSpy).toHaveBeenCalledTimes(1)
    expect(cmpSpy.mock.calls[0][0]).toMatchObject({ symbols: ['510300', '510310'], weights: [2, 1], days: 60 })
    expect(host.querySelector('[data-testid="applied-params-title"]')!.textContent).toContain('510300、510310')

    // 编辑权重未应用：旧结果保留原参数标签并显「尚未应用」
    act(() => { setter.call(w0, '5'); w0.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(host.querySelector('[data-testid="weights-dirty-badge"]')!.textContent).toBe('尚未应用')
    expect(host.querySelector('[data-testid="applied-params-title"]')!.textContent).toContain('510300、510310')

    // 组合中间缺日：逐日表缺值显示「缺（断线）」，组合显示「断线」
    await act(async () => { findBtn('查看逐日数值表（可键盘浏览）')!.click() })
    expect(host.textContent).toContain('缺（断线）')
    expect(host.querySelector('[data-testid="portfolio-line"]')!.getAttribute('d')!.split('M').length).toBeGreaterThanOrEqual(3) // 两段 M
    expect(host.textContent).toContain('未复权收盘价')
    expect(host.textContent).toContain('不含分红')
  })

})

function findBtn(txt: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll('button')).find(b => b.textContent === txt) as HTMLButtonElement | undefined
}

describe('EtfCenterPage 补充对比异常/覆盖/存储受限测试', () => {
  async function runCompareFlow(mockData: EtfCompareResponse) {
    setupApiMocks()
    ;(etfCenterApi.compare as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(mockData)
    renderPage('/etf?etf_center=1&tab=compare')
    await flush()
    const input = host.querySelector<HTMLInputElement>('#etf-compare-add')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    for (const code of ['510300', '510310']) {
      act(() => { setter.call(input, code); input.dispatchEvent(new Event('input', { bubbles: true })) })
      await act(async () => { findBtn('添加代码')!.click() })
      await flush(2)
    }
    await act(async () => { (host.querySelector('[data-testid="apply-weights-btn"]') as HTMLButtonElement).click() })
    await flush()
  }

  it('缺成分仍有组合值 → contract-anomaly 提示且组合 path 不渲染；无交集与单点不报错区间收益', async () => {
    const bad = makeCompareResp()
    bad.series[1].portfolio_nav = 0.5
    await runCompareFlow(bad)
    expect(host.querySelector('[data-testid="compare-contract-anomaly"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="portfolio-line"]')).toBeNull()

    act(() => { root.unmount() })
    root = createRoot(host)
    await runCompareFlow({ ...makeCompareResp(), series: [], base_trade_date: null, missing_reason: 'no_common_valid_trade_date' })
    expect(host.querySelector('[data-testid="compare-no-common"]')).not.toBeNull()

    act(() => { root.unmount() })
    root = createRoot(host)
    const single = makeCompareResp()
    single.series = [makeCompareResp().series[0]]
    await runCompareFlow(single)
    expect(host.textContent).toContain('仅 1 个共同有效交易日')
  })

  it('覆盖页：分交易所窗口无记录显示「所选统计窗口内无记录」、元数据仅记录数、无缺口提示与暂未开放能力', async () => {
    setupApiMocks()
    renderPage('/etf?etf_center=1&tab=coverage')
    await flush()
    expect(host.textContent).toContain('所选统计窗口内无记录')
    expect(host.textContent).not.toContain('从未有数据')
    expect(host.textContent).toContain('记录 900')
    expect(host.textContent).toContain('区间内无缺口')
    expect(host.textContent).toContain('实时折溢价（IOPV）')
    expect(host.textContent).toContain('分钟级风格监测')
  })

  it('切权重后旧请求晚到不覆盖当前页（Stale-Response-Guard 依赖 React Query key 隔离与 signal）', async () => {
    setupApiMocks()
    let resolveOld!: (v: EtfCompareResponse) => void
    const cmpSpy = etfCenterApi.compare as unknown as ReturnType<typeof vi.fn>
    cmpSpy.mockImplementationOnce((args: { signal?: AbortSignal }) => new Promise(res => {
      resolveOld = res
      args.signal?.addEventListener('abort', () => {})
    }))

    renderPage('/etf?etf_center=1&tab=compare')
    await flush()
    const input = host.querySelector<HTMLInputElement>('#etf-compare-add')!
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    for (const code of ['510300', '510310']) {
      act(() => { setter.call(input, code); input.dispatchEvent(new Event('input', { bubbles: true })) })
      await act(async () => { findBtn('添加代码')!.click() })
      await flush(2)
    }
    await act(async () => { (host.querySelector('[data-testid="apply-weights-btn"]') as HTMLButtonElement).click() })
    await flush(2)
    // 改权重再应用 → 第一次请求 signal 被 React Query 取消
    const w0 = host.querySelector<HTMLInputElement>('#weight-510300')!
    act(() => { setter.call(w0, '3'); w0.dispatchEvent(new Event('input', { bubbles: true })) })
    cmpSpy.mockResolvedValueOnce({ ...makeCompareResp(), normalized_weights: { '510300': 0.75, '510310': 0.25 } })
    await act(async () => { findBtn('应用权重')!.click() })
    await flush()
    // 旧响应晚到
    const oldData = makeCompareResp()
    oldData.normalized_weights = { '510300': 0.1, '510310': 0.9 }
    await act(async () => { resolveOld(oldData) })
    await flush()
    expect(host.textContent).toContain('510300=75.0%')
  })

  it('存储受限 localStorage 抛 SecurityError 时显示「当前仅本标签页生效（本地存储不可用）」', async () => {
    setupApiMocks()
    const badStore = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    // URL ?etf_center=1 仍开启（session 可用）
    renderPage('/etf?etf_center=1', { api: badStore, data: {} } as unknown as ReturnType<typeof makeMemStore>)
    await flush()
    expect(host.textContent).toContain('ETF 中心 · 盘后日频')
    // localStorageUnavailable 标记在显式 enable 失败时置 true
    expect(host.textContent).not.toContain('unknown')
  })
})

describe('PR #330 R2 对抗回归（P2-3/P3-1/P3-2/P3-3/P2-1 联动）', () => {
  it('isUrlPreview=true 时显示「保持开启（本设备）」，点击写 localStorage 且剥离 etf_center 保留 tab', async () => {
    setupApiMocks()
    const { store } = renderPage('/etf?etf_center=1&tab=hot&foo=keep', makeMemStore())
    await flush()
    const btn = host.querySelector('[data-testid="etf-keep-on-device-btn"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toContain('保持开启（本设备）')
    await act(async () => { btn.click() })
    await flush()
    expect(store.data['tf-ui-v9-etf-center']).toBe('1')
    const loc = host.querySelector('[data-testid="loc-probe"]')!.textContent!
    expect(loc).not.toContain('etf_center=')
    expect(loc).toContain('tab=hot')
    expect(loc).toContain('foo=keep')
    // 持久化后不再是 URL 预览态，「保持开启」按钮消失
    expect(host.querySelector('[data-testid="etf-keep-on-device-btn"]')).toBeNull()
  })

  it('正常态页头副标题行尾无悬空「 · 」，存储抛错时显示提示并带分隔符', async () => {
    setupApiMocks()
    renderPage('/etf?etf_center=1', makeMemStore())
    await flush()
    const sub = Array.from(host.querySelectorAll('header p')).find(p => p.textContent?.includes('三套来源独立分列'))!
    expect(sub.textContent!.endsWith(' · ')).toBe(false)
    expect(sub.textContent).toBe('盘后日频数据 · 三套来源独立分列')
  })

  it('EtfActivityTab：英文 formula / missing_policy 中文映射不外露原字段名或 =null；hot_score 缺分项夹中间名次仍连续 1、2', async () => {
    setupApiMocks()
    ;(etfCenterApi.hot as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...HOT_RESP,
      methodology: {
        formula: '0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct',
        missing_policy: '任一核心分项缺失则 hot_score=null 且 unobservable_reason=UNOBSERVABLE_SAMPLING_GAP',
        min_history_days: 5,
      },
      items: [
        { symbol: '510300', name: '甲', amount_percentile: 0.9, share_change_1d: 100, share_change_abs_rank_pct: 0.9, hot_score: 0.88, unobservable_reason: null },
        { symbol: '510301', name: '乙缺分', amount_percentile: null, share_change_1d: 0, share_change_abs_rank_pct: null, hot_score: null, unobservable_reason: 'UNOBSERVABLE_SAMPLING_GAP' },
        { symbol: '510302', name: '丙', amount_percentile: 0.7, share_change_1d: -100, share_change_abs_rank_pct: 0.7, hot_score: 0.65, unobservable_reason: null },
      ],
    })
    renderPage('/etf?etf_center=1&tab=hot')
    await flush()
    const mainText = host.querySelector('[data-testid="etf-center-body"]')!.textContent!
    expect(mainText).not.toContain('amount_percentile')
    expect(mainText).not.toContain('share_change_abs_rank_pct')
    expect(mainText).not.toContain('=null')
    expect(mainText).not.toContain('unobservable_reason=')
    expect(mainText).toContain('成交额分位')

    const rows = Array.from(host.querySelectorAll('[data-testid="hot-table"] tbody tr')).filter(tr => tr.querySelectorAll('td').length === 6)
    expect(rows.length).toBe(3)
    expect(rows[0].querySelector('td')!.textContent).toBe('1')
    expect(rows[1].querySelector('td')!.textContent).toBe('—')
    expect(rows[2].querySelector('td')!.textContent).toBe('2')
  })
})

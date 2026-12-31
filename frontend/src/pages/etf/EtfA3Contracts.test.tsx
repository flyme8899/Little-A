// @vitest-environment jsdom
/**
 * Item 164 A3 ETF 中心离线行为补测（纯测试，0 业务源码改动）。
 *
 * 覆盖：三源分列不跨源补零、真 0 vs 缺失、行情/份额截至日分源、空态/筛选空/未检查不伪装无缺口、
 * 开关 OFF 零挂载零请求、ON→OFF 与切页签取消在途 AbortSignal、错误 quiet 不双弹 toast；
 * 排行表头「披露变动」合法 sort_by（change_1d/5d/20d）正反排序与全周期切窗联动回归契约。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { etfCenterApi, type EtfCoverageResponse, type EtfRankingItem, type EtfRankingResponse } from '@/lib/api/etfCenter'
import { EtfCenterPage } from './EtfCenterPage'
import { EtfRankingTab } from '@/components/etf/EtfRankingTab'
import { EtfCoverageTab } from '@/components/etf/EtfCoverageTab'
import { D0, D1, deferred, createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'

vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))

function makeItem(symbol: string, name: string, over: Partial<EtfRankingItem> = {}): EtfRankingItem {
  return {
    symbol,
    name,
    category: '沪深300',
    close: 4.2,
    pct_chg: 0,
    amount: 1.5e9,
    volume: 1e6,
    kline_trade_date: D1,
    exchange_reported_shares: {
      shares: 1e10, change_1d: 0, change_5d: 0, change_20d: 0,
      as_of_trade_date: D1, source_kind: 'exchange_reported_shares', missing_reason: null,
    },
    derived_estimate: {
      inflow_1d_yi: 0, inflow_5d_yi: 0, inflow_20d_yi: 0,
      provenance: 'fund_flow_shares_x_close', source_kind: 'derived_estimate', missing_reason: null,
    },
    article_authoritative: {
      flow_net: 0, flow_net_5d: 0, flow_net_20d: 0, flow_diverged: false,
      source_kind: 'article_authoritative', missing_reason: null,
    },
    ...over,
  }
}

function makeRankResp(items: EtfRankingItem[]): EtfRankingResponse {
  return {
    schema_version: 'etf_center_v1',
    data_frequency: 'daily_t0_post_close',
    as_of_trade_date: D1,
    deferred_capabilities: [],
    total: items.length,
    covered_etf_count: items.length,
    categories: ['沪深300'],
    kline_as_of_trade_date: D1,
    shares_as_of_trade_date: D0,
    items,
  }
}

function makeCoverageResp(days: number): EtfCoverageResponse {
  const st = {
    dataset: 'kline_etf_daily', exists: true, latest_trade_date: D1,
    covered_days: days, expected_days: days, coverage_ratio: 1,
    missing_dates: [], record_count: 100, note: '日频覆盖说明',
  }
  return {
    schema_version: 'etf_center_v1',
    data_frequency: 'daily_t0_post_close',
    as_of_trade_date: D1,
    deferred_capabilities: [],
    datasets: { kline_etf_daily: st, fund_flow: { ...st, dataset: 'fund_flow/etf_shares' } },
    minute_sample_status: 'UNOBSERVABLE_SAMPLING_GAP',
    share_gap_dates: [],
  }
}

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  return {
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = v },
  }
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
  }
}

async function renderNode(node: React.ReactNode, entry = '/etf') {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          {node}
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await flush(4)
}

function buttonByText(text: string): HTMLButtonElement {
  const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(text))
  expect(btn, `button containing ${text}`).toBeTruthy()
  return btn!
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  guard = createNetworkDenyGuard()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(async () => {
  act(() => root.unmount())
  client.clear()
  host.remove()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  expect(guard.blocked).toEqual([])
})

describe('Item 164 A3 ETF 口径真实性与开关隔离', () => {
  it('A3 正契约：三套来源物理分列、真 0 显 0 而缺失显「—」绝不跨源补零、异日分源标注、英文内部码不外露', async () => {
    const partialItem = makeItem('510300', '沪深300ETF', {
      exchange_reported_shares: {
        shares: 1e10, change_1d: 200_000, change_5d: null, change_20d: 0,
        as_of_trade_date: D0, source_kind: 'exchange_reported_shares', missing_reason: null,
      },
      derived_estimate: {
        inflow_1d_yi: null, inflow_5d_yi: null, inflow_20d_yi: null,
        provenance: 'fund_flow_shares_x_close', source_kind: 'derived_estimate', missing_reason: 'no_derived_inflow_sample',
      },
      article_authoritative: {
        flow_net: 3.5, flow_net_5d: null, flow_net_20d: 1.2, flow_diverged: false,
        source_kind: 'article_authoritative', missing_reason: null,
      },
    })
    const trueZeroItem = makeItem('510310', '沪深300ETF易方达')
    const missingArticleItem = makeItem('588000', '科创50ETF', {
      category: null,
      derived_estimate: {
        inflow_1d_yi: 1.25, inflow_5d_yi: null, inflow_20d_yi: null,
        provenance: 'fund_flow_shares_x_close', source_kind: 'derived_estimate', missing_reason: null,
      },
      article_authoritative: {
        flow_net: null, flow_net_5d: null, flow_net_20d: null, flow_diverged: false,
        source_kind: 'article_authoritative', missing_reason: 'no_article_authoritative_flow',
      },
    })
    const spy = vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue(makeRankResp([partialItem, trueZeroItem, missingArticleItem]))

    await renderNode(<EtfRankingTab selectedCodes={[]} onToggleCompare={() => {}} />)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0]!.signal).toBeDefined()

    const text = host.textContent ?? ''
    expect(text).toContain('部分指标存在缺失（显示「—」并附原因），未跨来源补零或回填')
    expect(text).toContain('行情截至：' + D1)
    expect(text).toContain('份额截至：' + D0)
    expect(text).toContain(`日期不同（行情 ${D1} / 份额 ${D0}）`)

    const rows = Array.from(host.querySelectorAll('[data-testid="ranking-table-desktop"] tbody tr'))
    expect(rows).toHaveLength(3)
    const tds0 = rows[0].querySelectorAll('td')
    expect(tds0[5].textContent).toBe('+20.00') // 实披变动独立列
    expect(tds0[6].textContent).toBe('—') // 估算缺失不取实披或稿件值补零
    expect(tds0[6].querySelector('span')?.getAttribute('title')).toBe('无可计算的按份额变化估算样本（缺基线或实披份额）')
    expect(tds0[7].textContent).toContain('+3.50') // 稿件有数仍独立显示

    const tds1 = rows[1].querySelectorAll('td')
    expect(tds1[5].textContent).toBe('0.00')
    expect(tds1[6].textContent).toBe('0.00')
    expect(tds1[7].textContent).toBe('0.00')

    const tds2 = rows[2].querySelectorAll('td')
    expect(tds2[6].textContent).toBe('+1.25')
    expect(tds2[7].textContent).toContain('—')
    expect(tds2[7].textContent).toContain('该窗口未提供')
    expect(tds2[7].textContent).not.toContain('1.25')

    expect(text).not.toContain('no_derived_inflow_sample')
    expect(text).not.toContain('no_article_authoritative_flow')
    expect(toast).not.toHaveBeenCalled()
  })

  it('A3 正契约：真空库/筛选无结果区分；覆盖缺分母时显示未检查而不伪造「无缺口」绿标', async () => {
    const spy = vi.spyOn(etfCenterApi, 'ranking')
      .mockResolvedValueOnce(makeRankResp([]))
      .mockResolvedValueOnce(makeRankResp([]))

    await renderNode(<EtfRankingTab selectedCodes={[]} onToggleCompare={() => {}} />)
    expect(host.textContent).toContain('当前尚无落盘 ETF 行情或份额数据（仅展示本地已落盘现状，不承诺立即补齐）。')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).not.toContain('筛选无结果')

    const input = host.querySelector<HTMLInputElement>('#etf-rank-q')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '不存在的代码')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[1]![0]!.q).toBe('不存在的代码')
    expect(host.textContent).toContain('筛选无结果')
    expect(host.textContent).not.toContain('当前尚无落盘 ETF 行情')

    act(() => root.unmount())
    root = createRoot(host)
    client.clear()
    vi.spyOn(etfCenterApi, 'coverage').mockResolvedValue({
      ...makeCoverageResp(30),
      as_of_trade_date: null,
      datasets: {
        kline_etf_daily: {
          dataset: 'kline_etf_daily', exists: false, latest_trade_date: null,
          covered_days: 0, expected_days: 0, coverage_ratio: null,
          missing_dates: [], record_count: 0, note: '未检查',
        },
      },
    })
    await renderNode(<EtfCoverageTab />)
    expect(host.textContent).toContain('未检查（缺交易日分母或统计区间，不判定为有缺口或无缺口）。')
    expect(host.textContent).not.toContain('区间内无缺口')
  })

  it('A3 正契约：排行切排序参数失败后旧表与空态均不残留（错误不伪装暂无），手动重试成功恢复', async () => {
    const itemA = makeItem('510300', '沪深300ETF')
    const itemB = makeItem('510310', '沪深300ETF易方达', {
      exchange_reported_shares: {
        shares: 1e10, change_1d: 500_000, change_5d: 0, change_20d: 0,
        as_of_trade_date: D1, source_kind: 'exchange_reported_shares', missing_reason: null,
      },
    })
    const spy = vi.spyOn(etfCenterApi, 'ranking')
      .mockResolvedValueOnce(makeRankResp([itemA, itemB]))
      .mockRejectedValueOnce(new Error('synthetic pct_chg sort down'))
      .mockResolvedValueOnce(makeRankResp([itemB, itemA]))

    await renderNode(<EtfRankingTab selectedCodes={[]} onToggleCompare={() => {}} />)
    await act(async () => { buttonByText('涨跌幅').click() })
    await flush()

    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[1]![0]!.sort_by).toBe('pct_chg')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('排行加载失败：synthetic pct_chg sort down')
    expect(host.querySelector('[data-testid="ranking-table-desktop"]')).toBeNull()
    expect(host.textContent).not.toContain('当前尚无落盘 ETF 行情') // 失败态不伪装成空库

    await act(async () => { buttonByText('重试').click() })
    await flush()
    expect(spy).toHaveBeenCalledTimes(3)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    const codes = Array.from(host.querySelectorAll('[data-testid="ranking-table-desktop"] tbody tr td:first-child')).map(td => td.textContent)
    expect(codes[0]).toContain('510310')
    expect(toast).not.toHaveBeenCalled()
  })

  it('A3 回归契约：披露变动表头传合法 sort_by 且正反排序可切，全部周期切窗自动同步排序字段/重置页码/列高亮正确', async () => {
    // 走真实 etfCenterApi.ranking → request → 本地受控 fetch，按后端真实白名单校验响应 422
    const allowed = new Set(['amount', 'pct_chg', 'shares', 'change_1d', 'change_5d', 'change_20d'])
    const queries: Array<{ sortBy: string; order: string; offset: string }> = []
    const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
      const params = new URLSearchParams(String(input).split('?')[1] ?? '')
      const sortBy = params.get('sort_by') ?? ''
      queries.push({ sortBy, order: params.get('order') ?? '', offset: params.get('offset') ?? '' })
      // backend/app/api/etf_center.py:48-49 与 services/etf_center.py:36-38 _SORT_FIELDS 白名单一致
      if (!allowed.has(sortBy)) {
        return new Response(JSON.stringify({ detail: 'invalid sort_by' }), {
          status: 422, headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ...makeRankResp([makeItem('510300', '沪深300ETF')]), total: 120 }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const changeTh = () => Array.from(host.querySelectorAll('th')).find(th => th.textContent?.includes('披露变动·万份'))!
    const clickBtn = async (text: string, exact = false) => {
      const btn = Array.from(host.querySelectorAll('button')).find(b => exact ? b.textContent === text : b.textContent?.includes(text)) as HTMLButtonElement
      expect(btn, `button ${text}`).toBeTruthy()
      await act(async () => { btn.click() })
      await flush()
    }

    await renderNode(<EtfRankingTab selectedCodes={[]} onToggleCompare={() => {}} />)
    expect(queries).toEqual([{ sortBy: 'amount', order: 'desc', offset: '0' }])

    // 1 期窗口点表头披露变动：发 change_1d（非 change_1），无 422，默认降序且列高亮
    await clickBtn('披露变动·万份')
    expect(queries.at(-1)).toEqual({ sortBy: 'change_1d', order: 'desc', offset: '0' })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(changeTh().getAttribute('aria-sort')).toBe('descending')

    // 同列表头反排序：change_1d + asc，aria-sort 同步
    await clickBtn('披露变动·万份')
    expect(queries.at(-1)).toEqual({ sortBy: 'change_1d', order: 'asc', offset: '0' })
    expect(changeTh().getAttribute('aria-sort')).toBe('ascending')

    // 已按涨跌幅列排序时切到第 2 页，再切全部支持周期（5 / 20 / 1）：自动同步合法 sort_by、重置 offset=0、保持列高亮
    await clickBtn('下一页', true)
    expect(queries.at(-1)).toMatchObject({ sortBy: 'change_1d', offset: '50' })

    for (const [label, sortBy] of [['5期', 'change_5d'], ['20期', 'change_20d'], ['1期', 'change_1d']] as const) {
      const prevCount = queries.length
      await clickBtn(label, true)
      expect(queries.length).toBe(prevCount + 1) // 每次切窗都真实发起新请求
      expect(queries.at(-1)).toEqual({ sortBy, order: 'asc', offset: '0' })
      const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!
      expect(btn.getAttribute('aria-pressed')).toBe('true')
      expect(changeTh().getAttribute('aria-sort')).toBe('ascending')
      expect(changeTh().textContent).toContain('↑')
      expect(host.querySelector('[role="alert"]')).toBeNull()
    }

    // 非涨跌排序切窗不强改排序字段；在非 1 期窗口点披露变动表头直接取当前窗口的合法 sort_by
    await clickBtn('成交额（亿元）')
    expect(queries.at(-1)).toEqual({ sortBy: 'amount', order: 'desc', offset: '0' })
    await clickBtn('5期', true)
    expect(queries.at(-1)).toEqual({ sortBy: 'amount', order: 'desc', offset: '0' })
    expect(changeTh().getAttribute('aria-sort')).toBe('none')
    await clickBtn('披露变动·万份')
    expect(queries.at(-1)).toEqual({ sortBy: 'change_5d', order: 'desc', offset: '0' })

    // 全程发出的 sort_by 全部落在后端白名单内，零非法字段与零 toast
    expect(queries.every(q => allowed.has(q.sortBy))).toBe(true)
    expect(queries.some(q => q.sortBy === 'change_1' || q.sortBy === 'change_5' || q.sortBy === 'change_20')).toBe(false)
    expect(toast).not.toHaveBeenCalled()
  })

  it('A3 正契约：覆盖页切60日失败仅显错误不残留旧30日无缺口绿标，手动重试成功恢复60日真实缺口数据', async () => {
    vi.spyOn(etfCenterApi, 'coverage')
      .mockResolvedValueOnce(makeCoverageResp(30))
      .mockRejectedValueOnce(new Error('synthetic coverage 60d down'))
      .mockResolvedValueOnce({
        ...makeCoverageResp(60),
        datasets: {
          kline_etf_daily: {
            dataset: 'kline_etf_daily', exists: true, latest_trade_date: D1,
            covered_days: 59, expected_days: 60, coverage_ratio: 59 / 60,
            missing_dates: [D0], record_count: 590, note: '缺一日',
          },
        },
        share_gap_dates: [D0],
      })

    await renderNode(<EtfCoverageTab />)
    expect(host.textContent).toContain('30 / 30 天')
    expect(host.textContent).toContain('区间内无缺口（按本地交易日参照核对）')

    const btn60 = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '60日')!
    await act(async () => { btn60.click() })
    await flush()

    expect(btn60.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('覆盖数据加载失败：synthetic coverage 60d down')
    expect(host.textContent).not.toContain('30 / 30 天')
    expect(host.textContent).not.toContain('区间内无缺口')

    await act(async () => { buttonByText('重试').click() })
    await flush()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('59 / 60 天')
    expect(host.textContent).toContain('区间内存在份额缺口 1 日')
    expect(host.textContent).not.toContain('区间内无缺口')
    expect(toast).not.toHaveBeenCalled()
  })

  it('A3 正契约：ETF 中心开关默认 OFF 零挂载零请求，ON→OFF 关闭时中止排行在途 AbortSignal', async () => {
    const rkSpy = vi.spyOn(etfCenterApi, 'ranking')
    const hotSpy = vi.spyOn(etfCenterApi, 'hot')
    const cmpSpy = vi.spyOn(etfCenterApi, 'compare')
    const covSpy = vi.spyOn(etfCenterApi, 'coverage')

    // 1) 默认 OFF：访问 /etf 单次回退 /fund-flow，四个端点全 0 调用
    await renderNode(
      <Routes>
        <Route path="/etf" element={<EtfCenterPage localStore={makeMemStore()} />} />
        <Route path="/fund-flow" element={<div data-testid="fund-flow-dest">原份额与资金页</div>} />
      </Routes>,
      '/etf',
    )
    expect(host.querySelector('[data-testid="fund-flow-dest"]')).not.toBeNull()
    expect(rkSpy).not.toHaveBeenCalled()
    expect(hotSpy).not.toHaveBeenCalled()
    expect(cmpSpy).not.toHaveBeenCalled()
    expect(covSpy).not.toHaveBeenCalled()

    // 2) 重新挂载为 ON：仅挂载默认排行页签（其余三页签 0 请求），排行请求挂起时关闭开关
    act(() => root.unmount())
    root = createRoot(host)
    client.clear()
    const gate = deferred<Awaited<ReturnType<typeof etfCenterApi.ranking>>>()
    rkSpy.mockImplementation(() => gate.promise)
    const onStore = makeMemStore({ 'tf-ui-v9-etf-center': '1' })
    await renderNode(
      <Routes>
        <Route path="/etf" element={<EtfCenterPage localStore={onStore} />} />
        <Route path="/fund-flow" element={<div data-testid="fund-flow-dest">原份额与资金页</div>} />
      </Routes>,
      '/etf',
    )
    expect(rkSpy).toHaveBeenCalledTimes(1)
    expect(hotSpy).not.toHaveBeenCalled()
    expect(cmpSpy).not.toHaveBeenCalled()
    expect(covSpy).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="ranking-skeleton"]')).not.toBeNull()
    const inflightSignal = rkSpy.mock.calls[0]![0]!.signal
    expect(inflightSignal).toBeInstanceOf(AbortSignal)
    expect(inflightSignal!.aborted).toBe(false)

    await act(async () => { (host.querySelector('[data-testid="etf-center-close-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(onStore.getItem('tf-ui-v9-etf-center')).toBe('0')
    expect(host.querySelector('[data-testid="fund-flow-dest"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ranking-skeleton"]')).toBeNull()
    expect(inflightSignal!.aborted).toBe(true) // 开关关闭卸载页签 -> React Query 取消在途查询并中止 signal
    gate.resolve(makeRankResp([]))
    await flush(2)
    expect(host.querySelector('[data-testid="etf-center-body"]')).toBeNull()
    expect(toast).not.toHaveBeenCalled()
  })

  it('A3 正契约：手动切换页签时中止切走页签的在途 AbortSignal，迟到响应不混入当前页签', async () => {
    vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue(makeRankResp([makeItem('510300', '沪深300ETF')]))
    const hotGate = deferred<Awaited<ReturnType<typeof etfCenterApi.hot>>>()
    const hotSpy = vi.spyOn(etfCenterApi, 'hot').mockImplementation(() => hotGate.promise)
    const covSpy = vi.spyOn(etfCenterApi, 'coverage').mockImplementation(() => new Promise(() => {}))

    await renderNode(<EtfCenterPage localStore={makeMemStore({ 'tf-ui-v9-etf-center': '1' })} />)
    await act(async () => { (host.querySelector('#etf-tab-hot') as HTMLButtonElement).click() })
    await flush(2)
    expect(hotSpy).toHaveBeenCalledTimes(1)
    const hotSignal = hotSpy.mock.calls[0]![0]!.signal
    expect(hotSignal?.aborted).toBe(false)

    await act(async () => { (host.querySelector('#etf-tab-coverage') as HTMLButtonElement).click() })
    await flush(2)
    expect(hotSignal?.aborted).toBe(true)
    expect(covSpy).toHaveBeenCalledTimes(1)
    expect(covSpy.mock.calls[0]![0]!.signal?.aborted).toBe(false)

    // hot 迟到回包也不显示在 coverage 页签下
    hotGate.resolve({
      schema_version: 'etf_center_v1', data_frequency: 'daily_t0_post_close', as_of_trade_date: D1,
      deferred_capabilities: [], sample_window_days: 20, covered_etf_count: 1,
      minute_hot_status: 'UNOBSERVABLE_SAMPLING_GAP', methodology: {},
      items: [{ symbol: '510300', name: '迟到热度标的', amount_percentile: 1, share_change_1d: 1, share_change_abs_rank_pct: 1, hot_score: 1, unobservable_reason: null }],
    })
    await flush(4)
    expect(host.textContent).not.toContain('迟到热度标的')
    expect(host.querySelector('#etf-panel-coverage')).not.toBeNull()
    expect(toast).not.toHaveBeenCalled()
  })
})

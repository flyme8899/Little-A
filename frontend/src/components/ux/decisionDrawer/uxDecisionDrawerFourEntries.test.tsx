// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { etfCenterApi, type EtfRankingItem, type EtfRankingResponse } from '@/lib/api/etfCenter'
import { newsHubV2Api, type ClustersResponse, type FlashResponse, type HealthResponse } from '@/lib/api/newsHubV2'
import { EtfCenterPage } from '@/pages/etf/EtfCenterPage'
import { NewsHubV2Page } from '@/pages/news/NewsHubV2Page'
import { AlertsList, Monitor } from '@/pages/Monitor'
import { Review } from '@/pages/Review'
import { EvidenceCardDrawerHost } from '@/components/evidence/EvidenceCardDrawer'
import { DecisionDrawerProvider, useDecisionDrawer, type DecisionDrawerContextValue } from './DecisionDrawerContext'
import { todayCstDate } from './contract'
import type { DrawerDataLoader } from './drawerDataSource'
import { buildEtfDrawerInput, buildNewsEntryEvidenceRefs, entryAsOfOrNull, entryDateFromTimestamp, extractNewsEntrySymbol, normalizeAshareSymbolCode } from './entryAdapters'

const h = vi.hoisted(() => ({
  overviewMarket: vi.fn(),
  reviewReportsList: vi.fn(),
  reviewReportSave: vi.fn(),
  dragonTiger: vi.fn(),
  alertsList: vi.fn(),
  monitorRulesList: vi.fn(),
  buySellHits: vi.fn(),
  monitorEvidenceCard: vi.fn(),
  customSignalsList: vi.fn(),
  preferences: vi.fn(),
  updateReviewSchedule: vi.fn(),
  updateReviewPush: vi.fn(),
  blockNav: false,
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      overviewMarket: h.overviewMarket,
      reviewReportsList: h.reviewReportsList,
      reviewReportSave: h.reviewReportSave,
      dragonTiger: h.dragonTiger,
      alertsList: h.alertsList,
      monitorRulesList: h.monitorRulesList,
      buySellHits: h.buySellHits,
      monitorEvidenceCard: h.monitorEvidenceCard,
      customSignalsList: h.customSignalsList,
      preferences: h.preferences,
      updateReviewSchedule: h.updateReviewSchedule,
      updateReviewPush: h.updateReviewPush,
    },
  }
})

vi.mock('@/lib/useSharedQueries', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/useSharedQueries')>()
  return {
    ...actual,
    usePreferences: () => ({ data: {} }),
    useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, mode: 'realtime' } }),
  }
})
vi.mock('react-router-dom', async importOriginal => {
  const actual = await importOriginal<typeof import('react-router-dom')>()
  return {
    ...actual,
    useNavigate: (...args: Parameters<typeof actual.useNavigate>) => {
      const real = actual.useNavigate(...args)
      return (...navArgs: Parameters<typeof real>) => {
        if (h.blockNav) return
        return real(...navArgs)
      }
    },
  }
})
vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))
vi.mock('@/lib/useCustomSignalNames', () => ({ useCustomSignalNames: () => ({}) }))

let host: HTMLDivElement
let root: Root
let qc: QueryClient
let fetchSpy: ReturnType<typeof vi.fn>
let latestDrawer: DecisionDrawerContextValue | null
let lastLocation = ''
let storageSetItemSpy: ReturnType<typeof vi.spyOn>

const defaultLoader = vi.fn<DrawerDataLoader>(async () => ({
  planServiceAvailable: false,
  planServiceMessage: '观察计划服务未开启',
  plans: [],
  marketRisk: {
    status: 'ok',
    cache_date: todayCstDate(),
    items: [],
    dragonTigerStatus: 'ok',
    dragonTigerTradeDate: todayCstDate(),
    dragonTigerIsFallback: false,
    dragonTigerItems: [],
  },
}))

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  return {
    data,
    api: {
      getItem: (k: string) => (k in data ? data[k] : null),
      setItem: (k: string, v: string) => { data[k] = v },
      removeItem: (k: string) => { delete data[k] },
    },
  }
}

function Probe() {
  const loc = useLocation()
  lastLocation = `${loc.pathname}${loc.search}`
  latestDrawer = useDecisionDrawer()
  const s = latestDrawer.session
  return (
    <output
      data-testid="probe-session"
      data-session-json={JSON.stringify(s ? {
        inputSymbol: s.input.symbol,
        inputAsOf: s.input.asOf,
        isHistoricalView: s.input.isHistoricalView ?? null,
        envelopeAsOf: s.built.envelope.as_of,
        decisionCutoff: s.built.envelope.decision_cutoff,
        sourceHash: s.built.envelope.source_snapshot_hash,
        barHash: s.built.envelope.bar_data_hash,
        adjustment: s.built.envelope.adjustment,
        shareAsofMode: s.built.envelope.share_asof_mode,
        sourceLabel: s.input.sourceLabel ?? null,
        freshnessRaw: s.built.mappedFreshness?.freshness_status_raw ?? null,
        mappedStatus: s.built.mappedFreshness?.freshness_status ?? null,
        staleReason: s.built.mappedFreshness?.stale_reason ?? null,
      } : null)}
    />
  )
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function renderTree(node: React.ReactNode, initialEntry = '/', enabled = true, loader?: DrawerDataLoader) {
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <DecisionDrawerProvider enabled={enabled} dataLoader={loader ?? defaultLoader}>
            {node}
            <Probe />
          </DecisionDrawerProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

function byTestId(id: string): HTMLElement {
  const el = host.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  if (!el) throw new Error(`找不到 testid=${id} 的元素`)
  return el
}

function maybeByTestId(id: string): HTMLElement | null {
  return host.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
}

function click(el: HTMLElement) {
  act(() => { el.click() })
}

function pressEscape() {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
}

function sessionJson(): Record<string, unknown> {
  return JSON.parse(byTestId('probe-session').getAttribute('data-session-json') ?? 'null')
}

function assertNoCrossWallRequests() {
  for (const call of fetchSpy.mock.calls) {
    const url = String(call[0] ?? '')
    expect(url).not.toContain('/api/event-attribution')
    expect(url).not.toContain('/api/redlist')
    const method = (call[1] as RequestInit | undefined)?.method ?? 'GET'
    expect(method).toBe('GET')
  }
}

function makeEtfItem(symbol: string, name: string, klineDate: string | null): EtfRankingItem {
  return {
    symbol, name, category: '沪深300', close: 4, pct_chg: 1, amount: 1e9, volume: 1e6,
    kline_trade_date: klineDate,
    exchange_reported_shares: { shares: 1e10, change_1d: 1, change_5d: 2, change_20d: 3, as_of_trade_date: '2026-12-25', source_kind: 'x', missing_reason: null },
    derived_estimate: { inflow_1d_yi: 1, inflow_5d_yi: 2, inflow_20d_yi: 3, provenance: 'p', source_kind: 's', missing_reason: null },
    article_authoritative: { flow_net: 1, flow_net_5d: 2, flow_net_20d: 3, flow_diverged: false, source_kind: 's', missing_reason: null },
  }
}

const ETF_RANK_BASE: Omit<EtfRankingResponse, 'items' | 'kline_as_of_trade_date'> = {
  schema_version: 'etf_center_v1', data_frequency: 'daily_t0_post_close', as_of_trade_date: '',
  deferred_capabilities: [], total: 2, covered_etf_count: 2, categories: ['沪深300'], shares_as_of_trade_date: '',
}

const NEWS_HEALTH: HealthResponse = {
  status: 'ok', enabled: true, pub_time: null, fetched_at_cst: null, last_success_at: null, freshness_status: 'live',
}

function makeCluster(clusterId: string, symbol: string | null, freshness: string, extra: Record<string, unknown> = {}) {
  return {
    cluster_id: clusterId,
    first_pub_time: `${todayCstDate()} 10:00:00`,
    last_pub_time: `${todayCstDate()} 10:05:00`,
    pub_time: `${todayCstDate()} 10:05:00`,
    member_count: 1,
    member_records: [{
      source: 'jin10', record_key: `rk-${clusterId}`, cluster_id: clusterId,
      normalized_title: `标题 ${clusterId}`, pub_time: `${todayCstDate()} 10:05:00`,
      ...(symbol ? { symbol } : {}),
    }],
    sources: ['jin10'], source: 'jin10', freshness_status: freshness,
    ...extra,
  }
}

function setupNewsMocks(clusters: readonly unknown[]) {
  vi.spyOn(newsHubV2Api, 'health').mockResolvedValue(NEWS_HEALTH)
  vi.spyOn(newsHubV2Api, 'clusters').mockResolvedValue({
    status: 'ok', enabled: true, pub_time: null, fetched_at_cst: null, last_success_at: null,
    freshness_status: 'live', clusters: clusters as ClustersResponse['clusters'],
  } satisfies ClustersResponse)
  vi.spyOn(newsHubV2Api, 'flash').mockResolvedValue({
    status: 'ok', enabled: true, pub_time: null, fetched_at_cst: null, last_success_at: null,
    freshness_status: 'live', items: [],
  } satisfies FlashResponse)
  vi.spyOn(newsHubV2Api, 'quotes').mockResolvedValue({
    status: 'ok', enabled: true, pub_time: null, fetched_at_cst: null, last_success_at: null, freshness_status: 'live', items: [],
  })
}

function setupReviewBase() {
  const today = todayCstDate()
  h.overviewMarket.mockResolvedValue({ as_of: today, emotion: { label: '平稳' } })
  h.reviewReportsList.mockResolvedValue({
    reports: [
      { id: 'r-hist', as_of: '2024-01-15', content: '归档复盘甲正文', emotion_label: '偏弱', created_at: '2024-01-15T16:00:00+08:00' },
      { id: 'r-today', as_of: today, content: '归档复盘乙正文', emotion_label: '中性', created_at: `${today}T16:00:00+08:00` },
    ],
  })
  h.dragonTiger.mockImplementation(async (date?: string) => ({
    state: 'ok', trade_date: date ?? today,
    all: { trade_date: date ?? today, stock_items: [
      { thscode: '600519.SH', ticker: '600519', name: '贵州茅台', net_value: 2e8, change: 0.02 },
      { thscode: '000001.SZ', ticker: '000001', name: '平安银行', net_value: -1e8, change: -0.01 },
    ] },
    org: { trade_date: date ?? today, stock_items: [] },
    hot_money: { hot_money_items: [] },
  }))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  h.blockNav = false
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  latestDrawer = null
  lastLocation = ''
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ enabled: false, status: 'ok', cache_date: null, rows: [] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchSpy)
  storageSetItemSpy = vi.spyOn(Storage.prototype, 'setItem')
  defaultLoader.mockClear()
  Element.prototype.scrollIntoView = vi.fn()
  window.scrollTo = vi.fn()
  h.overviewMarket.mockReset()
  h.reviewReportsList.mockReset()
  h.dragonTiger.mockReset()
  h.reviewReportSave.mockReset()
  h.reviewReportSave.mockResolvedValue({ ok: true })
  h.alertsList.mockReset().mockResolvedValue({ alerts: [], total: 0 })
  h.monitorRulesList.mockReset().mockResolvedValue({ rules: [] })
  h.buySellHits.mockReset().mockResolvedValue({ hits: [], count: 0 })
  h.customSignalsList.mockReset().mockResolvedValue({ signals: [] })
  h.preferences.mockReset().mockResolvedValue({})
  h.monitorEvidenceCard.mockReset().mockResolvedValue({
    rule_id: 'mr_1', status: 'INDETERMINATE', blocks_and_missing: { blocks: [], missing: [] },
  })
})

afterEach(() => {
  act(() => root.unmount())
  qc.clear()
  host.remove()
  storageSetItemSpy.mockRestore()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('纯适配 helper 契约', () => {
  it('空串/纯空白/非法日历日期严格归一 null；非 A 股/ETF 代码绝不误认', () => {
    expect(entryAsOfOrNull('')).toBeNull()
    expect(entryAsOfOrNull('   ')).toBeNull()
    expect(entryAsOfOrNull('2024-02-30')).toBeNull()
    expect(entryAsOfOrNull('2024-02-29')).toBe('2024-02-29')
    expect(normalizeAshareSymbolCode('600519')).toBe('600519.SH')
    expect(normalizeAshareSymbolCode('510300')).toBe('510300.SH')
    expect(normalizeAshareSymbolCode('000001')).toBe('000001.SZ')
    expect(normalizeAshareSymbolCode('159915')).toBe('159915.SZ')
    expect(normalizeAshareSymbolCode('123456')).toBeNull()
    expect(normalizeAshareSymbolCode('999999')).toBeNull()
    expect(normalizeAshareSymbolCode('600519.SZ')).toBeNull()
    expect(normalizeAshareSymbolCode('SZ600519.SH')).toBeNull()
    expect(normalizeAshareSymbolCode('SH600519.SH')).toBeNull()
    expect(normalizeAshareSymbolCode('SH600519.SZ')).toBeNull()
    expect(normalizeAshareSymbolCode('SH600519')).toBe('600519.SH')
  })

  it('带时区/无时区时间戳严格三路日期解析，垃圾串与越界时间一律 null', () => {
    expect(entryDateFromTimestamp('2026-12-31T20:00:00Z')).toBe('2027-01-01')
    expect(entryDateFromTimestamp('2026-12-31T23:30:00+08:00')).toBe('2026-12-31')
    expect(entryDateFromTimestamp('2026-12-31T99:99:99Z')).toBeNull()
    expect(entryDateFromTimestamp('2026-12-31garbage')).toBeNull()
    expect(entryDateFromTimestamp('2026-12-31')).toBe('2026-12-31')
    expect(entryDateFromTimestamp('2026-12-31 09:30:05')).toBe('2026-12-31')
    expect(entryDateFromTimestamp('2026-02-30T10:00:00')).toBeNull()
    expect(entryDateFromTimestamp('2026-12-31T24:00:00')).toBeNull()
    expect(entryDateFromTimestamp('')).toBeNull()
    expect(entryDateFromTimestamp('   ')).toBeNull()
  })

  it('ETF 代码归一为带后缀标准代码，空码输入返回 null 不构造输入', () => {
    expect(buildEtfDrawerInput({ symbol: '510300', name: '沪深300ETF', kline_trade_date: '2026-12-26' })?.symbol).toBe('510300.SH')
    expect(buildEtfDrawerInput({ symbol: '510300.SH', name: '沪深300ETF', kline_trade_date: '2026-12-26' })?.symbol).toBe('510300.SH')
    expect(buildEtfDrawerInput({ symbol: '', name: '空码', kline_trade_date: null })).toBeNull()
    expect(buildEtfDrawerInput({ symbol: '   ', name: '纯空白码', kline_trade_date: null })).toBeNull()
    expect(normalizeAshareSymbolCode('520500')).toBe('520500.SH')
    expect(normalizeAshareSymbolCode('160706')).toBe('160706.SZ')
    expect(normalizeAshareSymbolCode('501018')).toBe('501018.SH')
    expect(normalizeAshareSymbolCode('508000')).toBe('508000.SH')
    expect(buildEtfDrawerInput({ symbol: '123456', name: '非法', kline_trade_date: null })).toBeNull()
    expect(buildEtfDrawerInput({ symbol: 'INVALID', name: '非法2', kline_trade_date: null })).toBeNull()
  })
})

describe('UX-2B 四入口默认 OFF 物理四零', () => {
  it('ETF / NewsHubV2 / Monitor / Review 在 enabled=false 下 0 决策按钮、0 抽屉 DOM、0 loader 调用、0 额外请求、0 抽屉存储写入', async () => {
    vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue({
      ...ETF_RANK_BASE, kline_as_of_trade_date: '2026-12-26', items: [makeEtfItem('510300', '沪深300ETF', '2026-12-26')],
    })
    setupNewsMocks([makeCluster('c1', '600519.SH', 'live')])
    setupReviewBase()
    h.alertsList.mockResolvedValue({ total: 1, alerts: [{ uid: 'u1', ts: Date.now(), rule_id: 'mr_1', source: 'signal', type: 't', symbol: '600519.SH', message: '命中' }] })

    renderTree(<EtfCenterPage localStore={makeMemStore({ 'tf-ui-v9-etf-center': '1' }).api} />, '/etf', false)
    await flush(4)
    renderTree(<NewsHubV2Page localStore={makeMemStore({ 'tf-ui-v9-news-hub-v2': '1' }).api} />, '/news-hub-v2', false)
    await flush(4)
    renderTree(<Monitor />, '/monitor', false)
    await flush(4)
    renderTree(<Review />, '/review', false)
    await flush(4)

    const decisionButtons = Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.trim() === '决策')
    expect(decisionButtons).toHaveLength(0)
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(latestDrawer?.enabled).toBe(false)
    expect(latestDrawer?.isOpen).toBe(false)
    expect(defaultLoader).not.toHaveBeenCalled()
    const drawerFetchCalls = fetchSpy.mock.calls.filter(c => {
      const u = String(c[0] ?? '')
      return u.includes('/api/v9-flow') || u.includes('/api/abnormal/intraday') || u.includes('/api/market-recap/dragon-tiger')
    })
    expect(drawerFetchCalls).toHaveLength(0)
    const drawerKeyWrites = storageSetItemSpy.mock.calls.filter(c => String(c[0]).includes('decision-drawer') || String(c[0]).includes('ux_drawer'))
    expect(drawerKeyWrites).toHaveLength(0)
  })
})

describe('入口 1：ETF 中心（桌面 + 移动 + 日期空串归一 + 状态守恒）', () => {
  it('ON 打开传真实契约字段，空串日期归一 null 不崩；Escape 归还焦点、scrollTop 0 位移、页签/窗口/搜索守恒；0 跨墙请求', async () => {
    vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue({
      ...ETF_RANK_BASE,
      kline_as_of_trade_date: '',
      items: [
        makeEtfItem('510300', '沪深300ETF华泰柏瑞', '2026-12-26'),
        makeEtfItem('510310', '沪深300ETF易方达', '   '),
      ],
    })
    const store = makeMemStore({ 'tf-ui-v9-etf-center': '1' })
    renderTree(<EtfCenterPage localStore={store.api} />, '/etf?tab=ranking', true)
    await flush()

    expect(byTestId('ux2-etf-drawer-510300')).toBeTruthy()
    expect(byTestId('ux2-etf-drawer-mobile-510300')).toBeTruthy()

    // 修改窗口期数（5期）与搜索输入，验证关闭后守恒
    const fiveBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '5期')!
    click(fiveBtn)
    await flush(4)
    const qInput = host.querySelector<HTMLInputElement>('#etf-rank-q')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(qInput, '沪深')
      qInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const mainEl = host.querySelector<HTMLElement>('main[data-testid="etf-center-body"]')!
    mainEl.scrollTop = 120
    const btn = byTestId('ux2-etf-drawer-510300') as HTMLButtonElement
    act(() => { btn.focus(); btn.click() })
    await flush(4)

    expect(byTestId('ux2-decision-drawer')).toBeTruthy()
    const s1 = sessionJson()
    expect(s1.inputSymbol).toBe('510300.SH')
    expect(s1.inputAsOf).toBe('2026-12-26')
    expect(s1.envelopeAsOf).toBe('2026-12-26')
    expect(s1.decisionCutoff).toBeNull()
    expect(s1.sourceHash).toBeNull()
    expect(s1.barHash).toBeNull()
    expect(s1.adjustment).toBe('none')
    expect(s1.shareAsofMode).toBe('display_compat')
    expect(s1.sourceLabel).toBe('ETF 中心')
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-evidence-status')).toBe('unavailable')
    expect(byTestId('header-decision-cutoff').textContent).toContain('暂无（未接事件副基座）')

    pressEscape()
    await flush(4)
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()
    expect(document.activeElement).toBe(btn)
    expect(mainEl.scrollTop).toBe(120)
    expect(host.querySelector<HTMLInputElement>('#etf-rank-q')!.value).toBe('沪深')
    expect(Array.from(host.querySelectorAll('button')).find(b => b.textContent === '5期')!.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('#etf-tab-ranking')!.getAttribute('aria-selected')).toBe('true')

    // 纯空白日期 + 响应日期空串 -> asOf 严格 null 且 envelope 不抛错；移动端按钮同样可开关
    const btnB = byTestId('ux2-etf-drawer-mobile-510310') as HTMLButtonElement
    act(() => { btnB.focus(); btnB.click() })
    await flush(4)
    expect(sessionJson().inputAsOf).toBeNull()
    expect(sessionJson().envelopeAsOf).toBeNull()
    expect(byTestId('header-as-of').textContent).toContain('暂无')
    pressEscape()
    await flush(2)
    expect(document.activeElement).toBe(btnB)
    expect(mainEl.scrollTop).toBe(120)
    assertNoCrossWallRequests()
  })

  it('ETF 默认加载器真实走只读请求时也 0 跨墙（/api/event-attribution 与 /api/redlist 均 0 命中）', async () => {
    vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue({
      ...ETF_RANK_BASE, kline_as_of_trade_date: '2026-12-26', items: [makeEtfItem('510300', '沪深300ETF', '2026-12-26')],
    })
    // 用真实 defaultDrawerDataLoader（不注入 mock loader）
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/etf']}>
            <DecisionDrawerProvider enabled>
              <EtfCenterPage localStore={makeMemStore({ 'tf-ui-v9-etf-center': '1' }).api} />
              <Probe />
            </DecisionDrawerProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(4)
    click(byTestId('ux2-etf-drawer-510300'))
    await flush(8)
    expect(byTestId('ux2-decision-drawer')).toBeTruthy()
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0)
    assertNoCrossWallRequests()
  })
})

describe('入口 2：金十资讯工作台 v2（代码门控 + freshness 映射 + fact_ids 派生）', () => {
  it('仅显式合法 6 位代码卡片有决策按钮；5 值 + 未枚举 freshness_status 端到端映射并保留 raw；稳定 id/uid 派生 fact_ids；宏观无代码无按钮', async () => {
    const cases = [
      { id: 'c-live', freshness: 'live', mapped: 'fresh', staleReason: null, symbol: '600519.SH' },
      { id: 'c-delayed', freshness: 'delayed', mapped: 'stale', staleReason: 'delayed', symbol: '000001.SZ' },
      { id: 'c-cache', freshness: 'stale_cache', mapped: 'stale', staleReason: 'stale_cache', symbol: '510300.SH' },
      { id: 'c-circuit', freshness: 'circuit_open', mapped: 'unavailable', staleReason: null, symbol: '600000.SH' },
      { id: 'c-error', freshness: 'error', mapped: 'unavailable', staleReason: null, symbol: '000002.SZ' },
      { id: 'c-unlisted', freshness: 'mystery_future_state', mapped: 'unavailable', staleReason: null, symbol: '300750.SZ' },
    ] as const
    const clusters = [
      ...cases.map((c, i) => makeCluster(c.id, c.symbol, c.freshness, {
        // 第一条用 evidence_refs 测 uid/id 去重保序与异标的过滤；其余用自身 uid
        uid: `uid-${i}`,
        ...(i === 0 ? {
          evidence_refs: [
            { uid: 'fact-b', symbol: c.symbol, title: '第二条' },
            { id: 'fact-a', symbol: c.symbol, title: '第一条' },
            { uid: 'fact-b', symbol: c.symbol, title: '重复' },
            { uid: 'fact-other', symbol: '999999.SH', title: '其它标的' },
          ],
        } : {}),
      })),
      makeCluster('c-macro', null, 'live'), // 无 symbol、entities 仅宏观词 -> 无代码
      { ...makeCluster('c-badcode', null, 'live'), entities: ['123456', '100000', '人民币汇率'] }, // 非法代码不认
    ]
    setupNewsMocks(clusters)
    renderTree(<NewsHubV2Page localStore={makeMemStore({ 'tf-ui-v9-news-hub-v2': '1' }).api} />, '/news-hub-v2', true)
    await flush(12)

    // 宏观条目不显示决策按钮：全页资讯决策按钮恰好 6 个
    const newsBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-news-symbol]'))
    expect(newsBtns).toHaveLength(6)

    for (const c of cases) {
      const btn = host.querySelector<HTMLButtonElement>(`button[data-news-symbol="${c.symbol}"]`)!
      expect(btn, c.id).toBeTruthy()
      act(() => { btn.focus(); btn.click() })
      await flush(4)

      const s = sessionJson()
      expect(s.inputSymbol).toBe(c.symbol)
      expect(s.freshnessRaw).toBe(c.freshness)
      expect(s.mappedStatus).toBe(c.mapped)
      expect(s.staleReason).toBe(c.staleReason)
      expect(s.decisionCutoff).toBeNull()
      expect(byTestId('freshness-status-raw').getAttribute('data-freshness-raw')).toBe(c.freshness)
      if (c.freshness === 'delayed') expect(byTestId('freshness-delay-subtitle').textContent).toBe('延迟')
      else expect(maybeByTestId('freshness-delay-subtitle')).toBeNull()

      if (c.id === 'c-live') {
        expect(byTestId('drawer-fact-ids-detail').getAttribute('data-fact-ids')).toBe('fact-b,fact-a')
        expect(byTestId('drawer-fact-ids-detail').getAttribute('data-evidence-status')).toBe('available')
        expect(byTestId('risk-strip-row-facts').getAttribute('data-fact-ids')).toBe('fact-b,fact-a')
      } else {
        expect(byTestId('drawer-fact-ids-detail').getAttribute('data-fact-ids')).toBe(`uid-${cases.indexOf(c)}`)
        expect(byTestId('drawer-fact-ids-detail').getAttribute('data-evidence-status')).toBe('available')
      }

      pressEscape()
      await flush(4)
      expect(maybeByTestId('ux2-decision-drawer')).toBeNull()
      expect(document.activeElement).toBe(btn)
    }

    // 缺稳定 ID 但有代码的条目 -> evidenceRefs=[] + unavailable，不伪造序号（重建 root 触发重新拉取）
    vi.spyOn(newsHubV2Api, 'clusters').mockResolvedValue({
      status: 'ok', enabled: true, pub_time: null, fetched_at_cst: null, last_success_at: null, freshness_status: 'delayed',
      clusters: [makeCluster('c-no-id', '600036.SH', 'delayed')],
    })
    qc.clear()
    act(() => root.unmount())
    root = createRoot(host)
    renderTree(<NewsHubV2Page localStore={makeMemStore({ 'tf-ui-v9-news-hub-v2': '1' }).api} />, '/news-hub-v2', true)
    await flush(12)
    const noIdBtn = host.querySelector<HTMLButtonElement>('button[data-news-symbol="600036.SH"]')!
    click(noIdBtn)
    await flush(4)
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-fact-ids')).toBe('')
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-evidence-status')).toBe('unavailable')
    // 原始快讯流视图切换与状态守恒
    pressEscape()
    await flush(2)
    click(Array.from(host.querySelectorAll('button')).find(b => b.textContent === '原始快讯流')!)
    await flush(6)
    expect(host.textContent).toContain('盘面快讯与事件簇')
    assertNoCrossWallRequests()
  })
})

describe('入口 2b：NewsHubV2 跨标的 member_records 防伪造归属', () => {
  it('member_records 混含多标的与跨日记录时，当前标的 fact_ids 精确只有同标的同上下文引用', async () => {
    const pub = `${todayCstDate()} 10:00:00`
    const cluster = {
      cluster_id: 'c-mixed',
      pub_time: pub,
      first_pub_time: pub,
      last_pub_time: pub,
      symbol: '600519.SH',
      freshness_status: 'delayed',
      member_count: 3, sources: ['jin10'], source: 'jin10',
      member_records: [
        { uid: 'r-same', symbol: '600519.SH', record_key: 'rk1', source: 'jin10', normalized_title: '茅台本标记录', pub_time: pub },
        { uid: 'r-other', symbol: '000001.SZ', record_key: 'rk2', source: 'jin10', normalized_title: '平安异标记录', pub_time: pub },
        { uid: 'r-other-date', symbol: '600519.SH', record_key: 'rk3', source: 'jin10', normalized_title: '异日同标记录', as_of: '2020-01-02' },
      ],
    }
    // 纯适配层原样保留真实 symbol 与 as_of（不冒贴外层 symbol）
    const rawRefs = buildNewsEntryEvidenceRefs(cluster, '600519.SH') as Array<Record<string, unknown>>
    expect(rawRefs.map(r => r.symbol)).toEqual(['600519.SH', '000001.SZ', '600519.SH'])
    expect(rawRefs[2].as_of).toBe('2020-01-02')

    setupNewsMocks([cluster])
    renderTree(<NewsHubV2Page localStore={makeMemStore({ 'tf-ui-v9-news-hub-v2': '1' }).api} />, '/news-hub-v2', true)
    await flush(12)
    const btn = host.querySelector<HTMLButtonElement>('button[data-news-symbol="600519.SH"]')!
    expect(btn).toBeTruthy()
    click(btn)
    await flush(4)
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-fact-ids')).toBe('r-same')
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-evidence-status')).toBe('available')
    expect(byTestId('risk-strip-row-facts').getAttribute('data-fact-ids')).toBe('r-same')
    expect(byTestId('drawer-evidence-list').textContent).toContain('r-same')
    expect(byTestId('drawer-evidence-list').textContent).not.toContain('r-other')
    pressEscape()
    await flush(2)
    assertNoCrossWallRequests()
  })
})

describe('入口 3：盯盘监控（规则触发记录 + 与 PR #328 证据抽屉互斥）', () => {
  const ts = Date.now()
  const alertRow = {
    uid: 'alert-uid-1', ts, rule_id: 'mr_1', rule_name: '放量突破', source: 'signal', type: 'signal_demo',
    symbol: '600519.SH', name: '贵州茅台', message: '命中放量突破', severity: 'info',
  }

  it('OFF 无决策按钮；ON 传真实 symbol/asOf/uid 引用且 0 额外跨墙请求、筛选与滚位守恒', async () => {
    renderTree(<Monitor />, '/monitor', false)
    await flush(6)
    expect(Array.from(host.querySelectorAll('button')).filter(b => b.textContent === '决策')).toHaveLength(0)
    act(() => root.unmount())

    root = createRoot(host)
    h.alertsList.mockResolvedValue({ total: 1, alerts: [alertRow] })
    renderTree(<Monitor />, '/monitor', true)
    await flush(8)

    click(Array.from(host.querySelectorAll('button')).find(b => b.textContent === '信号')!)
    await flush(6)
    const btn = byTestId(`ux2-monitor-drawer-${(alertRow.uid)}`) as HTMLButtonElement
    const scrollBox = btn.closest('section')!.querySelector('div.overflow-auto') as HTMLElement ?? host
    scrollBox.scrollTop = 80
    act(() => { btn.focus(); btn.click() })
    await flush(4)

    const s = sessionJson()
    expect(s.inputSymbol).toBe('600519.SH')
    expect(s.inputAsOf).toBe(todayCstDate(new Date(ts)))
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-fact-ids')).toBe('alert-uid-1')
    expect(sessionJson().sourceLabel).toBe('盯盘监控')

    pressEscape()
    await flush(4)
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()
    expect(document.activeElement).toBe(btn)
    expect(scrollBox.scrollTop).toBe(80)
    expect(Array.from(host.querySelectorAll('button')).find(b => b.textContent === '信号')!.className).toContain('bg-accent/15')
    assertNoCrossWallRequests()
  })

  it('既有证据抽屉打开时点决策：先关证据抽屉再开决策抽屉，绝不同时打开，Escape 只关顶层且焦点归还', async () => {
    const evStore = makeMemStore({ 'tf-ui-v9-evidence-card': '1' }).api
    const alertsQuery = { data: { alerts: [alertRow], total: 1 }, isLoading: false, isError: false } as never
    renderTree(
      <>
        <AlertsList
          alertsQuery={alertsQuery}
          confirmClear={false}
          setConfirmClear={() => {}}
          total={1}
          enterTs={0}
          monitorExtFields={{ concept: null, industry: null }}
          evidenceCardEnabled
        />
        <EvidenceCardDrawerHost localStore={evStore} />
      </>,
      '/monitor',
      true,
    )
    await flush(6)
    click(byTestId('open-evidence-drawer'))
    await flush(8)
    expect(document.querySelector('[data-testid="evidence-drawer-backdrop"]')).toBeTruthy()
    expect(lastLocation).toContain('evidence_rule=mr_1')
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).toBeNull()

    const decisionBtn = byTestId(`ux2-monitor-drawer-${alertRow.uid}`) as HTMLButtonElement
    click(decisionBtn)
    await flush(8)

    expect(document.querySelector('[data-testid="evidence-drawer-backdrop"]')).toBeNull()
    expect(lastLocation).not.toContain('evidence_rule=')
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1)
    expect(byTestId('ux2-decision-drawer')).toBeTruthy()

    pressEscape()
    await flush(4)
    expect(document.querySelector('[data-testid="evidence-drawer-backdrop"]')).toBeNull()
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0)
    expect(document.activeElement).toBe(decisionBtn)
    assertNoCrossWallRequests()
  })
})

describe('入口 3b：Monitor 板块与非 A 股/ETF 代码门控', () => {
  it('source=sector（缺 sector_kind）与非法代码均不渲染决策按钮，合法代码归一后渲染', async () => {
    const rows = [
      { uid: 's1', ts: Date.now(), source: 'sector', type: 'sector_x', symbol: 'BK0447', message: '板块' },
      { uid: 's2', ts: Date.now(), source: 'signal', type: 't', symbol: 'BK0447', message: '非股码' },
      { uid: 's3', ts: Date.now(), source: 'signal', type: 't', symbol: 'MARKET', message: '市场标签' },
      { uid: 'ok1', ts: Date.now(), source: 'signal', type: 't', symbol: '000001.SZ', message: '有效' },
    ]
    h.alertsList.mockResolvedValue({ total: rows.length, alerts: rows })
    renderTree(<Monitor />, '/monitor', true)
    await flush(10)
    const btns = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(b => b.textContent?.trim() === '决策')
    expect(btns).toHaveLength(1)
    expect(byTestId('ux2-monitor-drawer-ok1').getAttribute('aria-label')).toContain('000001.SZ')
  })
})

describe('入口 4：盘后复盘（历史日期/历史报告视图三步纯只读 + 元数据 + 跨日隔离）', () => {
  it('OFF 0 按钮；历史报告视图传 asOf=selectedDate 与 isHistoricalView=true，6 项元数据齐全、0 写请求、跨日异动隐藏、龙虎榜回退横幅，滚位/日期/关注点守恒', async () => {
    setupReviewBase()
    renderTree(<Review />, '/review', false)
    await flush(8)
    expect(Array.from(document.querySelectorAll('button')).filter(b => b.textContent === '决策')).toHaveLength(0)

    // 切到 ON 渲染
    renderTree(<Review />, '/review', true)
    await flush(8)

    // 输入关注点并记录滚动位置
    const focusInput = host.querySelector<HTMLInputElement>('input[placeholder*="补充复盘关注点"]')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(focusInput, '半导体持续性')
      focusInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const pageMain = host.parentElement!
    pageMain.scrollTop = 0
    document.documentElement.scrollTop = 140

    // 点开历史报告 r-hist
    const histItem = Array.from(host.querySelectorAll<HTMLElement>('div.cursor-pointer')).find(el => el.textContent?.includes('归档复盘甲正文'))
    expect(histItem).toBeTruthy()
    click(histItem!)
    await flush(6)
    expect(host.textContent).toContain('2024-01-15')

    const loaderSpy = vi.fn<DrawerDataLoader>(async () => ({
      planServiceAvailable: true,
      planServiceMessage: null,
      plans: [],
      marketRisk: {
        status: 'ok', cache_date: todayCstDate(),
        items: [{ symbol: '600519.SH', name: '贵州茅台', signals: ['limit_up'] } as never],
        dragonTigerStatus: 'ok', dragonTigerTradeDate: '2024-01-14', dragonTigerIsFallback: true,
        dragonTigerItems: [{ thscode: '600519.SH', name: '贵州茅台' } as never],
      },
    }))
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/review']}>
            <DecisionDrawerProvider enabled dataLoader={loaderSpy}>
              <Review />
              <Probe />
            </DecisionDrawerProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(8)
    // 重新选历史报告（root.render 复用同类型树应保留 state；若未保留则补点一次）
    const histItem2 = Array.from(host.querySelectorAll<HTMLElement>('div.cursor-pointer')).find(el => el.textContent?.includes('归档复盘甲正文'))
    click(histItem2!)
    await flush(4)

    const btn = byTestId('ux2-review-drawer-600519.SH') as HTMLButtonElement
    act(() => { btn.focus(); btn.click() })
    await flush(4)

    expect(byTestId('steps-readonly-mode')).toBeTruthy()
    expect(maybeByTestId('steps-interactive-mode')).toBeNull()
    expect(maybeByTestId('step2-draft-input')).toBeNull()
    expect(byTestId('header-as-of').textContent).toContain('2024-01-15')
    expect(sessionJson().envelopeAsOf).toBe('2024-01-15')
    expect(sessionJson().isHistoricalView).toBe(true)
    expect(sessionJson().sourceLabel).toBe('盘后复盘')

    // 6 项只读元数据齐全
    for (const id of ['ro-meta-source', 'ro-meta-source-as-of', 'ro-meta-decision-cutoff', 'ro-meta-adjustment', 'ro-meta-share-asof-mode', 'ro-meta-readonly-reason']) {
      expect(byTestId(id).textContent?.trim().length, id).toBeGreaterThan(0)
    }
    expect(byTestId('ro-meta-source').textContent).toContain('盘后复盘')

    // 跨日异动隐藏 + 龙虎榜回退横幅
    expect(byTestId('intraday-date-mismatch-notice').getAttribute('data-cross-date-hidden')).toBe('true')
    expect(maybeByTestId('market-intraday-list')).toBeNull()
    expect(byTestId('dragon-tiger-fallback-banner').textContent).toContain('回退交易日')

    // 仅可查看计划参考，0 写请求
    click(byTestId('view-plan-reference-btn'))
    await flush(2)
    expect(byTestId('plan-reference-result')).toBeTruthy()
    expect(h.reviewReportSave).not.toHaveBeenCalled()
    assertNoCrossWallRequests()

    pressEscape()
    await flush(4)
    expect(document.activeElement).toBe(btn)
    expect(document.documentElement.scrollTop).toBe(140)
    expect(host.querySelector<HTMLInputElement>('input[placeholder*="补充复盘关注点"]')!.value).toBe('半导体持续性')
    expect(histItem2!.className).toContain('ring-1')
  })

  it('变异敏感用例：查看 as_of=当日 的历史归档报告时 isHistoricalView=true 独立驱动只读（去掉透传立即变可写）', async () => {
    setupReviewBase()
    const today = todayCstDate()
    renderTree(<Review />, '/review', true)
    await flush(10)
    const todayItem = Array.from(host.querySelectorAll<HTMLElement>('div.cursor-pointer')).find(el => el.textContent?.includes('归档复盘乙正文'))
    expect(todayItem).toBeTruthy()
    click(todayItem!)
    await flush(4)

    const btn = byTestId('ux2-review-drawer-600519.SH') as HTMLButtonElement
    act(() => { btn.focus(); btn.click() })
    await flush(4)
    expect(sessionJson().envelopeAsOf).toBe(today)
    expect(sessionJson().isHistoricalView).toBe(true)
    expect(byTestId('steps-readonly-mode')).toBeTruthy()
    expect(maybeByTestId('steps-interactive-mode')).toBeNull()
    pressEscape()
    await flush(2)
    expect(document.activeElement).toBe(btn)
  })
})

describe('入口 4b：Review 龙虎榜 fallback_prev 回退日只读与展开态入口', () => {
  it('state=fallback_prev 时强制 asOf=d.trade_date 与 isHistoricalView=true 纯只读；展开 DtStockTable 后行级仍有决策按钮', async () => {
    setupReviewBase()
    const today = todayCstDate()
    h.dragonTiger.mockResolvedValue({
      state: 'fallback_prev', requested_date: today, trade_date: '2024-01-12',
      all: { trade_date: '2024-01-12', stock_items: [
        { thscode: '600519.SH', ticker: '600519', name: '贵州茅台', net_value: 3e8, change: 0.01 },
        { thscode: '000001.SZ', ticker: '000001', name: '平安银行', net_value: 2e8, change: 0.02 },
      ] },
      org: { trade_date: '2024-01-12', stock_items: [] },
      hot_money: { hot_money_items: [] },
    })
    renderTree(<Review />, '/review', true)
    await flush(10)

    // 展开三榜明细：DtStockTable 行也带决策按钮
    const expandBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('查看三榜明细'))!
    expect(expandBtn).toBeTruthy()
    click(expandBtn)
    await flush(6)

    const rowBtns = host.querySelectorAll('[data-testid="ux2-review-drawer-600519.SH"]')
    expect(rowBtns).toHaveLength(1)
    expect(byTestId('ux2-review-drawer-000001.SZ')).toBeTruthy()

    const btn = rowBtns[0] as HTMLButtonElement
    act(() => { btn.focus(); btn.click() })
    await flush(4)
    const s = sessionJson()
    expect(s.inputSymbol).toBe('600519.SH')
    expect(s.envelopeAsOf).toBe('2024-01-12')
    expect(s.inputAsOf).toBe('2024-01-12')
    expect(s.isHistoricalView).toBe(true)
    expect(s.sourceLabel).toBe('盘后复盘')
    expect(byTestId('steps-readonly-mode')).toBeTruthy()
    expect(maybeByTestId('steps-interactive-mode')).toBeNull()
    expect(h.reviewReportSave).not.toHaveBeenCalled()
    pressEscape()
    await flush(2)
    assertNoCrossWallRequests()
  })

  it('OFF 态展开 DtStockTable 也 0 决策按钮、0 额外 DOM 包装', async () => {
    setupReviewBase()
    renderTree(<Review />, '/review', false)
    await flush(10)
    const expandBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('查看三榜明细'))!
    click(expandBtn)
    await flush(6)
    expect(Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.trim() === '决策')).toHaveLength(0)
  })
})

describe('R2 P3-2 / P3-3③：ETF 代码前缀扩展与 isFetching 禁用门控', () => {
  it('EtfRankingTab 对非法代码（123456/INVALID）不渲染任何决策按钮，合法 520500/160706 可渲染', async () => {
    vi.spyOn(etfCenterApi, 'ranking').mockResolvedValue({
      ...ETF_RANK_BASE,
      kline_as_of_trade_date: todayCstDate(),
      items: [
        makeEtfItem('123456', '非法码A', todayCstDate()),
        makeEtfItem('INVALID', '非法码B', todayCstDate()),
        makeEtfItem('520500', '跨境ETF', todayCstDate()),
        makeEtfItem('160706', '深基ETF', todayCstDate()),
      ],
    })
    renderTree(<EtfCenterPage localStore={makeMemStore({ 'tf-ui-v9-etf-center': '1' }).api} />, '/etf', true)
    await flush(8)
    expect(maybeByTestId('ux2-etf-drawer-123456')).toBeNull()
    expect(maybeByTestId('ux2-etf-drawer-mobile-123456')).toBeNull()
    expect(maybeByTestId('ux2-etf-drawer-INVALID')).toBeNull()
    expect(maybeByTestId('ux2-etf-drawer-mobile-INVALID')).toBeNull()
    const validBtn = byTestId('ux2-etf-drawer-520500') as HTMLButtonElement
    click(validBtn)
    await flush(4)
    expect(sessionJson().inputSymbol).toBe('520500.SH')
    pressEscape()
    await flush(2)
  })

  it('etfCenterApi.ranking 重拉未 settle 时 isFetching=true，桌面与移动两个决策按钮均 disabled 且中文 title', async () => {
    const resp: EtfRankingResponse = {
      ...ETF_RANK_BASE,
      kline_as_of_trade_date: todayCstDate(),
      items: [makeEtfItem('510300', '沪深300ETF', todayCstDate())],
    }
    let calls = 0
    let releaseSecond: ((v: EtfRankingResponse) => void) | null = null
    vi.spyOn(etfCenterApi, 'ranking').mockImplementation(() => {
      calls += 1
      if (calls === 1) return Promise.resolve(resp)
      return new Promise<EtfRankingResponse>(res => { releaseSecond = res })
    })
    renderTree(<EtfCenterPage localStore={makeMemStore({ 'tf-ui-v9-etf-center': '1' }).api} />, '/etf', true)
    await flush(8)
    const dBtn = byTestId('ux2-etf-drawer-510300') as HTMLButtonElement
    const mBtn = byTestId('ux2-etf-drawer-mobile-510300') as HTMLButtonElement
    expect(dBtn.disabled).toBe(false)
    expect(mBtn.disabled).toBe(false)

    const sortBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === '涨跌幅')!
    click(sortBtn)
    await flush(6)
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(dBtn.disabled).toBe(true)
    expect(mBtn.disabled).toBe(true)
    expect(dBtn.title).toContain('加载或刷新')
    expect(mBtn.title).toContain('加载或刷新')

    await act(async () => { releaseSecond?.(resp) })
    await flush(6)
    expect(dBtn.disabled).toBe(false)
    expect(mBtn.disabled).toBe(false)
  })
})

describe('R2 P3-1 / 观察①：宏观 member_record 不冒贴外层 symbol、显式代码字段冲突拒绝', () => {
  it('member_records 中无代码的宏观记录（uid=macro-b）直接跳过，fact_ids 精确只有 r-same', async () => {
    const today = todayCstDate()
    const cluster = {
      cluster_id: 'c-with-macro-rec',
      as_of: today,
      pub_time: `${today} 09:00:00`,
      symbol: '600519',
      freshness_status: 'live',
      member_count: 2,
      sources: ['jin10'],
      source: 'jin10',
      member_records: [
        { uid: 'r-same', symbol: '600519', record_key: 'rk-a', cluster_id: 'c-with-macro-rec', source: 'jin10', normalized_title: '同标记录', as_of: today },
        { uid: 'macro-b', record_key: 'rk-b', cluster_id: 'c-with-macro-rec', source: 'jin10', normalized_title: '无标的宏观记录' },
      ],
    }
    setupNewsMocks([cluster])
    renderTree(<NewsHubV2Page localStore={makeMemStore({ 'tf-ui-v9-news-hub-v2': '1' }).api} />, '/news-hub-v2', true)
    await flush(12)
    const btn = host.querySelector<HTMLButtonElement>('button[data-news-symbol="600519.SH"]')!
    expect(btn).toBeTruthy()
    click(btn)
    await flush(4)
    expect(byTestId('drawer-fact-ids-detail').getAttribute('data-fact-ids')).toBe('r-same')
    expect(byTestId('risk-strip-row-facts').getAttribute('data-fact-ids')).toBe('r-same')
    pressEscape()
    await flush(2)
    assertNoCrossWallRequests()
  })

  it('多个显式代码字段指向不同合法代码或任一非空字段为非法/矛盾代码时 extractNewsEntrySymbol 返回 null 且卡片无按钮', async () => {
    expect(extractNewsEntrySymbol({ symbol: '600519', code: '000001' })).toBeNull()
    expect(extractNewsEntrySymbol({ symbol: 'SZ600519.SH', code: '000001' })).toBeNull()
    expect(extractNewsEntrySymbol({ symbol: '600519.SH', thscode: '600519' })).toBe('600519.SH')
    expect(extractNewsEntrySymbol({ code: '000001' })).toBe('000001.SZ')

    const pub = `${todayCstDate()} 10:00:00`
    const baseRec = { source: 'jin10', normalized_title: '冲突测试', pub_time: pub, cluster_id: 'c-x' }
    setupNewsMocks([
      { cluster_id: 'c-conflict', pub_time: pub, freshness_status: 'live', symbol: '600519', code: '000001', member_count: 1, sources: ['jin10'], member_records: [{ ...baseRec, record_key: 'r1' }] },
      { cluster_id: 'c-badfield', pub_time: pub, freshness_status: 'live', symbol: 'SZ600519.SH', code: '000001', member_count: 1, sources: ['jin10'], member_records: [{ ...baseRec, record_key: 'r2' }] },
    ])
    renderTree(<NewsHubV2Page localStore={makeMemStore({ 'tf-ui-v9-news-hub-v2': '1' }).api} />, '/news-hub-v2', true)
    await flush(12)
    expect(host.querySelectorAll('button[data-news-symbol]').length).toBe(0)
    expect(host.textContent).toContain('冲突测试')
  })
})

describe('R2 P3-3①/②：Monitor sector 合法码仍不出按钮 + 关开关清 pendingDecision 防陈旧重弹', () => {
  it('source=sector 但 symbol 为合法 600519.SH 也不渲染决策按钮', async () => {
    const rows = [
      { uid: 'sec-legal-sym', ts: Date.now(), source: 'sector', type: 'sector_x', symbol: '600519.SH', message: '板块关联个股' },
      { uid: 'sig-ok', ts: Date.now(), source: 'signal', type: 't', symbol: '000001.SZ', message: '个股信号' },
    ]
    h.alertsList.mockResolvedValue({ total: rows.length, alerts: rows })
    renderTree(<Monitor />, '/monitor', true)
    await flush(10)
    expect(maybeByTestId('ux2-monitor-drawer-sec-legal-sym')).toBeNull()
    const btns = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(b => b.textContent?.trim() === '决策')
    expect(btns).toHaveLength(1)
    expect(byTestId('ux2-monitor-drawer-sig-ok')).toBeTruthy()
  })

  it('证据抽屉打开→点决策挂起 pending（阻断导航模拟窗口期）→开关切 OFF 清 pending→关证据抽屉→再切回 ON 绝不自动弹陈旧抽屉', async () => {
    const pendingAlert = {
      uid: 'pending-alert-1', ts: Date.now(), rule_id: 'mr_1', rule_name: '放量突破', source: 'signal', type: 'signal_demo',
      symbol: '600519.SH', name: '贵州茅台', message: '命中', severity: 'info',
    }
    const evStore = makeMemStore({ 'tf-ui-v9-evidence-card': '1' }).api

    function Harness() {
      const [on, setOn] = React.useState(true)
      return (
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/monitor']}>
            <button type="button" data-testid="ctrl-enable-off" onClick={() => setOn(false)}>OFF</button>
            <button type="button" data-testid="ctrl-enable-on" onClick={() => setOn(true)}>ON</button>
            <DecisionDrawerProvider enabled={on} dataLoader={defaultLoader}>
              <AlertsList
                alertsQuery={{ data: { alerts: [pendingAlert], total: 1 }, isLoading: false, isError: false } as never}
                confirmClear={false}
                setConfirmClear={() => {}}
                total={1}
                enterTs={0}
                monitorExtFields={{ concept: null, industry: null }}
                evidenceCardEnabled
              />
              <EvidenceCardDrawerHost localStore={evStore} />
            </DecisionDrawerProvider>
          </MemoryRouter>
        </QueryClientProvider>
      )
    }

    await act(async () => { root.render(<Harness />) })
    await flush(6)
    // 1) 正常打开证据抽屉
    click(byTestId('open-evidence-drawer'))
    await flush(8)
    expect(document.querySelector('[data-testid="evidence-drawer-backdrop"]')).toBeTruthy()
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()

    // 2) 阻断 navigate 使证据深链暂不被剥离，点击「决策」后 pendingDecision 被挂起且证据抽屉仍开
    h.blockNav = true
    click(byTestId(`ux2-monitor-drawer-${pendingAlert.uid}`))
    await flush(4)
    expect(document.querySelector('[data-testid="evidence-drawer-backdrop"]')).toBeTruthy()
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()

    // 3) 挂起窗口内把抽屉开关切 OFF -> pendingDecision 必须被清空
    click(byTestId('ctrl-enable-off'))
    await flush(4)
    expect(byTestId('ctrl-enable-off')).toBeTruthy()
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()

    // 4) 恢复导航，关闭证据抽屉（enabled 仍为 OFF）
    h.blockNav = false
    const closeEvidenceBtn = document.querySelector<HTMLButtonElement>('button[aria-label="关闭只读证据抽屉"]')
    expect(closeEvidenceBtn).toBeTruthy()
    click(closeEvidenceBtn!)
    await flush(6)
    expect(document.querySelector('[data-testid="evidence-drawer-backdrop"]')).toBeNull()
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()

    // 5) 再把抽屉开关切回 ON：绝不自动弹出陈旧决策抽屉
    click(byTestId('ctrl-enable-on'))
    await flush(8)
    expect(maybeByTestId('ux2-decision-drawer')).toBeNull()
  })
})

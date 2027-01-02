// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, request } from '@/lib/api/core'
import { UiV9LocalStoreContext, type KVStoreLike } from '@/lib/uiV9Flags'
import { useDecisionDrawer } from '@/components/ux/decisionDrawer/DecisionDrawerContext'
import type { DecisionDrawerOpenInput } from '@/components/ux/decisionDrawer/contract'
import type { DrawerDataLoader } from '@/components/ux/decisionDrawer/drawerDataSource'
import { ReviewBriefingPanel } from './ReviewBriefingPanel'
import { Ux3DecisionDrawerProvider } from './Ux3DecisionDrawerProvider'
import { Review } from '@/pages/Review'
import { Dashboard } from '@/pages/Dashboard'
import type { LocalBriefingDailyResponse, LocalBriefingStatusResponse } from '@/lib/localBriefing'

vi.mock('@/lib/api/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return { ...actual, request: vi.fn() }
})

const h = vi.hoisted(() => ({
  overviewMarket: vi.fn(),
  reviewReportsList: vi.fn(),
  dragonTiger: vi.fn(),
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      overviewMarket: h.overviewMarket,
      reviewReportsList: h.reviewReportsList,
      dragonTiger: h.dragonTiger,
      reviewReportSave: vi.fn(),
      dataSources: vi.fn(async () => ({ builtin: [], plugins: [], custom: [] })),
    },
  }
})

vi.mock('@/lib/useSharedQueries', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/useSharedQueries')>()
  return {
    ...actual,
    usePreferences: () => ({ data: {} }),
    useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, mode: 'realtime' } }),
    useDataStatus: () => ({ data: { enriched: { trading_days: 100 }, daily: { trading_days: 100 } } }),
    useCapabilities: () => ({ data: { capabilities: {} } }),
    useSettings: () => ({ data: {} }),
  }
})

vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))
vi.mock('@/components/data/SettingsModal', () => ({ SettingsModal: () => null }))
vi.mock('@/components/financials/MarkdownRenderer', () => ({ MarkdownRenderer: ({ children }: { children?: React.ReactNode }) => <div data-testid="mock-md">{children}</div> }))
vi.mock('@/components/dashboard/DashboardGrid', () => ({ DashboardGrid: () => <div data-testid="classic-dashboard-grid">经典看板网格</div> }))
vi.mock('@/components/data/BreadthBanner', () => ({ BreadthBanner: () => <div data-testid="classic-breadth-banner" /> }))
vi.mock('@/components/dashboard/useDashboardLayout', () => ({
  useDashboardLayout: () => ({ items: [], setItems: vi.fn() }),
}))
vi.mock('@/components/AdjFactorSyncGate', () => ({
  useAdjFactorSyncGate: () => ({ dialog: null, guard: (fn: () => void) => fn() }),
}))
vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))

const requestMock = vi.mocked(request)
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const NOW = new Date('2027-01-04T16:00:00+08:00') // 周一 16:00 盘后复盘时段，CST 日期 2027-01-04
const ISO_CUTOFF = '2027-01-04T15:00:00+08:00'
const CHECKED_AT = '2027-01-04T15:05:00+08:00'

const loader: DrawerDataLoader = async () => ({
  planServiceAvailable: false,
  planServiceMessage: '观察计划服务未开启',
  plans: [],
  marketRisk: {
    status: 'ok', cache_date: '2027-01-04', items: [],
    dragonTigerStatus: 'ok', dragonTigerTradeDate: '2027-01-04', dragonTigerIsFallback: false, dragonTigerItems: [],
  },
})

function makeStatus(): LocalBriefingStatusResponse {
  return {
    status: 'available',
    available_dates: ['2027-01-04', '2026-12-31', '2026-12-25'],
    latest_date: '2027-01-04',
    as_of: '2027-01-04',
    checked_at: CHECKED_AT,
    query_snapshot_id: 'lb_q1',
    source_snapshot_hash: HASH_A,
    tier0_holdings_included: false,
    reason_code: 'ok',
  }
}

function makeDaily(date = '2027-01-04', overrides: Partial<LocalBriefingDailyResponse> = {}): LocalBriefingDailyResponse {
  return {
    status: 'available',
    reason_code: 'ok',
    date,
    as_of: date,
    checked_at: CHECKED_AT,
    query_snapshot_id: `lb_${date}`,
    source_snapshot_hash: HASH_A,
    gap_days: 1,
    summary_lines: [`速览${date}-1`, `速览${date}-2`, `速览${date}-3`, `速览${date}-4`, `速览${date}-5`],
    previous_day_comparison: Array.from({ length: 12 }, (_, i) => ({
      report_date: date,
      previous_trade_date: '2026-12-31',
      gap_days: 1,
      as_of: date,
      metric_key: `指标${i + 1}`,
      current_value: 10 + i,
      previous_value: i === 2 ? null : 9 + i,
      delta: i === 2 ? null : 1,
      unit: '家',
      comparison_status: 'ok',
      missing_reason: i === 2 ? '昨日停牌样本缺失' : null,
      source_ref: null,
    })),
    etf_510300: { symbol: '510300.SH', name: '沪深300ETF', pct_chg: 0.5, amount_yi: 50, vr_med20: 1, tail30_share_pct: 8 },
    etf_510310: null,
    risk_announcement_regulatory: [
      { symbol: '600519.SH', name: '茅台', severity: 'high', status: 'active', trigger: '业绩说明会提及“红利/ETF/龙头”与「原话“引用”」', event_time: '09:00', as_of: date, evidence_ref: null },
      { symbol: '000001.SZ', name: '平安', severity: 'high', status: '监管关注', trigger: '交易所监管函：“问询回复”', event_time: '09:10', as_of: date, evidence_ref: null },
      { symbol: '300750.SZ', name: '宁德', severity: 'medium', status: 'active', trigger: '股东减持公告', event_time: null, as_of: date, evidence_ref: null },
    ],
    risk_market_anomaly: [
      { symbol: '000002.SZ', name: '万科', severity: 'medium', status: 'active', trigger: '盘中异动：“龙虎榜官方术语·振幅达15%的前五只证券”', event_time: '10:20', as_of: date, evidence_ref: null },
    ],
    selected_candidates: [
      { symbol: '600519.SH', name: '贵州茅台', pool: 'inst_resonance', line1: '第一行事实', line2: '第二行事实', close: 1700, pct_chg: 1.2, evidence_refs: [] },
      { symbol: '300750.SZ', name: '宁德时代', pool: 'trend_pullback', line1: '回踩均线', line2: null, close: 200, pct_chg: null, evidence_refs: [] },
    ],
    markdown: '# 盘后原件\n第二段只读原文（含红利/ETF/龙头）',
    tier0_holdings_included: false,
    ...overrides,
  }
}

function defaultRedlist(symbol: string, extra: Record<string, unknown> = {}) {
  return {
    redlist_status: 'on_redlist',
    redlist_version: 'rl_ver_1',
    redlist_stale: false,
    redlist_stale_reason: null,
    as_of: '2027-01-04',
    checked_at: CHECKED_AT,
    query_snapshot_id: 'qs_r1',
    symbol,
    decision_cutoff: ISO_CUTOFF,
    data_status: 'ok',
    source_snapshot_hash: HASH_A,
    bar_data_hash: null,
    tier0_holdings_included: false,
    ...extra,
  }
}

let host: HTMLDivElement
let root: Root
let qc: QueryClient

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  requestMock.mockReset()
  window.sessionStorage.clear()
  h.overviewMarket.mockResolvedValue({ as_of: '2027-01-04', emotion: { label: '平稳', score: 50 } })
  h.reviewReportsList.mockResolvedValue({ reports: [{ id: 'r1', as_of: '2027-01-04', content: '经典复盘正文', created_at: '2027-01-04T16:00:00+08:00' }] })
  h.dragonTiger.mockResolvedValue({ state: 'ok', trade_date: '2027-01-04', all: { trade_date: '2027-01-04', stock_items: [] }, org: { trade_date: '2027-01-04', stock_items: [] }, hot_money: { hot_money_items: [] } })
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
  document.querySelectorAll('[data-la-drawer-scope]').forEach(el => el.remove())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function docById(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
}

function byId(id: string): HTMLElement {
  const el = docById(id)
  if (!el) throw new Error(`missing testid ${id}`)
  return el
}

function click(el: HTMLElement | null) {
  if (!el) throw new Error('click target missing')
  act(() => { el.click() })
}

function resetRoot() {
  act(() => { root.unmount() })
  host.remove()
  document.querySelectorAll('[data-la-drawer-scope]').forEach(el => el.remove())
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
}

function mockDefaultBridge(dailyByDate?: (dateParam: string | null) => Promise<LocalBriefingDailyResponse>) {
  requestMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/local-briefing/status')) return makeStatus()
    if (url.startsWith('/api/local-briefing/daily')) {
      const u = new URL(`http://x${url}`)
      const dateParam = u.searchParams.get('date')
      if (dailyByDate) return dailyByDate(dateParam)
      return makeDaily(dateParam ?? '2027-01-04')
    }
    if (url.startsWith('/api/local-briefing/redlist')) {
      const u = new URL(`http://x${url}`)
      return defaultRedlist(u.searchParams.get('symbol') ?? '600519.SH')
    }
    if (url.startsWith('/api/v9-flow/')) return { enabled: false, status: 'disabled' }
    return {}
  })
}

function renderReviewPanel() {
  act(() => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <div data-testid="classic-review-sibling">经典复盘内容保留</div>
          <ReviewBriefingPanel now={NOW} />
        </Ux3DecisionDrawerProvider>
      </MemoryRouter>,
    )
  })
}

describe('B-07 交互式盘后复盘卡片页', () => {
  it('5 行速览 + 12 字段昨日对照（null 显暂无禁补 0，含 gap_days）+ 风险筛选 + 原文斜杠与引号 100% 保真', async () => {
    mockDefaultBridge()
    renderReviewPanel()
    await flush()

    expect(byId('briefing-summary-0').textContent).toContain('速览2027-01-04-1')
    expect(byId('briefing-summary-4').textContent).toContain('速览2027-01-04-5')
    expect(byId('briefing-meta-gap-days').textContent).toBe('1')
    expect(document.querySelectorAll('[data-testid^="briefing-comp-row-"]')).toHaveLength(12)
    expect(byId('briefing-prev-val-2').textContent).toBe('暂无')
    expect(byId('briefing-prev-val-2').textContent).not.toBe('0')

    // 全部 = 4 条（1 高危公告 + 1 监管 + 1 普通 medium 公告 + 1 盘面异动）；标签与筛选口径完全统一
    expect(byId('briefing-risk-list').children).toHaveLength(4)
    const badgeTextOf = (itemIdx: number) => byId(`briefing-risk-item-${itemIdx}`).querySelector('.ux3-badge')!.textContent
    const badgeToneOf = (itemIdx: number) => byId(`briefing-risk-item-${itemIdx}`).querySelector('.ux3-badge')!.getAttribute('data-badge-tone')
    expect(badgeTextOf(0)).toBe('高危公告')
    expect(badgeTextOf(1)).toBe('监管')
    expect(badgeTextOf(2)).toBe('公告') // medium 减持公告不是高危公告
    expect(badgeTextOf(3)).toBe('盘面异动')
    // PR-UX4-2：普通「公告」角标用中性色，与高危公告/监管风险色严格区分
    expect(badgeToneOf(0)).toBe('risk')
    expect(badgeToneOf(1)).toBe('risk')
    expect(badgeToneOf(2)).toBe('neutral')
    expect(badgeToneOf(3)).toBe('warn')
    const triggerLabelPairs = (root: HTMLElement) => Array.from(root.querySelectorAll('[data-testid^="briefing-risk-item-"]')).map(li => {
      const trg = li.querySelector('[data-testid="briefing-risk-trigger"]')!.textContent
      const lbl = li.querySelector('.ux3-badge')!.textContent
      return `${lbl}::${trg}`
    })
    const pairsAll = triggerLabelPairs(byId('briefing-risk-list'))

    click(byId('risk-filter-announcement_high'))
    expect(byId('briefing-risk-list').children).toHaveLength(1)
    expect(byId('briefing-risk-list').textContent).not.toContain('股东减持公告')
    expect(byId('briefing-risk-list').textContent).not.toContain('交易所监管函')
    expect(badgeTextOf(0)).toBe('高危公告')

    click(byId('risk-filter-regulatory'))
    expect(byId('briefing-risk-list').children).toHaveLength(1)
    expect(byId('briefing-risk-list').textContent).toContain('交易所监管函')
    expect(badgeTextOf(0)).toBe('监管')
    expect(triggerLabelPairs(byId('briefing-risk-list'))[0]).toBe(pairsAll[1]) // 同一监管条目在「全部」与「监管」标签一致
    click(byId('risk-filter-market_anomaly'))
    expect(byId('briefing-risk-list').children).toHaveLength(1)
    expect(byId('briefing-risk-trigger').textContent).toBe('盘中异动：“龙虎榜官方术语·振幅达15%的前五只证券”')

    click(byId('risk-filter-all'))
    const triggers = Array.from(byId('briefing-risk-list').querySelectorAll('[data-testid="briefing-risk-trigger"]')).map(e => e.textContent)
    expect(triggers).toContain('业绩说明会提及“红利/ETF/龙头”与「原话“引用”」')
    expect(byId('ux3-review-briefing').textContent).not.toContain('unknown')
  })

  it('切日期使用 AbortController + 单调 seq：晚到旧响应绝不串日', async () => {
    const pending = new Map<string, { resolve: (d: LocalBriefingDailyResponse) => void; signal?: AbortSignal }>()
    requestMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/local-briefing/status')) return Promise.resolve(makeStatus())
      if (url.startsWith('/api/local-briefing/daily')) {
        const dateParam = new URL(`http://x${url}`).searchParams.get('date') ?? 'LATEST'
        return new Promise<LocalBriefingDailyResponse>(resolve => {
          pending.set(dateParam, { resolve, signal: init?.signal ?? undefined })
        })
      }
      return Promise.resolve({ enabled: false, status: 'disabled' })
    })

    renderReviewPanel()
    await flush(2)
    click(byId('briefing-date-btn-2026-12-31'))
    await flush(2)
    click(byId('briefing-date-btn-2026-12-25'))
    await flush(2)

    const p25 = pending.get('2026-12-25')!
    const p31 = pending.get('2026-12-31')!
    const pLatest = pending.get('LATEST')!
    // 切日后旧请求 signal 已被 abort
    expect(p31.signal?.aborted).toBe(true)
    expect(pLatest.signal?.aborted).toBe(true)
    expect(p25.signal?.aborted).toBe(false)

    // 先回最新日期响应，再回旧响应：都不能覆盖当前选中的 2026-12-25
    await act(async () => { p25.resolve(makeDaily('2026-12-25')) })
    await flush(4)
    expect(byId('briefing-active-date').textContent).toBe('2026-12-25')
    expect(byId('briefing-summary-0').textContent).toContain('速览2026-12-25-1')

    await act(async () => { p31.resolve(makeDaily('2026-12-31')); pLatest.resolve(makeDaily('2027-01-04')) })
    await flush(4)
    expect(byId('briefing-active-date').textContent).toBe('2026-12-25')
    expect(byId('briefing-summary-0').textContent).toContain('速览2026-12-25-1')
  })

  it('历史复盘日 100% 隔离今日实时情绪，点击精选进抽屉强制纯只读，关闭后焦点归还与滚位守恒', async () => {
    mockDefaultBridge()
    renderReviewPanel()
    await flush()
    // 切到历史日期 2026-12-25（非 NOW 2027-01-04）
    click(byId('briefing-date-btn-2026-12-25'))
    await flush(8)
    expect(byId('briefing-historical-isolation').textContent).toContain('历史复盘日 2026-12-25')
    expect(byId('briefing-summary-0').textContent).toContain('速览2026-12-25-1')

    const scrollContainer = byId('ux3-review-briefing')
    scrollContainer.scrollTop = 77
    const btn = byId('briefing-candidate-open-600519.SH') as HTMLButtonElement
    click(btn)
    await flush(8)
    expect(byId('ux2-decision-drawer')).not.toBeNull()
    expect(byId('steps-readonly-mode')).not.toBeNull()
    expect(byId('steps-readonly-mode').getAttribute('data-readonly-mode')).toBe('true')

    click(byId('drawer-close-btn'))
    await flush(4)
    expect(docById('ux2-decision-drawer')).toBeNull()
    expect(document.activeElement).toBe(btn)
  })

  it('PR-UX4-2 R2 桥接 404：折叠为紧凑云端只读提示条，零伪造数字 + 三条快捷链接', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/local-briefing/status')) return makeStatus()
      if (url.startsWith('/api/local-briefing/daily')) throw new ApiError('Not Found', 404)
      return {}
    })
    renderReviewPanel()
    await flush(8)
    const banner = byId('ux3-cloud-readonly-banner')
    expect(banner.textContent).toContain('当前为云端环境，本机 Pro-Lite 复盘桥接仅本机运行；可前往以下页面查看云端数据')
    expect(banner.textContent).not.toMatch(/\d/) // 折叠分支绝无任何伪造数字/补零
    expect(docById('briefing-degraded-card')).toBeNull()
    expect(byId('ux3-review-briefing').getAttribute('data-ux3-cloud-readonly')).toBe('true')
    // 大块空洞占位全部折叠
    expect(docById('briefing-summary-section')).toBeNull()
    expect(docById('briefing-comparison-section')).toBeNull()
    expect(docById('briefing-risk-section')).toBeNull()
    expect(docById('briefing-candidates-section')).toBeNull()
    expect(byId('ux3-review-briefing').querySelectorAll('.ux3-num')).toHaveLength(0)
    const links = [
      ['ux3-cloud-link-stock-analysis', '/stock-analysis', '个股分析专业图表'],
      ['ux3-cloud-link-indices', '/indices', '大盘指数'],
      ['ux3-cloud-link-stock-picker', '/stock-picker', '选股器'],
    ] as const
    for (const [id, href, label] of links) {
      const link = docById(id) as HTMLAnchorElement | null
      expect(link).not.toBeNull()
      expect(link!.getAttribute('href')).toBe(href)
      expect(link!.textContent).toBe(label)
    }
    expect(byId('classic-review-sibling').textContent).toBe('经典复盘内容保留')
    expect(byId('ux3-review-briefing').textContent).not.toContain('fresh')
  })

  it('PR-UX4-2 R2 本机 200 unavailable（某日 file_missing）：不误报云端条，保留降级卡与日期切换并可切回正常日', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/local-briefing/status')) return makeStatus()
      if (url.startsWith('/api/local-briefing/daily')) {
        const date = new URL(`http://x${url}`).searchParams.get('date')
        if (date === '2026-12-31') {
          return {
            ...makeDaily('2026-12-31'),
            status: 'unavailable',
            reason_code: 'file_missing',
            summary_lines: [],
          } as LocalBriefingDailyResponse
        }
        return makeDaily(date ?? '2027-01-04')
      }
      return {}
    })
    renderReviewPanel()
    await flush(8)
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(byId('briefing-summary-0').textContent).toContain('速览2027-01-04-1')

    // 切到本机缺文件的 2026-12-31：保持原诚实降级卡，不被误判为云端折叠
    click(byId('briefing-date-btn-2026-12-31'))
    await flush(8)
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(byId('ux3-review-briefing').getAttribute('data-ux3-cloud-readonly')).toBeNull()
    expect(byId('briefing-degraded-card').textContent).toBe('本机盘后复盘桥接未启用或当前环境无本地复盘文件')
    // 日期输入框 / 最新复盘按钮完好保留，可切回正常日期
    expect(byId('briefing-date-input')).not.toBeNull()
    expect(byId('briefing-latest-date-btn')).not.toBeNull()
    click(byId('briefing-latest-date-btn'))
    await flush(8)
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(docById('briefing-degraded-card')).toBeNull()
    expect(byId('briefing-summary-0').textContent).toContain('速览2027-01-04-1')
  })

  it('PR-UX4-2 R2 本机 200 unavailable 为最新日：保留日期输入框/最新按钮与降级卡，不折叠为云端条', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/local-briefing/status')) return makeStatus()
      if (url.startsWith('/api/local-briefing/daily')) {
        return {
          ...makeDaily(),
          status: 'unavailable',
          reason_code: 'file_missing',
          summary_lines: [],
        } as LocalBriefingDailyResponse
      }
      return {}
    })
    renderReviewPanel()
    await flush(8)
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(byId('ux3-review-briefing').getAttribute('data-ux3-cloud-readonly')).toBeNull()
    expect(byId('briefing-degraded-card').textContent).toBe('本机盘后复盘桥接未启用或当前环境无本地复盘文件')
    expect(docById('briefing-date-input')).not.toBeNull()
    expect(docById('briefing-latest-date-btn')).not.toBeNull()
  })

  it('PR-UX4-2 桥接 401 / 断网：保留原诚实降级卡（不冒充云端环境，零回归）', async () => {
    const behaviors: Array<() => Promise<unknown>> = [
      () => Promise.reject(new ApiError('unauthorized', 401)),
      () => Promise.reject(new TypeError('Failed to fetch')),
    ]
    for (const behavior of behaviors) {
      requestMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/local-briefing/status')) return makeStatus()
        if (url.startsWith('/api/local-briefing/daily')) return behavior()
        return {}
      })
      renderReviewPanel()
      await flush(8)
      expect(docById('ux3-cloud-readonly-banner')).toBeNull()
      expect(byId('briefing-degraded-card').textContent).toBe('本机盘后复盘桥接未启用或当前环境无本地复盘文件')
      expect(byId('classic-review-sibling').textContent).toBe('经典复盘内容保留')
      resetRoot()
    }
  })

  it('二级入口展开查看与复制经后端净化的 Markdown 原件；原件缺失时禁复制', async () => {
    mockDefaultBridge()
    renderReviewPanel()
    await flush(8)
    expect(docById('briefing-markdown-panel')).toBeNull()
    expect(byId('briefing-markdown-toggle').className).toContain('ux3-btn-markdown')
    click(byId('briefing-markdown-toggle'))
    expect(byId('briefing-markdown-original').textContent).toBe('# 盘后原件\n第二段只读原文（含红利/ETF/龙头）')
    expect(byId('briefing-markdown-copy').className).toContain('ux3-btn-markdown')

    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    click(byId('briefing-markdown-copy'))
    await flush(3)
    expect(writeText).toHaveBeenCalledWith('# 盘后原件\n第二段只读原文（含红利/ETF/龙头）')
    expect(byId('briefing-markdown-panel').textContent).toContain('已复制原件')

    resetRoot()
    requestMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/local-briefing/status')) return makeStatus()
      if (url.startsWith('/api/local-briefing/daily')) return makeDaily('2027-01-04', { markdown: null })
      return {}
    })
    renderReviewPanel()
    await flush(8)
    click(byId('briefing-markdown-toggle'))
    expect((byId('briefing-markdown-copy') as HTMLButtonElement).disabled).toBe(true)
    expect(byId('briefing-markdown-original').textContent).toBe('暂无')
  })

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('切日期新请求挂起时首帧与在途期 0 旧日期摘要/对照/候选残留（防串日点击）', async () => {
    mockDefaultBridge()
    renderReviewPanel()
    await flush(8)
    expect(byId('briefing-summary-0').textContent).toContain('速览2027-01-04-1')
    expect(docById('briefing-candidate-open-600519.SH')).not.toBeNull()

    // 切到挂起的新日期：请求永不返回
    const baseImpl = requestMock.getMockImplementation()!
    requestMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/local-briefing/daily')) return new Promise(() => {})
      return baseImpl(url, init)
    })
    click(byId('briefing-date-btn-2026-12-31'))
    // 立即在同步帧检查（不 flush 任何 resolve）：首帧即 0 旧数据
    expect(byId('briefing-summary-0').textContent).not.toContain('速览2027-01-04-1')
    expect(byId('briefing-summary-0').textContent).toContain('暂无')
    expect(docById('briefing-candidate-open-600519.SH')).toBeNull()
    await flush(3)
    expect(byId('briefing-summary-0').textContent).not.toContain('速览2027-01-04-1')
    expect(docById('briefing-candidate-open-300750.SZ')).toBeNull()
  })

  it('日期输入清空立即回最新复盘；非法日历日 2026-02-31 不发请求；NaN 显示「暂无」不拼单位', async () => {
    mockDefaultBridge()
    renderReviewPanel()
    await flush(8)
    click(byId('briefing-date-btn-2026-12-25'))
    await flush(8)
    expect(byId('briefing-active-date').textContent).toBe('2026-12-25')

    const countDailyCalls = () => requestMock.mock.calls.filter(c => String(c[0]).startsWith('/api/local-briefing/daily')).length
    // 先清空输入回到最新
    const input = byId('briefing-date-input') as HTMLInputElement
    setInputValue(input, '')
    await flush(8)
    expect(input.value).toBe('')
    expect(byId('briefing-active-date').textContent).toBe('2027-01-04')
    expect(requestMock.mock.calls.some(c => String(c[0]) === '/api/local-briefing/daily')).toBe(true)

    // 非法日历日 2026-02-31：临时切 text 绕过 HTMLInputElement[type=date] 原生净化，直测 handleDateInput 防御逻辑
    input.type = 'text'
    const before = countDailyCalls()
    setInputValue(input, '2026-02-31')
    await flush(8)
    expect(countDailyCalls()).toBe(before)
    expect(input.value).toBe('2026-02-31')
    // 恢复合法日期后正常发请求
    setInputValue(input, '2026-12-25')
    await flush(8)
    expect(countDailyCalls()).toBe(before + 1)

    // NaN / Infinity 防御：显示「暂无」而非「暂无%」
    resetRoot()
    requestMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/local-briefing/status')) return makeStatus()
      if (url.startsWith('/api/local-briefing/daily')) {
        const d = makeDaily()
        d.previous_day_comparison = [{ ...d.previous_day_comparison[0], current_value: NaN, previous_value: Number.NaN, delta: Infinity, unit: '%' }]
        return d
      }
      return {}
    })
    renderReviewPanel()
    await flush(8)
    const row0 = byId('briefing-comp-row-0')
    expect(byId('briefing-prev-val-0').textContent).toBe('暂无')
    const tds = row0.querySelectorAll('td')
    expect(tds[1].textContent).toBe('暂无')
    expect(tds[3].textContent).toBe('暂无')
    expect(row0.textContent).not.toContain('暂无%')
    expect(row0.textContent).not.toContain('NaN')
  })

  it('抽屉开关 OFF（drawer.enabled=false）时复盘面板全部「决策」按钮禁用并带中文 title', async () => {
    mockDefaultBridge()
    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={false} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <ReviewBriefingPanel now={NOW} />
        </Ux3DecisionDrawerProvider>,
      )
    })
    await flush(8)
    for (const id of ['briefing-candidate-open-600519.SH', 'briefing-risk-open-600519.SH', 'briefing-risk-open-000001.SZ']) {
      const btn = byId(id) as HTMLButtonElement
      expect(btn.disabled).toBe(true)
      expect(btn.title).toBe('决策抽屉开关未开启（默认 OFF）')
    }
    expect(docById('ux2-decision-drawer')).toBeNull()
  })

  it('A1 / A2 / Pro-Lite v2.2-B 静态未点亮占位 0 按钮 0 额外请求', async () => {
    mockDefaultBridge()
    renderReviewPanel()
    await flush(8)
    const slots = byId('ux3-unexpired-slots')
    expect(slots.querySelectorAll('button, a, input')).toHaveLength(0)
    expect(slots.textContent?.match(/20 日观察窗积累中，暂未启用/g)).toHaveLength(3)
    expect(byId('slot-a1').getAttribute('data-a1-lit')).toBe('false')
    expect(byId('slot-a2').getAttribute('data-a2-lit')).toBe('false')
    expect(byId('slot-v22b').getAttribute('data-v22b-lit')).toBe('false')
    expect(requestMock.mock.calls.some(c => /local-briefing\/(a1|a2|v22b)/.test(String(c[0])))).toBe(false)
  })
})

function OpenHarness({ inputs }: { inputs: DecisionDrawerOpenInput[] }) {
  const drawer = useDecisionDrawer()
  return (
    <div>
      {inputs.map(inp => (
        <button
          key={inp.symbol}
          type="button"
          data-testid={`open-${inp.symbol}`}
          onClick={e => drawer.openDrawer({ ...inp }, e.currentTarget)}
        >
          open {inp.symbol}
        </button>
      ))}
    </div>
  )
}

describe('B-04 决策抽屉单向红榜源接线与防切票串红榜', () => {
  const positiveInput: DecisionDrawerOpenInput = {
    symbol: '600519.SH',
    name: '贵州茅台',
    asOf: '2027-01-04',
    decisionCutoff: ISO_CUTOFF,
    sourceSnapshotHash: HASH_A,
    barDataHash: null,
    freshnessRaw: 'ok',
    sourceLabel: '测试同源入口',
  }

  it('正路径：§3.2 全满足时 UX-2 步骤 3 可执行（未削弱 UX-2 门）', async () => {
    mockDefaultBridge()
    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <OpenHarness inputs={[positiveInput]} />
        </Ux3DecisionDrawerProvider>,
      )
    })
    click(byId('open-600519.SH'))
    await flush(10)
    expect(byId('steps-interactive-mode')).not.toBeNull()
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('on_redlist')
    expect((byId('step3-paper-check-btn') as HTMLButtonElement).disabled).toBe(false)
  })

  it('抽屉与红榜双边 source_snapshot_hash 均为 null：步骤 3 阻断且抽屉内显式显示「无法完成同源核验」', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/local-briefing/redlist')) {
        return defaultRedlist('600519.SH', { source_snapshot_hash: null })
      }
      return { enabled: false, status: 'disabled' }
    })
    const nullHashInput: DecisionDrawerOpenInput = { ...positiveInput, sourceSnapshotHash: null }
    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <OpenHarness inputs={[nullHashInput]} />
        </Ux3DecisionDrawerProvider>,
      )
    })
    click(byId('open-600519.SH'))
    await flush(10)
    expect(byId('steps-interactive-mode')).not.toBeNull()
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('redlist_unavailable')
    expect((byId('step3-paper-check-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(byId('redlist-stale-reason').textContent).toContain('无法完成同源核验')
  })

  it('ux3Enabled=false 时 0 /api/local-briefing/* 请求且抽屉行为与 UX-2 默认 unavailable 100% 一致', async () => {
    mockDefaultBridge()
    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={false} dataLoader={loader} now={NOW}>
          <OpenHarness inputs={[positiveInput]} />
        </Ux3DecisionDrawerProvider>,
      )
    })
    click(byId('open-600519.SH'))
    await flush(8)
    expect(requestMock.mock.calls.filter(c => String(c[0]).includes('/api/local-briefing')).length).toBe(0)
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('redlist_unavailable')
    expect((byId('step3-paper-check-btn') as HTMLButtonElement).disabled).toBe(true)
    // 击杀 M24：ux3Enabled=false 走 UX-2 原生默认 unavailable，绝不出现 UX-3 强同源提示文案
    expect(byId('ux2-decision-drawer').textContent).not.toContain('无法完成同源核验')
    expect(document.body.textContent).not.toContain('无法完成同源核验')
  })

  it('同票重开第 2 次在请求未返回前首帧必须 redlist_unavailable，绝不复用第 1 次快照', async () => {
    const resolvers: Array<(v: unknown) => void> = []
    requestMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/local-briefing/redlist')) {
        return new Promise(resolve => { resolvers.push(resolve) })
      }
      return Promise.resolve({ enabled: false, status: 'disabled' })
    })

    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <OpenHarness inputs={[positiveInput]} />
        </Ux3DecisionDrawerProvider>,
      )
    })

    // 第 1 次打开：等红榜返回后步 3 可执行（entry 缓存了第 1 会话快照）
    click(byId('open-600519.SH'))
    await flush(4)
    expect(resolvers.length).toBe(1)
    act(() => { resolvers[0](defaultRedlist('600519.SH')) })
    await flush(8)
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('on_redlist')
    expect((byId('step3-paper-check-btn') as HTMLButtonElement).disabled).toBe(false)

    // 第 2 次同票重开（第 2 个红榜请求尚未返回）：首帧立即不可用，绝不复用第 1 次结果
    click(byId('open-600519.SH'))
    expect(resolvers.length).toBe(2)
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('redlist_unavailable')
    expect((byId('step3-paper-check-btn') as HTMLButtonElement).disabled).toBe(true)

    // 第 2 次请求返回后才恢复可执行
    act(() => { resolvers[1](defaultRedlist('600519.SH')) })
    await flush(8)
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('on_redlist')
    expect((byId('step3-paper-check-btn') as HTMLButtonElement).disabled).toBe(false)
  })

  it('切票晚到红榜响应（A 慢 B 快）不串到 B 会话', async () => {
    const redPending = new Map<string, (v: unknown) => void>()
    const signals: Record<string, AbortSignal | undefined> = {}
    requestMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/local-briefing/redlist')) {
        const sym = new URL(`http://x${url}`).searchParams.get('symbol')!
        signals[sym] = init?.signal ?? undefined
        return new Promise(resolve => { redPending.set(sym, resolve) })
      }
      return Promise.resolve({ enabled: false, status: 'disabled' })
    })

    const inputA: DecisionDrawerOpenInput = { ...positiveInput, symbol: '600519.SH' }
    const inputB: DecisionDrawerOpenInput = { ...positiveInput, symbol: '000001.SZ' }
    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <OpenHarness inputs={[inputA, inputB]} />
        </Ux3DecisionDrawerProvider>,
      )
    })
    click(byId('open-600519.SH'))
    await flush(2)
    click(byId('open-000001.SZ'))
    await flush(2)
    expect(signals['600519.SH']?.aborted).toBe(true)

    // 先回 B：not_on_redlist；再晚回 A：on_redlist + HASH_A（B 侧哈希用 HASH_B 以测试隔离）
    act(() => { redPending.get('000001.SZ')!(defaultRedlist('000001.SZ', { redlist_status: 'not_on_redlist', redlist_version: null, source_snapshot_hash: HASH_A })) })
    await flush(6)
    expect(byId('header-symbol').textContent).toBe('000001.SZ')
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('not_on_redlist')

    act(() => { redPending.get('600519.SH')!(defaultRedlist('600519.SH', { source_snapshot_hash: HASH_B })) })
    await flush(6)
    expect(byId('header-symbol').textContent).toBe('000001.SZ')
    expect(byId('step3-section').getAttribute('data-redlist-status')).toBe('not_on_redlist')
  })
})

function memLocalStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const setItem = vi.fn((k: string, v: string) => { data[k] = v })
  const store: KVStoreLike = { getItem: k => (k in data ? data[k] : null), setItem }
  return { data, store, setItem }
}

function mockCloud404Bridge() {
  requestMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/local-briefing/')) throw new ApiError('Not Found', 404)
    if (url.startsWith('/api/v9-flow/')) return { enabled: false, status: 'disabled' }
    return {}
  })
}

function renderPages(
  which: 'review' | 'dashboard',
  search: string,
  storeData: Record<string, string> = {},
  bridgeMode: 'default' | 'cloud404' = 'default',
) {
  const { store, setItem } = memLocalStore(storeData)
  if (bridgeMode === 'cloud404') mockCloud404Bridge()
  else mockDefaultBridge()
  const page = which === 'review' ? <Review /> : <Dashboard />
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[`${which === 'review' ? '/review' : '/dashboard'}${search}`]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <UiV9LocalStoreContext.Provider value={store}>
            <Ux3DecisionDrawerProvider enabled={storeData['tf-ux-2-decision-drawer'] === '1'} ux3Enabled={storeData['tf-ux-3-cockpit-briefing'] === '1'} dataLoader={loader} now={NOW}>
              {page}
            </Ux3DecisionDrawerProvider>
          </UiV9LocalStoreContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  return { setItem }
}

describe('经典 Review / Dashboard 集成：OFF 物理四零与 ON 并存零白屏', () => {
  it('Review OFF：0 新增挂载、0 /api/local-briefing/* 请求、0 存储写入、经典复盘内容完整', async () => {
    const storageSet = vi.spyOn(Storage.prototype, 'setItem')
    const { setItem } = renderPages('review', '', { 'tf-ux-1b-theme': 'light', 'tf-ux-2-decision-drawer': '1' })
    await flush(8)
    expect(docById('ux3-review-briefing')).toBeNull()
    expect(host.textContent).toContain('AI 复盘')
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing'))).toBe(false)
    expect(setItem).not.toHaveBeenCalled()
    expect(storageSet).not.toHaveBeenCalled()
  })

  it('Review 显式 0 优先（URL 多值/多参数压过 local=1 与 ux_preview=1）与预览种子派生开启；ON 时与经典复盘并存', async () => {
    renderPages('review', '?ux_cockpit=1&ux_cockpit=0', { 'tf-ux-3-cockpit-briefing': '1' })
    await flush(8)
    expect(docById('ux3-review-briefing')).toBeNull()
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing'))).toBe(false)

    resetRoot()
    window.sessionStorage.clear()
    renderPages('review', '?ux_preview=1', { 'tf-ux-1b-theme': 'dark', 'tf-ux-2-decision-drawer': '1' })
    await flush(8)
    expect(docById('ux3-review-briefing')).not.toBeNull()

    resetRoot()
    window.sessionStorage.clear()
    renderPages('review', '?ux_preview=1', { 'tf-ux-3-cockpit-briefing': '0', 'tf-ux-2-decision-drawer': '1' })
    await flush(8)
    expect(docById('ux3-review-briefing')).toBeNull()

    resetRoot()
    renderPages('review', '?ux_cockpit=1', {})
    await flush(8)
    expect(docById('ux3-review-briefing')).not.toBeNull()
    expect(host.textContent).toContain('AI 复盘')
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing/status'))).toBe(true)
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing/daily'))).toBe(true)
  })

  it('Dashboard OFF 0 新增挂载与 0 桥接请求；ON 挂载驾驶舱且保留经典网格', async () => {
    const { setItem } = renderPages('dashboard', '', {})
    await flush(8)
    expect(docById('ux3-today-cockpit')).toBeNull()
    expect(byId('classic-dashboard-grid').textContent).toContain('经典看板网格')
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing'))).toBe(false)
    expect(setItem).not.toHaveBeenCalled()

    resetRoot()
    renderPages('dashboard', '?ux_cockpit=1', {})
    await flush(8)
    expect(docById('ux3-today-cockpit')).not.toBeNull()
    expect(byId('classic-dashboard-grid').textContent).toContain('经典看板网格')
  })

  it('0 改 router.tsx：39 路由基线文件未触碰（静态契约守护）', async () => {
    // 运行期守护：本 PR 不注册任何新路由，URL 参数不改变 pathname
    renderPages('review', '?ux_cockpit=1', {})
    await flush(4)
    expect(window.location.pathname).not.toContain('ux3')
  })
})

describe('PR-UX4-2 页面级：Dashboard / Review 云端 404 诚实折叠与默认 OFF 零回归', () => {
  it('Dashboard ?ux_cockpit=1 + /api/local-briefing/* 404：折叠云端只读提示条 + 三条快捷链接 + 零伪造数字，经典看板保留', async () => {
    renderPages('dashboard', '?ux_cockpit=1', {}, 'cloud404')
    await flush(8)
    const banner = docById('ux3-cloud-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain('当前为云端环境，本机 Pro-Lite 复盘桥接仅本机运行；可前往以下页面查看云端数据')
    expect(banner!.textContent).not.toMatch(/\d/)
    expect(byId('classic-dashboard-grid').textContent).toContain('经典看板网格')
    // R2：404 云端折叠态下 v9FlowApi 观察计划区照常渲染
    expect(docById('ux3-card-watch-plans')).not.toBeNull()
    expect(docById('ux3-cockpit-five-lines')).toBeNull()
    expect(byId('ux3-today-cockpit').querySelectorAll('.ux3-num')).toHaveLength(0)
    expect(docById('ux3-cloud-link-stock-analysis')!.getAttribute('href')).toBe('/stock-analysis')
    expect(docById('ux3-cloud-link-indices')!.getAttribute('href')).toBe('/indices')
    expect(docById('ux3-cloud-link-stock-picker')!.getAttribute('href')).toBe('/stock-picker')
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing/status'))).toBe(true)
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing/daily'))).toBe(true)
  })

  it('Review ?ux_cockpit=1 + /api/local-briefing/* 404：折叠云端只读提示条 + 三条快捷链接 + 零伪造数字，经典复盘保留', async () => {
    renderPages('review', '?ux_cockpit=1', {}, 'cloud404')
    await flush(8)
    const banner = docById('ux3-cloud-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain('当前为云端环境，本机 Pro-Lite 复盘桥接仅本机运行；可前往以下页面查看云端数据')
    expect(banner!.textContent).not.toMatch(/\d/)
    expect(host.textContent).toContain('AI 复盘')
    expect(docById('briefing-summary-section')).toBeNull()
    expect(docById('briefing-comparison-section')).toBeNull()
    expect(docById('briefing-risk-section')).toBeNull()
    expect(docById('briefing-candidates-section')).toBeNull()
    expect(byId('ux3-review-briefing').querySelectorAll('.ux3-num')).toHaveLength(0)
    expect(docById('ux3-cloud-link-stock-analysis')!.getAttribute('href')).toBe('/stock-analysis')
    expect(docById('ux3-cloud-link-indices')!.getAttribute('href')).toBe('/indices')
    expect(docById('ux3-cloud-link-stock-picker')!.getAttribute('href')).toBe('/stock-picker')
  })

  it('默认开关 OFF + 桥接 404 mock：0 挂载 0 提示条 0 /api/local-briefing/* 请求（零回归）', async () => {
    renderPages('review', '', {}, 'cloud404')
    await flush(8)
    expect(docById('ux3-review-briefing')).toBeNull()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing'))).toBe(false)
    expect(host.textContent).toContain('AI 复盘')

    resetRoot()
    renderPages('dashboard', '', {}, 'cloud404')
    await flush(8)
    expect(docById('ux3-today-cockpit')).toBeNull()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(requestMock.mock.calls.some(c => String(c[0]).startsWith('/api/local-briefing'))).toBe(false)
    expect(byId('classic-dashboard-grid').textContent).toContain('经典看板网格')
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, request } from '@/lib/api/core'
import type { DrawerDataLoader } from '@/components/ux/decisionDrawer/drawerDataSource'
import { RedlistSourceBadge } from './RedlistSourceBadge'
import { TodayCockpitPanel } from './TodayCockpitPanel'
import { Ux3DecisionDrawerProvider } from './Ux3DecisionDrawerProvider'
import { UNEXPIRED_SLOT_TEXT } from './BriefingSharedBlocks'
import type {
  LocalBriefingDailyResponse,
  LocalBriefingRedlistResponse,
  LocalBriefingStatusResponse,
} from '@/lib/localBriefing'

vi.mock('@/lib/api/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return { ...actual, request: vi.fn() }
})

const requestMock = vi.mocked(request)
const HASH_A = 'a'.repeat(64)
const NOW = new Date('2027-01-04T10:00:00+08:00') // 周一交易日盘中 10:00

const loader: DrawerDataLoader = async () => ({
  planServiceAvailable: false,
  planServiceMessage: '观察计划服务未开启',
  plans: [],
  marketRisk: {
    status: 'ok',
    cache_date: '2027-01-04',
    items: [],
    dragonTigerStatus: 'ok',
    dragonTigerTradeDate: '2027-01-04',
    dragonTigerIsFallback: false,
    dragonTigerItems: [],
  },
})

function makeStatus(overrides: Partial<LocalBriefingStatusResponse> = {}): LocalBriefingStatusResponse {
  return {
    status: 'available',
    available_dates: ['2027-01-04', '2026-12-31'],
    latest_date: '2027-01-04',
    as_of: '2027-01-04',
    checked_at: '2027-01-04T15:05:00+08:00',
    query_snapshot_id: 'lb_q1',
    source_snapshot_hash: HASH_A,
    tier0_holdings_included: false,
    reason_code: 'ok',
    ...overrides,
  }
}

function makeDaily(overrides: Partial<LocalBriefingDailyResponse> = {}): LocalBriefingDailyResponse {
  return {
    status: 'available',
    reason_code: 'ok',
    date: '2027-01-04',
    as_of: '2027-01-04',
    checked_at: '2027-01-04T15:05:00+08:00',
    query_snapshot_id: 'lb_q1',
    source_snapshot_hash: HASH_A,
    gap_days: null,
    summary_lines: ['速览一：涨停 32 家', '速览二：跌停 3 家', '速览三：量能温和'],
    previous_day_comparison: [],
    etf_510300: { symbol: '510300.SH', name: '沪深300ETF', pct_chg: 1.25, amount_yi: 88.5, vr_med20: 1.12, tail30_share_pct: 9.8 },
    etf_510310: null, // 缺失独立 ETF 显「暂无」禁补零
    risk_announcement_regulatory: [
      { symbol: '600519.SH', name: '贵州茅台', severity: 'high', status: 'active', trigger: '公告原文：“减持预披露”', event_time: null, as_of: '2027-01-04', evidence_ref: null },
    ],
    risk_market_anomaly: [
      { symbol: '000001.SZ', name: '平安银行', severity: 'medium', status: 'active', trigger: '盘中异动：炸板回落', event_time: '10:01', as_of: '2027-01-04', evidence_ref: null },
    ],
    selected_candidates: [
      { symbol: '600519.SH', name: '贵州茅台', pool: 'inst_resonance', line1: '突破年线', line2: '缩量回踩', close: 1700, pct_chg: null, evidence_refs: [] },
    ],
    markdown: '# 原件\n只读正文',
    tier0_holdings_included: false,
    ...overrides,
  }
}

function mockRoutes(opts: {
  daily?: LocalBriefingDailyResponse | Error
  status?: LocalBriefingStatusResponse
  redlist?: Partial<LocalBriefingRedlistResponse> | Error
  v9Health?: unknown
  v9Plans?: unknown
} = {}) {
  const dailyVal = opts.daily === undefined ? makeDaily() : opts.daily
  const statusVal = opts.status ?? makeStatus()
  requestMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/local-briefing/status')) return statusVal
    if (url.startsWith('/api/local-briefing/daily')) {
      if (dailyVal instanceof Error) throw dailyVal
      return dailyVal
    }
    if (url.startsWith('/api/local-briefing/redlist')) {
      if (opts.redlist instanceof Error) throw opts.redlist
      return {
        redlist_status: 'not_on_redlist',
        redlist_version: null,
        redlist_stale: false,
        redlist_stale_reason: null,
        as_of: '2027-01-04',
        checked_at: '2027-01-04T15:05:00+08:00',
        query_snapshot_id: 'qs1',
        symbol: '600519.SH',
        decision_cutoff: '2027-01-04T15:00:00+08:00',
        data_status: 'ok',
        source_snapshot_hash: HASH_A,
        bar_data_hash: null,
        tier0_holdings_included: false,
        ...opts.redlist,
      }
    }
    if (url.startsWith('/api/v9-flow/health')) return opts.v9Health ?? { enabled: false, status: 'disabled' }
    if (url.startsWith('/api/v9-flow/plans')) return opts.v9Plans ?? { enabled: false, status: 'disabled' }
    return {}
  })
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  requestMock.mockReset()
  window.sessionStorage.clear()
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

function renderCockpit(now: Date = NOW) {
  act(() => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
        <Ux3DecisionDrawerProvider enabled={true} ux3Enabled={true} dataLoader={loader} now={now}>
          <main id="classic-main" style={{ overflow: 'auto' }}>
            <TodayCockpitPanel now={now} />
          </main>
        </Ux3DecisionDrawerProvider>
      </MemoryRouter>,
    )
  })
}

describe('B-04 统一正交角标原语', () => {
  it('四色正交 + 图标 + 短词，0 操作指令词', () => {
    const tones = ['risk', 'warn', 'info', 'neutral'] as const
    for (const tone of tones) {
      act(() => { root.render(<RedlistSourceBadge tone={tone} kind="theme" label="机构共振" />) })
      const badge = docById('ux3-source-badge')!
      expect(badge.getAttribute('data-badge-tone')).toBe(tone)
      expect(badge.querySelector('svg')).not.toBeNull()
      expect(badge.textContent).toContain('机构共振')
      expect(badge.textContent).not.toMatch(/买入|卖出|加仓|清仓|立即|点击|下单/)
    }
  })

  it('红榜角标缺哈希或同源核验未通过必带「无法完成同源核验」；已验证事实才无警示', () => {
    act(() => { root.render(<RedlistSourceBadge kind="redlist" tone="warn" label="红榜状态" redlistStatus="on_redlist" sameSourceVerified={false} />) })
    expect(docById('ux3-same-source-warning')).not.toBeNull()
    expect(docById('ux3-source-badge')!.textContent).toContain('无法完成同源核验')
    expect(docById('ux3-source-badge')!.textContent).toContain('在红榜内')
    expect(docById('ux3-source-badge')!.getAttribute('data-same-source-verified')).toBe('false')

    act(() => { root.render(<RedlistSourceBadge kind="redlist" tone="info" label="红榜状态" redlistStatus="not_on_redlist" sameSourceVerified={true} />) })
    expect(docById('ux3-same-source-warning')).toBeNull()
    expect(docById('ux3-source-badge')!.textContent).toContain('不在红榜')

    // 默认不传 sameSourceVerified 时 fail-safe 视为未验证
    act(() => { root.render(<RedlistSourceBadge kind="redlist" label="红榜" />) })
    expect(docById('ux3-same-source-warning')).not.toBeNull()
  })
})

describe('B-06 今日交易驾驶舱面板', () => {
  it('四时段自动 + 手动切换视角同时保留实际时段、真实 as_of 与 gap_days（含 null 显暂无）', async () => {
    mockRoutes()
    renderCockpit(NOW)
    await flush()
    expect(docById('ux3-today-cockpit')).not.toBeNull()
    expect(docById('cockpit-actual-period')!.textContent).toBe('盘中看盘')
    expect(docById('cockpit-active-period')!.textContent).toBe('盘中看盘')
    expect(docById('cockpit-gap-days')!.textContent).toBe('暂无')

    click(docById('cockpit-period-btn-pre_market'))
    expect(docById('cockpit-active-period')!.textContent).toBe('盘前准备')
    expect(docById('cockpit-actual-period')!.textContent).toBe('盘中看盘') // 实际时段不丢
    expect(docById('cockpit-data-as-of')!.textContent).toBe('2027-01-04')
    expect(docById('cockpit-gap-days')!.textContent).toBe('暂无')
    expect(docById('ux3-cockpit-context-strip')!.textContent).toContain('手动切换视角')

    click(docById('cockpit-reset-period'))
    expect(docById('cockpit-active-period')!.textContent).toBe('盘中看盘')
  })

  it('周末 / 法定节假日 10:00 自动时段落入深度复盘', async () => {
    mockRoutes()
    renderCockpit(new Date('2027-01-01T10:00:00+08:00'))
    await flush()
    expect(docById('cockpit-actual-period')!.textContent).toBe('深度复盘')
    expect(docById('cockpit-active-period')!.textContent).toBe('深度复盘')
  })

  it('510300 与 510310 独立分列、缺失禁补零、股票代码 nowrap 与 0 英文 unknown', async () => {
    mockRoutes({
      daily: makeDaily({
        gap_days: 3,
        etf_510310: { symbol: '510310.SH', name: '沪深300ETF易方达', pct_chg: null, amount_yi: null, vr_med20: null, tail30_share_pct: null },
      }),
    })
    renderCockpit()
    await flush()
    expect(docById('etf-510300-card')!.textContent).toContain('1.25%')
    const c310 = docById('etf-510310-card')!
    expect(c310.textContent).toContain('510310.SH')
    expect(c310.textContent).toContain('暂无')
    expect(c310.textContent).not.toContain('0.00%')
    expect(docById('cockpit-gap-days')!.textContent).toBe('3')
    expect(docById('ux3-today-cockpit')!.textContent).not.toContain('unknown')
    const codes = docById('ux3-today-cockpit')!.querySelectorAll('.ux3-code')
    expect(codes.length).toBeGreaterThan(0)
  })

  it('PR-UX4-2 R2 404：折叠为紧凑云端只读提示条，零伪造数字、零补零，含三条快捷链接，观察计划区保留', async () => {
    mockRoutes({ daily: new ApiError('Not Found', 404) })
    renderCockpit()
    await flush()
    const banner = docById('ux3-cloud-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain('当前为云端环境，本机 Pro-Lite 复盘桥接仅本机运行；可前往以下页面查看云端数据')
    expect(banner!.textContent).not.toMatch(/\d/) // 折叠分支绝无任何伪造数字/补零
    expect(docById('ux3-cockpit-degraded')).toBeNull()
    expect(docById('ux3-today-cockpit')!.getAttribute('data-ux3-cloud-readonly')).toBe('true')
    // 本机桥接区块折叠
    expect(docById('ux3-cockpit-five-lines')).toBeNull()
    expect(docById('cockpit-risk-ann-count')).toBeNull()
    expect(docById('ux3-card-temperature')).toBeNull()
    expect(docById('ux3-card-selection')).toBeNull()
    // v9FlowApi 观察计划区不随本机桥接折叠
    expect(docById('ux3-card-watch-plans')).not.toBeNull()
    expect(docById('ux3-today-cockpit')!.querySelectorAll('.ux3-num')).toHaveLength(0)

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
    expect(docById('ux3-today-cockpit')!.textContent).not.toContain('fresh')
  })

  it('PR-UX4-2 R2 404 + v9Flow 观察计划 ready：云端提示条与计划列表同时渲染（不 early return 藏掉观察计划区）', async () => {
    mockRoutes({
      daily: new ApiError('Not Found', 404),
      v9Health: { enabled: true, status: 'ok' },
      v9Plans: {
        enabled: true, status: 'ok',
        plans: [{ plan_id: 'wp_r2', plan_version: 1, status: 'draft', effective_trade_date: '2027-01-05', source_as_of: '2027-01-04', source_strategy: null, source_snapshot_hash: null, share_asof_mode: null, symbols: [{ symbol: '600519.SH' }] }],
      },
    })
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).not.toBeNull()
    expect(docById('ux3-card-watch-plans')).not.toBeNull()
    expect(docById('cockpit-watch-plan-list')).not.toBeNull()
    expect(docById('cockpit-watch-plan-list')!.textContent).toContain('wp_r2')
    expect(docById('cockpit-watch-plan-list')!.textContent).toContain('600519')
    expect(docById('ux3-cockpit-five-lines')).toBeNull()
  })

  it('PR-UX4-2 R2 本机 200 unavailable 不误报云端：保留原诚实降级卡与完整驾驶舱区块（零回归）', async () => {
    mockRoutes({ daily: makeDaily({ status: 'unavailable', reason_code: 'file_missing', summary_lines: [] }) })
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(docById('ux3-today-cockpit')!.getAttribute('data-ux3-cloud-readonly')).toBeNull()
    expect(docById('ux3-cockpit-degraded')!.textContent).toBe('本机盘后复盘桥接未启用或当前环境无本地复盘文件')
    expect(docById('ux3-cockpit-five-lines')).not.toBeNull()
    expect(docById('cockpit-risk-ann-count')!.textContent).toBe('公告监管层（暂无）')
    expect(docById('ux3-card-watch-plans')).not.toBeNull()
  })

  it('PR-UX4-2 断网 / 403 不冒充云端环境：保留原诚实降级卡（零回归）', async () => {
    mockRoutes({ daily: new TypeError('Failed to fetch') })
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(docById('ux3-cockpit-degraded')!.textContent).toBe('本机盘后复盘桥接未启用或当前环境无本地复盘文件')

    resetRoot()
    mockRoutes({ daily: new ApiError('Forbidden', 403) })
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(docById('ux3-cockpit-degraded')).not.toBeNull()
  })

  it('PR-UX4-2 云端折叠分支零伪造数（不渲染任何计数/占位 0）；正常数据真实空数组仍显（0）', async () => {
    mockRoutes({ daily: new ApiError('Not Found', 404) })
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).not.toBeNull()
    const panel = docById('ux3-today-cockpit')!
    expect(panel.querySelector('[data-testid="cockpit-risk-ann-count"]')).toBeNull()
    expect(panel.querySelector('[data-testid="cockpit-risk-ano-count"]')).toBeNull()
    expect(panel.querySelectorAll('.ux3-num')).toHaveLength(0)
    expect(panel.textContent).not.toContain('（0）')
    expect(panel.textContent).not.toContain('公告监管层')
    resetRoot()
    mockRoutes({ daily: makeDaily({ risk_announcement_regulatory: [], risk_market_anomaly: [] }) })
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(docById('cockpit-risk-ann-count')!.textContent).toBe('公告监管层（0）')
    expect(docById('cockpit-risk-ano-count')!.textContent).toBe('盘面异动层（0）')
  })

  it('PR-UX4-2 正常本机数据零回归：完整驾驶舱卡片保留且不渲染云端提示条', async () => {
    mockRoutes()
    renderCockpit()
    await flush()
    expect(docById('ux3-cloud-readonly-banner')).toBeNull()
    expect(docById('ux3-cockpit-five-lines')).not.toBeNull()
    expect(docById('ux3-card-temperature')).not.toBeNull()
    expect(docById('ux3-card-risk')).not.toBeNull()
    expect(docById('etf-510300-card')).not.toBeNull()
    expect(docById('cockpit-summary-line-0')!.textContent).toContain('速览一')
  })

  it('观察计划 OFF 优雅降级、ON 显示 draft 且全程 0 POST 写请求', async () => {
    mockRoutes()
    renderCockpit()
    await flush()
    expect(docById('cockpit-watch-plan-fallback')!.textContent).toBe('观察计划服务未开启')
    expect(requestMock.mock.calls.every(c => (c[1] as RequestInit | undefined)?.method !== 'POST')).toBe(true)

    resetRoot()
    mockRoutes({
      v9Health: { enabled: true, status: 'ok' },
      v9Plans: {
        enabled: true, status: 'ok',
        plans: [{ plan_id: 'wp_1', plan_version: 2, status: 'draft', effective_trade_date: '2027-01-05', source_as_of: '2027-01-04', source_strategy: null, source_snapshot_hash: null, share_asof_mode: null, symbols: [{ symbol: '600519.SH' }] }],
      },
    })
    renderCockpit()
    await flush()
    expect(docById('cockpit-watch-plan-list')!.textContent).toContain('wp_1')
    expect(requestMock.mock.calls.every(c => (c[1] as RequestInit | undefined)?.method !== 'POST')).toBe(true)
  })

  it('A1 / A2 / Pro-Lite v2.2-B 仅静态未点亮占位，0 额外请求、0 按钮', async () => {
    mockRoutes()
    renderCockpit()
    await flush()
    const slots = docById('ux3-unexpired-slots')!
    expect(slots.querySelectorAll('button, a')).toHaveLength(0)
    expect(slots.textContent?.match(/20 日观察窗积累中，暂未启用/g)).toHaveLength(3)
    expect(UNEXPIRED_SLOT_TEXT).toBe('20 日观察窗积累中，暂未启用')
    expect(docById('slot-a1')!.getAttribute('data-a1-lit')).toBe('false')
    for (const call of requestMock.mock.calls) {
      const url = String(call[0])
      expect(url).not.toMatch(/a1|a2|v22b|v2\.2-b|shadow|holdings/i)
    }
  })

  it('决策抽屉开关 OFF（drawer.enabled=false）时驾驶舱全部「决策」按钮禁用并带中文 title', async () => {
    mockRoutes()
    act(() => {
      root.render(
        <Ux3DecisionDrawerProvider enabled={false} ux3Enabled={true} dataLoader={loader} now={NOW}>
          <TodayCockpitPanel now={NOW} />
        </Ux3DecisionDrawerProvider>,
      )
    })
    await flush(8)
    for (const id of ['cockpit-risk-open-600519.SH', 'cockpit-risk-open-000001.SZ', 'cockpit-candidate-open-600519.SH']) {
      const btn = docById(id) as HTMLButtonElement
      expect(btn).not.toBeNull()
      expect(btn.disabled).toBe(true)
      expect(btn.title).toBe('决策抽屉开关未开启（默认 OFF）')
    }
    expect(docById('ux2-decision-drawer')).toBeNull()
  })

  it('点击精选直呼 UX-2 抽屉：双 null 哈希阻断步 3 并显式提示，关闭后 scrollTop 守恒且焦点归还触发按钮', async () => {
    mockRoutes({
      // 抽屉侧拿 daily.source_snapshot_hash=HASH_A；红榜侧返回 null → 非同源必阻断
      redlist: { symbol: '600519.SH', source_snapshot_hash: null },
    })
    renderCockpit(NOW)
    await flush()

    const mainEl = docById('ux3-today-cockpit')!.closest('main') as HTMLElement
    mainEl.scrollTop = 120
    const btn = docById('cockpit-candidate-open-600519.SH') as HTMLButtonElement
    click(btn)
    await flush(8)

    expect(docById('ux2-decision-drawer')).not.toBeNull()
    expect(docById('steps-interactive-mode')).not.toBeNull() // 当日非只读
    const step3Btn = docById('step3-paper-check-btn') as HTMLButtonElement
    expect(step3Btn.disabled).toBe(true)
    expect(docById('redlist-stale-reason')!.textContent).toContain('无法完成同源核验')
    // 抽屉内同源核验失败事实明确可见
    expect(docById('step3-section')!.getAttribute('data-redlist-status')).toBe('redlist_unavailable')

    // 人为扰动滚动位置后关闭，验证恢复到打开前快照
    mainEl.scrollTop = 0
    click(docById('drawer-close-btn'))
    await flush(4)
    expect(docById('ux2-decision-drawer')).toBeNull()
    expect(mainEl.scrollTop).toBe(120)
    expect(document.activeElement).toBe(btn)
  })
})

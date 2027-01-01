// @vitest-environment jsdom
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Layout } from '@/components/Layout'
import { CORE_ROUTE_PATHS } from '@/lib/coreRoutes'
import { UiV9LocalStoreContext } from '@/lib/uiV9Flags'
import { clearRawStorageItems, getRawStorageItem } from '@/lib/storage'
import { normalizePickerTextOrNull, StockPicker } from '@/pages/StockPicker'
import { DecisionDrawerProvider, useDecisionDrawer } from './DecisionDrawerContext'
import { todayCstDate } from './contract'

const layoutTestState = vi.hoisted(() => ({
  isDesktop: true,
  mounts: 0,
  unmounts: 0,
  pickerRunCalls: 0,
}))

vi.mock('@/lib/useMediaQuery', () => ({ useIsDesktop: () => layoutTestState.isDesktop }))
vi.mock('@/lib/useQuoteStream', () => ({
  useQuoteStream: () => undefined,
  useQuoteStreamStatus: () => 'connected',
  useQuoteStreamDataStatus: () => 'fresh',
}))
vi.mock('@/components/Toast', () => ({ ToastContainer: () => null, toast: vi.fn() }))
vi.mock('@/components/AlertToast', () => ({ AlertToastContainer: () => null }))
vi.mock('@/components/financials/AiAnalysisHost', () => ({ AiAnalysisHost: () => null }))
vi.mock('@/components/financials/AiReportBubble', () => ({ AiReportBubble: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisHost', () => ({ StockAnalysisHost: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisBubble', () => ({ StockAnalysisBubble: () => null }))
vi.mock('@/extensions/registry', () => ({ getFrontendExtensionNavigation: () => [] }))
vi.mock('@/extensions/ExtensionSlot', () => ({ ExtensionSlot: () => null }))
vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilityMatrix: () => ({ data: { capabilities: [] } }),
  useSettings: () => ({ data: { onboarding_completed: true, ai_configured: true, ai_model: 'test' } }),
  usePreferences: () => ({ data: { nav_order: [], nav_hidden: [], watchlist_groups_in_nav: false, realtime_quotes_enabled: false, sse_refresh_pages: undefined } }),
  useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, paused: false, mode: 'none' } }),
  useVersion: () => ({ data: { version: 'test' } }),
}))
vi.mock('@/lib/useSharedMutations', () => ({
  useToggleRealtimeQuotes: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/updateCheck', () => ({ useUpdateCheck: () => ({ status: 'idle', hasUpdate: false, check: vi.fn(), info: null }) }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/WatchlistAddMenu', () => ({ WatchlistAddMenu: () => null }))
vi.mock('@/components/v9flow/StockPickerV9FlowPanel', () => ({ StockPickerV9FlowPanel: () => null }))
vi.mock('@/components/picker/SourceDropdown', () => ({
  SourceDropdown: ({ label, onToggle }: { label: string; onToggle: (id: string) => void }) => (
    <button type="button" data-testid={`mock-source-${label}`} onClick={() => onToggle('s1')}>{label}</button>
  ),
}))

const pickerSourcesMock = {
  groups: [
    { id: 'fundamental', label: '基本面', items: [{ id: 's1', name: '高 ROE' }] },
  ],
  industries: ['半导体'],
}

const pickerResultMock = {
  rows: [
    { symbol: '600000.SH', name: '浦发银行', industry: '银行', score: 88, strategies: [{ id: 's1', name: '高 ROE' }], event: '', roe: 0.12, profit_yoy: 0.08, pe: 6.5, market_cap: 2e11, change: 'new' },
    { symbol: '000001.SZ', name: '平安银行', industry: '银行', score: 80, strategies: [{ id: 's1', name: '高 ROE' }], event: '', roe: 0.11, profit_yoy: 0.05, pe: 5.9, market_cap: 1.8e11, change: 'kept' },
  ],
  summary: {
    total: 2,
    combine: 'or',
    combine_label: '并集',
    as_of: '2026-12-31',
    previous_as_of: null,
    added: 2,
    removed: 0,
    first_snapshot: true,
    profit_yoy_label: '净利同比',
    warnings: [],
  },
}

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      dataSources: async () => ({ sources: [] }),
      analysisMenus: async () => ({ items: [] }),
      watchlistGroups: async () => ({ groups: [] }),
      watchlistList: async () => ({ symbols: [] }),
      watchlistEnriched: async () => ({ rows: [] }),
      pipelineJobs: async () => ({ active_id: null }),
      indexQuotes: async () => ({ rows: [] }),
      alertsList: async () => ({ total: 0, items: [] }),
      quoteStatus: async () => ({ running: false }),
      pickerSources: async () => pickerSourcesMock,
      pickerRun: async () => {
        layoutTestState.pickerRunCalls += 1
        return pickerResultMock
      },
    },
  }
})

let host: HTMLDivElement
let root: Root
let qc: QueryClient

function OutletProbe() {
  const loc = useLocation()
  useEffect(() => {
    layoutTestState.mounts += 1
    return () => { layoutTestState.unmounts += 1 }
  }, [])
  const drawer = useDecisionDrawer()
  const nav = useNavigate()
  return (
    <div>
      <div data-testid="outlet-loc">{loc.pathname}{loc.search}</div>
      <button
        type="button"
        data-testid="probe-open-drawer"
        onClick={e => drawer.openDrawer({ symbol: '600000.SH', asOf: '2027-01-01', sourceSnapshotHash: 'sig-layout' }, e.currentTarget)}
      >
        打开抽屉
      </button>
      <button type="button" data-testid="probe-disable-via-url" onClick={() => nav({ pathname: loc.pathname, search: '?ux_drawer=0' }, { replace: true })}>
        切 OFF
      </button>
    </div>
  )
}

function renderLayout(initialEntry: string) {
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route index element={<OutletProbe />} />
              <Route path="watchlist" element={<OutletProbe />} />
              <Route path="monitor" element={<OutletProbe />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

async function flush(times = 6) {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve()
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  clearRawStorageItems()
  window.sessionStorage.clear()
  layoutTestState.mounts = 0
  layoutTestState.unmounts = 0
  layoutTestState.pickerRunCalls = 0
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('#la-overlay-root, [data-la-drawer-scope]').forEach(el => el.remove())
  document.body.style.overflow = ''
  clearRawStorageItems()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Layout 接入与 StockPicker 首入口（#12 默认 OFF 四零、39 路由、Outlet 守恒、入口滚位/焦点）', () => {
  it('#12 默认 OFF：0 抽屉 DOM、0 额外请求、0 抽屉存储写入、39 核心路由集合不变', () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError('network disabled')))
    vi.stubGlobal('fetch', fetchMock)
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    expect(CORE_ROUTE_PATHS.size).toBe(39)
    renderLayout('/')
    expect(document.querySelector('[data-la-drawer-scope]')).toBeNull()
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(getRawStorageItem('tf-ux-2-decision-drawer')).toBeNull()
    expect(window.sessionStorage.length).toBe(0)
    expect(setItemSpy.mock.calls.filter(args => args[0] === 'tf-ux-2-decision-drawer')).toHaveLength(0)
    // Layout 默认挂载无外部请求（业务 query 均已 mock 在 useSharedQueries / api）
    expect(fetchMock).not.toHaveBeenCalled()
    setItemSpy.mockRestore()
  })

  it('开关 ON→打开抽屉→URL 切 OFF→关闭：全程 <Outlet> 0 重挂；经典路由切换也不重挂多出挂载', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    renderLayout('/?ux_drawer=1')
    expect(layoutTestState.mounts).toBe(1)
    expect(layoutTestState.unmounts).toBe(0)
    expect(document.querySelector('[data-la-drawer-scope]')).toBeNull() // 未打开抽屉时连 Host 都不渲染

    act(() => { (host.querySelector('[data-testid="probe-open-drawer"]') as HTMLButtonElement).click() })
    await flush()
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).not.toBeNull()
    expect(layoutTestState.mounts).toBe(1)
    expect(layoutTestState.unmounts).toBe(0)

    act(() => { (host.querySelector('[data-testid="probe-disable-via-url"]') as HTMLButtonElement).click() })
    await flush()
    expect(document.querySelector('[data-la-drawer-scope]')).toBeNull()
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(layoutTestState.mounts).toBe(1)
    expect(layoutTestState.unmounts).toBe(0)
  })

  it('Layout 在主题 ON 时把抽屉 Portal 进唯一 #la-overlay-root[data-la-theme] 并随主题深浅同步', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    renderLayout('/?ux_theme=1&ux_drawer=1')
    await flush()
    const overlay = document.getElementById('la-overlay-root')
    expect(overlay).not.toBeNull()
    expect(overlay?.getAttribute('data-la-theme')).toBe('dark')

    act(() => { (host.querySelector('[data-testid="probe-open-drawer"]') as HTMLButtonElement).click() })
    await flush()
    const scope = document.querySelector('[data-la-drawer-scope]')
    expect(scope).not.toBeNull()
    expect(overlay?.contains(scope)).toBe(true)

    // 点击顶栏切浅色按钮（Layout LaTopStatusBar onToggleTheme）
    const lightBtn = document.querySelector<HTMLButtonElement>('[aria-label="切换到浅色主题"]')
      ?? Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('浅色') || b.getAttribute('aria-label')?.includes('浅色'))
    expect(lightBtn).toBeTruthy()
    act(() => lightBtn!.click())
    expect(document.getElementById('la-overlay-root')?.getAttribute('data-la-theme')).toBe('light')
    expect(document.querySelector('[data-la-drawer-scope]')?.getAttribute('data-la-theme')).toBe('light')
  })

  it('StockPicker：OFF 零变化零入口；ON 点行内「决策」打开真实快照上下文，Escape 后 scrollTop=0、焦点归还、状态保持', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const localStore = {
      getItem: (k: string) => getRawStorageItem(k),
      setItem: (k: string, v: string) => { window.sessionStorage.setItem(k, v) },
    }

    // OFF 渲染：无决策入口
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/stock-picker']} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
            <UiV9LocalStoreContext.Provider value={localStore}>
              <DecisionDrawerProvider enabled={false}>
                <StockPicker />
              </DecisionDrawerProvider>
            </UiV9LocalStoreContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    expect(document.querySelector('[data-testid="ux2-open-drawer-600000.SH"]')).toBeNull()

    // ON 渲染（重挂独立 harness 模拟 Layout Provider enabled=true）
    act(() => root.unmount())
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/stock-picker']} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
            <UiV9LocalStoreContext.Provider value={localStore}>
              <DecisionDrawerProvider enabled>
                <StockPicker />
              </DecisionDrawerProvider>
            </UiV9LocalStoreContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()

    // 选来源并点「运行」
    act(() => { (host.querySelector('[data-testid="mock-source-基本面"]') as HTMLButtonElement).click() })
    const runBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '运行')!
    act(() => runBtn.click())
    await flush(12)
    expect(layoutTestState.pickerRunCalls).toBe(1)

    // 修改市值过滤输入后重新运行刷新快照（stale 状态下按钮按 P3-1 禁用），验证筛选值在抽屉关开后保持
    const capInput = Array.from(host.querySelectorAll('input')).find(i => i.parentElement?.textContent?.includes('市值亿'))!
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(capInput, '100')
      capInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect((document.querySelector('[data-testid="ux2-open-drawer-600000.SH"]') as HTMLButtonElement).disabled).toBe(true)
    act(() => runBtn.click())
    await flush(12)

    const main = document.querySelector('main') ?? host
    main.scrollTop = 0
    const trigger = requiredEl(`[data-testid="ux2-open-drawer-600000.SH"]`)
    act(() => trigger.focus())
    act(() => trigger.click())
    await flush()

    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="header-symbol"]')?.textContent).toBe('600000.SH')
    // source_snapshot_hash 用选股签名原串（JSON 非空且未伪造 sha），bar_data_hash 严格 null 不互填
    expect(document.querySelector('[data-testid="header-source-snapshot-hash"]')?.textContent).toContain('[')
    expect(document.querySelector('[data-testid="header-bar-data-hash"]')?.textContent).toContain('null')
    // as_of 2026-12-31 非当日 → 只读模式
    expect(document.querySelector('[data-testid="steps-readonly-mode"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-testid="step3-paper-check-btn"]').length).toBe(0)

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(main.scrollTop).toBe(0)
    expect(document.activeElement).toBe(trigger)
    expect((capInput as HTMLInputElement).value).toBe('100')
  })
})

describe('预检加固：StockPicker 空串字段防崩溃', () => {
  it('normalizePickerTextOrNull 将空串/纯空白/undefined/null 归一为 null；as_of 空串时正常打开抽屉降级只读', async () => {
    expect(normalizePickerTextOrNull('')).toBeNull()
    expect(normalizePickerTextOrNull('   ')).toBeNull()
    expect(normalizePickerTextOrNull(undefined)).toBeNull()
    expect(normalizePickerTextOrNull(null)).toBeNull()
    expect(normalizePickerTextOrNull(' 2027-01-01 ')).toBe('2027-01-01')

    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    // 模拟后端 pickerRun 返回空串 as_of
    const mutableSummary = pickerResultMock.summary as { as_of: string | null }
    const originalAsOf = mutableSummary.as_of
    mutableSummary.as_of = ''
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={qc}>
            <MemoryRouter initialEntries={['/stock-picker']} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
              <DecisionDrawerProvider enabled>
                <StockPicker />
              </DecisionDrawerProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        )
      })
      await flush()
      act(() => { (host.querySelector('[data-testid="mock-source-基本面"]') as HTMLButtonElement).click() })
      const runBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '运行')!
      act(() => runBtn.click())
      await flush(12)

      const trigger = document.querySelector<HTMLElement>('[data-testid="ux2-open-drawer-600000.SH"]')!
      act(() => trigger.click())
      await flush()
      expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).not.toBeNull()
      expect(document.querySelector('[data-testid="header-as-of"]')?.textContent).toContain('暂无')
      expect(document.querySelector('[data-testid="steps-readonly-mode"]')).not.toBeNull()
      expect(document.querySelector('[data-testid="ro-meta-decision-cutoff"]')?.textContent).toContain('暂无')
    } finally {
      mutableSummary.as_of = originalAsOf
    }
  })
})

function requiredEl(sel: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(sel)
  expect(el, sel).not.toBeNull()
  return el!
}


describe('P3-1 StockPicker 快照失效（stale）入口禁用与 snapshotStale 只读降级', () => {
  function StaleProbeButton() {
    const d = useDecisionDrawer()
    return (
      <button
        type="button"
        data-testid="open-stale-programmatic"
        onClick={e => d.openDrawer({
          symbol: '600000.SH',
          asOf: todayCstDate(),
          sourceSnapshotHash: 'sig-stale',
          barDataHash: null,
          snapshotStale: true,
        }, e.currentTarget)}
      >
        模拟失效快照触发
      </button>
    )
  }

  it('改筛选触发 stale 后桌面与移动决策按钮均禁用且有中文提示；snapshotStale=true 即使程序触发也只读不可执行步 1', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/stock-picker']} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
            <DecisionDrawerProvider enabled>
              <StockPicker />
              <StaleProbeButton />
            </DecisionDrawerProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    act(() => { (host.querySelector('[data-testid="mock-source-基本面"]') as HTMLButtonElement).click() })
    const runBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '运行')!
    act(() => runBtn.click())
    await flush(12)

    const desk = document.querySelector<HTMLButtonElement>('[data-testid="ux2-open-drawer-600000.SH"]')!
    const mob = document.querySelector<HTMLButtonElement>('[data-testid="ux2-open-drawer-mobile-600000.SH"]')!
    expect(desk.disabled).toBe(false)
    expect(mob.disabled).toBe(false)

    // 改市值条件触发 stale
    const capInput = Array.from(host.querySelectorAll('input')).find(i => i.parentElement?.textContent?.includes('市值亿'))!
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(capInput, '250')
      capInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(desk.disabled).toBe(true)
    expect(mob.disabled).toBe(true)
    expect(desk.title).toContain('结果已过期')
    expect(mob.title).toContain('请先重新运行选股')

    act(() => { desk.click(); mob.click() })
    expect(document.querySelector('[data-testid="ux2-decision-drawer"]')).toBeNull()

    // 即便绕过 UI 按钮以 snapshotStale=true 程序触发，也进入纯只读降级且步 1 不可执行
    act(() => requiredEl('[data-testid="open-stale-programmatic"]').click())
    await flush()
    expect(document.querySelector('[data-testid="steps-readonly-mode"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="step1-confirm-btn"]')).toBeNull()
    expect(document.querySelector('[data-testid="step3-paper-check-btn"]')).toBeNull()
    expect(document.querySelector('[data-testid="ro-meta-readonly-reason"]')?.textContent).toContain('失效')
  })
})

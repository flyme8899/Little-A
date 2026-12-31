// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EtfCenterPage } from '@/pages/etf/EtfCenterPage'
import { NewsHubV2Page } from '@/pages/news/NewsHubV2Page'
import { Paper } from '@/pages/Paper'
import { clearRawStorageItems, getRawStorageItem, setRawStorageItem } from '@/lib/storage'
import { PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY, UiV9LocalStoreContext, usePaperPlanGuardFlag, type KVStoreLike } from '@/lib/uiV9Flags'
import { useUxDerivedSubFlagEnabled } from '@/lib/uxMasterPreviewFlag'

vi.mock('echarts', () => ({
  init: () => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn(), on: vi.fn(), off: vi.fn() }),
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      quoteStatus: async () => ({ is_trading_hours: false, running: false }),
      paperCompare: async () => ({ accounts: [] }),
      paperAccounts: async () => ({ accounts: [] }),
      paperOverview: async () => ({ holdings: [] }),
      paperOrders: async () => ({ orders: [] }),
      paperTrades: async () => ({ fills: [] }),
      paperNav: async () => ({ nav: [] }),
      paperStats: async () => ({}),
      paperAutoRules: async () => ({ rules: [] }),
      paperSettings: async () => ({ ok: true }),
      instrumentSearch: async () => ({ results: [] }),
      instrumentNames: async () => ({ names: {} }),
      backtestCandidates: async () => ({ items: [] }),
      screenerStrategies: async () => ({ presets: [] }),
      monitorRulesList: async () => ({ rules: [] }),
    },
  }
})

vi.mock('@/components/etf/EtfRankingTab', () => ({ EtfRankingTab: () => <div data-testid="etf-ranking-stub" /> }))
vi.mock('@/components/etf/EtfActivityTab', () => ({ EtfActivityTab: () => null }))
vi.mock('@/components/etf/EtfCompareTab', () => ({ EtfCompareTab: () => null }))
vi.mock('@/components/etf/EtfCoverageTab', () => ({ EtfCoverageTab: () => null }))

vi.mock('@/lib/api/newsHubV2', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api/newsHubV2')>()
  return {
    ...actual,
    newsHubV2Api: {
      ...actual.newsHubV2Api,
      health: async () => ({ news_hub_v2_enabled: false, jin10_mcp_enabled: false, degraded: true }),
      quotes: async () => ({ items: [], as_of: null }),
    },
  }
})

vi.mock('@/components/newsHubV2/FlashClusterPanel', () => ({ FlashClusterPanel: () => null }))
vi.mock('@/components/newsHubV2/CalendarReplayPanel', () => ({ CalendarReplayPanel: () => null }))
vi.mock('@/components/newsHubV2/EvidenceHubPanel', () => ({ EvidenceHubPanel: () => null }))
vi.mock('@/components/newsHubV2/OpinionSearchPanel', () => ({ OpinionSearchPanel: () => null }))
vi.mock('@/components/newsHubV2/MacroAndCalendarStrip', () => ({ MacroAndCalendarStrip: () => null }))

const kvAdapter = { getItem: (k: string) => getRawStorageItem(k), setItem: (k: string, v: string) => setRawStorageItem(k, v) }

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  clearRawStorageItems()
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearRawStorageItems()
  window.sessionStorage.clear()
})

function LocationProbe() {
  const l = useLocation()
  return <output data-testid="loc">{l.pathname}</output>
}

function renderRoutes(initial: string) {
  act(() => {
    root.render(
      <UiV9LocalStoreContext.Provider value={kvAdapter}>
      <MemoryRouter initialEntries={[initial]}>
        <LocationProbe />
        <Routes>
          <Route path="/etf" element={<EtfCenterPage />} />
          <Route path="/fund-flow" element={<div data-testid="fund-flow-page">资金流</div>} />
          <Route path="/news-hub-v2" element={<NewsHubV2Page />} />
          <Route path="/hot-events" element={<div data-testid="hot-events-page">热门事件</div>} />
        </Routes>
      </MemoryRouter>
      </UiV9LocalStoreContext.Provider>,
    )
  })
}

describe('派生只读串联接入消费点：ETF 中心与金十资讯工作台', () => {
  it('ETF：master OFF 默认跳 /fund-flow；master ON 派生开启渲染 /etf；显式 local 0 仍跳回 /fund-flow', () => {
    renderRoutes('/etf')
    expect(host.querySelector('[data-testid="fund-flow-page"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="etf-ranking-stub"]')).toBeNull()

    act(() => root.unmount())
    root = createRoot(host)
    renderRoutes('/etf?ux_preview=1')
    expect(host.querySelector('[data-testid="loc"]')!.textContent).toBe('/etf')
    expect(host.querySelector('[data-testid="etf-ranking-stub"]')).not.toBeNull()

    // 派生开启时点击页面「关闭 ETF 中心」-> 写入子开关 '0' 且立即回退 /fund-flow，不被 master 反弹
    const closeBtn = host.querySelector('[data-testid="etf-center-close-btn"]') as HTMLButtonElement
    act(() => closeBtn.click())
    expect(host.querySelector('[data-testid="fund-flow-page"]')).not.toBeNull()
    expect(getRawStorageItem('tf-ui-v9-etf-center')).toBe('0')

    act(() => root.unmount())
    clearRawStorageItems()
    window.sessionStorage.clear()
    setRawStorageItem('tf-ui-v9-etf-center', '0')
    root = createRoot(host)
    renderRoutes('/etf?ux_preview=1')
    expect(host.querySelector('[data-testid="fund-flow-page"]')).not.toBeNull()
    expect(getRawStorageItem('tf-ui-v9-etf-center')).toBe('0')
  })

  it('资讯工作台：master OFF 跳 /hot-events；master ON 派生开启进入页面且后端开关关闭时优雅降级', async () => {
    renderRoutes('/news-hub-v2')
    expect(host.querySelector('[data-testid="hot-events-page"]')).not.toBeNull()

    act(() => root.unmount())
    root = createRoot(host)
    await act(async () => {
      renderRoutes('/news-hub-v2?ux_preview=1')
      await new Promise(r => setTimeout(r, 20))
    })
    expect(host.querySelector('[data-testid="loc"]')!.textContent).toBe('/news-hub-v2')
    expect(host.querySelector('[data-testid="hot-events-page"]')).toBeNull()
    expect(host.textContent).not.toContain('unknown')
  })
})

describe('Paper 计划护栏共享 UiV9LocalStoreContext 回归（P2-4）', () => {
  function GuardMirror({ store }: { store: KVStoreLike }) {
    const base = usePaperPlanGuardFlag(store)
    const derived = useUxDerivedSubFlagEnabled('paperGuard', base.enabled, store)
    return <output data-testid="mirror-guard">{String(derived)}</output>
  }

  function renderPaperWithStore(store: KVStoreLike, initialEntry: string, mirrorStore?: KVStoreLike) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <UiV9LocalStoreContext.Provider value={store}>
            <MemoryRouter initialEntries={[initialEntry]}>
              <Routes>
                <Route path="/paper" element={<><Paper />{mirrorStore && <GuardMirror store={mirrorStore} />}</>} />
              </Routes>
            </MemoryRouter>
          </UiV9LocalStoreContext.Provider>
        </QueryClientProvider>,
      )
    })
    return qc
  }

  it('共享 ctxStore 联动：全局 localStorage 抛 SecurityError 时 Paper 仍读写 ctxStore 而非退回自建 localStorage', () => {
    const realLocal = Reflect.get(globalThis, 'localStorage')
    const data: Record<string, string> = { [PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]: '0' }
    const ctxStore: KVStoreLike = {
      getItem: k => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
      setItem: (k, v) => { data[k] = String(v) },
    }
    const throwingLocal = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
      removeItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    let qc: QueryClient | null = null
    try {
      vi.stubGlobal('localStorage', throwingLocal)
      qc = renderPaperWithStore(ctxStore, '/paper?ux_preview=1', ctxStore)
      expect(host.querySelector('[data-testid="paper-guard-status"]')).toBeNull()
      expect(host.querySelector('[data-testid="mirror-guard"]')!.textContent).toBe('false')

      act(() => (host.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click())
      expect(ctxStore.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY)).toBe('1')
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY, newValue: '1' })))
      expect(host.querySelector('[data-testid="paper-guard-status"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="mirror-guard"]')!.textContent).toBe('true')

      act(() => (host.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click())
      expect(ctxStore.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY)).toBe('0')
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY, newValue: '0' })))
      expect(host.querySelector('[data-testid="paper-guard-status"]')).toBeNull()
      expect(host.querySelector('[data-testid="mirror-guard"]')!.textContent).toBe('false')
    } finally {
      vi.stubGlobal('localStorage', realLocal)
      if (qc) {
        act(() => root.unmount())
        qc.clear()
        root = createRoot(host)
      }
    }
  })

  it('受限 ctxStore（自身抛 SecurityError）降级 session 时 Paper 不偷写全局 localStorage 且开关自洽', () => {
    const globalSetSpy = vi.spyOn(Reflect.get(globalThis, 'localStorage') as Storage, 'setItem')
    const restrictedCtx: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    let qc: QueryClient | null = null
    try {
      qc = renderPaperWithStore(restrictedCtx, '/paper')
      expect(host.querySelector('[data-testid="paper-guard-status"]')).toBeNull()
      act(() => (host.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click())
      expect(host.querySelector('[data-testid="paper-guard-status"]')).not.toBeNull()
      act(() => (host.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click())
      expect(host.querySelector('[data-testid="paper-guard-status"]')).toBeNull()
      expect(globalSetSpy).not.toHaveBeenCalled()
    } finally {
      if (qc) {
        act(() => root.unmount())
        qc.clear()
        root = createRoot(host)
      }
      globalSetSpy.mockRestore()
    }
  })
})

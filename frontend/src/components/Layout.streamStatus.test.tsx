// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Layout } from './Layout'
import { getQueryConfig } from '@/lib/useQueryConfig'
import {
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'

const layoutMockState = vi.hoisted(() => ({ realtimeEnabled: true }))

// 不 mock useQuoteStream：驱动真实 Hook + 真实 useSyncExternalStore 验证 Layout 横幅三态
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
  usePreferences: () => ({
    data: {
      nav_order: [], nav_hidden: [], watchlist_groups_in_nav: false,
      realtime_quotes_enabled: layoutMockState.realtimeEnabled, sse_refresh_pages: undefined,
    },
  }),
  useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, paused: false, mode: 'none' } }),
  useVersion: () => ({ data: { version: 'test' } }),
}))
vi.mock('@/lib/useSharedMutations', () => ({
  useToggleRealtimeQuotes: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/updateCheck', () => ({
  useUpdateCheck: () => ({ status: 'idle', hasUpdate: false, check: vi.fn(), info: null }),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      dataSources: (async () => ({ sources: [] })) as never,
      analysisMenus: (async () => ({ items: [] })) as never,
      watchlistGroups: (async () => ({ groups: [] })) as never,
      watchlistList: (async () => ({ symbols: [] })) as never,
      watchlistEnriched: (async () => ({ rows: [] })) as never,
      pipelineJobs: (async () => ({ active_id: null })) as never,
      indexQuotes: (async () => ({ quotes: [] })) as never,
      alertsList: (async () => ({ total: 0, items: [] })) as never,
      quoteStatus: (async () => ({ running: false })) as never,
      miningRuns: (async () => ({ runs: [] })) as never,
      klineDailyLatest: (async (symbol: string) => ({
        symbol,
        source: 'none',
        row: null,
      })) as never,
    },
  }
})

let host: HTMLDivElement
let root: Root
let client: QueryClient
let esRegistry: ReturnType<typeof createFakeEventSourceRegistry>
let guard: ReturnType<typeof createNetworkDenyGuard>

const RECONNECT_TEXT = '与服务连接已断开 · 正在重连'
const RECOVERING_TEXT = '连接已恢复 · 正在同步最新行情'

function statusBanners(): string[] {
  return Array.from(host.querySelectorAll('[role="status"]')).map(el => (el.textContent ?? '').trim())
}

async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  layoutMockState.realtimeEnabled = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  esRegistry = createFakeEventSourceRegistry()
  guard = createNetworkDenyGuard({ EventSource: esRegistry.FakeEventSource })
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {},
    dispatchEvent: () => false,
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  window.sessionStorage.clear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
    client.clear()
    host.remove()
    expect(guard.blocked).toEqual([])
    expect(esRegistry.nonLocalUrls).toEqual([])
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    window.sessionStorage.clear()
  }
})

it('Layout 横幅三态：首次打开不显示恢复提示；reconnecting → connected+recovering → connected+fresh 平滑切换', async () => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route index element={<div>子页面内容</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await flushMicrotasks()

  expect(esRegistry.instances).toHaveLength(1)
  const es0 = esRegistry.instances[0]
  // 首次正常建连：既不显示断线横幅，也不误弹「正在同步最新行情」
  act(() => es0.emitOpen())
  expect(statusBanners()).toEqual([])
  expect(host.textContent).not.toContain(RECOVERING_TEXT)

  // 断线：原文案 reconnecting 横幅出现
  act(() => es0.emitError())
  expect(statusBanners()).toEqual([RECONNECT_TEXT])
  expect(host.textContent).not.toContain(RECOVERING_TEXT)

  // 退避到期后新 ES 握手成功：切换为中性 connected+recovering 提示
  const base = getQueryConfig().sse.reconnectDelay
  await act(async () => {
    await vi.advanceTimersByTimeAsync(base)
  })
  expect(esRegistry.instances).toHaveLength(2)
  const es1 = esRegistry.instances[1]
  act(() => es1.emitOpen())
  expect(statusBanners()).toEqual([RECOVERING_TEXT])
  expect(host.textContent).not.toContain(RECONNECT_TEXT)

  // 收到严格有效 quotes_updated → fresh，恢复提示自然消失
  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_030_000, symbol_count: 5200 }))
  await flushMicrotasks()
  expect(statusBanners()).toEqual([])
  expect(host.textContent).not.toContain(RECOVERING_TEXT)
})

it('Layout P2 门控：realtime_quotes_enabled=false 时断线重连仍保留断线横幅，但不展示「正在同步最新行情」', async () => {
  layoutMockState.realtimeEnabled = false
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route index element={<div>子页面内容</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await flushMicrotasks()

  const es0 = esRegistry.instances[0]
  act(() => es0.emitOpen())
  expect(statusBanners()).toEqual([])

  // 断线时原有重连横幅（告警连接提示）照常展示
  act(() => es0.emitError())
  expect(statusBanners()).toEqual([RECONNECT_TEXT])

  // 重连握手成功：connected 但绝无常驻「正在同步最新行情」横幅
  await act(async () => {
    await vi.advanceTimersByTimeAsync(getQueryConfig().sse.reconnectDelay)
  })
  const es1 = esRegistry.instances[1]
  act(() => es1.emitOpen())
  expect(statusBanners()).toEqual([])
  expect(host.textContent).not.toContain(RECOVERING_TEXT)
  expect(host.textContent).not.toContain(RECONNECT_TEXT)
})

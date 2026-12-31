// @vitest-environment jsdom
/**
 * Item 166 R2 · 三处图表入口默认 OFF 零额外挂载/零额外请求离线契约。
 *
 * 源码核查边界（R2 实查）：
 * - Indices.tsx:246 是 <EChartsCandlestick /> 渲染处，本身不是 queryKey；该页真实查询键在
 *   Indices.tsx:93-97 QK.indexQuotes / :99-104 QK.indexDaily / :106-110 QK.indexMinute，
 *   走 api.indexDaily/api.indexMinute（指数独立 kline_index_* 接口），不使用 QK.kline / QK.klineMinute。
 * - StockAnalysis.tsx:266 是 <AnalysisKChart /> 前的 fragment（AnalysisKChart 在 :267，
 *   StockIntradayChart 在 :281）；该页真实日K查询键在 StockAnalysis.tsx:180-182，
 *   已使用 QK.kline(symbol, '', '')，无内联 ['kline', ...] 残留。
 * - StockPanel 通过 klineDailyQueryOptions / klineMinuteQueryOptions 进入 QK.kline / QK.klineMinute。
 *
 * 本测试验证默认 OFF 下三处入口保持既有查询与图表挂载数量，不出现非空 chart_state 维度、
 * 不读取 chart 开关键、不新增 chart workspace 节点，且无额外 kline-minute 请求。
 */
import { act, useEffect, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHART_V9_LOCAL_STORAGE_KEY,
  CHART_V9_SESSION_PREVIEW_KEY,
  resolveChartV9Enabled,
} from './chartV9Flag'
import { createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'

const state = vi.hoisted(() => ({
  apiCalls: [] as Array<{ method: string; args: unknown[] }>,
  mounts: { candlestick: 0, intraday: 0, analysisK: 0 },
}))

const SYMBOL = '600000.SH'

vi.mock('@/lib/api', () => {
  const record = (method: string, args: unknown[]) => {
    state.apiCalls.push({ method, args })
  }
  const dailyPayload = (symbol: string) => ({
    symbol,
    name: '测试股',
    stock_info: { name: '测试股', total_shares: 100_000_000, float_shares: 80_000_000 },
    rows: [
      { date: '2026-12-30', open: 10, high: 11, low: 9.5, close: 10.5, volume: 1000 },
      { date: '2026-12-31', open: 10.5, high: 11.5, low: 10, close: 11, volume: 2000 },
    ],
  })
  return {
    api: {
      klineDaily: async (...args: unknown[]) => {
        record('klineDaily', args)
        return dailyPayload(String(args[0]))
      },
      klineMinute: async (...args: unknown[]) => {
        record('klineMinute', args)
        const symbol = String(args[0])
        const date = String(args[1] ?? '2026-12-31')
        return {
          symbol,
          date,
          rows: [{ datetime: `${date}T09:35:00`, close: 11, volume: 1 }],
          source: 'live',
          prev_close: 10,
          asset_type: 'stock',
        }
      },
      klineMinuteRange: async (...args: unknown[]) => {
        record('klineMinuteRange', args)
        return { symbol: String(args[0]), days: Number(args[1] ?? 0), rows: [] }
      },
      klineDailyLatest: async (...args: unknown[]) => {
        record('klineDailyLatest', args)
        return { symbol: String(args[0]), row: null, source: 'none' }
      },
      chipDistribution: async (...args: unknown[]) => {
        record('chipDistribution', args)
        return { computable: false, bins: [] }
      },
      financialMetrics: async (...args: unknown[]) => {
        record('financialMetrics', args)
        return { data: [] }
      },
      indexQuotes: async (...args: unknown[]) => {
        record('indexQuotes', args)
        return { rows: [] }
      },
      indexDaily: async (...args: unknown[]) => {
        record('indexDaily', args)
        const symbol = String(args[0])
        return {
          symbol,
          rows: ['2026-09-09', '2026-09-10', '2026-09-11'].map(date => ({
            date, open: 10, high: 12, low: 9, close: 11, volume: 1,
          })),
        }
      },
      indexMinute: async (...args: unknown[]) => {
        record('indexMinute', args)
        const symbol = String(args[0])
        const date = String(args[1] ?? '2026-09-11')
        return {
          symbol,
          date,
          rows: [{ datetime: `${date}T09:35:00`, close: 11, volume: 1 }],
        }
      },
      stockAnalysisLevels: async (...args: unknown[]) => {
        record('stockAnalysisLevels', args)
        return { symbol: String(args[0]), close: 11, levels: {}, series: {}, dates: [] }
      },
      researchForStock: async (...args: unknown[]) => {
        record('researchForStock', args)
        return { reports: [], ima_reports: [] }
      },
      stockAnalysisReportsList: async (...args: unknown[]) => {
        record('stockAnalysisReportsList', args)
        return { reports: [] }
      },
    },
  }
})

vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilities: () => ({ data: { capabilities: { 'kline.minute.batch': true, financial: false } } }),
}))

vi.mock('@/lib/useLastStock', () => ({
  useLastStock: () => ({
    last: { symbol: '600000.SH', name: '测试股' },
    remember: vi.fn(),
    clear: vi.fn(),
  }),
}))

vi.mock('@/lib/stockAnalysisStore', () => ({
  startAnalysis: vi.fn(async () => ({ error: null })),
  findTodayReport: vi.fn(async () => null),
  useHistoryReports: () => ({ reports: [], loaded: true }),
  deleteReport: vi.fn(async () => {}),
  openHistoryReport: vi.fn(async () => {}),
  loadHistory: vi.fn(async () => {}),
}))

vi.mock('@/components/EChartsCandlestick', () => ({
  EChartsCandlestick: () => {
    useEffect(() => { state.mounts.candlestick += 1 }, [])
    return <div data-testid="mock-candlestick" />
  },
  OVERLAY_INDICATORS: [],
  SUB_CHARTS: [{ key: 'vol', label: '成交量', height: 80 }],
}))

vi.mock('@/components/EChartsIntraday', () => ({
  EChartsIntraday: () => {
    useEffect(() => { state.mounts.intraday += 1 }, [])
    return <div data-testid="mock-index-intraday" />
  },
}))

vi.mock('@/components/stock-analysis/AnalysisKChart', () => ({
  AnalysisKChart: () => {
    useEffect(() => { state.mounts.analysisK += 1 }, [])
    return <div data-testid="mock-analysis-kchart" />
  },
}))

vi.mock('@/components/trade-marks/TradeMarksPanel', () => ({
  TradeMarksOverlay: ({ children }: { children: (overlay: Record<string, unknown>) => unknown }) =>
    children({
      markers: [],
      priceLines: [],
      minutePriceLines: [],
      minuteMarks: [],
      showT: false,
      vwapBand: null,
    }),
}))

vi.mock('@/components/financials/StockFinancialSearch', () => ({
  StockFinancialSearch: () => <div data-testid="search-stub" />,
}))

vi.mock('@/components/LastStockChip', () => ({ LastStockChip: () => null }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/stock-analysis/PriceAlertDialog', () => ({ PriceAlertDialog: () => null }))

import { StockPanel } from '@/components/StockPanel'
import { StockIntradayChart } from '@/components/StockIntradayChart'
import { Indices } from '@/pages/Indices'
import { StockAnalysis } from '@/pages/StockAnalysis'

let host: HTMLDivElement
let root: Root
let client: QueryClient
let storageGetCalls: Array<{ area: 'local' | 'session'; key: string }> = []
let guard: ReturnType<typeof createNetworkDenyGuard>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  guard = createNetworkDenyGuard()
  window.sessionStorage.clear()
  state.apiCalls.length = 0
  state.mounts.candlestick = 0
  state.mounts.intraday = 0
  state.mounts.analysisK = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  })
  storageGetCalls = []
  const nativeGetItem = Storage.prototype.getItem
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
    storageGetCalls.push({ area: this === window.sessionStorage ? 'session' : 'local', key })
    return nativeGetItem.call(this, key)
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

async function settle() {
  for (let i = 0; i < 12; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

async function renderEntry(entry: string, element: ReactNode) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <QueryClientProvider client={client}>{element}</QueryClientProvider>
      </MemoryRouter>,
    )
  })
  await settle()
}

function apiMethods(method: string) {
  return state.apiCalls.filter(call => call.method === method)
}

function assertDefaultOffNoWorkspace() {
  expect(resolveChartV9Enabled('', null, null)).toBe(false)
  const chartKeys = new Set([CHART_V9_LOCAL_STORAGE_KEY, CHART_V9_SESSION_PREVIEW_KEY])
  // 默认 OFF 入口不读取 chart 开关本地偏好或本标签预览键（localStorage 与 sessionStorage 均监控）
  expect(storageGetCalls.filter(call => call.area === 'local' && chartKeys.has(call.key))).toHaveLength(0)
  expect(storageGetCalls.filter(call => call.area === 'session' && chartKeys.has(call.key))).toHaveLength(0)
  expect(window.sessionStorage.length).toBe(0)
  expect(host.querySelector('[data-chart-workspace], [data-chart-state-v1]')).toBeNull()
  // 全局捕获未预期 HTTP/WebSocket/XHR/EventSource 外联：默认 OFF 入口必须零外联
  expect(guard.blocked).toEqual([])
}

function allQueryKeys(): Array<readonly unknown[]> {
  return client.getQueryCache().getAll().map(query => query.queryKey as readonly unknown[])
}

describe('三处入口默认 tf-ui-v9-chart-workspace = false 零额外挂载/零额外请求', () => {
  it('StockPanel：仅既有日K查询（末尾维度为空串），无额外分时/图表 workspace 挂载', async () => {
    await renderEntry(
      '/watchlist',
      <StockPanel symbol={SYMBOL} showIntraday={false} dateRange={{ start: '2026-12-01', end: '2026-12-31' }} />,
    )

    const keys = allQueryKeys()
    const klineKeys = keys.filter(key => key[0] === 'kline')
    expect(klineKeys).toHaveLength(1)
    expect(klineKeys[0].slice(0, 5)).toEqual(['kline', SYMBOL, '2026-12-01', '2026-12-31', ''])
    expect(klineKeys[0][5]).toBe('')
    expect(keys.filter(key => key[0] === 'kline-minute')).toHaveLength(0)

    expect(apiMethods('klineDaily')).toHaveLength(1)
    expect(apiMethods('klineMinute')).toHaveLength(0)
    expect(apiMethods('klineMinuteRange')).toHaveLength(0)
    expect(state.mounts.candlestick).toBe(1)
    expect(state.mounts.intraday).toBe(0)
    assertDefaultOffNoWorkspace()
  })

  it('Indices：真实查询为 QK.indexQuotes/indexDaily/indexMinute（独立指数接口），零 kline/kline-minute 额外请求', async () => {
    await renderEntry('/indices', <Indices />)

    const keys = allQueryKeys()
    const roots = keys.map(key => key[0])
    expect(roots).toContain('index-quotes')
    expect(roots).toContain('index-daily')
    expect(roots).toContain('index-minute')
    expect(roots.filter(root => root === 'kline' || root === 'kline-minute')).toHaveLength(0)

    expect(apiMethods('indexQuotes')).toHaveLength(1)
    expect(apiMethods('indexDaily')).toHaveLength(1)
    expect(apiMethods('indexMinute')).toHaveLength(1)
    expect(apiMethods('klineDaily')).toHaveLength(0)
    expect(apiMethods('klineMinute')).toHaveLength(0)
    expect(state.mounts.candlestick).toBe(1)
    expect(state.mounts.intraday).toBe(1)
    assertDefaultOffNoWorkspace()
  })

  it('StockAnalysis：日K 查询走 QK.kline(symbol, "", "") 且末尾维度为空串，无额外分时/额外图表挂载', async () => {
    await renderEntry('/stock-analysis', <StockAnalysis />)

    const keys = allQueryKeys()
    const klineKeys = keys.filter(key => key[0] === 'kline')
    expect(klineKeys).toHaveLength(1)
    expect(klineKeys[0]).toEqual(['kline', SYMBOL, '', '', '', ''])
    expect(keys.filter(key => key[0] === 'kline-minute')).toHaveLength(0)

    expect(apiMethods('klineDaily')).toHaveLength(1)
    expect(apiMethods('stockAnalysisLevels')).toHaveLength(1)
    expect(apiMethods('researchForStock')).toHaveLength(1)
    expect(apiMethods('klineMinute')).toHaveLength(0)
    expect(apiMethods('klineMinuteRange')).toHaveLength(0)
    expect(state.mounts.analysisK).toBe(1)
    expect(state.mounts.candlestick).toBe(0)
    expect(state.mounts.intraday).toBe(0)
    assertDefaultOffNoWorkspace()
  })

  it('StockIntradayChart 真实内部分时查询（默认 OFF）：仅既有 1 次 klineMinute，无额外请求', async () => {
    await renderEntry('/watchlist', <StockIntradayChart symbol={SYMBOL} date="2026-12-31" />)

    const minuteCalls = apiMethods('klineMinute')
    expect(minuteCalls).toHaveLength(1)
    expect(minuteCalls[0].args.slice(0, 2)).toEqual([SYMBOL, '2026-12-31'])
    expect(apiMethods('klineDaily')).toHaveLength(0)
    expect(apiMethods('klineMinuteRange')).toHaveLength(0)

    const minuteKeys = allQueryKeys().filter(key => key[0] === 'kline-minute')
    expect(minuteKeys).toHaveLength(1)
    expect(minuteKeys[0][3]).toBe('')
    expect(state.mounts.intraday).toBe(1)
    assertDefaultOffNoWorkspace()
  })
})

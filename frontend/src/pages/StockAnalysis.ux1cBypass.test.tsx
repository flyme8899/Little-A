// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 模块 E —— StockAnalysis.tsx 双旁路收敛对抗矩阵（(a)–(e)）。
 * 真 QueryClient + 真 useQuoteStream/SSE 路径；@/lib/api/core 的 request 统一走可控应答，
 * 以便逐条断言真实 queryKey、真实请求 URL 与 0 发请求。
 */
import { act } from 'react'
import '@/components/chartWorkspace/ux6EchartsTestSetup'
import type { ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const net = vi.hoisted(() => ({
  calls: [] as string[],
  handler: null as null | ((path: string) => unknown),
}))

const ui = vi.hoisted(() => ({
  showT: false,
  lastStock: { symbol: '600000.SH', name: '标的甲' } as { symbol: string; name: string } | null,
  topSearchSymbol: '600519.SH',
  topSearchName: '贵州茅台',
}))

vi.mock('@/lib/api/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return {
    ...actual,
    request: vi.fn(async (path: string) => {
      net.calls.push(String(path))
      return net.handler ? net.handler(String(path)) : {}
    }),
  }
})

vi.mock('@/lib/useLastStock', () => ({
  useLastStock: () => ({
    last: ui.lastStock,
    // 与真实 useLastStock.ts:23-27 一致：remember 立即改写 lastStock 状态
    remember: vi.fn((symbol: string, name: string) => {
      ui.lastStock = { symbol, name }
    }),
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

vi.mock('@/components/financials/StockFinancialSearch', () => ({
  StockFinancialSearch: ({ onSelect }: { onSelect?: (symbol: string, name: string) => void }) => (
    <button
      type="button"
      data-testid="mock-top-search"
      data-symbol={ui.topSearchSymbol}
      onClick={() => onSelect?.(ui.topSearchSymbol, ui.topSearchName)}
    />
  ),
}))
vi.mock('@/components/StockPreviewDialog', () => ({
  StockPreviewDialog: ({
    symbol,
    ux1cContext,
  }: {
    symbol?: string | null
    ux1cContext?: { state?: string } | null
  }) => (
    symbol
      ? (
          <div
            data-testid="mock-preview-dialog"
            data-symbol={symbol}
            data-ux1c-context={ux1cContext ? (ux1cContext.state ?? '') : ''}
          />
        )
      : null
  ),
}))
vi.mock('@/components/StockIntradayChart', () => ({
  StockIntradayChart: ({
    date,
    ux1cContext,
  }: {
    date?: string | null
    ux1cContext?: { state?: string } | null
  }) => (
    <div
      data-testid="mock-intraday-sub"
      data-date={date ?? ''}
      data-ux1c-context={ux1cContext ? (ux1cContext.state ?? '') : ''}
    />
  ),
}))
vi.mock('@/components/LastStockChip', () => ({
  LastStockChip: ({
    stock,
    onSelect,
  }: {
    stock?: { symbol: string; name: string } | null
    onSelect?: (symbol: string, name: string) => void
  }) => (
    stock
      ? (
          <button
            type="button"
            data-testid="mock-last-stock"
            data-symbol={stock.symbol}
            onClick={() => onSelect?.(stock.symbol, stock.name)}
          />
        )
      : null
  ),
}))
vi.mock('@/components/stock-analysis/PriceAlertDialog', () => ({
  PriceAlertDialog: ({ symbol, name }: { symbol: string; name?: string }) => (
    <div data-testid="mock-price-alert" data-symbol={symbol} data-name={name ?? ''}>
      {name ?? ''} {symbol}
    </div>
  ),
}))

vi.mock('@/components/stock-analysis/AnalysisKChart', () => ({
  AnalysisKChart: ({ rows }: { rows?: { date: string }[] }) => (
    <div data-testid="mock-analysis-k" data-days={(rows ?? []).map(row => String(row.date).slice(0, 10)).join(',')} />
  ),
}))

vi.mock('@/components/trade-marks/TradeMarksPanel', () => ({
  TradeMarksOverlay: ({ children }: { children: (overlay: Record<string, unknown>) => ReactNode }) => (
    <div data-testid="mock-trade-marks">{children({
      markers: [],
      priceLines: [],
      minutePriceLines: [],
      minuteMarks: [],
      showT: ui.showT,
      vwapBand: null,
      onMarkerHover: undefined,
    })}</div>
  ),
}))

import { StockAnalysis } from './StockAnalysis'
import { ApiError } from '@/lib/api/core'
import { Ux4CanonicalProvider, useUx4CanonicalContext, type Ux4CanonicalContextValue } from '@/lib/ux4CanonicalContext'
import { clearFocusSymbol, setFocusSymbol, useQuoteStream } from '@/lib/useQuoteStream'
import { klineDailyQueryOptions } from '@/lib/kline'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { startAnalysis } from '@/lib/stockAnalysisStore'
import { removeRawStorageItem, trySetRawStorageItem } from '@/lib/storage'
import {
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'
import {
  resolveUx1cBypassChartState,
  ux1cBypassLiveDailyRange,
  ux1cBypassTodayCst,
} from '@/lib/ux1cBypassChartState'

const SYMBOL = '600000.SH'
const TODAY = ux1cBypassTodayCst()
const LIVE_RANGE = ux1cBypassLiveDailyRange(TODAY)

function respondDefault(path: string): unknown {
  // 非 K 线接口：返回空壳即可（levels / researchReports 等）
  if (path.startsWith('/api/kline/daily/latest')) {
    return {
      symbol: SYMBOL,
      source: 'live',
      context_status: 'verified',
      source_snapshot_hash: 'snap-live',
      share_asof_mode: 'display_compat',
      adjustment: 'none',
      as_of: null,
      stale: false,
      row: { date: TODAY, open: 21.11, high: 21.11, low: 21.11, close: 21.11, volume: 1000 },
    }
  }
  if (path.startsWith('/api/kline/daily')) {
    return {
      symbol: SYMBOL,
      rows: [
        { date: '2026-09-09', open: 10, high: 12, low: 9, close: 11, volume: 1 },
        { date: '2026-09-10', open: 10, high: 12, low: 9, close: 11.2, volume: 1 },
      ],
    }
  }
  return {}
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

function QuoteStreamHarness() {
  useQuoteStream(true, undefined)
  return null
}

let host: HTMLDivElement
let root: Root
let client: QueryClient

async function settle(times = 10) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

function LocationProbe() {
  const location = useLocation()
  const navigationType = useNavigationType()
  return <div data-testid="location-search" data-search={location.search} data-nav-type={navigationType} />
}

/** 外部路由切换 + 浏览器前进/后退探针（PR-UX4-4 R2 P1③）。 */
function NavProbe() {
  const location = useLocation()
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  return (
    <div>
      <div data-testid="location-search" data-search={location.search} data-nav-type={navigationType} />
      <button
        type="button"
        data-testid="nav-push-000001"
        onClick={() => navigate('/stock-analysis?ux_preview=1&symbol=000001.SZ')}
      />
      <button
        type="button"
        data-testid="nav-push-600000"
        onClick={() => navigate('/stock-analysis?ux_preview=1&symbol=600000.SH')}
      />
      <button type="button" data-testid="nav-back" onClick={() => navigate(-1)} />
      <button type="button" data-testid="nav-forward" onClick={() => navigate(1)} />
    </div>
  )
}

async function waitForPingPong(ms = 250) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
  await settle(6)
}

async function renderStockAnalysis(entry: string, withQuoteStream = false, extra?: ReactNode) {
  await act(async () => {
    const node: ReactNode = (
      <MemoryRouter initialEntries={[entry]}>
        <QueryClientProvider client={client}>
          <StockAnalysis />
          {withQuoteStream ? <QuoteStreamHarness /> : null}
          {extra}
        </QueryClientProvider>
      </MemoryRouter>
    )
    root.render(node)
  })
  await settle()
}

/** PR-UX4-4：点击顶部胶囊「经典图表」，原地单实例切回经典图表（卸载工作区，不改写 URL）。 */
async function clickClassicChart() {
  const btn = host.querySelector('[data-testid="ux1c-view-classic"]') as HTMLButtonElement | null
  expect(btn).not.toBeNull()
  await act(async () => { btn!.click() })
  await settle(4)
}

function searchOfHost(): string {
  return host.querySelector('[data-testid="location-search"]')?.getAttribute('data-search') ?? ''
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', (globalThis as unknown as { __ux6ResizeObserverFallback: unknown }).__ux6ResizeObserverFallback ?? globalThis.ResizeObserver)
  ui.showT = false
  ui.lastStock = { symbol: '600000.SH', name: '标的甲' }
  ui.topSearchSymbol = '600519.SH'
  ui.topSearchName = '贵州茅台'
  net.calls.length = 0
  net.handler = respondDefault
  removeRawStorageItem('tf-ui-v9-chart-workspace')
  removeRawStorageItem('tf-ux-1b-theme')
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  clearFocusSymbol()
  client.clear()
  host.remove()
  removeRawStorageItem('tf-ui-v9-chart-workspace')
  removeRawStorageItem('tf-ux-1b-theme')
  window.sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('(0) PR-UX4-4 顶层入口门：?ux_preview=1 单实例进入 Ux1cChartWorkspace', () => {
  it('首条：仅 /stock-analysis?ux_preview=1 单实例进入工作区（经典不并存）；切周期/切票同步 URL；胶囊原地切回经典且参数不丢', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '000001.SZ', name: '平安银行' }] }
      return respondDefault(path)
    }
    await renderStockAnalysis('/stock-analysis?ux_preview=1', false, <LocationProbe />)

    // 单实例互斥：仅 Ux1cChartWorkspace，经典图 0 挂载
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')?.getAttribute('data-ux1c-adapter-view'))
      .toBe('workspace')
    // 单实例：仅 1 次工作区日 K 请求，绝不叠加经典 QK.kline 250 日请求
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily')).filter(path => !path.includes('/latest')))
      .toHaveLength(1)
    expect(net.calls.filter(path => path.includes('days=250'))).toEqual([])
    // 入口种子参数保留 + symbol 收敛写入 URL
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe(SYMBOL)

    // 工作区内切周期（周 K）→ URL chart_interval=week + rollup 请求，既有收敛参数不丢
    const weekBtn = host.querySelector('[data-testid="ux1c-interval-btn"][data-interval="week"]') as HTMLButtonElement
    expect(weekBtn).not.toBeNull()
    await act(async () => { weekBtn.click() })
    await settle(4)
    expect(new URLSearchParams(searchOfHost()).get('chart_interval')).toBe('week')
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe(SYMBOL)
    expect(net.calls.some(path => path.includes('/rollup'))).toBe(true)

    // 工作区内切票（自选第二只）→ URL symbol 同步 + 工作区仍单实例
    const rows = host.querySelectorAll('[data-testid="ux1c-symbol-row"]')
    expect(rows.length).toBeGreaterThanOrEqual(2)
    await act(async () => { (rows[1] as HTMLButtonElement).click() })
    await settle(6)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')

    // 胶囊「经典图表」：原地单实例切回（工作区卸载、经典挂载），URL 收敛参数完整保留
    await clickClassicChart()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).not.toBeNull()
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    expect(new URLSearchParams(searchOfHost()).get('chart_interval')).toBe('week')

    // 再点「专业图表工作区」秒切回（仍单实例）
    const wsBtn = host.querySelector('[data-testid="ux1c-view-workspace"]') as HTMLButtonElement
    expect(wsBtn).not.toBeNull()
    await act(async () => { wsBtn.click() })
    await settle(4)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
  })

  it('叠加 &chart_workspace=0 或 local 显式 0：?ux_preview=1 仍严格回退经典图表、0 工作区挂载', async () => {
    await renderStockAnalysis('/stock-analysis?ux_preview=1&chart_workspace=0', false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).not.toBeNull()
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))[0]).toContain('days=250')
    expect(net.calls.some(path => path.includes('/rollup'))).toBe(false)

    // 换一轮：local 显式 '0' 严格压过 master 预览种子
    await act(async () => root.unmount())
    client.clear()
    host.remove()
    window.sessionStorage.clear()
    expect(trySetRawStorageItem('tf-ui-v9-chart-workspace', '0')).toBe(true)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    net.calls.length = 0
    await renderStockAnalysis('/stock-analysis?ux_preview=1', false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).not.toBeNull()
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))[0]).toContain('days=250')
  })

  it('完全默认无参数无存储：严格 OFF 物理四零（0 工作区 DOM、0 存储写入、0 额外 fetch）', async () => {
    const setSpy = vi.spyOn(Storage.prototype, 'setItem')
    const getSpy = vi.spyOn(Storage.prototype, 'getItem')
    await renderStockAnalysis('/stock-analysis')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).not.toBeNull()
    // 0 存储写入 & 0 chart 开关键读取（chartV9EntriesOffContract 同口径）
    expect(setSpy).not.toHaveBeenCalled()
    expect(getSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))).toEqual([])
    expect(window.sessionStorage.length).toBe(0)
    // 0 额外 fetch：仅既有 3 类请求（日K 250 / levels / 研报），无 watchlist / monitor-rules / rollup
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))[0]).toContain('days=250')
    expect(net.calls.filter(path => path.startsWith('/api/watchlist'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/monitor-rules'))).toEqual([])
    expect(net.calls.some(path => path.includes('/rollup'))).toBe(false)
  })

  it('canonical context 同事务单帧同步：wrap Ux4CanonicalProvider，初始化/切票后 route/symbol/asOf/adjustment/strictPit/dataStatus 全部一致', async () => {
    const seen: Ux4CanonicalContextValue[] = []
    function CanonicalProbe() {
      const ctx = useUx4CanonicalContext()
      seen.push(ctx)
      return (
        <div
          data-testid="canonical-probe"
          data-route={ctx.route}
          data-symbol={ctx.symbol ?? ''}
          data-asof={ctx.asOf ?? ''}
          data-adjustment={ctx.adjustment}
          data-share-asof-mode={ctx.shareAsofMode}
          data-strict-pit={String(ctx.strictPit)}
          data-data-status={ctx.dataStatus}
        />
      )
    }
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '000001.SZ', name: '平安银行' }] }
      return respondDefault(path)
    }
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/stock-analysis?ux_preview=1']}>
          <QueryClientProvider client={client}>
            <Ux4CanonicalProvider>
              <StockAnalysis />
              <CanonicalProbe />
            </Ux4CanonicalProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      )
    })
    await settle()
    const probe = () => host.querySelector('[data-testid="canonical-probe"]')
    expect(probe()?.getAttribute('data-route')).toBe('/stock-analysis')
    expect(probe()?.getAttribute('data-symbol')).toBe(SYMBOL)
    expect(probe()?.getAttribute('data-share-asof-mode')).toBe('display_compat')
    expect(probe()?.getAttribute('data-strict-pit')).toBe('false')
    expect(probe()?.getAttribute('data-adjustment')).toBe('none')
    expect(['fresh', 'reconnecting']).toContain(probe()?.getAttribute('data-data-status'))

    // 工作区内切票：canonical 单事务同步到新 symbol（当前帧即读到）
    const rows = host.querySelectorAll('[data-testid="ux1c-symbol-row"]')
    await act(async () => { (rows[1] as HTMLButtonElement).click() })
    await settle(6)
    expect(probe()?.getAttribute('data-symbol')).toBe('000001.SZ')
    expect(seen.at(-1)?.symbol).toBe('000001.SZ')
  })
})

describe('(a) 默认 OFF 物理四零零回归：StockAnalysis.tsx', () => {
  it('无开关参数：保持既有 QK.kline(symbol,"","") 查询键与原渲染，0 额外请求、0 chart 开关存储读写', async () => {
    const getSpy = vi.spyOn(Storage.prototype, 'getItem')
    const setSpy = vi.spyOn(Storage.prototype, 'setItem')
    await renderStockAnalysis('/stock-analysis')

    const keys = client.getQueryCache().getAll().map(query => query.queryKey)
    const klineKeys = keys.filter(key => key[0] === 'kline')
    expect(klineKeys).toEqual([['kline', SYMBOL, '', '', '', '']])
    expect(keys.some(key => key[0] === 'kline-minute' || key[0] === 'kline-minute-range')).toBe(false)

    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))[0]).toContain('days=250')
    expect(net.calls.filter(path => path.startsWith('/api/kline/minute'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily/latest'))).toEqual([])

    const chartReads = getSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))
    const chartWrites = setSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))
    expect(chartReads).toEqual([])
    expect(chartWrites).toEqual([])
    expect(window.sessionStorage.length).toBe(0)

    expect(host.querySelector('[data-testid="mock-analysis-k"]')?.getAttribute('data-days'))
      .toBe('2026-09-09,2026-09-10')
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-ux1c-chart-state]')).toBeNull()
  })

  it('PR-UX4-4：?ux_preview=1 经单一预览 Store 派生 UX-1C ON → 单实例 Ux1cChartWorkspace（不再走旧 QK.kline 6 维键）', async () => {
    expect(trySetRawStorageItem('tf-ux-1b-theme', '1')).toBe(true)
    await renderStockAnalysis('/stock-analysis?ux_preview=1')

    // UX4 统一 Store 优先级：无显式子开关 OFF 时 ?ux_preview=1 派生 UX-1C = ON
    const klineKeys = client.getQueryCache().getAll()
      .map(query => query.queryKey)
      .filter(key => key[0] === 'kline')
    expect(klineKeys).toHaveLength(1)
    expect(klineKeys[0]).not.toEqual(['kline', SYMBOL, '', '', '', ''])
    expect(host.querySelector('[data-testid="ux1c-chart-workspace"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
  })

  it('?chart_workspace=0 永久压过本地偏好 1：仍为 OFF，且 0 写入 chart 开关存储', async () => {
    expect(trySetRawStorageItem('tf-ui-v9-chart-workspace', '1')).toBe(true)
    const setSpy = vi.spyOn(Storage.prototype, 'setItem')
    await renderStockAnalysis('/stock-analysis?chart_workspace=0')

    const klineKeys = client.getQueryCache().getAll()
      .map(query => query.queryKey)
      .filter(key => key[0] === 'kline')
    expect(klineKeys).toEqual([['kline', SYMBOL, '', '', '', '']])
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    const chartWrites = setSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))
    expect(chartWrites).toEqual([])
  })
})

describe('(b) ON 态 queryKey 四维 PIT 尾 + latest_bar_time 禁入 + 持久化排除', () => {
  it('历史 forward：真实进入 QueryClient 的 key 为 10 维，四维尾严格追加；latest_bar_time 不进 key；shouldPersistQuery=false', async () => {
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat'
      + '&adjustment=forward&source_snapshot_hash=snap-abc&latest_bar_time=2026-06-01T10:00:00Z',
    )

    const klineQueries = client.getQueryCache().getAll().filter(query => query.queryKey[0] === 'kline')
    expect(klineQueries).toHaveLength(1)
    const key = klineQueries[0].queryKey
    expect(key).toHaveLength(10)
    expect(key.slice(0, 4)).toEqual(['kline', SYMBOL, '2025-12-01', '2026-06-01'])
    expect(key[4]).toBe('')
    expect(key[6]).toBe('2026-06-01')
    expect(key[7]).toBe('display_compat')
    expect(key[8]).toBe('forward')
    expect(key[9]).toBe('snap-abc')

    const dimension = JSON.parse(String(key[5])) as unknown[]
    expect(dimension[0]).toBe('chart_state_v1')
    expect(dimension[1]).toBe(SYMBOL)
    expect(dimension[2]).toBe('day')
    expect(dimension[4]).toBe('2026-06-01')
    expect(dimension[5]).toBe('display_compat')
    expect(dimension[6]).toBe('forward')

    expect(JSON.stringify(key)).not.toContain('latest_bar_time')
    expect(JSON.stringify(key)).not.toContain('2026-06-01T10:00:00Z')
    expect(
      shouldPersistQuery(klineQueries[0] as unknown as {
        queryKey: readonly unknown[]
        state: { status: string }
      }),
    ).toBe(false)

    const dailyUrl = net.calls.find(path => path.startsWith('/api/kline/daily'))!
    const parsed = new URL(dailyUrl, 'http://localhost')
    expect(parsed.searchParams.get('symbol')).toBe(SYMBOL)
    expect(parsed.searchParams.get('start_date')).toBe('2025-12-01')
    expect(parsed.searchParams.get('end_date')).toBe('2026-06-01')
    expect(parsed.searchParams.get('as_of')).toBe('2026-06-01')
    expect(parsed.searchParams.get('share_asof_mode')).toBe('display_compat')
    expect(parsed.searchParams.get('adjustment')).toBe('forward')
    expect(parsed.searchParams.get('source_snapshot_hash')).toBe('snap-abc')
    expect(parsed.searchParams.get('days')).toBeNull()
  })
})

describe('(c) ON 态非法 chart_state_v1：0 发 K 线 HTTP + 原样中文错态 + 不静默降级', () => {
  it.each(['raw', 'qfq', 'hfq'])('非法 adjustment=%s：原样中文错态，0 发 K 线请求，不降级 none', async (bad) => {
    await renderStockAnalysis(
      `/stock-analysis?chart_workspace=1&interval=day&adjustment=${bad}&as_of=2026-06-01&share_asof_mode=display_compat`,
    )
    const alert = host.querySelector('[data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('adjustment 仅支持')
    expect(alert!.textContent).toContain(bad)
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(client.getQueryCache().getAll().some(query => query.queryKey[0] === 'kline')).toBe(false)
    expect(net.calls.join('|')).not.toContain('adjustment=none')
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
  })

  it('非法 as_of=2026-02-30：原样中文错态，0 发 K 线请求', async () => {
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&as_of=2026-02-30&share_asof_mode=display_compat&adjustment=none',
    )
    const alert = host.querySelector('[data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('as_of 必须为日历合法')
    expect(alert!.textContent).toContain('2026-02-30')
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(client.getQueryCache().getAll().some(query => query.queryKey[0] === 'kline')).toBe(false)
  })
})

describe('(d) ON 态历史 display_compat 与 strict_pit', () => {
  it('display_compat as_of=2026-06-01：end_date=as_of 且 start<end，客户端截断晚于 as_of 的未来行', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) {
        return {
          symbol: SYMBOL,
          rows: [
            { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
            { date: '2026-06-01', open: 10, high: 11, low: 9, close: 10.8, volume: 1 },
            { date: '2026-06-02', open: 10, high: 11, low: 9, close: 99, volume: 1 },
            { date: '2026-06-05', open: 10, high: 11, low: 9, close: 99, volume: 1 },
          ],
        }
      }
      return respondDefault(path)
    }
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    const days = host.querySelector('[data-testid="mock-analysis-k"]')?.getAttribute('data-days')
    expect(days).toBe('2026-05-29,2026-06-01')
    expect(days).not.toContain('2026-06-02')
    expect(days).not.toContain('2026-06-05')

    const dailyUrl = new URL(net.calls.find(path => path.startsWith('/api/kline/daily'))!, 'http://localhost')
    const endDate = dailyUrl.searchParams.get('end_date')!
    const startDate = dailyUrl.searchParams.get('start_date')!
    expect(endDate).toBe('2026-06-01')
    expect(startDate < endDate).toBe(true)
  })

  it('strict_pit：本地拦截 0 发日 K HTTP，呈现明确中文 strict_pit 不可用提示', async () => {
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
    )
    const alert = host.querySelector('[data-ux1c-chart-state="strict_pit_blocked"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('strict_pit')
    expect(alert!.textContent).toContain('未发任何请求')
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(client.getQueryCache().getAll().some(query => query.queryKey[0] === 'kline')).toBe(false)
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
  })
})

describe('(e) ON 态 P2-2 SSE 逐字节深冻结隔离（真实 useQuoteStream 路径）', () => {
  it('深冻结的历史 as_of / strict_pit / forward 缓存 0 字节修改且不抛 TypeError；同标同口径实时缓存正常更新', async () => {
    const es = createFakeEventSourceRegistry()
    const guard = createNetworkDenyGuard({ EventSource: es.FakeEventSource })
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily') && !path.startsWith('/api/kline/daily/latest')) {
        // 实时同口径（display_compat + none + 同标）回显：verified 上下文，允许 SSE 合并
        return {
          symbol: SYMBOL,
          adjustment: 'none',
          share_asof_mode: 'display_compat',
          as_of: null,
          source_snapshot_hash: 'snap-live',
          rows: [
            { date: LIVE_RANGE.start, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
            { date: LIVE_RANGE.end, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
          ],
        }
      }
      return respondDefault(path)
    }

    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none&source_snapshot_hash=snap-live',
      true,
    )

    const liveKey = client.getQueryCache().getAll()
      .map(query => query.queryKey)
      .find(key => key[0] === 'kline')
    expect(liveKey).toBeDefined()
    const liveBefore = client.getQueryData<{ rows?: { close?: number }[] }>(liveKey!)
    expect(liveBefore?.rows?.at(-1)?.close).toBe(20)

    const strictRes = resolveUx1cBypassChartState({
      search: '?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
      symbol: SYMBOL,
      todayCst: TODAY,
    })
    const histRes = resolveUx1cBypassChartState({
      search: '?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none',
      symbol: SYMBOL,
      todayCst: TODAY,
    })
    const fwdRes = resolveUx1cBypassChartState({
      search: '?share_asof_mode=display_compat&adjustment=forward',
      symbol: SYMBOL,
      todayCst: TODAY,
    })
    expect(strictRes.state).toBe('strict_pit_blocked')
    expect(histRes.state).toBe('ready')
    expect(fwdRes.state).toBe('ready')

    const strictKey = klineDailyQueryOptions(
      SYMBOL, strictRes.dailyRange!, undefined, strictRes.chartState!, strictRes.pitContext!,
    ).queryKey as readonly unknown[]
    const histKey = klineDailyQueryOptions(
      SYMBOL, histRes.dailyRange!, undefined, histRes.chartState!, histRes.pitContext!,
    ).queryKey as readonly unknown[]
    const fwdKey = klineDailyQueryOptions(
      SYMBOL, LIVE_RANGE, undefined, fwdRes.chartState!, fwdRes.pitContext!,
    ).queryKey as readonly unknown[]

    const strictFrozen = deepFreeze({
      symbol: SYMBOL,
      rows: [{ date: '2026-05-29', open: 40, high: 40, low: 40, close: 40, volume: 1 }],
      share_asof_mode: 'strict_pit',
      adjustment: 'none',
      as_of: '2026-06-01',
      context_status: 'verified',
      stale: false,
    })
    const histFrozen = deepFreeze({
      symbol: SYMBOL,
      rows: [{ date: '2026-06-01', open: 30, high: 30, low: 30, close: 30, volume: 1 }],
      share_asof_mode: 'display_compat',
      adjustment: 'none',
      as_of: '2026-06-01',
      context_status: 'verified',
      stale: false,
    })
    const fwdFrozen = deepFreeze({
      symbol: SYMBOL,
      rows: [{ date: LIVE_RANGE.start, open: 35, high: 35, low: 35, close: 35, volume: 1 }],
      share_asof_mode: 'display_compat',
      adjustment: 'forward',
      as_of: null,
      context_status: 'verified',
      stale: false,
    })
    client.setQueryData(strictKey, strictFrozen)
    client.setQueryData(histKey, histFrozen)
    client.setQueryData(fwdKey, fwdFrozen)

    expect(Object.isFrozen(strictFrozen)).toBe(true)
    expect(Object.isFrozen(strictFrozen.rows[0])).toBe(true)
    expect(Object.isFrozen(histFrozen.rows[0])).toBe(true)
    expect(Object.isFrozen(fwdFrozen.rows[0])).toBe(true)

    const before = JSON.stringify([
      client.getQueryData(strictKey),
      client.getQueryData(histKey),
      client.getQueryData(fwdKey),
    ])

    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    try {
      setFocusSymbol(SYMBOL)
      expect(es.instances.length).toBeGreaterThan(0)
      await act(async () => { es.instances[0].emitOpen() })
      await settle()
      await act(async () => {
        es.instances[0].emitNamed('quotes_updated', { ts: 1000, symbol_count: 5200 })
      })
      await settle()
    } finally {
      process.off('unhandledRejection', onRejection)
      clearFocusSymbol()
    }

    expect(net.calls.filter(path => path.startsWith('/api/kline/daily/latest'))).toHaveLength(1)
    expect(client.getQueryData(strictKey)).toBe(strictFrozen)
    expect(client.getQueryData(histKey)).toBe(histFrozen)
    expect(client.getQueryData(fwdKey)).toBe(fwdFrozen)
    expect(JSON.stringify([
      client.getQueryData(strictKey),
      client.getQueryData(histKey),
      client.getQueryData(fwdKey),
    ])).toBe(before)
    expect(rejections).toEqual([])

    const liveAfter = client.getQueryData<{ rows?: { close?: number }[] }>(liveKey!)
    expect(liveAfter?.rows?.at(-1)?.close).toBe(21.11)
    expect(guard.blocked).toEqual([])
  })
})

describe('(f) ON 态子组件真实收敛接入：分钟子图 / 个股详情弹窗透传 resolver（OFF 原样）', () => {
  it('OFF 对照：showT=true 时旧分钟子图与旧详情弹窗照常可用（证明夹具非空转）', async () => {
    ui.showT = true
    await renderStockAnalysis('/stock-analysis')
    expect(host.querySelector('[data-testid="mock-intraday-sub"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="mock-intraday-sub"]')?.getAttribute('data-ux1c-context')).toBe('')
    const previewBtn = host.querySelector('button[title="查看个股日 K 详情"]') as HTMLButtonElement | null
    expect(previewBtn).not.toBeNull()
    await act(async () => { previewBtn!.click() })
    await settle(2)
    expect(host.querySelector('[data-testid="mock-preview-dialog"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="mock-preview-dialog"]')?.getAttribute('data-ux1c-context')).toBe('')
    expect(host.querySelector('[data-ux1c-minute-state]')).toBeNull()
  })

  it('ON 态 ready：分钟子图与详情弹窗均实时透传 resolver 收敛上下文（0 旧旁路停用占位）', async () => {
    ui.showT = true
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    const sub = host.querySelector('[data-testid="mock-intraday-sub"]')
    expect(sub).not.toBeNull()
    expect(sub?.getAttribute('data-ux1c-context')).toBe('ready')
    expect(host.querySelector('[data-ux1c-minute-state="subchart-disabled"]')).toBeNull()

    const previewBtn = host.querySelector('button[title="查看个股日 K 详情"]') as HTMLButtonElement | null
    expect(previewBtn).not.toBeNull()
    expect(previewBtn!.disabled).toBe(false)
    await act(async () => { previewBtn!.click() })
    await settle(2)
    const dialog = host.querySelector('[data-testid="mock-preview-dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('data-ux1c-context')).toBe('ready')
    expect(net.calls.filter(path => path.startsWith('/api/kline/minute'))).toEqual([])
  })

  it('ON 态 strict_pit：页面与详情弹窗均只想本地拦截（0 发任何 K 线 HTTP），不静默降级', async () => {
    ui.showT = true
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
    )
    expect(host.querySelector('[data-ux1c-chart-state="strict_pit_blocked"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="mock-intraday-sub"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])

    const previewBtn = host.querySelector('button[title="查看个股日 K 详情"]') as HTMLButtonElement | null
    expect(previewBtn).not.toBeNull()
    expect(previewBtn!.disabled).toBe(false)
    await act(async () => { previewBtn!.click() })
    await settle(2)
    expect(host.querySelector('[data-testid="mock-preview-dialog"]')?.getAttribute('data-ux1c-context'))
      .toBe('strict_pit_blocked')
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
  })

  it('ON 态非法 chart_state_v1：页面与详情弹窗均透传 invalid，0 发任何 K 线 HTTP', async () => {
    ui.showT = true
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&adjustment=raw&as_of=2026-06-01&share_asof_mode=display_compat',
    )
    const alert = host.querySelector('[data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('adjustment 仅支持')
    expect(host.querySelector('[data-testid="mock-intraday-sub"]')).toBeNull()
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])

    const previewBtn = host.querySelector('button[title="查看个股日 K 详情"]') as HTMLButtonElement | null
    await act(async () => { previewBtn!.click() })
    await settle(2)
    expect(host.querySelector('[data-testid="mock-preview-dialog"]')?.getAttribute('data-ux1c-context'))
      .toBe('invalid')
    expect(net.calls.filter(path => path.startsWith('/api/kline/minute'))).toEqual([])
  })
})

// ===== R2 清零（Grok R1 5 项）：P2-1 历史视图禁当前关键价位/当前价 + P3-2 422 原样 detail =====

describe('(g) R2 P2-1：ON 态历史视图停用当前关键价位查询，价格取截至 as_of 截断日 K 收盘价', () => {
  it('历史 display_compat as_of=2026-06-01：0 次关键价位请求，价格 = 10.80（截至 as_of 最后收盘），混入当前价 88.88/99.00 均为 0', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily') && !path.startsWith('/api/kline/daily/latest')) {
        return {
          symbol: SYMBOL,
          rows: [
            { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
            { date: '2026-06-01', open: 10, high: 11, low: 9, close: 10.8, volume: 1 },
            { date: '2026-06-02', open: 10, high: 11, low: 9, close: 99, volume: 1 },
          ],
        }
      }
      if (path.startsWith('/api/stock-analysis/levels')) {
        // 若历史视图误发当前关键价位请求，会返回真实当前价哨兵
        return { symbol: SYMBOL, close: 88.88, levels: {}, summary: '', dates: ['2026-06-02'], series: {} }
      }
      return respondDefault(path)
    }

    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()

    expect(net.calls.filter(path => path.startsWith('/api/stock-analysis/levels'))).toEqual([])
    expect(host.querySelector('[data-testid="mock-analysis-k"]')?.getAttribute('data-days'))
      .toBe('2026-05-29,2026-06-01')

    const price = host.querySelector('[data-ux1c-price-source="as_of_close"]')
    expect(price).not.toBeNull()
    expect(price!.textContent).toBe('10.80')
    expect(host.querySelector('[data-ux1c-price-label="as_of_close"]')?.textContent)
      .toBe('截至 2026-06-01 收盘')
    expect(host.querySelector('[data-ux1c-price-source="levels"]')).toBeNull()
    expect(host.textContent).not.toContain('88.88')
    expect(host.textContent).not.toContain('99.00')
    expect(host.textContent).not.toContain('当前价')
  })

  it.each([
    {
      name: 'strict_pit',
      search: '?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
      state: 'strict_pit_blocked',
    },
    {
      name: '非法 adjustment=raw',
      search: '?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=raw',
      state: 'invalid',
    },
  ])('$name：0 次关键价位/日 K 请求，价格区仅中性占位 —，绝不混入当前价', async ({ search, state }) => {
    await renderStockAnalysis(`/stock-analysis${search}`)
    expect(host.querySelector(`[data-ux1c-chart-state="${state}"]`)).not.toBeNull()
    const priceRow = host.querySelector('[data-ux1c-price-state="unavailable"]')
    expect(priceRow).not.toBeNull()
    // PR-UX4-2：strict_pit / 非法态占位标签由「当前价」改为中性「价格」，绝不误导为当前价
    expect(priceRow!.textContent).toContain('价格')
    expect(priceRow!.textContent).not.toContain('当前价')
    expect(host.querySelector('[data-ux1c-price-source="unavailable"]')?.textContent).toBe('—')
    expect(net.calls.filter(path => path.startsWith('/api/stock-analysis/levels'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
  })

  it('ON 态实时（as_of=null）对照：仍查询关键价位 1 次并展示 levels.close（证明条件非空转）', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/stock-analysis/levels')) {
        return { symbol: SYMBOL, close: 12.34, levels: {}, summary: '', dates: [], series: {} }
      }
      return respondDefault(path)
    }
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    expect(net.calls.filter(path => path.startsWith('/api/stock-analysis/levels'))).toHaveLength(1)
    expect(host.querySelector('[data-ux1c-price-source="levels"]')?.textContent).toBe('12.34')
    expect(host.querySelector('[data-ux1c-price-label="current"]')?.textContent).toBe('当前价')
  })
})

describe('(h) R2 P3-2：ON 态 HTTP 422 原样展示后端中文 detail（不降级重发）', () => {
  it('StockAnalysis ON 日 K 422：每视图单实例 1 次收敛请求、0 days=250 旧接口降级、role=alert 原样中文 detail', async () => {
    const BACKEND_DETAIL = '后端 422 明细：日K请求口径与快照不匹配（哨兵-422-stock）'
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new ApiError(BACKEND_DETAIL, 422)
      return respondDefault(path)
    }
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none',
    )
    // 工作区视图（默认）：单实例 1 次收敛请求（422 不重试）
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)
    await clickClassicChart()

    const alert = host.querySelector('[data-ux1c-kline-error="stock-analysis-daily"]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('role')).toBe('alert')
    expect(alert!.getAttribute('data-ux1c-error-status')).toBe('422')
    expect(alert!.textContent).toBe(BACKEND_DETAIL)
    const dailyCalls = net.calls.filter(path => path.startsWith('/api/kline/daily'))
    // 经典视图切回后再发 1 次收敛请求（共 2 次 = 工作区 1 + 经典 1；绝不 422 降级重发 / 双渲染叠加）
    expect(dailyCalls).toHaveLength(2)
    expect(dailyCalls.every(call => !call.includes('days=250'))).toBe(true)
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily') && path.includes('days=250'))).toEqual([])
    expect(host.querySelector('[data-testid="mock-analysis-k"]')).toBeNull()
  })

  it('无有效 detail（仅 422 通用状态行）时回退通用中文错误，不展示英文状态行', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new ApiError('422 Unprocessable Entity', 422)
      return respondDefault(path)
    }
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    const alert = host.querySelector('[data-ux1c-kline-error="stock-analysis-daily"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toBe('日 K 数据加载失败')
    expect(alert!.textContent).not.toContain('Unprocessable')
  })

  it('PR-UX4-2 非 422 网络错误（TypeError Failed to fetch）回退中文通用提示，绝不透传英文原文', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new TypeError('Failed to fetch')
      return respondDefault(path)
    }
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    const alert = host.querySelector('[data-ux1c-kline-error="stock-analysis-daily"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toBe('日 K 数据加载失败')
    expect(alert!.textContent).not.toContain('Failed to fetch')
    expect(alert!.getAttribute('data-ux1c-error-status')).toBe('')
  })

  it('PR-UX4-2 非 422（500 后端 detail）同样隐藏原文，回退中文通用提示', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new ApiError('后端 500 原始 detail 不应展示', 500)
      return respondDefault(path)
    }
    await renderStockAnalysis(
      '/stock-analysis?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    const alert = host.querySelector('[data-ux1c-kline-error="stock-analysis-daily"]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('data-ux1c-error-status')).toBe('500')
    expect(alert!.textContent).toBe('日 K 数据加载失败')
    expect(alert!.textContent).not.toContain('后端 500 原始 detail')
  })
})

describe('(0b) PR-UX4-4 R2 回归清零（P1 死循环 / P3-1 空态与非法 URL / 顺修窄屏类名）', () => {
  const dailyCalls = () => net.calls.filter(
    path => path.startsWith('/api/kline/daily') && !path.includes('/latest'),
  )

  it('P1① ON 工作区视图：顶部搜索换股写 URL，无 ping-pong，K 线请求严格有界', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '000001.SZ', name: '平安银行' }] }
      return respondDefault(path)
    }
    await renderStockAnalysis('/stock-analysis?ux_preview=1&symbol=600000.SH', false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(dailyCalls().filter(path => path.includes('symbol=600000.SH'))).toHaveLength(1)

    const searchBtn = host.querySelector('[data-testid="mock-top-search"]') as HTMLButtonElement | null
    expect(searchBtn).not.toBeNull()
    await act(async () => { searchBtn!.click() })
    await settle(8)
    await waitForPingPong(250)

    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    // 页面换股只做 history replace，不额外 pushState
    expect(host.querySelector('[data-testid="location-search"]')?.getAttribute('data-nav-type')).toBe('REPLACE')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-symbol-row"][aria-current="true"]')?.textContent).toContain('600519.SH')
    expect(dailyCalls().filter(path => path.includes('symbol=600519.SH'))).toHaveLength(1)
    expect(dailyCalls().filter(path => path.includes('symbol=600000.SH'))).toHaveLength(1)
    expect(dailyCalls().length).toBeLessThanOrEqual(2)
    // 再等一轮确认无延迟回弹 / 二次拉取（首轮病灶 2 秒 98 次）
    const snapshot = dailyCalls().length
    await waitForPingPong(250)
    expect(dailyCalls().length).toBe(snapshot)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
  })

  it('P1② ON 经典视图：顶部搜索换股写 URL，无 ping-pong，K 线请求严格有界', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '000001.SZ', name: '平安银行' }] }
      return respondDefault(path)
    }
    await renderStockAnalysis('/stock-analysis?ux_preview=1&symbol=600000.SH', false, <LocationProbe />)
    await clickClassicChart()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).not.toBeNull()
    const beforeCount = dailyCalls().length

    const searchBtn = host.querySelector('[data-testid="mock-top-search"]') as HTMLButtonElement | null
    expect(searchBtn).not.toBeNull()
    await act(async () => { searchBtn!.click() })
    await settle(8)
    await waitForPingPong(250)

    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).not.toBeNull()
    const afterSearch = dailyCalls()
    expect(afterSearch.filter(path => path.includes('symbol=600519.SH'))).toHaveLength(1)
    expect(afterSearch.length - beforeCount).toBeLessThanOrEqual(2)
    const snapshot = afterSearch.length
    await waitForPingPong(250)
    expect(dailyCalls().length).toBe(snapshot)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
  })

  it('P1③ 外部路由切换 + 浏览器后退/前进：URL 与工作区选中同步收敛，0 循环', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '600000.SH', name: '标的甲' }] }
      return respondDefault(path)
    }
    await renderStockAnalysis('/stock-analysis?ux_preview=1&symbol=600000.SH', false, <NavProbe />)
    const activeRowText = () => host.querySelector('[data-testid="ux1c-symbol-row"][aria-current="true"]')?.textContent ?? ''
    expect(activeRowText()).toContain('600000.SH')

    await act(async () => { (host.querySelector('[data-testid="nav-push-000001"]') as HTMLButtonElement).click() })
    await settle(8)
    await waitForPingPong(200)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(activeRowText()).toContain('000001.SZ')
    expect(dailyCalls().filter(path => path.includes('symbol=000001.SZ'))).toHaveLength(1)
    const bounded = dailyCalls().length
    expect(bounded).toBeLessThanOrEqual(2)

    await act(async () => { (host.querySelector('[data-testid="nav-back"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(150)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600000.SH')
    expect(activeRowText()).toContain('600000.SH')
    expect(dailyCalls().length).toBe(bounded)

    await act(async () => { (host.querySelector('[data-testid="nav-forward"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(150)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    expect(activeRowText()).toContain('000001.SZ')
    expect(dailyCalls().length).toBe(bounded)
  })

  it('P3-1① 自选为空：自选首只引导立即回落 EmptyState，不卡加载态', async () => {
    ui.lastStock = null
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [] }
      return respondDefault(path)
    }
    await renderStockAnalysis('/stock-analysis?ux_preview=1')
    expect(host.textContent).toContain('选择一只股票开始分析')
    expect(host.textContent).not.toContain('正在从自选恢复当前标的')
    expect(host.querySelector('[data-testid="ux1c-workspace-symbol-bootstrap"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(dailyCalls()).toEqual([])
  })

  it('P3-1② 自选请求失败：立即回落 EmptyState，不卡加载态、0 K 线请求', async () => {
    ui.lastStock = null
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) throw new ApiError('watchlist unavailable', 500)
      return respondDefault(path)
    }
    await renderStockAnalysis('/stock-analysis?ux_preview=1')
    expect(host.textContent).toContain('选择一只股票开始分析')
    expect(host.textContent).not.toContain('正在从自选恢复当前标的')
    expect(host.querySelector('[data-testid="ux1c-workspace-symbol-bootstrap"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(dailyCalls()).toEqual([])
  })

  it('P3-1③ 无当前标的但 URL 已解析为非 ready：立即显示拦截提示、不写 URL、0 请求', async () => {
    ui.lastStock = null
    await renderStockAnalysis('/stock-analysis?ux_preview=1&as_of=2026-02-30', false, <LocationProbe />)
    const alert = host.querySelector('[role="alert"][data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('as_of')
    expect(host.textContent).not.toContain('正在从自选恢复当前标的')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')?.getAttribute('data-ux1c-adapter-view'))
      .toBe('blocked')
    expect(searchOfHost()).toBe('?ux_preview=1&as_of=2026-02-30')
    expect(net.calls.filter(path => path.startsWith('/api/watchlist') || path.startsWith('/api/kline/'))).toEqual([])
  })

  it('顺修 ON：主容器为响应式单列类名（窄屏零横溢前提）', async () => {
    await renderStockAnalysis('/stock-analysis?ux_preview=1&symbol=600000.SH')
    const onGrid = host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')?.closest('.grid')
    expect(onGrid?.className ?? '').toContain('xl:grid-cols-[minmax(0,1fr)_288px]')
    expect(onGrid?.className ?? '').toContain('grid-cols-1')
  })

  it('顺修 OFF：主容器保持原 grid-cols-[1fr_288px]（不改经典布局）', async () => {
    await renderStockAnalysis('/stock-analysis')
    const offGrid = host.querySelector('[data-testid="mock-analysis-k"]')?.closest('.grid')
    expect(offGrid?.className ?? '').toContain('grid-cols-[1fr_288px]')
    expect(offGrid?.className ?? '').not.toContain('xl:grid-cols-')
  })

  it('P2-1 ON 态外部 URL 换股：名称与 symbol 绑定，标题/点位提醒/startAnalysis 不残留旧股名', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '600000.SH', name: '标的甲' }] }
      return respondDefault(path)
    }
    vi.mocked(startAnalysis).mockClear()
    await renderStockAnalysis('/stock-analysis?ux_preview=1&symbol=000001.SZ', false, <NavProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)

    // 1) 顶部搜索选中「贵州茅台 600519.SH」
    const searchBtn = host.querySelector('[data-testid="mock-top-search"]') as HTMLButtonElement | null
    expect(searchBtn).not.toBeNull()
    await act(async () => { searchBtn!.click() })
    await settle(8)
    await waitForPingPong(200)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(host.textContent).toContain('贵州茅台')

    // 2) 外部路由跳转到 600000.SH：remember 已把 lastStock 改写为 600519.SH（贵州茅台），
    //    名称按 symbol 严格校验后回落空，绝不残留「贵州茅台」或旧初始值「标的甲」
    await act(async () => { (host.querySelector('[data-testid="nav-push-600000"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(200)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600000.SH')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('button[title="查看个股日 K 详情"]')?.textContent ?? '').not.toContain('贵州茅台')
    expect(host.textContent).not.toContain('标的甲')
    expect(host.textContent).not.toContain('贵州茅台')

    // 3) 打开「点位提醒」弹窗：name 按当前 symbol 绑定
    const alertBtn = Array.from(host.querySelectorAll('button'))
      .find(btn => (btn.textContent ?? '').includes('点位提醒')) as HTMLButtonElement | undefined
    expect(alertBtn).toBeTruthy()
    await act(async () => { alertBtn!.click() })
    await settle(4)
    const alertDialog = host.querySelector('[data-testid="mock-price-alert"]')
    expect(alertDialog).not.toBeNull()
    expect(alertDialog!.getAttribute('data-symbol')).toBe('600000.SH')
    expect(alertDialog!.getAttribute('data-name')).toBe('')
    expect(alertDialog!.textContent).not.toContain('贵州茅台')

    // 4) 触发 AI 个股分析：startAnalysis 收到新代码与新名称
    const analyzeBtn = Array.from(host.querySelectorAll('button'))
      .find(btn => (btn.textContent ?? '').includes('AI 个股分析')) as HTMLButtonElement | undefined
    expect(analyzeBtn).toBeTruthy()
    await act(async () => { analyzeBtn!.click() })
    await settle(6)
    expect(vi.mocked(startAnalysis)).toHaveBeenCalledWith('600000.SH', '')
    expect(vi.mocked(startAnalysis).mock.calls.some(args => args.some(arg => String(arg).includes('贵州茅台')))).toBe(false)

    // 5) 再 push 到 000001.SZ，然后后退→600000.SH、前进→000001.SZ：均无旧股名残留
    await act(async () => { (host.querySelector('[data-testid="nav-push-000001"]') as HTMLButtonElement).click() })
    await settle(8)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    await act(async () => { (host.querySelector('[data-testid="nav-back"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(150)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600000.SH')
    expect(host.textContent).not.toContain('贵州茅台')
    expect(alertDialog!.getAttribute('data-name')).toBe('')
    await act(async () => { (host.querySelector('[data-testid="nav-forward"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(150)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    expect(host.textContent).not.toContain('贵州茅台')
  })

  it('P2-1b lastStock 已被搜索改写后：外部 URL 换股 + 后退/前进，标题/点位提醒/startAnalysis 均按当前 symbol 取值', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/watchlist')) return { symbols: [{ symbol: '000001.SZ', name: '平安银行' }] }
      return respondDefault(path)
    }
    vi.mocked(startAnalysis).mockClear()
    // 初始 lastStock = { 600000.SH, 标的甲 }（beforeEach），当前 URL 为 000001.SZ，二者 symbol 不一致
    await renderStockAnalysis('/stock-analysis?ux_preview=1&symbol=000001.SZ', false, <NavProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)

    const titleBtn = () => host.querySelector('button[title="查看个股日 K 详情"]') as HTMLButtonElement | null
    const titleText = () => (titleBtn()?.textContent ?? '').replace(/\s+/g, '')
    const alertDialog = () => host.querySelector('[data-testid="mock-price-alert"]')
    const openPriceAlert = async () => {
      const btn = Array.from(host.querySelectorAll('button'))
        .find(candidate => (candidate.textContent ?? '').includes('点位提醒')) as HTMLButtonElement | undefined
      expect(btn).toBeTruthy()
      await act(async () => { btn!.click() })
      await settle(4)
      expect(alertDialog()).not.toBeNull()
    }
    const runAiAnalyze = async () => {
      vi.mocked(startAnalysis).mockClear()
      const btn = Array.from(host.querySelectorAll('button'))
        .find(candidate => (candidate.textContent ?? '').includes('AI 个股分析')) as HTMLButtonElement | undefined
      expect(btn).toBeTruthy()
      await act(async () => { btn!.click() })
      await settle(8)
    }
    const expectTitleOnlySymbol = (symbol: string) => {
      // 名称未知时必须精确只渲染代码（名称 + 代码两个 span 都只能是代码），绝不出现其他标的名称
      expect(titleText().replaceAll(symbol, '')).toBe('')
      expect(titleText()).not.toContain('贵州茅台')
      expect(titleText()).not.toContain('标的甲')
    }

    // 1) 顶部搜索 600519.SH（贵州茅台）：remember 把 lastStock 改写为 { 600519.SH, 贵州茅台 }
    const searchBtn = host.querySelector('[data-testid="mock-top-search"]') as HTMLButtonElement | null
    expect(searchBtn).not.toBeNull()
    await act(async () => { searchBtn!.click() })
    await settle(8)
    await waitForPingPong(200)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
    expect(ui.lastStock).toEqual({ symbol: '600519.SH', name: '贵州茅台' })
    expect(titleText()).toContain('贵州茅台')
    expect(titleText()).toContain('600519.SH')
    await openPriceAlert()
    expect(alertDialog()!.getAttribute('data-symbol')).toBe('600519.SH')
    expect(alertDialog()!.getAttribute('data-name')).toBe('贵州茅台')
    await runAiAnalyze()
    expect(vi.mocked(startAnalysis)).toHaveBeenCalledWith('600519.SH', '贵州茅台')

    // 2) 外部跳转 000001.SZ：此时 lastStock 仍是 600519.SH（symbol 不一致），不得借用其名称
    await act(async () => { (host.querySelector('[data-testid="nav-push-000001"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(200)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expectTitleOnlySymbol('000001.SZ')
    await openPriceAlert()
    expect(alertDialog()!.getAttribute('data-symbol')).toBe('000001.SZ')
    expect(alertDialog()!.getAttribute('data-name')).toBe('')
    expect(alertDialog()!.textContent).not.toContain('贵州茅台')
    await runAiAnalyze()
    expect(vi.mocked(startAnalysis)).toHaveBeenCalledWith('000001.SZ', '')

    // 3) 后退 → 600519.SH：名称恢复为贵州茅台
    await act(async () => { (host.querySelector('[data-testid="nav-back"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(150)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('600519.SH')
    expect(titleText()).toContain('贵州茅台')
    expect(titleText()).toContain('600519.SH')
    await openPriceAlert()
    expect(alertDialog()!.getAttribute('data-symbol')).toBe('600519.SH')
    expect(alertDialog()!.getAttribute('data-name')).toBe('贵州茅台')
    await runAiAnalyze()
    expect(vi.mocked(startAnalysis)).toHaveBeenCalledWith('600519.SH', '贵州茅台')

    // 4) 前进 → 000001.SZ：再次回落纯代码，lastStock 的贵州茅台不得回流
    await act(async () => { (host.querySelector('[data-testid="nav-forward"]') as HTMLButtonElement).click() })
    await settle(10)
    await waitForPingPong(150)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expectTitleOnlySymbol('000001.SZ')
    await openPriceAlert()
    expect(alertDialog()!.getAttribute('data-symbol')).toBe('000001.SZ')
    expect(alertDialog()!.getAttribute('data-name')).toBe('')
    expect(alertDialog()!.textContent).not.toContain('贵州茅台')
    await runAiAnalyze()
    expect(vi.mocked(startAnalysis)).toHaveBeenCalledWith('000001.SZ', '')
  })
})

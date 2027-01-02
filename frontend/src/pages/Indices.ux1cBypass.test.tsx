// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 模块 E —— Indices.tsx 双旁路收敛对抗矩阵（(a)–(e)）。
 * 真 QueryClient + 真 useQuoteStream/SSE 路径；@/lib/api/core 的 request 统一走可控应答，
 * 以便逐条断言真实 queryKey、真实请求 URL 与 0 发请求。
 */
import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const net = vi.hoisted(() => ({
  calls: [] as string[],
  handler: null as null | ((path: string) => unknown),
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

vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilities: () => ({ data: { capabilities: { 'kline.minute.batch': true } } }),
}))

vi.mock('@/components/EChartsCandlestick', () => ({
  EChartsCandlestick: ({ data, onDateClick, showInfoBar }: {
    data?: { date: string }[]
    onDateClick?: (date: string) => void
    showInfoBar?: boolean
  }) => (
    <div data-testid="mock-candlestick" data-days={(data ?? []).map(row => row.date).join(',')} {...(showInfoBar === false ? { 'data-ux1c-adapter-canvas': 'true' } : {})}>
      {(data ?? []).map(row => (
        <button key={row.date} data-mock-day={row.date} onClick={() => onDateClick?.(row.date)}>
          {row.date}
        </button>
      ))}
    </div>
  ),
  OVERLAY_INDICATORS: [],
  SUB_CHARTS: [],
}))

vi.mock('@/components/EChartsIntraday', () => ({
  EChartsIntraday: ({ date, data }: { date?: string; data?: unknown[] }) => (
    <div data-testid="mock-intraday" data-date={date ?? ''} data-rows={String(data?.length ?? 0)} />
  ),
}))

import { Indices } from './Indices'
import { ApiError } from '@/lib/api/core'
import { Ux4CanonicalProvider, useUx4CanonicalContext, type Ux4CanonicalContextValue } from '@/lib/ux4CanonicalContext'
import { clearFocusSymbol, setFocusSymbol, useQuoteStream } from '@/lib/useQuoteStream'
import { klineDailyQueryOptions } from '@/lib/kline'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { removeRawStorageItem, trySetRawStorageItem } from '@/lib/storage'
import {
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'
import { resolveUx1cBypassChartState, ux1cBypassTodayCst } from '@/lib/ux1cBypassChartState'

const SYMBOL = '000001.SH'
const TODAY = ux1cBypassTodayCst()

function pageDefaultRange(): { start: string; end: string } {
  const now = new Date()
  const end = now.toISOString().slice(0, 10)
  const s = new Date(now)
  s.setMonth(s.getMonth() - 6)
  return { start: s.toISOString().slice(0, 10), end }
}

let RANGE = pageDefaultRange()

function respondDefault(path: string): unknown {
  if (path.startsWith('/api/intraday/indices')) return { rows: [], count: 0 }
  if (path.startsWith('/api/index/daily')) {
    return {
      symbol: SYMBOL,
      source: 'local',
      rows: [
        { date: '2026-09-09', open: 10, high: 12, low: 9, close: 11, volume: 1 },
        { date: '2026-09-10', open: 10, high: 12, low: 9, close: 11, volume: 1 },
      ],
    }
  }
  if (path.startsWith('/api/index/minute')) {
    return { symbol: SYMBOL, date: null, rows: [], source: 'local' }
  }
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
      row: { date: RANGE.end, open: 21.11, high: 21.11, low: 21.11, close: 21.11, volume: 1000 },
    }
  }
  if (path.startsWith('/api/kline/daily')) {
    return {
      symbol: SYMBOL,
      rows: [
        { date: RANGE.start, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
        { date: RANGE.end, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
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

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location-search" data-search={location.search} />
}

function searchOfHost(): string {
  return host.querySelector('[data-testid="location-search"]')?.getAttribute('data-search') ?? ''
}

function NavProbe({ to }: { to: string }) {
  const navigate = useNavigate()
  return <button data-testid="nav-to" onClick={() => navigate(to)}>nav</button>
}

function ContextCommitProbe({ seen, maxDistinct }: { seen: Ux4CanonicalContextValue[]; maxDistinct?: number }) {
  const ctx = useUx4CanonicalContext()
  seen.push(ctx)
  if (maxDistinct !== undefined && new Set(seen).size > maxDistinct) {
    throw new Error('indices switch loop detected')
  }
  return (
    <div
      data-testid="canonical-probe"
      data-route={ctx.route}
      data-symbol={ctx.symbol ?? ''}
    />
  )
}

/** 外部路由切换 + 浏览器前进/后退探针（PR-UX4-4 R3 P2-2）。 */
function HistoryNavProbe() {
  const navigate = useNavigate()
  return (
    <div>
      <button
        type="button"
        data-testid="nav-to-399001"
        onClick={() => navigate('/indices?symbol=399001.SZ&as_of=2026-12-30&ux_preview=1')}
      />
      <button
        type="button"
        data-testid="nav-to-000001"
        onClick={() => navigate('/indices?symbol=000001.SH&as_of=2026-12-30&ux_preview=1')}
      />
      <button type="button" data-testid="nav-back" onClick={() => navigate(-1)} />
      <button type="button" data-testid="nav-forward" onClick={() => navigate(1)} />
    </div>
  )
}

let host: HTMLDivElement
let root: Root
let client: QueryClient

async function settle(times = 8) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

async function renderIndices(entry: string, withQuoteStream = false, extra?: ReactNode) {
  await act(async () => {
    const node: ReactNode = (
      <MemoryRouter initialEntries={[entry]}>
        <QueryClientProvider client={client}>
          <Indices />
          {withQuoteStream ? <QuoteStreamHarness /> : null}
          {extra}
        </QueryClientProvider>
      </MemoryRouter>
    )
    root.render(node)
  })
  await settle()
}

/** PR-UX4-4：点击顶部胶囊「经典图表」，原地单实例切回经典指数图（卸载工作区，不改写 URL）。 */
async function clickClassicChart() {
  const btn = host.querySelector('[data-testid="ux1c-view-classic"]') as HTMLButtonElement | null
  expect(btn).not.toBeNull()
  await act(async () => { btn!.click() })
  await settle(4)
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  net.calls.length = 0
  net.handler = respondDefault
  RANGE = pageDefaultRange()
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
  it('首条：仅 /indices?ux_preview=1 单实例进入工作区（经典图不并存）；切指数同步 URL；胶囊原地切回经典且参数不丢', async () => {
    await renderIndices('/indices?ux_preview=1', false, <LocationProbe />)

    // 单实例互斥：仅 Ux1cChartWorkspace，经典指数图与经典 index-* 查询 0 挂载
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="mock-candlestick"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-candle-chart"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux1c-candle-chart"] [data-ux1c-adapter-canvas="true"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-ux1c-adapter-canvas="true"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="mock-intraday"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')?.getAttribute('data-ux1c-adapter-view'))
      .toBe('workspace')
    const cacheKeys = client.getQueryCache().getAll().map(query => query.queryKey)
    expect(cacheKeys.some(key => key[0] === 'index-daily' || key[0] === 'index-minute')).toBe(false)
    expect(net.calls.filter(path => path.startsWith('/api/index/daily') || path.startsWith('/api/index/minute')))
      .toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)

    // 入口种子参数保留 + symbol / adjustment 收敛参数写入 URL
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe(SYMBOL)

    // 工作区内切指数（核心四只第二只）→ URL symbol 同步 + 单实例保持
    const rows = host.querySelectorAll('[data-testid="ux1c-symbol-row"]')
    expect(rows).toHaveLength(4)
    await act(async () => { (rows[1] as HTMLButtonElement).click() })
    await settle(6)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('399001.SZ')
    expect(net.calls.some(path => path.startsWith('/api/kline/daily') && path.includes('symbol=399001.SZ'))).toBe(true)

    // 胶囊「经典图表」：原地单实例切回（工作区卸载、经典挂载），URL 收敛参数完整保留
    await clickClassicChart()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-testid="mock-candlestick"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"] [data-testid="mock-candlestick"]')).not.toBeNull()
    expect(host.querySelector('[data-ux1c-adapter-canvas="true"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-candlestick"]')).not.toBeNull()
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('399001.SZ')

    // 再点「专业图表工作区」秒切回（仍单实例）
    const wsBtn = host.querySelector('[data-testid="ux1c-view-workspace"]') as HTMLButtonElement
    expect(wsBtn).not.toBeNull()
    await act(async () => { wsBtn.click() })
    await settle(4)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="mock-candlestick"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-candle-chart"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux1c-candle-chart"] [data-ux1c-adapter-canvas="true"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-ux1c-adapter-canvas="true"]')).toHaveLength(1)
  })

  it('叠加 &chart_workspace=0 或 local 显式 0：?ux_preview=1 仍严格回退经典指数页、0 工作区挂载', async () => {
    await renderIndices('/indices?ux_preview=1&chart_workspace=0', false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="mock-candlestick"]')).not.toBeNull()
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toHaveLength(1)
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])

    await act(async () => root.unmount())
    client.clear()
    host.remove()
    window.sessionStorage.clear()
    expect(trySetRawStorageItem('tf-ui-v9-chart-workspace', '0')).toBe(true)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    net.calls.length = 0
    await renderIndices('/indices?ux_preview=1', false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="mock-candlestick"]')).not.toBeNull()
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
  })

  it('完全默认无参数无存储：严格 OFF 物理四零（0 工作区 DOM、0 存储写入、0 额外 fetch）', async () => {
    const setSpy = vi.spyOn(Storage.prototype, 'setItem')
    const getSpy = vi.spyOn(Storage.prototype, 'getItem')
    await renderIndices('/indices')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-candlestick"]')).not.toBeNull()
    expect(setSpy).not.toHaveBeenCalled()
    expect(getSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))).toEqual([])
    expect(window.sessionStorage.length).toBe(0)
    // 0 额外 fetch：仅既有 index-* 请求，无 kline / monitor-rules / watchlist
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/monitor-rules'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/watchlist'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toHaveLength(1)
  })

  it('canonical context 同事务单帧同步：wrap Ux4CanonicalProvider，初始化与工作区切指数后 route/symbol/asOf/adjustment/strictPit/dataStatus 一致', async () => {
    const seen: Ux4CanonicalContextValue[] = []
    function CanonicalProbe() {
      const ctx = useUx4CanonicalContext()
      seen.push(ctx)
      return (
        <div
          data-testid="canonical-probe"
          data-route={ctx.route}
          data-symbol={ctx.symbol ?? ''}
          data-share-asof-mode={ctx.shareAsofMode}
          data-adjustment={ctx.adjustment}
          data-strict-pit={String(ctx.strictPit)}
          data-data-status={ctx.dataStatus}
        />
      )
    }
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/indices?ux_preview=1']}>
          <QueryClientProvider client={client}>
            <Ux4CanonicalProvider>
              <Indices />
              <CanonicalProbe />
            </Ux4CanonicalProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      )
    })
    await settle()
    const probe = () => host.querySelector('[data-testid="canonical-probe"]')
    expect(probe()?.getAttribute('data-route')).toBe('/indices')
    expect(probe()?.getAttribute('data-symbol')).toBe(SYMBOL)
    expect(probe()?.getAttribute('data-share-asof-mode')).toBe('display_compat')
    expect(probe()?.getAttribute('data-strict-pit')).toBe('false')
    expect(probe()?.getAttribute('data-adjustment')).toBe('none')
    expect(['fresh', 'reconnecting']).toContain(probe()?.getAttribute('data-data-status'))

    const rows = host.querySelectorAll('[data-testid="ux1c-symbol-row"]')
    await act(async () => { (rows[1] as HTMLButtonElement).click() })
    await settle(6)
    expect(probe()?.getAttribute('data-symbol')).toBe('399001.SZ')
    expect(seen.at(-1)?.symbol).toBe('399001.SZ')
  })
})

describe('(a) 默认 OFF 物理四零零回归：Indices.tsx', () => {
  it('无开关参数：保持 index-* 原查询键与原渲染，0 kline 请求、0 chart 开关存储读写', async () => {
    const getSpy = vi.spyOn(Storage.prototype, 'getItem')
    const setSpy = vi.spyOn(Storage.prototype, 'setItem')
    await renderIndices('/indices')

    const keys = client.getQueryCache().getAll().map(query => query.queryKey)
    expect(keys.some(key => key[0] === 'index-quotes')).toBe(true)
    expect(keys.find(key => key[0] === 'index-daily')).toEqual([
      'index-daily',
      SYMBOL,
      expect.any(String),
      expect.any(String),
    ])
    expect(keys.some(key => key[0] === 'kline' || key[0] === 'kline-minute')).toBe(false)

    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toHaveLength(1)
    expect(net.calls.filter(path => path.startsWith('/api/index/minute'))).toHaveLength(1)

    const chartReads = getSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))
    const chartWrites = setSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))
    expect(chartReads).toEqual([])
    expect(chartWrites).toEqual([])
    expect(window.sessionStorage.length).toBe(0)

    expect(host.querySelector('[data-testid="mock-candlestick"]')?.getAttribute('data-days'))
      .toBe('2026-09-09,2026-09-10')
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-ux1c-chart-state]')).toBeNull()
  })

  it('PR-UX4-4：?ux_preview=1 经单一预览 Store 派生 UX-1C ON → 单实例 Ux1cChartWorkspace（经典 index-* 查询不注册）', async () => {
    expect(trySetRawStorageItem('tf-ux-1b-theme', '1')).toBe(true)
    await renderIndices('/indices?ux_preview=1')

    const keys = client.getQueryCache().getAll().map(query => query.queryKey)
    expect(keys.some(key => key[0] === 'kline')).toBe(true)
    expect(keys.some(key => key[0] === 'index-daily')).toBe(false)
    expect(keys.some(key => key[0] === 'index-minute')).toBe(false)
    expect(host.querySelector('[data-testid="ux1c-chart-workspace"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="mock-candlestick"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-candle-chart"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux1c-candle-chart"] [data-ux1c-adapter-canvas="true"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-ux1c-adapter-canvas="true"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="mock-intraday"]')).toBeNull()
  })

  it('?chart_workspace=0 永久压过本地偏好 1：仍为 OFF，走旧键且 0 写入 chart 开关存储', async () => {
    expect(trySetRawStorageItem('tf-ui-v9-chart-workspace', '1')).toBe(true)
    const setSpy = vi.spyOn(Storage.prototype, 'setItem')
    await renderIndices('/indices?chart_workspace=0')

    const keys = client.getQueryCache().getAll().map(query => query.queryKey)
    expect(keys.some(key => key[0] === 'kline')).toBe(false)
    expect(keys.some(key => key[0] === 'index-daily')).toBe(true)
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    const chartWrites = setSpy.mock.calls.filter(args => String(args[0]).startsWith('tf-ui-v9-chart-workspace'))
    expect(chartWrites).toEqual([])
  })
})

describe('(b) ON 态 queryKey 四维 PIT 尾 + latest_bar_time 禁入 + 持久化排除', () => {
  it('历史 forward：真实进入 QueryClient 的 key 为 10 维，四维尾严格追加；latest_bar_time 不进 key；shouldPersistQuery=false', async () => {
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat'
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
    expect(Array.isArray(dimension)).toBe(true)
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
    expect(dailyUrl).toBeDefined()
    const parsed = new URL(dailyUrl, 'http://localhost')
    expect(parsed.searchParams.get('symbol')).toBe(SYMBOL)
    expect(parsed.searchParams.get('start_date')).toBe('2025-12-01')
    expect(parsed.searchParams.get('end_date')).toBe('2026-06-01')
    expect(parsed.searchParams.get('as_of')).toBe('2026-06-01')
    expect(parsed.searchParams.get('share_asof_mode')).toBe('display_compat')
    expect(parsed.searchParams.get('adjustment')).toBe('forward')
    expect(parsed.searchParams.get('source_snapshot_hash')).toBe('snap-abc')
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toEqual([])
  })
})

describe('(c) ON 态非法 chart_state_v1：0 发 K 线 HTTP + 原样中文错态 + 不静默降级', () => {
  it.each(['raw', 'qfq', 'hfq'])('非法 adjustment=%s：原样中文错态，0 发 K 线请求，不降级 none', async (bad) => {
    await renderIndices(
      `/indices?chart_workspace=1&interval=day&adjustment=${bad}&as_of=2026-06-01&share_asof_mode=display_compat`,
    )
    const alert = host.querySelector('[data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('adjustment 仅支持')
    expect(alert!.textContent).toContain(bad)
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/index/daily') || path.startsWith('/api/index/minute'))).toEqual([])
    expect(client.getQueryCache().getAll().some(query => query.queryKey[0] === 'kline')).toBe(false)
    expect(net.calls.join('|')).not.toContain('adjustment=none')
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })

  it('非法 as_of=2026-02-30：原样中文错态，0 发 K 线请求', async () => {
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-02-30&share_asof_mode=display_compat&adjustment=none',
    )
    const alert = host.querySelector('[data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('as_of 必须为日历合法')
    expect(alert!.textContent).toContain('2026-02-30')
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/index/daily') || path.startsWith('/api/index/minute'))).toEqual([])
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
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none',
    )
    await clickClassicChart()
    const days = host.querySelector('[data-testid="mock-candlestick"]')?.getAttribute('data-days')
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
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
    )
    const alert = host.querySelector('[data-ux1c-chart-state="strict_pit_blocked"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('strict_pit')
    expect(alert!.textContent).toContain('未发任何请求')
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/index/daily') || path.startsWith('/api/index/minute'))).toEqual([])
    expect(client.getQueryCache().getAll().some(query => query.queryKey[0] === 'kline')).toBe(false)
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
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
            { date: RANGE.start, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
            { date: RANGE.end, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
          ],
        }
      }
      return respondDefault(path)
    }

    await renderIndices(
      `/indices?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none&source_snapshot_hash=snap-live`,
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
      SYMBOL, RANGE, undefined, fwdRes.chartState!, fwdRes.pitContext!,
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
      rows: [{ date: RANGE.start, open: 35, high: 35, low: 35, close: 35, volume: 1 }],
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
    expect(Object.isFrozen(strictFrozen.rows)).toBe(true)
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

describe('(f) ON 态分时旁路门控：指数分钟查询经 parseChartStateV1 口径校验', () => {
  it('adjustment=forward：分钟口径不支持，本地门控 0 发 /api/index/minute 并给出中文不可用提示', async () => {
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=forward',
    )
    await clickClassicChart()
    // 日 K 仍走收敛后的 klineDailyQueryOptions（key 10 维，含四维 PIT 尾）
    const klineKey = client.getQueryCache().getAll()
      .map(query => query.queryKey)
      .find(key => key[0] === 'kline')
    expect(klineKey).toBeDefined()
    expect(klineKey).toHaveLength(10)
    expect(klineKey![8]).toBe('forward')

    // 分时（指数分钟）被本地门控：0 发 HTTP
    expect(net.calls.filter(path => path.startsWith('/api/index/minute'))).toEqual([])
    expect(host.querySelector('[data-testid="mock-intraday"]')).toBeNull()
    const note = host.querySelector('[data-ux1c-minute-state="unavailable"]')
    expect(note).not.toBeNull()
    expect(note!.textContent).toContain('分钟线接口不支持该复权口径')
    expect(client.getQueryCache().getAll().some(query => query.queryKey[0] === 'index-minute')).toBe(false)
  })
})

// ===== R2 清零（Grok R1 5 项）：P1 URL 保留 / P2-2 渲染期分钟日期门控 / P3-1 同步刷新 / P3-2 422 detail =====

const INDEX_SWITCH_SEARCH_BASE = 'chart_workspace=1&tf-ui-v9-chart-workspace=1&chart_state=keep-me'
  + '&interval=day&as_of=2026-06-03'

describe('(g) R2 P1：ON 态切换指数只更新 symbol，完整保留全部收敛 URL 参数', () => {
  it.each([
    {
      name: 'strict_pit',
      search: `?${INDEX_SWITCH_SEARCH_BASE}&share_asof_mode=strict_pit&adjustment=none&symbol=000001.SH`,
      expectedState: 'strict_pit_blocked',
      modal: 'strict_pit',
    },
    {
      name: '非法 adjustment=raw',
      search: `?${INDEX_SWITCH_SEARCH_BASE}&share_asof_mode=display_compat&adjustment=raw&symbol=000001.SH`,
      expectedState: 'invalid',
      modal: 'adjustment 仅支持',
    },
  ])('$name：切换后 URL 保留 chart_workspace/tf-ui-v9-chart-workspace/chart_state/as_of/share_asof_mode/adjustment，0 旧接口请求、0 K 线请求', async ({ search, expectedState, modal }) => {
    await renderIndices(`/indices${search}`, false, <LocationProbe />)
    expect(host.querySelector('[data-ux1c-chart-state]')?.getAttribute('data-ux1c-chart-state'))
      .toBe(expectedState)
    expect(net.calls.filter(path => path.startsWith('/api/index/daily')
      || path.startsWith('/api/kline')
      || path.startsWith('/api/index/minute'))).toEqual([])

    const originalParams = new URLSearchParams(search)
    const target = Array.from(host.querySelectorAll('aside button'))
      .find(button => button.textContent?.includes('399001.SZ')) as HTMLButtonElement | undefined
    expect(target).not.toBeUndefined()
    await act(async () => { target!.click() })
    await settle()

    const nextSearch = host.querySelector('[data-testid="location-search"]')?.getAttribute('data-search') ?? ''
    const params = new URLSearchParams(nextSearch)
    expect(params.get('symbol')).toBe('399001.SZ')
    for (const key of [
      'chart_workspace',
      'tf-ui-v9-chart-workspace',
      'chart_state',
      'interval',
      'as_of',
      'share_asof_mode',
      'adjustment',
    ]) {
      expect(params.get(key)).toBe(originalParams.get(key))
    }

    // 收敛状态不被切换指数破坏，仍是原错态中文原文（绝不静默降级）
    const alert = host.querySelector('[data-ux1c-chart-state]')
    expect(alert?.getAttribute('data-ux1c-chart-state')).toBe(expectedState)
    expect(alert?.textContent).toContain(modal)
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toEqual([])
    expect(net.calls.filter(path => path.startsWith('/api/index/minute'))).toEqual([])
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })

  it('历史 display_compat：切换指数后新 kline 请求仍带 as_of + 四维 PIT 尾，0 旧 /api/index/daily，0 渲染晚于 as_of 行', async () => {
    net.handler = (path) => {
      const url = new URL(path, 'http://localhost')
      if (path.startsWith('/api/kline/daily') && !path.startsWith('/api/kline/daily/latest')) {
        return {
          symbol: url.searchParams.get('symbol') ?? SYMBOL,
          rows: [
            { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
            { date: '2026-06-01', open: 10, high: 11, low: 9, close: 10.8, volume: 1 },
            { date: '2026-06-02', open: 10, high: 11, low: 9, close: 99, volume: 1 },
          ],
        }
      }
      if (path.startsWith('/api/index/minute')) {
        return { symbol: url.searchParams.get('symbol') ?? SYMBOL, date: url.searchParams.get('date'), rows: [] }
      }
      return respondDefault(path)
    }

    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat'
      + '&adjustment=none&symbol=000001.SH',
      false,
      <LocationProbe />,
    )
    await clickClassicChart()

    const target = Array.from(host.querySelectorAll('aside button'))
      .find(button => button.textContent?.includes('399001.SZ')) as HTMLButtonElement | undefined
    expect(target).not.toBeUndefined()
    await act(async () => { target!.click() })
    await settle()

    const nextSearch = host.querySelector('[data-testid="location-search"]')?.getAttribute('data-search') ?? ''
    const params = new URLSearchParams(nextSearch)
    expect(params.get('symbol')).toBe('399001.SZ')
    expect(params.get('chart_workspace')).toBe('1')
    expect(params.get('as_of')).toBe('2026-06-01')
    expect(params.get('share_asof_mode')).toBe('display_compat')
    expect(params.get('adjustment')).toBe('none')

    const klineCalls = net.calls.filter(path => path.startsWith('/api/kline/daily') && !path.startsWith('/api/kline/daily/latest'))
    expect(klineCalls.length).toBeGreaterThanOrEqual(1)
    const lastUrl = new URL(klineCalls[klineCalls.length - 1], 'http://localhost')
    expect(lastUrl.searchParams.get('symbol')).toBe('399001.SZ')
    expect(lastUrl.searchParams.get('as_of')).toBe('2026-06-01')
    expect(lastUrl.searchParams.get('end_date')).toBe('2026-06-01')
    expect(lastUrl.searchParams.get('share_asof_mode')).toBe('display_compat')
    expect(lastUrl.searchParams.get('adjustment')).toBe('none')
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toEqual([])
    expect(klineCalls.some(path => path.includes('symbol=399001.SZ'))).toBe(true)

    const days = host.querySelector('[data-testid="mock-candlestick"]')?.getAttribute('data-days') ?? ''
    expect(days).toBe('2026-05-29,2026-06-01')
    expect(days).not.toContain('2026-06-02')

    const minuteDates = net.calls
      .filter(path => path.startsWith('/api/index/minute'))
      .map(path => new URL(path, 'http://localhost').searchParams.get('date') ?? '')
    expect(minuteDates.every(date => date <= '2026-06-01')).toBe(true)
  })
})

describe('(h) R2 P2-2：ON 态 as_of 向前收窄，渲染期即 0 次越界分钟 HTTP', () => {
  it('as_of 2026-06-03 → 2026-05-30：2026-06-02 不再触发分钟请求，选中日期被重置/钳位到 ≤ as_of', async () => {
    net.handler = (path) => {
      const url = new URL(path, 'http://localhost')
      if (path.startsWith('/api/kline/daily') && !path.startsWith('/api/kline/daily/latest')) {
        return {
          symbol: url.searchParams.get('symbol') ?? SYMBOL,
          rows: [
            { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
            { date: '2026-05-30', open: 10, high: 11, low: 9, close: 10.6, volume: 1 },
            { date: '2026-06-01', open: 10, high: 11, low: 9, close: 10.8, volume: 1 },
            { date: '2026-06-02', open: 10, high: 11, low: 9, close: 10.9, volume: 1 },
            { date: '2026-06-03', open: 10, high: 11, low: 9, close: 11, volume: 1 },
          ],
        }
      }
      if (path.startsWith('/api/index/minute')) {
        const date = url.searchParams.get('date')
        return {
          symbol: url.searchParams.get('symbol') ?? SYMBOL,
          date,
          rows: date ? [{ datetime: `${date} 09:35:00`, open: 1, high: 1, low: 1, close: 1, volume: 1 }] : [],
        }
      }
      return respondDefault(path)
    }

    const initial = '/indices?chart_workspace=1&interval=day&as_of=2026-06-03&share_asof_mode=display_compat'
      + '&adjustment=none&symbol=000001.SH'
    const narrower = '/indices?chart_workspace=1&interval=day&as_of=2026-05-30&share_asof_mode=display_compat'
      + '&adjustment=none&symbol=000001.SH'
    await renderIndices(initial, false, (
      <>
        <LocationProbe />
        <NavProbe to={narrower} />
      </>
    ))
    await clickClassicChart()

    // 初始选中最新日 2026-06-03；再点选合法的 2026-06-02（此时 as_of=2026-06-03）
    const dayBtn = host.querySelector('[data-mock-day="2026-06-02"]') as HTMLButtonElement | null
    expect(dayBtn).not.toBeNull()
    await act(async () => { dayBtn!.click() })
    await settle()
    expect(net.calls.some(path => path.startsWith('/api/index/minute') && path.includes('date=2026-06-02')))
      .toBe(true)

    const before = net.calls.length
    await act(async () => {
      (host.querySelector('[data-testid="nav-to"]') as HTMLButtonElement).click()
    })
    await settle(12)

    const afterCalls = net.calls.slice(before)
    const minuteDatesAfter = afterCalls
      .filter(path => path.startsWith('/api/index/minute'))
      .map(path => new URL(path, 'http://localhost').searchParams.get('date') ?? '')
    // 渲染期即失活：绝无晚于新 as_of 的分钟请求（尤其 2026-06-02）
    expect(minuteDatesAfter.filter(date => date > '2026-05-30')).toEqual([])
    expect(minuteDatesAfter).not.toContain('2026-06-02')
    expect(minuteDatesAfter).not.toContain('2026-06-03')
    // 后续 effect 钳位到合法日期后仅请求 ≤ as_of 的日期
    expect(minuteDatesAfter).toContain('2026-05-30')

    const activeMinuteKeys = client.getQueryCache().getAll()
      .filter(query => query.queryKey[0] === 'index-minute' && query.getObserversCount() > 0)
      .map(query => query.queryKey)
    expect(activeMinuteKeys.length).toBeGreaterThanOrEqual(1)
    expect(activeMinuteKeys.every(key => String(key[2]) <= '2026-05-30')).toBe(true)

    const days = host.querySelector('[data-testid="mock-candlestick"]')?.getAttribute('data-days') ?? ''
    expect(days).toBe('2026-05-29,2026-05-30')
  })
})

describe('(i) R2 P3-1：ON 态手动同步指数日K后失效收敛 kline key 并刷新图表', () => {
  it('同步成功 → invalidate 10 维收敛 kline key → 立即重取 /api/kline/daily', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/index/sync_daily')) {
        return { status: 'ok', index_count: 1, rows_written: 1 }
      }
      return respondDefault(path)
    }
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&share_asof_mode=display_compat&adjustment=none&symbol=000001.SH',
    )
    await clickClassicChart()
    // 单实例：工作区视图已卸载，当前激活（有 observer）的收敛 kline 查询即经典视图这一条
    const activeKline = client.getQueryCache().getAll()
      .find(query => query.queryKey[0] === 'kline' && query.getObserversCount() > 0)
    const klineKey = activeKline?.queryKey
    expect(klineKey).toBeDefined()
    expect(klineKey!).toHaveLength(10)
    const klineBefore = net.calls.filter(path => path.startsWith('/api/kline/daily')).length
    expect(klineBefore).toBeGreaterThanOrEqual(1)

    const invSpy = vi.spyOn(client, 'invalidateQueries')
    const syncBtn = Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.includes('同步指数日K')) as HTMLButtonElement | undefined
    expect(syncBtn).not.toBeUndefined()
    await act(async () => { syncBtn!.click() })
    await settle(12)

    expect(net.calls.filter(path => path.startsWith('/api/index/sync_daily'))).toHaveLength(1)
    const klineInvalidations = invSpy.mock.calls
      .map(args => args[0] as { queryKey?: unknown } | undefined)
      .filter(arg => Array.isArray(arg?.queryKey) && (arg!.queryKey as unknown[])[0] === 'kline')
    expect(klineInvalidations).toHaveLength(1)
    expect(klineInvalidations[0]!.queryKey).toEqual(klineKey)
    // 图表立即刷新：active 收敛 kline 查询被重新拉取（+1），绝无旧接口回退
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily')).length).toBe(klineBefore + 1)
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toEqual([])
  })
})

describe('(j) R2 P3-2：ON 态 HTTP 422 原样展示后端中文 detail（不降级重发）', () => {
  it('Indices ON 日 K 422：每视图单实例 1 次收敛请求、0 旧接口降级、role=alert 原样中文 detail', async () => {
    const BACKEND_DETAIL = '后端 422 原始中文 detail：as_of 与复权口径不兼容（哨兵-422-indices）'
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new ApiError(BACKEND_DETAIL, 422)
      return respondDefault(path)
    }
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat'
      + '&adjustment=none&symbol=000001.SH',
    )
    // 工作区视图（默认）：单实例 1 次收敛请求（422 不重试）
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)
    await clickClassicChart()

    const alert = host.querySelector('[data-ux1c-kline-error="indices-daily"]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('role')).toBe('alert')
    expect(alert!.getAttribute('data-ux1c-error-status')).toBe('422')
    expect(alert!.textContent).toBe(BACKEND_DETAIL)
    // 经典视图切回后再发 1 次收敛请求（共 2 次 = 工作区 1 + 经典 1；绝不 422 降级重发 / 双渲染叠加）
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(2)
    expect(net.calls.filter(path => path.startsWith('/api/index/daily'))).toEqual([])
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })

  it('无有效 detail（仅 422 通用状态行）时回退通用中文错误，不展示英文状态行', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new ApiError('422 Unprocessable Entity', 422)
      return respondDefault(path)
    }
    await renderIndices(
      '/indices?chart_workspace=1&interval=day&as_of=2026-06-01&share_asof_mode=display_compat'
      + '&adjustment=none&symbol=000001.SH',
    )
    await clickClassicChart()
    const alert = host.querySelector('[data-ux1c-kline-error="indices-daily"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toBe('指数日K加载失败')
    expect(alert!.textContent).not.toContain('Unprocessable')
  })
})

describe('(0b) PR-UX4-4 R2 回归清零（P2 interval_blocked / P3-2 非核心指数 / 顺修窄屏类名）', () => {
  const klineCalls = () => net.calls.filter(path => path.startsWith('/api/kline/'))

  it('P2① ON 态 interval=1m：工作区被 interval_blocked 阻断，0 K 线请求，URL 原样保留', async () => {
    const entry = '/indices?ux_preview=1&interval=1m&symbol=000001.SH&share_asof_mode=display_compat'
    await renderIndices(entry, false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')?.getAttribute('data-ux1c-adapter-view'))
      .toBe('blocked')
    const alert = host.querySelector('[role="alert"][data-ux1c-chart-state="interval_blocked"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('interval')
    expect(alert!.textContent).toContain('1m')
    expect(alert!.textContent).toContain('未发出任何 K 线')
    expect(alert!.textContent).toContain('未降级展示为日 K')
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-intraday"]')).toBeNull()
    expect(klineCalls()).toEqual([])
    expect(searchOfHost()).toBe('?ux_preview=1&interval=1m&symbol=000001.SH&share_asof_mode=display_compat')
  })

  it('P2② 显式 chart_workspace=0 + interval=1m：严格回退经典页，经典图正常、0 工作区', async () => {
    await renderIndices(
      '/indices?ux_preview=1&chart_workspace=0&interval=1m&symbol=000001.SH',
      false,
      <LocationProbe />,
    )
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-candlestick"]')).not.toBeNull()
    expect(searchOfHost()).toBe('?ux_preview=1&chart_workspace=0&interval=1m&symbol=000001.SH')
  })

  it('P3-2 非核心指数 000300.SH：不静默改写 URL、0 K 线请求、提示四只并可一键跳转', async () => {
    await renderIndices('/indices?ux_preview=1&symbol=000300.SH', false, <LocationProbe />)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    const alert = host.querySelector('[data-testid="ux1c-indices-unsupported"]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('data-ux1c-chart-state')).toBe('unsupported_symbol')
    expect(alert!.getAttribute('data-ux1c-symbol')).toBe('000300.SH')
    const text = alert!.textContent ?? ''
    expect(text).toContain('000300.SH')
    expect(text).toContain('000001.SH')
    expect(text).toContain('399001.SZ')
    expect(text).toContain('399006.SZ')
    expect(text).toContain('000680.SH')
    expect(text).toContain('上证指数')
    expect(text).toContain('深证成指')
    expect(text).toContain('创业板指')
    expect(text).toContain('科创综指')
    for (const symbol of ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH']) {
      expect(host.querySelector(`[data-testid="ux1c-indices-unsupported-jump-${symbol}"]`)).not.toBeNull()
    }
    expect(klineCalls()).toEqual([])
    expect(searchOfHost()).toBe('?ux_preview=1&symbol=000300.SH')

    const jump = host.querySelector('[data-testid="ux1c-indices-unsupported-jump-000001.SH"]') as HTMLButtonElement
    await act(async () => { jump.click() })
    await settle(8)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
    await settle(4)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SH')
    expect(new URLSearchParams(searchOfHost()).get('ux_preview')).toBe('1')
    expect(host.querySelector('[data-testid="ux1c-indices-unsupported"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    const calls = klineCalls().filter(path => path.startsWith('/api/kline/daily') && path.includes('symbol=000001.SH'))
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(calls.length).toBeLessThanOrEqual(2)
  })

  it('顺修 ON：指数主网格为 split 响应式类名（窄屏零横溢前提）', async () => {
    await renderIndices('/indices?ux_preview=1&symbol=000001.SH')
    const onGrid = host.querySelector('aside')?.parentElement
    expect(onGrid?.className ?? '').toContain('grid-cols-1')
    expect(onGrid?.className ?? '').toContain('lg:grid-cols-[15rem_1fr]')
    expect(onGrid?.className ?? '').not.toContain('grid-cols-[15rem_1fr] gap-4')
  })

  it('顺修 OFF：指数主网格保持原 grid-cols-[15rem_1fr] gap-4', async () => {
    await renderIndices('/indices')
    const offGrid = host.querySelector('aside')?.parentElement
    expect(offGrid?.className ?? '').toBe('grid grid-cols-[15rem_1fr] gap-4')
  })

  it('P2-2 ON 态同页 URL 换指数：URL 为唯一渲染键，外部导航/后退/前进稳定无循环，提交与请求有界', async () => {
    const seen: Ux4CanonicalContextValue[] = []
    // 循环回归护栏：异常回归时在最多次请求/提交处直接失败，避免渲染死循环拖死测试进程
    net.handler = (path) => {
      if (net.calls.length > 20) throw new Error('indices switch loop detected')
      return respondDefault(path)
    }
    const entry = '/indices?symbol=000001.SH&as_of=2026-12-30&ux_preview=1'
      + '&share_asof_mode=display_compat&adjustment=none'
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[entry]}>
          <QueryClientProvider client={client}>
            <Ux4CanonicalProvider>
              <Indices />
              <ContextCommitProbe seen={seen} maxDistinct={20} />
              <HistoryNavProbe />
              <LocationProbe />
            </Ux4CanonicalProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      )
    })
    await settle(10)
    const canonicalSymbol = () => host.querySelector('[data-testid="canonical-probe"]')?.getAttribute('data-symbol') ?? ''
    const activeRowText = () => host.querySelector('[data-testid="ux1c-symbol-row"][aria-current="true"]')?.textContent ?? ''
    const klineTotal = () => net.calls.filter(path => path.startsWith('/api/kline/')).length
    const dailyFor = (symbol: string) => net.calls
      .filter(path => path.startsWith('/api/kline/daily') && path.includes(`symbol=${symbol}`))
    expect(canonicalSymbol()).toBe('000001.SH')
    expect(activeRowText()).toContain('000001.SH')
    const baselineSeen = seen.length
    const baselineRequests = klineTotal()
    expect(baselineSeen).toBeGreaterThan(0)

    // 外部导航切到 399001.SZ：静置 700ms 无回弹循环，提交次数与 K 线请求严格有界
    await act(async () => { (host.querySelector('[data-testid="nav-to-399001"]') as HTMLButtonElement).click() })
    await settle(10)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)) })
    await settle(6)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('399001.SZ')
    expect(canonicalSymbol()).toBe('399001.SZ')
    expect(activeRowText()).toContain('399001.SZ')
    const distinctCommits = new Set(seen.slice(baselineSeen).filter(ctx => ctx !== seen[baselineSeen - 1])).size
    expect(distinctCommits).toBeGreaterThan(0)
    expect(distinctCommits).toBeLessThanOrEqual(6)
    expect(dailyFor('399001.SZ').length).toBeLessThanOrEqual(2)
    const afterFirst = klineTotal()
    expect(afterFirst - baselineRequests).toBeLessThanOrEqual(2)

    // 追加静置：不再有额外请求、URL/上下文不回弹
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)) })
    await settle(4)
    expect(klineTotal()).toBe(afterFirst)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('399001.SZ')
    expect(canonicalSymbol()).toBe('399001.SZ')

    // 浏览器后退 → 000001.SH：立即切换且请求收敛
    await act(async () => { (host.querySelector('[data-testid="nav-back"]') as HTMLButtonElement).click() })
    await settle(10)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
    await settle(4)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SH')
    expect(canonicalSymbol()).toBe('000001.SH')
    expect(activeRowText()).toContain('000001.SH')
    const afterBack = klineTotal()
    expect(afterBack - afterFirst).toBeLessThanOrEqual(1)

    // 浏览器前进 → 399001.SZ
    await act(async () => { (host.querySelector('[data-testid="nav-forward"]') as HTMLButtonElement).click() })
    await settle(10)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
    await settle(4)
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('399001.SZ')
    expect(canonicalSymbol()).toBe('399001.SZ')
    expect(activeRowText()).toContain('399001.SZ')
    expect(klineTotal() - afterBack).toBeLessThanOrEqual(1)
  })
})

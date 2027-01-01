// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 扩编收敛 —— StockPanel.tsx：
 * 1) 可选收敛上下文无损透传 StockDailyKChart / StockIntradayChart；
 * 2) StockPanel 自身日 K 查询同口径收敛；
 * 3) 邻股预取 / 多日分钟预取等隐藏旁路在 ON 态 fail-closed（0 发隐藏 K 线请求）；
 * 4) OFF/未传 100% 原样。
 */
import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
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

vi.mock('@/components/StockInfoBar', () => ({
  StockInfoBar: ({ rows }: { rows?: Array<{ date?: string }> }) => (
    <div
      data-testid="mock-info-bar"
      data-rows={(rows ?? []).map(row => String(row.date ?? '').slice(0, 10)).join(',')}
    />
  ),
}))

vi.mock('@/components/StockDailyKChart', () => ({
  StockDailyKChart: ({
    dateRange,
    ux1cContext,
  }: {
    dateRange?: { start: string; end: string }
    ux1cContext?: { state?: string; chartState?: { as_of?: string | null } | null } | null
  }) => (
    <div
      data-testid="mock-daily-k"
      data-range={dateRange ? `${dateRange.start}~${dateRange.end}` : ''}
      data-ctx-state={ux1cContext ? (ux1cContext.state ?? '') : ''}
      data-ctx-asof={ux1cContext?.chartState?.as_of ?? ''}
    />
  ),
  getDefaultRange: () => ({ start: '2026-12-01', end: '2026-12-31' }),
  toOHLC: (rows: Array<Record<string, unknown>>) => rows,
}))

vi.mock('@/components/StockIntradayChart', () => ({
  StockIntradayChart: ({
    date,
    ux1cContext,
  }: {
    date?: string | null
    ux1cContext?: { state?: string; chartState?: { as_of?: string | null } | null } | null
  }) => (
    <div
      data-testid="mock-intraday-k"
      data-date={date ?? ''}
      data-ctx-state={ux1cContext ? (ux1cContext.state ?? '') : ''}
      data-ctx-asof={ux1cContext?.chartState?.as_of ?? ''}
    />
  ),
}))

vi.mock('@/components/trade-marks/TradeMarksPanel', () => ({
  TradeMarksOverlay: ({ children }: { children: (overlay: Record<string, unknown>) => ReactNode }) => (
    <>{children({ markers: [], priceLines: [], minutePriceLines: [], minuteMarks: [], showT: false, vwapBand: null })}</>
  ),
}))

import { StockPanel } from './StockPanel'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { resolveUx1cBypassChartState } from '@/lib/ux1cBypassChartState'

const SYMBOL = '600000.SH'
const TODAY = '2026-12-30'
const RANGE = { start: '2026-12-01', end: '2026-12-31' }

function resolve(search: string, symbol: string = SYMBOL) {
  return resolveUx1cBypassChartState({ search, symbol, todayCst: TODAY })
}

function respondDefault(path: string): unknown {
  if (path.startsWith('/api/kline/daily')) {
    return {
      symbol: SYMBOL,
      name: '测试股',
      stock_info: { name: '测试股' },
      rows: [
        { date: '2026-11-30', open: 10, high: 11, low: 9, close: 10.4, volume: 1 },
        { date: '2026-12-01', open: 10.4, high: 11.2, low: 10, close: 10.8, volume: 2 },
      ],
    }
  }
  if (path.startsWith('/api/kline/minute-range')) {
    return { symbol: SYMBOL, days: 10, sessions: [] }
  }
  if (path.startsWith('/api/kline/minute')) {
    return { symbol: SYMBOL, date: '2026-12-01', rows: [], source: 'none', asset_type: 'stock' }
  }
  return {}
}

let host: HTMLDivElement
let root: Root
let client: QueryClient

async function settle(times = 12) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

async function renderPanel(element: ReactNode) {
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>)
  })
  await settle()
}

function klinePaths() {
  return net.calls.filter(path => path.startsWith('/api/kline'))
}

function klineQueries() {
  return client.getQueryCache().getAll().filter(query => query.queryKey[0] === 'kline')
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  net.calls.length = 0
  net.handler = respondDefault
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('(a) 未传上下文（OFF）：100% 原样零回归', () => {
  it('自身日 K 仍为 6 维 key、子组件未携带收敛上下文、邻股预取照常可用', async () => {
    await renderPanel(
      <StockPanel
        symbol={SYMBOL}
        showIntraday={false}
        dateRange={RANGE}
        prefetchSymbols={['600001.SH']}
      />,
    )

    const queries = klineQueries()
    const keys = queries.map(query => query.queryKey)
    expect(keys).toContainEqual(['kline', SYMBOL, RANGE.start, RANGE.end, '', ''])
    // OFF 对照：邻股预取确实进入了 QueryClient（证明夹具非空转）
    expect(keys.some(key => key[1] === '600001.SH')).toBe(true)
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-daily-k"]')?.getAttribute('data-ctx-state')).toBe('')
    const dailyUrl = new URL(klinePaths().find(path => path.startsWith('/api/kline/daily'))!, 'http://localhost')
    expect(dailyUrl.searchParams.get('as_of')).toBeNull()
    expect(dailyUrl.searchParams.get('adjustment')).toBeNull()
    // OFF 对照：邻股预取路径照常存在（证明夹具非空转）
    expect(klinePaths().some(path => path.includes('600001.SH'))).toBe(true)
  })
})

describe('(b) ON 态 ready：上下文无损透传 + 自身日 K 同口径收敛 + 隐藏旁路 0 请求', () => {
  it('同对象透传 StockDailyKChart / StockIntradayChart；10 维 key；邻股与分钟预取 0 发', async () => {
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none')
    await renderPanel(
      <StockPanel
        symbol={SYMBOL}
        dateRange={RANGE}
        prefetchSymbols={['600001.SH', '600002.SH']}
        ux1cContext={resolver}
      />,
    )

    const daily = host.querySelector('[data-testid="mock-daily-k"]')
    const intraday = host.querySelector('[data-testid="mock-intraday-k"]')
    expect(daily?.getAttribute('data-ctx-state')).toBe('ready')
    expect(daily?.getAttribute('data-range')).toBe(`${RANGE.start}~${RANGE.end}`)
    expect(intraday?.getAttribute('data-ctx-state')).toBe('ready')
    expect(intraday?.getAttribute('data-ctx-asof')).toBe('')

    const queries = klineQueries()
    expect(queries).toHaveLength(1)
    const key = queries[0].queryKey
    expect(key).toHaveLength(10)
    expect(key.slice(0, 4)).toEqual(['kline', SYMBOL, RANGE.start, RANGE.end])
    expect(key.slice(6)).toEqual([null, 'display_compat', 'none', null])
    expect(shouldPersistQuery(queries[0] as unknown as {
      queryKey: readonly unknown[]
      state: { status: string }
    })).toBe(false)

    const paths = klinePaths()
    expect(paths.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)
    expect(paths.filter(path => path.startsWith('/api/kline/minute'))).toEqual([])
    expect(paths.filter(path => path.startsWith('/api/kline/minute-range'))).toEqual([])
    expect(paths.some(path => path.includes('600001.SH') || path.includes('600002.SH'))).toBe(false)
    const url = new URL(paths[0], 'http://localhost')
    expect(url.searchParams.get('symbol')).toBe(SYMBOL)
    expect(url.searchParams.get('share_asof_mode')).toBe('display_compat')
    expect(url.searchParams.get('adjustment')).toBe('none')
    expect(url.searchParams.get('as_of')).toBeNull()
  })

  it('历史 display_compat：自身日 K 以 as_of 回推区间查询，信息条/子组件只用截断后行', async () => {
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) {
        return {
          symbol: SYMBOL,
          name: '测试股',
          stock_info: { name: '测试股' },
          rows: [
            { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
            { date: '2026-06-01', open: 10, high: 11, low: 9, close: 10.8, volume: 1 },
            { date: '2026-06-02', open: 10, high: 11, low: 9, close: 99, volume: 1 },
          ],
        }
      }
      return respondDefault(path)
    }
    const resolver = resolve(
      '?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=forward&source_snapshot_hash=snap-01',
    )
    await renderPanel(<StockPanel symbol={SYMBOL} dateRange={RANGE} ux1cContext={resolver} />)

    const dailyUrl = new URL(
      klinePaths().find(path => path.startsWith('/api/kline/daily'))!,
      'http://localhost',
    )
    expect(dailyUrl.searchParams.get('start_date')).toBe('2025-12-01')
    expect(dailyUrl.searchParams.get('end_date')).toBe('2026-06-01')
    expect(dailyUrl.searchParams.get('as_of')).toBe('2026-06-01')
    expect(dailyUrl.searchParams.get('adjustment')).toBe('forward')
    expect(dailyUrl.searchParams.get('source_snapshot_hash')).toBe('snap-01')

    expect(host.querySelector('[data-testid="mock-info-bar"]')?.getAttribute('data-rows'))
      .toBe('2026-05-29,2026-06-01')
    expect(host.querySelector('[data-testid="mock-daily-k"]')?.getAttribute('data-range'))
      .toBe('2025-12-01~2026-06-01')
    expect(host.querySelector('[data-testid="mock-daily-k"]')?.getAttribute('data-ctx-asof'))
      .toBe('2026-06-01')
    // 自动选中的分时日期必须落在截断区间内（非未来 2026-06-02）
    expect(host.querySelector('[data-testid="mock-intraday-k"]')?.getAttribute('data-date'))
      .toBe('2026-06-01')
  })
})

describe('(c) ON 态 blocked：整层 fail-closed，0 发任何 K 线 HTTP、不渲染子图表', () => {
  it.each([
    {
      name: 'strict_pit',
      search: '?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
      state: 'strict_pit_blocked',
      reason: 'strict_pit_daily_unsupported',
      message: 'strict_pit',
    },
    {
      name: '非法 adjustment',
      search: '?adjustment=raw',
      state: 'invalid',
      reason: 'invalid_chart_state',
      message: 'adjustment 仅支持',
    },
  ])('$name：0 请求 + 中文原因 + 子组件不挂载', async ({ search, state, reason, message }) => {
    const resolver = resolve(search)
    await renderPanel(
      <StockPanel
        symbol={SYMBOL}
        dateRange={RANGE}
        prefetchSymbols={['600001.SH']}
        ux1cContext={resolver}
      />,
    )

    expect(klinePaths()).toEqual([])
    expect(klineQueries()).toHaveLength(0)
    const alert = host.querySelector('[data-ux1c-chart-state]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('data-ux1c-chart-state')).toBe(state)
    expect(alert!.getAttribute('data-ux1c-chart-state-reason')).toBe(reason)
    expect(alert!.textContent).toContain(message)
    expect(host.querySelector('[data-testid="mock-daily-k"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-intraday-k"]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-info-bar"]')).toBeNull()
  })

  it('PIT 上下文与 chartState 错配：本地 fail-closed 0 发 K 线 HTTP', async () => {
    const ready = resolve('?share_asof_mode=display_compat&adjustment=none')
    const mismatched = {
      ...ready,
      pitContext: { ...ready.pitContext!, adjustment: 'forward' as const },
    }
    await renderPanel(
      <StockPanel symbol={SYMBOL} dateRange={RANGE} ux1cContext={mismatched} />,
    )
    expect(klinePaths()).toEqual([])
    expect(klineQueries()).toHaveLength(0)
    expect(host.querySelector('[data-ux1c-chart-state-reason="invalid_chart_state"]')?.textContent)
      .toContain('口径不一致')
  })
})

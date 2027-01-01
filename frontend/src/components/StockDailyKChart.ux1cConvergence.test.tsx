// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 扩编收敛 —— StockDailyKChart.tsx 对抗矩阵。
 * 真 QueryClient + 真 klineDailyQueryOptions + 真 useQuoteStream SSE 路径；
 * @/lib/api/core 的 request 统一走可控应答，逐条断言真实 queryKey / 请求 URL / 0 发请求。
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

vi.mock('@/components/EChartsCandlestick', () => ({
  EChartsCandlestick: ({ data }: { data?: Array<{ date: string }> }) => (
    <div
      data-testid="mock-candlestick"
      data-dates={(data ?? []).map(row => row.date).join(',')}
    />
  ),
  OVERLAY_INDICATORS: [],
  SUB_CHARTS: [],
}))

import { StockDailyKChart } from './StockDailyKChart'
import { ApiError } from '@/lib/api/core'
import { klineDailyQueryOptions } from '@/lib/kline'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { clearFocusSymbol, setFocusSymbol, useQuoteStream } from '@/lib/useQuoteStream'
import { resolveUx1cBypassChartState } from '@/lib/ux1cBypassChartState'
import {
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'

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
      stock_info: { name: '测试股' },
      rows: [
        { date: '2026-11-30', open: 10, high: 11, low: 9, close: 10.4, volume: 1 },
        { date: '2026-12-01', open: 10.4, high: 11.2, low: 10, close: 10.8, volume: 2 },
      ],
    }
  }
  if (path.startsWith('/api/chip')) return { computable: false, bins: [] }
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

async function renderChart(
  element: ReactNode,
  options?: { withQuoteStream?: boolean },
) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        {element}
        {options?.withQuoteStream ? <QuoteStreamHarness /> : null}
      </QueryClientProvider>,
    )
  })
  await settle()
}

function klineQueries() {
  return client.getQueryCache().getAll().filter(query => query.queryKey[0] === 'kline')
}

function klinePaths() {
  return net.calls.filter(path => path.startsWith('/api/kline'))
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    })
  }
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
  clearFocusSymbol()
  client.clear()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('(a) 默认 OFF / 未传 ux1cContext：100% 原样零回归', () => {
  it('既有 6 维 queryKey（chart_state 维度空串）、无 PIT 查询参数、0 收敛标记', async () => {
    await renderChart(<StockDailyKChart symbol={SYMBOL} dateRange={RANGE} />)

    const keys = klineQueries()
    expect(keys).toHaveLength(1)
    expect(keys[0].queryKey).toEqual(['kline', SYMBOL, RANGE.start, RANGE.end, '', ''])

    const dailyPaths = klinePaths()
    expect(dailyPaths).toHaveLength(1)
    const url = new URL(dailyPaths[0], 'http://localhost')
    expect(url.searchParams.get('start_date')).toBe(RANGE.start)
    expect(url.searchParams.get('end_date')).toBe(RANGE.end)
    expect(url.searchParams.get('as_of')).toBeNull()
    expect(url.searchParams.get('share_asof_mode')).toBeNull()
    expect(url.searchParams.get('adjustment')).toBeNull()
    expect(url.searchParams.get('source_snapshot_hash')).toBeNull()
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-candlestick"]')).not.toBeNull()
  })
})

describe('(b) ON 态 ready：四维 PIT queryKey + 持久化排除 + 实时/历史隔离', () => {
  it('实时 display_compat + none：10 维 key，尾部四维完整追加，latest_bar_time 禁入，shouldPersistQuery=false', async () => {
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none&latest_bar_time=2026-01-02T10:00:00Z')
    expect(resolver.state).toBe('ready')
    await renderChart(<StockDailyKChart symbol={SYMBOL} dateRange={RANGE} ux1cContext={resolver} />)

    const queries = klineQueries()
    expect(queries).toHaveLength(1)
    const key = queries[0].queryKey
    expect(key).toHaveLength(10)
    expect(key.slice(0, 4)).toEqual(['kline', SYMBOL, RANGE.start, RANGE.end])
    expect(key[4]).toBe('')
    const dimension = JSON.parse(String(key[5])) as unknown[]
    expect(dimension[0]).toBe('chart_state_v1')
    expect(dimension[1]).toBe(SYMBOL)
    expect(dimension[2]).toBe('day')
    expect(key.slice(6)).toEqual([null, 'display_compat', 'none', null])
    expect(JSON.stringify(key)).not.toContain('latest_bar_time')
    expect(JSON.stringify(key)).not.toContain('2026-01-02T10:00:00Z')
    expect(shouldPersistQuery(queries[0] as unknown as {
      queryKey: readonly unknown[]
      state: { status: string }
    })).toBe(false)

    const url = new URL(klinePaths()[0], 'http://localhost')
    expect(url.searchParams.get('share_asof_mode')).toBe('display_compat')
    expect(url.searchParams.get('adjustment')).toBe('none')
    expect(url.searchParams.get('as_of')).toBeNull()
    expect(host.querySelector('[data-ux1c-bypass="stock-daily-k"]')).not.toBeNull()
  })

  it('历史 display_compat + forward + hash：安全回推 start<end、未来行截断、latest_bar_time 禁入', async () => {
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
    const resolver = resolve(
      '?interval=day&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=forward'
      + '&source_snapshot_hash=snap-01&latest_bar_time=2026-06-01T10:00:00Z',
    )
    expect(resolver.state).toBe('ready')
    expect(resolver.dailyRange).toEqual({ start: '2025-12-01', end: '2026-06-01' })

    await renderChart(
      <StockDailyKChart symbol={SYMBOL} dateRange={RANGE} extColumns="cfg.col" ux1cContext={resolver} />,
    )

    const queries = klineQueries()
    expect(queries).toHaveLength(1)
    const key = queries[0].queryKey
    expect(key).toHaveLength(10)
    expect(key.slice(0, 5)).toEqual(['kline', SYMBOL, '2025-12-01', '2026-06-01', 'cfg.col'])
    expect(key.slice(6)).toEqual(['2026-06-01', 'display_compat', 'forward', 'snap-01'])
    expect(JSON.stringify(key)).not.toContain('latest_bar_time')
    expect(shouldPersistQuery(queries[0] as unknown as {
      queryKey: readonly unknown[]
      state: { status: string }
    })).toBe(false)

    const url = new URL(klinePaths()[0], 'http://localhost')
    expect(url.searchParams.get('start_date')).toBe('2025-12-01')
    expect(url.searchParams.get('end_date')).toBe('2026-06-01')
    expect(url.searchParams.get('as_of')).toBe('2026-06-01')
    expect(url.searchParams.get('share_asof_mode')).toBe('display_compat')
    expect(url.searchParams.get('adjustment')).toBe('forward')
    expect(url.searchParams.get('source_snapshot_hash')).toBe('snap-01')
    expect(url.searchParams.get('ext_columns')).toBe('cfg.col')

    const dates = host.querySelector('[data-testid="mock-candlestick"]')?.getAttribute('data-dates')
    expect(dates).toBe('2026-05-29,2026-06-01')
    expect(dates).not.toContain('2026-06-02')
    expect(dates).not.toContain('2026-06-05')
  })
})

describe('(c) ON 态 strict_pit / 非法参数 / 口径错配：本地 fail-closed 0 发 K 线 HTTP', () => {
  it('历史 strict_pit：0 发日 K HTTP + 中文 strict_pit 原因 + 不渲染图表', async () => {
    const resolver = resolve('?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none')
    expect(resolver.state).toBe('strict_pit_blocked')
    await renderChart(<StockDailyKChart symbol={SYMBOL} dateRange={RANGE} ux1cContext={resolver} />)

    expect(klinePaths()).toEqual([])
    expect(klineQueries()).toHaveLength(0)
    const alert = host.querySelector('[data-ux1c-chart-state="strict_pit_blocked"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('strict_pit')
    expect(alert!.textContent).toContain('未发任何请求')
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })

  it('非法 adjustment=raw：原样中文错态、0 发 K 线 HTTP、绝不静默降级 none', async () => {
    const resolver = resolve('?adjustment=raw')
    expect(resolver.state).toBe('invalid')
    await renderChart(<StockDailyKChart symbol={SYMBOL} dateRange={RANGE} ux1cContext={resolver} />)

    expect(klinePaths()).toEqual([])
    expect(klineQueries()).toHaveLength(0)
    const alert = host.querySelector('[data-ux1c-chart-state="invalid"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('adjustment 仅支持')
    expect(alert!.textContent).toContain('raw')
    expect(net.calls.join('|')).not.toContain('adjustment=none')
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })

  it('caller 传入 chartState 与 pitContext 四维口径错配：本地 fail-closed 0 发 K 线 HTTP', async () => {
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none')
    const mismatched = {
      ...resolver,
      pitContext: { ...resolver.pitContext!, adjustment: 'forward' as const },
    }
    await renderChart(
      <StockDailyKChart symbol={SYMBOL} dateRange={RANGE} ux1cContext={mismatched} />,
    )

    expect(klinePaths()).toEqual([])
    expect(klineQueries()).toHaveLength(0)
    const alert = host.querySelector('[data-ux1c-chart-state-reason="invalid_chart_state"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('口径不一致')
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })
})

describe('(d) ON 态 P2-2 SSE 逐字节隔离（真实 useQuoteStream 路径）', () => {
  it('深冻结的历史 as_of / forward 缓存 0 字节修改且不抛 TypeError；同标同口径实时缓存正常更新', async () => {
    const es = createFakeEventSourceRegistry()
    const guard = createNetworkDenyGuard({ EventSource: es.FakeEventSource })
    net.handler = (path) => {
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
          adjustment: 'none',
          share_asof_mode: 'display_compat',
          as_of: null,
          source_snapshot_hash: 'snap-live',
          rows: [
            { date: '2026-11-30', open: 20, high: 20, low: 20, close: 20, volume: 1000 },
            { date: TODAY, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
          ],
        }
      }
      return respondDefault(path)
    }

    const historyRes = resolve('?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none')
    await renderChart(
      <StockDailyKChart symbol={SYMBOL} dateRange={RANGE} ux1cContext={historyRes} />,
      { withQuoteStream: true },
    )

    const historyKey = klineQueries()[0].queryKey
    expect(historyKey.slice(6)).toEqual(['2026-06-01', 'display_compat', 'none', null])
    const liveAnyRes = resolve('?share_asof_mode=display_compat&adjustment=none')
    const liveNoneKey = klineDailyQueryOptions(
      SYMBOL,
      { start: '2025-12-30', end: TODAY },
      undefined,
      liveAnyRes.chartState!,
      liveAnyRes.pitContext!,
    ).queryKey as readonly unknown[]
    expect(liveNoneKey.slice(6)).toEqual([null, 'display_compat', 'none', null])
    const liveFwdRes = resolve('?share_asof_mode=display_compat&adjustment=forward')
    const liveFwdKey = klineDailyQueryOptions(
      SYMBOL,
      { start: '2025-12-30', end: TODAY },
      undefined,
      liveFwdRes.chartState!,
      liveFwdRes.pitContext!,
    ).queryKey as readonly unknown[]
    expect(liveFwdKey.slice(6)).toEqual([null, 'display_compat', 'forward', null])

    const historyFrozen = deepFreeze({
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
      rows: [{ date: '2026-11-30', open: 35, high: 35, low: 35, close: 35, volume: 1 }],
      share_asof_mode: 'display_compat',
      adjustment: 'forward',
      as_of: null,
      context_status: 'verified',
      stale: false,
    })
    // React Query 默认 structuralSharing 会复制顶层对象：对实际写入缓存的引用深冻结，
    // 任何 SSE 原位写入都会抛 TypeError，任何 setQueryData 覆写都会改变引用/内容。
    const storedHistory = deepFreeze(client.setQueryData(historyKey, historyFrozen)!)
    const storedFwd = deepFreeze(client.setQueryData(liveFwdKey, fwdFrozen)!)
    client.setQueryData(liveNoneKey, {
      symbol: SYMBOL,
      rows: [
        { date: '2026-11-30', open: 20, high: 20, low: 20, close: 20, volume: 1000 },
        { date: TODAY, open: 20, high: 20, low: 20, close: 20, volume: 1000 },
      ],
      share_asof_mode: 'display_compat',
      adjustment: 'none',
      as_of: null,
      context_status: 'verified',
      stale: false,
    })

    const before = JSON.stringify([client.getQueryData(historyKey), client.getQueryData(liveFwdKey)])
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    try {
      expect(es.instances.length).toBeGreaterThan(0)
      setFocusSymbol(SYMBOL)
      await act(async () => { es.instances[0].emitOpen() })
      await settle()
      await act(async () => {
        es.instances[0].emitNamed('quotes_updated', { ts: 1000, symbol_count: 5200 })
      })
      await settle()
    } finally {
      process.off('unhandledRejection', onRejection)
    }

    expect(client.getQueryData(historyKey)).toBe(storedHistory)
    expect(client.getQueryData(liveFwdKey)).toBe(storedFwd)
    expect(JSON.stringify([
      client.getQueryData(historyKey),
      client.getQueryData(liveFwdKey),
    ])).toBe(before)
    expect(rejections).toEqual([])
    // 同标同口径实时缓存正常更新，历史/forward 深冻结缓存 0 字节改动
    const liveAfter = client.getQueryData<{ rows?: { close?: number }[] }>(liveNoneKey)
    expect(liveAfter?.rows?.at(-1)?.close).toBe(21.11)
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily/latest'))).toHaveLength(1)
    expect(guard.blocked).toEqual([])
  })
})

describe('(e) R2 P3-2：ON 态 HTTP 422 原样展示后端中文 detail（不降级重发）', () => {
  it('ON 日 K 422：仅 1 次收敛请求、role=alert 原样中文 detail、不渲染图表', async () => {
    const DETAIL = '后端 422 原始中文 detail：日 K 口径非法（哨兵-422-daily）'
    net.handler = (path) => {
      if (path.startsWith('/api/kline/daily')) throw new ApiError(DETAIL, 422)
      return respondDefault(path)
    }
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none')
    await renderChart(<StockDailyKChart symbol={SYMBOL} dateRange={RANGE} ux1cContext={resolver} />)

    const alert = host.querySelector('[data-ux1c-kline-error="stock-daily-k"]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('role')).toBe('alert')
    expect(alert!.getAttribute('data-ux1c-error-status')).toBe('422')
    expect(alert!.textContent).toBe(DETAIL)
    expect(klinePaths()).toHaveLength(1)
    expect(host.querySelector('[data-testid="mock-candlestick"]')).toBeNull()
  })
})

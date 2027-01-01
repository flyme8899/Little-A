// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 模块 E —— Indices.tsx 双旁路收敛对抗矩阵（(a)–(e)）。
 * 真 QueryClient + 真 useQuoteStream/SSE 路径；@/lib/api/core 的 request 统一走可控应答，
 * 以便逐条断言真实 queryKey、真实请求 URL 与 0 发请求。
 */
import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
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
  EChartsCandlestick: ({ data }: { data?: { date: string }[] }) => (
    <div data-testid="mock-candlestick" data-days={(data ?? []).map(row => row.date).join(',')} />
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

async function renderIndices(entry: string, withQuoteStream = false) {
  await act(async () => {
    const node: ReactNode = (
      <MemoryRouter initialEntries={[entry]}>
        <QueryClientProvider client={client}>
          <Indices />
          {withQuoteStream ? <QuoteStreamHarness /> : null}
        </QueryClientProvider>
      </MemoryRouter>
    )
    root.render(node)
  })
  await settle()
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

  it('?ux_preview=1 与 tf-ux-1b-theme 绝不隐式开启（仍走 index-* 旧键）', async () => {
    expect(trySetRawStorageItem('tf-ux-1b-theme', '1')).toBe(true)
    await renderIndices('/indices?ux_preview=1')

    const keys = client.getQueryCache().getAll().map(query => query.queryKey)
    expect(keys.some(key => key[0] === 'kline')).toBe(false)
    expect(keys.some(key => key[0] === 'index-daily')).toBe(true)
    expect(net.calls.filter(path => path.startsWith('/api/kline'))).toEqual([])
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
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

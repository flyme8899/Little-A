// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 扩编收敛 —— StockIntradayChart.tsx 分钟口径门控对抗矩阵。
 * ON 态必须经 isUx1cMinuteRequestPermitted + chartState 合法性校验：
 * 任一不允许 → 中文不可用原因 + 0 发分钟 HTTP；允许 → chartState 维度 + 四维 PIT 尾入 queryKey。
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

vi.mock('@/components/EChartsIntraday', () => ({
  EChartsIntraday: ({ data, date }: { data?: unknown[]; date?: string | null }) => (
    <div
      data-testid="mock-intraday-echarts"
      data-date={date ?? ''}
      data-rows={String((data ?? []).length)}
    />
  ),
}))

import { StockIntradayChart } from './StockIntradayChart'
import { ApiError } from '@/lib/api/core'
import { chartStateQueryDimension } from '@/lib/chartStateV1'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { isSseMergeAllowedForKey, useQuoteStream } from '@/lib/useQuoteStream'
import { resolveUx1cBypassChartState } from '@/lib/ux1cBypassChartState'
import {
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'

const SYMBOL = '600000.SH'
const DATE = '2026-12-31'
const TODAY = '2026-12-30'

function resolve(search: string, symbol: string = SYMBOL) {
  return resolveUx1cBypassChartState({ search, symbol, todayCst: TODAY })
}

function respondDefault(path: string): unknown {
  if (path.startsWith('/api/kline/minute')) {
    return {
      symbol: SYMBOL,
      date: DATE,
      rows: [{ datetime: `${DATE}T09:35:00`, close: 11, volume: 1 }],
      source: 'live',
      prev_close: 10,
      asset_type: 'stock',
    }
  }
  return {}
}

function QuoteStreamHarness() {
  useQuoteStream(true, undefined)
  return null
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

async function renderChart(element: ReactNode, options?: { withQuoteStream?: boolean }) {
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

function minuteQueries() {
  return client.getQueryCache().getAll().filter(query => query.queryKey[0] === 'kline-minute')
}

function minutePaths() {
  return net.calls.filter(path => path.startsWith('/api/kline/minute'))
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

describe('(a) 默认 OFF / 未传 ux1cContext：100% 原样零回归', () => {
  it('既有 4 维 queryKey（chart_state 维度空串）、既有分钟请求路径、无收敛标记', async () => {
    await renderChart(<StockIntradayChart symbol={SYMBOL} date={DATE} />)

    const queries = minuteQueries()
    expect(queries).toHaveLength(1)
    expect(queries[0].queryKey).toEqual(['kline-minute', SYMBOL, DATE, ''])
    const paths = minutePaths()
    expect(paths).toHaveLength(1)
    const url = new URL(paths[0], 'http://localhost')
    expect(url.searchParams.get('symbol')).toBe(SYMBOL)
    expect(url.searchParams.get('date')).toBe(DATE)
    expect(url.searchParams.get('live')).toBeNull()
    expect(host.querySelector('[data-ux1c-bypass]')).toBeNull()
    expect(host.querySelector('[data-testid="mock-intraday-echarts"]')).not.toBeNull()
  })
})

describe('(b) ON 态允许：chartState 维度 + 四维 PIT 尾接入分钟 queryKey', () => {
  it('实时 display_compat + adjustment=none：8 维 key、chartStateQueryDimension 入 key、持久化排除、live 参数保留', async () => {
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none&latest_bar_time=2026-01-02T10:00:00Z')
    expect(resolver.state).toBe('ready')
    await renderChart(
      <StockIntradayChart
        symbol={SYMBOL}
        date={DATE}
        refetchIntervalMs={5000}
        ux1cContext={resolver}
      />,
    )

    const queries = minuteQueries()
    expect(queries).toHaveLength(1)
    const key = queries[0].queryKey
    expect(key).toHaveLength(8)
    expect(key.slice(0, 3)).toEqual(['kline-minute', SYMBOL, DATE])
    expect(key[3]).toBe(chartStateQueryDimension(resolver.chartState))
    expect(key.slice(4)).toEqual([null, 'display_compat', 'none', null])
    expect(JSON.stringify(key)).not.toContain('latest_bar_time')
    expect(shouldPersistQuery(queries[0] as unknown as {
      queryKey: readonly unknown[]
      state: { status: string }
    })).toBe(false)
    // SSE 白名单只覆盖 'kline' 根键：分钟键不满足合并白名单（0 字节覆写）
    expect(isSseMergeAllowedForKey(key, 'none', TODAY, SYMBOL)).toBe(false)

    const paths = minutePaths()
    expect(paths).toHaveLength(1)
    const url = new URL(paths[0], 'http://localhost')
    expect(url.searchParams.get('symbol')).toBe(SYMBOL)
    expect(url.searchParams.get('date')).toBe(DATE)
    expect(url.searchParams.get('live')).toBe('1')
    expect(host.querySelector('[data-ux1c-bypass="stock-intraday"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="mock-intraday-echarts"]')).not.toBeNull()
  })
})

describe('(c) ON 态不允许：本地 fail-closed 中文原因 + 0 发分钟 HTTP，绝不跨周期回退', () => {
  const cases: Array<{
    name: string
    search: string
    state: string
    reason: string
    message: string
  }> = [
    {
      name: 'adjustment=forward（分钟接口不支持复权）',
      search: '?share_asof_mode=display_compat&adjustment=forward',
      state: 'ready',
      reason: 'minute_adjustment_unsupported',
      message: '分钟线接口不支持该复权口径',
    },
    {
      name: 'strict_pit（分钟契约不存在）',
      search: '?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
      state: 'strict_pit_blocked',
      reason: 'history_minute_unavailable',
      message: '历史时点的分钟数据不可用',
    },
    {
      name: '历史 display_compat as_of（分钟不可用）',
      search: '?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none',
      state: 'ready',
      reason: 'history_minute_unavailable',
      message: '历史时点的分钟数据不可用',
    },
    {
      name: '非法 adjustment=raw',
      search: '?adjustment=raw',
      state: 'invalid',
      reason: 'invalid_chart_state',
      message: 'adjustment 仅支持',
    },
  ]

  it.each(cases)('$name：0 发分钟 HTTP + 中文原因', async ({ search, state, reason, message }) => {
    const resolver = resolve(search)
    await renderChart(<StockIntradayChart symbol={SYMBOL} date={DATE} ux1cContext={resolver} />)

    expect(minutePaths()).toEqual([])
    expect(minuteQueries()).toHaveLength(0)
    const alert = host.querySelector('[data-ux1c-chart-state]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('data-ux1c-chart-state')).toBe(state)
    expect(alert!.getAttribute('data-ux1c-chart-state-reason')).toBe(reason)
    expect(alert!.textContent).toContain(message)
    expect(host.querySelector('[data-testid="mock-intraday-echarts"]')).toBeNull()
    // 绝不渲染「获取分钟K」回退按钮 / 不触发 sync
    expect(host.querySelectorAll('button')).toHaveLength(0)
  })

  it('chartState.symbol 与分时标的不一致 / PIT 上下文错配：本地 fail-closed 0 发分钟 HTTP', async () => {
    const other = resolve('?share_asof_mode=display_compat&adjustment=none', '000001.SZ')
    await renderChart(<StockIntradayChart symbol={SYMBOL} date={DATE} ux1cContext={other} />)
    expect(minutePaths()).toEqual([])
    expect(host.querySelector('[data-ux1c-chart-state-reason="invalid_chart_state"]')?.textContent)
      .toContain('分时标的')

    await act(async () => root.unmount())
    root = createRoot(host)
    const ready = resolve('?share_asof_mode=display_compat&adjustment=none')
    const mismatched = {
      ...ready,
      pitContext: { ...ready.pitContext!, share_asof_mode: 'strict_pit' as const },
    }
    await renderChart(<StockIntradayChart symbol={SYMBOL} date={DATE} ux1cContext={mismatched} />)
    expect(minutePaths()).toEqual([])
    expect(host.querySelector('[data-ux1c-chart-state-reason="invalid_chart_state"]')?.textContent)
      .toContain('口径不一致')
  })
})

describe('(d) ON 态 SSE 逐字节隔离（分钟缓存深冻结 0 字节覆写）', () => {
  it('deepFreeze 的分钟缓存在 quotes_updated 后引用与内容逐字节不变、不抛 TypeError', async () => {
    const es = createFakeEventSourceRegistry()
    const guard = createNetworkDenyGuard({ EventSource: es.FakeEventSource })
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none')
    await renderChart(
      <StockIntradayChart symbol={SYMBOL} date={DATE} ux1cContext={resolver} />,
      { withQuoteStream: true },
    )

    const queries = minuteQueries()
    expect(queries).toHaveLength(1)
    const key = queries[0].queryKey
    const frozen = {
      symbol: SYMBOL,
      date: DATE,
      rows: Object.freeze([{ datetime: `${DATE}T09:35:00`, close: 11, volume: 1 }]),
      source: 'live',
      prev_close: 10,
      asset_type: 'stock',
    }
    Object.freeze(frozen)
    const stored = deepFreeze(client.setQueryData(key, frozen)!)
    const before = JSON.stringify(client.getQueryData(key))

    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    try {
      expect(es.instances.length).toBeGreaterThan(0)
      await act(async () => { es.instances[0].emitOpen() })
      await settle()
      await act(async () => {
        es.instances[0].emitNamed('quotes_updated', { ts: 2000, symbol_count: 5200 })
      })
      await settle()
    } finally {
      process.off('unhandledRejection', onRejection)
    }

    expect(client.getQueryData(key)).toBe(stored)
    expect(JSON.stringify(client.getQueryData(key))).toBe(before)
    expect(isSseMergeAllowedForKey(key, 'none', TODAY, SYMBOL)).toBe(false)
    expect(rejections).toEqual([])
    expect(guard.blocked).toEqual([])
  })
})

describe('(e) R2 P3-2：ON 态分钟 HTTP 422 原样展示后端中文 detail（不降级重发）', () => {
  it('ON 分钟 422：仅 1 次请求、role=alert 原样中文 detail、不弹出取数提示', async () => {
    const DETAIL = '后端 422 原始中文 detail：分钟参数非法（哨兵-422-minute）'
    net.handler = (path) => {
      if (path.startsWith('/api/kline/minute')) throw new ApiError(DETAIL, 422)
      return respondDefault(path)
    }
    const resolver = resolve('?share_asof_mode=display_compat&adjustment=none')
    await renderChart(<StockIntradayChart symbol={SYMBOL} date={DATE} ux1cContext={resolver} />)

    const alert = host.querySelector('[data-ux1c-kline-error="stock-intraday"]')
    expect(alert).not.toBeNull()
    expect(alert!.getAttribute('role')).toBe('alert')
    expect(alert!.getAttribute('data-ux1c-error-status')).toBe('422')
    expect(alert!.textContent).toBe(DETAIL)
    expect(minutePaths()).toHaveLength(1)
    expect(host.querySelector('[data-testid="mock-intraday-echarts"]')).toBeNull()
    expect(host.textContent).not.toContain('是否立即获取')
  })
})

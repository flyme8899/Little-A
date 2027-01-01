// @vitest-environment jsdom
/**
 * P2-2 SSE 合并严格白名单守卫反例（33 条款 4）：
 * strict_pit / 历史 as_of / 异 adjustment / stale / 上下文失配缓存收到 SSE tick 后
 * 深冻结对象零异常、零引用变更（0 字节污染）；display_compat 当日同口径正对照正常合并。
 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { pushAlertToasts } from '@/components/AlertToast'
import { feedReviewEvent } from '@/lib/reviewStore'
import {
  SYMBOL_A,
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'
import { QK } from './queryKeys'
import { isSseMergeAllowedForKey } from './useQuoteStream'

const latestState = vi.hoisted(() => ({
  calls: [] as { symbol: string; resolve: (v: unknown) => void; reject: (e?: unknown) => void }[],
}))

vi.mock('@/lib/api', () => ({
  api: {
    klineDailyLatest: (symbol: string) =>
      new Promise((resolve, reject) => { latestState.calls.push({ symbol, resolve, reject }) }),
  },
}))
vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))
vi.mock('@/components/AlertToast', () => ({ pushAlertToasts: vi.fn() }))
vi.mock('@/lib/reviewStore', () => ({ feedReviewEvent: vi.fn() }))

import { useQuoteStream, setFocusSymbol, clearFocusSymbol } from './useQuoteStream'

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj)
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v)
  }
  return obj
}

function HookRunner() {
  useQuoteStream(true, undefined)
  return null
}

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>
let esRegistry: ReturnType<typeof createFakeEventSourceRegistry>

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(1); await Promise.resolve() })
  }
}

function makeDaily(symbol: string, close: number, extra: Record<string, unknown> = {}) {
  return deepFreeze({
    symbol,
    name: '标的甲',
    rows: deepFreeze([{ date: '2026-12-30', open: close, high: close, low: close, close, volume: 1000 }]),
    ...extra,
  })
}

function currentEs() {
  return esRegistry.instances.at(-1)!
}

async function tick(ts: number) {
  act(() => currentEs().emitNamed('quotes_updated', { ts, symbol_count: 5200 }))
  await settle()
}

async function resolveLatest(close: number, date = '2026-12-30') {
  const call = latestState.calls.splice(0, 1)[0]
  expect(call).toBeTruthy()
  await act(async () => {
    call.resolve({
      symbol: call.symbol,
      source: 'live',
      context_status: 'verified',
      source_snapshot_hash: 'snap-real-001',
      share_asof_mode: 'display_compat',
      adjustment: 'none',
      as_of: null,
      stale: false,
      row: { date, open: close, high: close, low: close, close, volume: 1000 },
    })
  })
  await settle()
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-30T02:00:00.000Z'))
  latestState.calls.length = 0
  vi.mocked(toast).mockClear()
  vi.mocked(pushAlertToasts).mockClear()
  vi.mocked(feedReviewEvent).mockClear()
  clearFocusSymbol()
  esRegistry = createFakeEventSourceRegistry()
  guard = createNetworkDenyGuard({ EventSource: esRegistry.FakeEventSource })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(async () => {
  try {
    clearFocusSymbol()
    await act(async () => root.unmount())
    client.clear()
    host.remove()
    expect(guard.blocked).toEqual([])
  } finally {
    clearFocusSymbol()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

describe('P2-2 白名单条件判定', () => {
  const today = '2026-12-30'
  const baseKey = ['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', '', null, 'display_compat', 'none', 'snap-1']
  it('5 条全满足 → true', () => {
    expect(isSseMergeAllowedForKey(baseKey, 'none', today)).toBe(true)
  })
  it('strict_pit / 历史 as_of / 异 adjustment / 非法 adjustment / unavailable → false', () => {
    expect(isSseMergeAllowedForKey([...baseKey.slice(0, 7), 'strict_pit', 'none', 'snap-1'], 'none', today)).toBe(false)
    expect(isSseMergeAllowedForKey(['2026-12-29', ...baseKey.slice(7)], 'none', today)).toBe(false)
    expect(isSseMergeAllowedForKey(baseKey, 'forward', today)).toBe(false)
    expect(isSseMergeAllowedForKey(baseKey, 'qfq', today)).toBe(false)
    expect(isSseMergeAllowedForKey([...baseKey, 'unavailable'], 'none', today)).toBe(false)
    expect(isSseMergeAllowedForKey([...baseKey, 'stale'], 'none', today)).toBe(false)
  })
})

describe('P2-2 深冻结缓存 0 字节污染实证', () => {
  const cases: { name: string; extra: Record<string, unknown>; tail?: readonly unknown[] }[] = [
    { name: 'strict_pit 缓存', extra: { share_asof_mode: 'strict_pit', adjustment: 'none', as_of: null, context_status: 'verified', stale: false } },
    { name: '历史 as_of 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'none', as_of: '2026-12-29', context_status: 'verified', stale: false } },
    { name: '异 adjustment(forward) 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null, context_status: 'verified', stale: false } },
    { name: 'stale 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'none', as_of: null, context_status: 'verified', stale: true } },
    { name: 'context_status=unavailable 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'none', as_of: null, context_status: 'unavailable', stale: false } },
  ]

  for (const c of cases) {
    it(`${c.name} 收到 SSE tick 后零抛错、零引用变更`, async () => {
      const key = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
      const frozen = makeDaily(SYMBOL_A, 20, c.extra)
      client.setQueryData(key, frozen)
      const latestFrozen = deepFreeze({
        symbol: SYMBOL_A, row: { date: '2026-12-30', close: 20 },
        ...c.extra,
      })
      client.setQueryData(QK.klineLatest(SYMBOL_A), latestFrozen)
      // 新式 PIT 尾部维度缓存同步写入，覆盖 queryKey 维度白名单
      const pitKey = [...key, null, 'display_compat', c.extra.adjustment ?? 'none', 'snap-1']
      client.setQueryData(pitKey, frozen)
      setFocusSymbol(SYMBOL_A)
      await act(async () => {
        root.render(h(QueryClientProvider, { client }, h(HookRunner)))
      })
      act(() => currentEs().emitOpen())
      await tick(1_792_000_100_000)
      expect(latestState.calls).toHaveLength(0)
      expect(client.getQueryData(key)).toBe(frozen)
      expect(client.getQueryData(pitKey)).toBe(frozen)
      expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBe(latestFrozen)
      expect(client.getQueryData<any>(QK.klineLatest(SYMBOL_A))?.row?.close).toBe(20)
    })
  }

  it('display_compat 当日同口径正对照：正常合并新价', async () => {
    const key = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const frozen = makeDaily(SYMBOL_A, 20, {
      share_asof_mode: 'display_compat', adjustment: 'none', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(key, frozen)
    setFocusSymbol(SYMBOL_A)
    await act(async () => {
      root.render(h(QueryClientProvider, { client }, h(HookRunner)))
    })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_200_000)
    expect(latestState.calls).toHaveLength(1)
    await resolveLatest(21.11)
    expect(client.getQueryData<any>(key)?.rows.at(-1)?.close).toBe(21.11)
  })
})

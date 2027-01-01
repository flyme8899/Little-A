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

async function resolveLatest(close: number, extra: Record<string, unknown> = {}, date = '2026-12-30') {
  const call = latestState.calls.splice(0, 1)[0]
  expect(call).toBeTruthy()
  const payload = {
    symbol: call.symbol,
    source: 'live',
    context_status: 'verified',
    source_snapshot_hash: 'snap-real-001',
    share_asof_mode: 'display_compat',
    adjustment: 'none',
    as_of: null,
    stale: false,
    row: { date, open: close, high: close, low: close, close, volume: 1000 },
    ...extra,
  }
  await act(async () => {
    call.resolve(payload)
  })
  await settle()
  return payload
}

/** P3-2/M7 专用：以完全自定义的最小载荷回包（可不含 adjustment / share_asof_mode 等 PIT 字段）。 */
async function resolveLatestRaw(payload: Record<string, unknown>) {
  const call = latestState.calls.splice(0, 1)[0]
  expect(call).toBeTruthy()
  await act(async () => { call.resolve(payload) })
  await settle()
  return payload
}

function chartStateDimension(overrides: Record<number, unknown> = {}) {
  return JSON.stringify([
    'chart_state_v1', SYMBOL_A, 'day', null, null, 'display_compat', 'none', 'snap-1', null,
  ].map((v, i) => (i in overrides ? overrides[i] : v)))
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
    expect(isSseMergeAllowedForKey(baseKey, 'none', today, SYMBOL_A)).toBe(true)
  })
  it('strict_pit / 历史 as_of / 异 adjustment / 非法 adjustment / unavailable → false', () => {
    expect(isSseMergeAllowedForKey([...baseKey.slice(0, 7), 'strict_pit', 'none', 'snap-1'], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey([...baseKey.slice(0, 6), '2026-12-29', 'display_compat', 'none', 'snap-1'], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey(baseKey, 'forward', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey(baseKey, 'qfq', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey([...baseKey, 'unavailable'], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey([...baseKey, 'stale'], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey(baseKey, 'none', today, '000001.SZ')).toBe(false)
  })
  it('6 维 chartState 维度 strict_pit / 历史 as_of / forward 均拒写', () => {
    expect(isSseMergeAllowedForKey(['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', chartStateDimension(), null, null, null, null], 'none', today, SYMBOL_A)).toBe(true)
    expect(isSseMergeAllowedForKey(['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', chartStateDimension({ 5: 'strict_pit' }), null, null, null, null], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey(['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', chartStateDimension({ 4: '2026-12-29' }), null, null, null, null], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey(['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', chartStateDimension({ 6: 'forward' }), 'none', null, null, null], 'none', today, SYMBOL_A)).toBe(false)
  })
  it('P1-B：cs 与 PIT 尾部并存冲突（历史 as_of / strict_pit 尾）→ false', () => {
    const csHead = ['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', chartStateDimension()]
    expect(isSseMergeAllowedForKey([...csHead, '2026-12-29', 'display_compat', 'none', 'snap-1'], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey([...csHead, null, 'strict_pit', 'none', 'snap-1'], 'none', today, SYMBOL_A)).toBe(false)
    expect(isSseMergeAllowedForKey([...csHead, null, 'display_compat', 'none', 'snap-1'], 'none', today, SYMBOL_A)).toBe(true)
  })
})

describe('P2-2 深冻结缓存 0 字节污染实证', () => {
  const cases: { name: string; extra: Record<string, unknown>; tail?: readonly unknown[] }[] = [
    { name: 'strict_pit 缓存', extra: { share_asof_mode: 'strict_pit', adjustment: 'none', as_of: null, context_status: 'verified', stale: false } },
    { name: '历史 as_of 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'none', as_of: '2026-12-29', context_status: 'verified', stale: false } },
    { name: 'stale 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'none', as_of: null, context_status: 'verified', stale: true } },
    { name: 'context_status=unavailable 缓存', extra: { share_asof_mode: 'display_compat', adjustment: 'none', as_of: null, context_status: 'unavailable', stale: false } },
  ]

  for (const c of cases) {
    it(`${c.name}（6 维 legacy 键带显式 PIT data）收到 SSE tick 后零请求、零引用变更`, async () => {
      const key = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
      const frozen = makeDaily(SYMBOL_A, 20, c.extra)
      client.setQueryData(key, frozen)
      const latestFrozen = deepFreeze({
        symbol: SYMBOL_A, row: { date: '2026-12-30', close: 20 },
        ...c.extra,
      })
      client.setQueryData(QK.klineLatest(SYMBOL_A), latestFrozen)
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

  it('P1-A：仅 6 维 legacy 键 data 异 adjustment(forward) → latest 照常发起，回包 none 时全缓存 0 字节污染', async () => {
    const key = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const frozen = makeDaily(SYMBOL_A, 20, {
      share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(key, frozen)
    const latestFrozen = deepFreeze({
      symbol: SYMBOL_A, row: { date: '2026-12-30', close: 20 },
      share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(QK.klineLatest(SYMBOL_A), latestFrozen)
    setFocusSymbol(SYMBOL_A)
    await act(async () => {
      root.render(h(QueryClientProvider, { client }, h(HookRunner)))
    })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_100_000)
    expect(latestState.calls).toHaveLength(1)
    await resolveLatest(21.11)
    // latestAdjustment=none 与 forward 缓存异口径 → latestKey 不写回、K 线缓存 0 字节改动
    expect(client.getQueryData(key)).toBe(frozen)
    expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBe(latestFrozen)
    expect(client.getQueryData<any>(key)?.rows.at(-1)?.close).toBe(20)
  })

  it('6 维 chartState strict_pit / 历史 as_of / forward 缓存：forward 为潜在候选照常发起 latest，回包 none 时三缓存 0 字节污染', async () => {
    const csStrict = chartStateDimension({ 5: 'strict_pit' })
    const csHistory = chartStateDimension({ 4: '2026-12-29' })
    const csForward = chartStateDimension({ 6: 'forward' })
    const keys = [csStrict, csHistory, csForward].map(cs =>
      ['kline', SYMBOL_A, '2026-12-01', '2026-12-31', '', cs] as const,
    )
    const frozen = makeDaily(SYMBOL_A, 20)
    keys.forEach(k => client.setQueryData(k, frozen))
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_150_000)
    // P1-C(a)：cs-forward 键是 forward 口径潜在候选 → latest 照常发起
    expect(latestState.calls).toHaveLength(1)
    await resolveLatest(21.11)
    // 回包 adjustment=none 与 cs-forward 异口径 → 三缓存 0 字节改动
    keys.forEach(k => expect(client.getQueryData(k)).toBe(frozen))
    expect(client.getQueryData<any>(QK.klineLatest(SYMBOL_A))?.row?.close).toBe(21.11)
  })

  it('同股多缓存共存：仅更新合法 display_compat/none，strict_pit/forward 冻结 0 字节', async () => {
    const legalKey = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const strictKey = [...legalKey, null, 'strict_pit', 'none', 'snap-1']
    const forwardKey = [...legalKey, null, 'display_compat', 'forward', 'snap-1']
    const legal = makeDaily(SYMBOL_A, 20, {
      share_asof_mode: 'display_compat', adjustment: 'none', as_of: null,
      context_status: 'verified', stale: false,
    })
    const strict = makeDaily(SYMBOL_A, 30, {
      share_asof_mode: 'strict_pit', adjustment: 'none', as_of: null,
      context_status: 'verified', stale: false,
    })
    const forward = makeDaily(SYMBOL_A, 40, {
      share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(legalKey, legal)
    client.setQueryData(strictKey, strict)
    client.setQueryData(forwardKey, forward)
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_180_000)
    expect(latestState.calls).toHaveLength(1)
    await resolveLatest(21.11)
    expect(client.getQueryData<any>(legalKey)?.rows.at(-1)?.close).toBe(21.11)
    expect(client.getQueryData(strictKey)).toBe(strict)
    expect(client.getQueryData(forwardKey)).toBe(forward)
  })

  it('latest 返回 forward 不得写进 none 缓存；latest 自身 strict_pit/stale/unavailable 拒收', async () => {
    const noneKey = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const forwardKey = [...noneKey, null, 'display_compat', 'forward', 'snap-1']
    const none = makeDaily(SYMBOL_A, 20, {
      share_asof_mode: 'display_compat', adjustment: 'none', as_of: null,
      context_status: 'verified', stale: false,
    })
    const forward = makeDaily(SYMBOL_A, 40, {
      share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(noneKey, none)
    client.setQueryData(forwardKey, forward)
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_210_000)
    await resolveLatest(41.11, { adjustment: 'forward' })
    expect(client.getQueryData<any>(forwardKey)?.rows.at(-1)?.close).toBe(41.11)
    expect(client.getQueryData(noneKey)).toBe(none)
  })

  it('P1-C：仅 forward 缓存（无 none）→ SSE 正常发起 latest，forward 回包合并且 latestKey 原样写回零注入', async () => {
    const forwardKey = [...QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null), null, 'display_compat', 'forward', 'snap-1']
    const forward = makeDaily(SYMBOL_A, 40, {
      share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(forwardKey, forward)
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_220_000)
    expect(latestState.calls).toHaveLength(1)
    const payload = await resolveLatest(41.11, { adjustment: 'forward' })
    expect(client.getQueryData<any>(forwardKey)?.rows.at(-1)?.close).toBe(41.11)
    // latestKey 原样写回响应对象：同引用 + 零注入字段
    expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBe(payload)
    expect(Object.keys(client.getQueryData<object>(QK.klineLatest(SYMBOL_A)) ?? {})).toEqual(Object.keys(payload))
  })

  it('P1-C：仅 forward 缓存 → none 回包时 forward 缓存 0 字节污染且 latestKey 原样写回', async () => {
    const forwardKey = [...QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null), null, 'display_compat', 'forward', 'snap-1']
    const forward = makeDaily(SYMBOL_A, 40, {
      share_asof_mode: 'display_compat', adjustment: 'forward', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(forwardKey, forward)
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_230_000)
    expect(latestState.calls).toHaveLength(1)
    const payload = await resolveLatest(21.11)
    expect(client.getQueryData(forwardKey)).toBe(forward)
    expect(client.getQueryData<any>(forwardKey)?.rows.at(-1)?.close).toBe(40)
    // currentLatest 无显式 adjustment → latestKey 原样写回响应对象（零注入）
    expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBe(payload)
  })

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

describe('P3-1 变异锁定与 P3-2 复权防混价', () => {
  it('P3-1/M3：仅 legacy K 线缓存带脏 PIT data（klineLatest 干净缺席）→ 0 请求、0 字节污染', async () => {
    const key = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const dirtyExtras = [
      { share_asof_mode: 'strict_pit', adjustment: 'none', as_of: null, context_status: 'verified', stale: false },
      { share_asof_mode: 'display_compat', adjustment: 'none', as_of: '2026-12-29', context_status: 'verified', stale: false },
      { share_asof_mode: 'display_compat', adjustment: 'none', as_of: null, context_status: 'verified', stale: true },
      { share_asof_mode: 'display_compat', adjustment: 'none', as_of: null, context_status: 'unavailable', stale: false },
    ]
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    let ts = 1_792_000_300_000
    for (const extra of dirtyExtras) {
      ts += 1000
      const frozen = makeDaily(SYMBOL_A, 20, extra)
      // 每轮清键重置，保证 setQueryData 后缓存引用即 frozen 本体（结构共享不改写引用）
      client.removeQueries({ queryKey: key })
      client.setQueryData(key, frozen)
      await tick(ts)
      // 数据层校验被删（M3）时此处会发起请求并被合并 → 双重红灯
      if (latestState.calls.length > 0) await resolveLatest(21.11)
      expect(latestState.calls).toHaveLength(0)
      expect(client.getQueryData(key)).toBe(frozen)
      expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBeUndefined()
    }
  })

  it('P3-1/M7：干净 legacy 缓存放行后，latest 回包自身 strict_pit/stale/unavailable/历史 as_of → 0 写入', async () => {
    const key = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const clean = makeDaily(SYMBOL_A, 20)
    client.setQueryData(key, clean)
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    const dirtyPayloads = [
      { share_asof_mode: 'strict_pit' },
      { stale: true },
      { context_status: 'unavailable' },
      { as_of: '2026-12-29' },
    ]
    let ts = 1_792_000_400_000
    for (const extra of dirtyPayloads) {
      ts += 1000
      await tick(ts)
      expect(latestState.calls).toHaveLength(1)
      await resolveLatest(21.11, extra)
      // latest 自身 PIT 校验被删（M7）时 strict_pit 回包会写缓存与 latestKey → 双重红灯
      expect(client.getQueryData(key)).toBe(clean)
      expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBeUndefined()
    }
  })

  it('P3-2：latest 未回显 adjustment（缺省前复权）→ legacy 无显式声明缓存正常更新，显式 none PIT 缓存 0 字节污染', async () => {
    const legacyKey = QK.kline(SYMBOL_A, '2026-12-01', '2026-12-31', '', null)
    const pitNoneKey = [...legacyKey, null, 'display_compat', 'none', 'snap-1']
    const legacy = makeDaily(SYMBOL_A, 20)
    const pitNone = makeDaily(SYMBOL_A, 30, {
      share_asof_mode: 'display_compat', adjustment: 'none', as_of: null,
      context_status: 'verified', stale: false,
    })
    client.setQueryData(legacyKey, legacy)
    client.setQueryData(pitNoneKey, pitNone)
    setFocusSymbol(SYMBOL_A)
    await act(async () => { root.render(h(QueryClientProvider, { client }, h(HookRunner))) })
    act(() => currentEs().emitOpen())
    await tick(1_792_000_500_000)
    expect(latestState.calls).toHaveLength(1)
    // 完全不含 adjustment 字段的回包 = 真实后端缺省前复权行为
    const payload = await resolveLatestRaw({
      symbol: SYMBOL_A,
      row: { date: '2026-12-30', open: 21.11, high: 21.11, low: 21.11, close: 21.11, volume: 1000 },
    })
    // legacy 无显式声明缓存（同为缺省前复权口径）正常合并
    expect(client.getQueryData<any>(legacyKey)?.rows.at(-1)?.close).toBe(21.11)
    // 显式声明 adjustment:'none'（原始价）的 PIT 缓存 fail-closed 0 字节污染
    expect(client.getQueryData(pitNoneKey)).toBe(pitNone)
    expect(client.getQueryData(QK.klineLatest(SYMBOL_A))).toBe(payload)
  })
})

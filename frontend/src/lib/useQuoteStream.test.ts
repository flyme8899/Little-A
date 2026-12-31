// @vitest-environment jsdom
/**
 * Item 153 ★B2 / Item 155：useQuoteStream 断线重连契约、数据恢复态正交分离与同交易日防回退绿灯契约。
 *
 * 当前已具备契约（绿灯实测）：
 * - onerror → 立即 reconnecting 并关闭旧 EventSource；第 3 次连续失败才弹 1 次 error toast（到阈值前不弹、锁存不刷屏、重连成功后重置）。
 * - onopen → 归零 failCount、复位 toastFired、置 connected；指数退避 base*2^(n-1) 且上限 60_000ms。
 * - cleanup / 停用 Hook → 关闭当前 ES、取消待执行重连定时器、置 disconnected。
 * - quotes_updated → 按 enabled 与 sseRefreshPages 过滤 SSE_INVALIDATE_PREFIXES（quote-status 始终刷新，watchlist-enriched 不误伤 watchlist）；
 *   焦点股 klineDailyLatest 合并受 _focusSymbol === symbol 守卫（切走焦点后迟到的旧焦点响应不写入）。
 *
 * Item 155 B2 修复契约（本文件绿灯断言）：
 * - 连接态 `useQuoteStreamStatus` 与数据恢复态 `useQuoteStreamDataStatus` 正交：首次建连 idle → 首条有效 ts 后 fresh；
 *   断线后重连 onopen 为 connected + recovering，仅当收到 ts > lastAcceptedTs（或无历史水线时合法正数 ts）的有效包才转 fresh。
 * - 旧包/重复包（ts <= lastAcceptedTs）与畸形/缺 ts/非有限/<=0 包一律拒收：不失效缓存、不拉 latest、不转 fresh、不抛异常。
 * - 聚焦股 latest 拉取带单调 gen + eventTs + symbol 守卫，乱序迟到旧响应不写回缓存；mergeLatestKlineRow 带同日版本守卫。
 * - 新鲜度阈值 τ = 待定（产品未定义，本文件不以任何 ms 数值充当 τ；5000ms 级数值仅来自产品 getQueryConfig().sse.reconnectDelay 退避参数）。
 *
 * 真实浏览器 SSE 握手、TCP/网络层断线恢复、跨标签订阅与真实退避计时 = [真实浏览器/Playwright 证据缺口]，jsdom 不宣称覆盖。
 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { pushAlertToasts } from '@/components/AlertToast'
import { feedReviewEvent } from '@/lib/reviewStore'
import {
  D0,
  D1,
  PRICE_A,
  PRICE_B,
  SYMBOL_A,
  SYMBOL_B,
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
} from '@/test/item153SyntheticTestKit'
import { QK } from './queryKeys'
import { getQueryConfig } from './useQueryConfig'
import type { KlineDailyLatestResponse, KlineDailyResponse, StrategyAlertEvent } from './api'

const latestState = vi.hoisted(() => ({
  calls: [] as {
    symbol: string
    resolve: (v: unknown) => void
    reject: (e?: unknown) => void
  }[],
}))

vi.mock('@/lib/api', () => ({
  api: {
    klineDailyLatest: (symbol: string) =>
      new Promise((resolve, reject) => {
        latestState.calls.push({ symbol, resolve, reject })
      }),
  },
}))
vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))
vi.mock('@/components/AlertToast', () => ({ pushAlertToasts: vi.fn() }))
vi.mock('@/lib/reviewStore', () => ({ feedReviewEvent: vi.fn() }))

import { useQuoteStream, useQuoteStreamStatus, useQuoteStreamDataStatus, setFocusSymbol, clearFocusSymbol } from './useQuoteStream'

function HookRunner(props: {
  enabled: boolean
  pages?: Record<string, boolean>
  onAlert?: (alerts: StrategyAlertEvent[]) => void
}) {
  useQuoteStream(props.enabled, props.pages, props.onAlert)
  return null
}

function StreamView(props: {
  client: QueryClient
  running: boolean
  enabled: boolean
  pages?: Record<string, boolean>
  onAlert?: (alerts: StrategyAlertEvent[]) => void
}) {
  const status = useQuoteStreamStatus()
  const dataStatus = useQuoteStreamDataStatus()
  return h(QueryClientProvider, { client: props.client },
    h('output', { 'data-testid': 'stream-status' }, status),
    h('output', { 'data-testid': 'data-status' }, dataStatus),
    props.running
      ? h(HookRunner, { enabled: props.enabled, pages: props.pages, onAlert: props.onAlert })
      : null,
  )
}

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>
let esRegistry: ReturnType<typeof createFakeEventSourceRegistry>

function statusText(): string {
  return host.querySelector('[data-testid="stream-status"]')?.textContent ?? ''
}

function dataStatusText(): string {
  return host.querySelector('[data-testid="data-status"]')?.textContent ?? ''
}

type RawListener = (ev: Event) => void

/** 直接向当前 ES 的 quotes_updated 监听器派发原始事件（覆盖缺失 data / 非法 JSON / 对象 NaN 等载荷） */
function emitRawQuotes(es: unknown, ev: Event) {
  const map = (es as { listeners: Map<string, Set<RawListener>> }).listeners
  for (const fn of [...(map.get('quotes_updated') ?? [])]) fn(ev)
}

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
    })
  }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function renderStream(props: Partial<Parameters<typeof StreamView>[0]> = {}) {
  await act(async () => {
    root.render(h(StreamView, {
      client,
      running: true,
      enabled: true,
      ...props,
    }))
  })
}

function seedDailyA(close: number): string {
  const key = QK.kline(SYMBOL_A, '2026-12-01', D1, '')
  client.setQueryData<KlineDailyResponse>(key, {
    symbol: SYMBOL_A,
    name: '标的甲',
    rows: [{ date: D1, open: close, high: close, low: close, close, volume: 1000 }],
  })
  return key.join('\u0000')
}

function readDailyALastClose(): number | undefined {
  return client.getQueryData<KlineDailyResponse>(QK.kline(SYMBOL_A, '2026-12-01', D1, ''))?.rows.at(-1)?.close
}

async function resolveLatestAt(index: number, row: { date: string; close: number }) {
  const call = latestState.calls[index]
  expect(call, `latest call #${index} pending`).toBeTruthy()
  latestState.calls.splice(index, 1)
  const payload: KlineDailyLatestResponse = {
    symbol: call.symbol,
    source: 'live',
    row: {
      date: row.date,
      open: row.close,
      high: row.close,
      low: row.close,
      close: row.close,
      volume: 1000,
    },
  }
  await act(async () => { call.resolve(payload) })
  await settle()
}

function isInvalidated(key: readonly unknown[]): boolean {
  return client.getQueryCache().find({ queryKey: key })?.state.isInvalidated ?? false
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
    expect(esRegistry.nonLocalUrls).toEqual([])
  } finally {
    // 即使上方断言失败也无条件还原焦点态、定时器与全局 stub
    clearFocusSymbol()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('B2 当前契约：onerror→reconnecting、3 次失败 toast 锁存、onopen 归零 failCount、60s 退避上限、cleanup 断连', async () => {
  // 退避基准读产品运行时配置（非新鲜度 τ；τ = 待定）
  const base = getQueryConfig().sse.reconnectDelay
  expect(base).toBeGreaterThan(0)
  expect(base * 16).toBeGreaterThan(60_000)

  await renderStream()
  expect(esRegistry.instances).toHaveLength(1)
  const es0 = esRegistry.instances[0]
  expect(es0.url).toBe('/api/intraday/stream')
  expect(statusText()).toBe('disconnected')

  act(() => es0.emitOpen())
  expect(statusText()).toBe('connected')

  // 第 1 次失败：onerror 关闭旧源、reconnecting、base 退避
  act(() => es0.emitError())
  expect(es0.closed).toBe(true)
  expect(statusText()).toBe('reconnecting')
  await advance(base - 1)
  expect(esRegistry.instances).toHaveLength(1)
  await advance(1)
  expect(esRegistry.instances).toHaveLength(2)

  // 第 2 次连续失败（未 onopen）：退避 base*2，仍不弹 toast
  const es1 = esRegistry.instances[1]
  act(() => es1.emitError())
  expect(statusText()).toBe('reconnecting')
  expect(vi.mocked(toast).mock.calls).toHaveLength(0)
  await advance(2 * base)
  expect(esRegistry.instances).toHaveLength(3)

  // 第 3 次连续失败：弹一次 error toast
  const es2 = esRegistry.instances[2]
  act(() => es2.emitError())
  expect(vi.mocked(toast).mock.calls).toEqual([['实时连接已断开，正在重连…', 'error']])
  await advance(4 * base)
  expect(esRegistry.instances).toHaveLength(4)

  // 第 4 次失败：toast 锁存不再弹
  const es3 = esRegistry.instances[3]
  act(() => es3.emitError())
  expect(vi.mocked(toast).mock.calls).toHaveLength(1)
  await advance(8 * base)
  expect(esRegistry.instances).toHaveLength(5)

  // 第 5 次失败：16*base 超过 60s → 退避被截断为 60s 上限
  const es4 = esRegistry.instances[4]
  act(() => es4.emitError())
  const capped = Math.min(base * 16, 60_000)
  await advance(capped - 1)
  expect(esRegistry.instances).toHaveLength(5)
  await advance(1)
  expect(esRegistry.instances).toHaveLength(6)

  // 重连 onopen：状态 connected 且 failCount/toastFired 归零 → 再失败退避回到 base，满 3 次重新弹 toast
  const es5 = esRegistry.instances[5]
  act(() => es5.emitOpen())
  expect(statusText()).toBe('connected')
  act(() => es5.emitError())
  await advance(base - 1)
  expect(esRegistry.instances).toHaveLength(6)
  await advance(1)
  expect(esRegistry.instances).toHaveLength(7)

  const es6 = esRegistry.instances[6]
  act(() => es6.emitError())
  expect(vi.mocked(toast).mock.calls).toHaveLength(1) // 新周期第 2 次仍不弹
  await advance(2 * base)
  expect(esRegistry.instances).toHaveLength(8)
  const es7 = esRegistry.instances[7]
  act(() => es7.emitError())
  expect(vi.mocked(toast).mock.calls).toHaveLength(2) // 新周期第 3 次重新弹一次

  // cleanup（running=false 仅卸载 Hook 子树）：关闭 ES、取消挂起重连定时器、状态转 disconnected
  await renderStream({ running: false })
  expect(statusText()).toBe('disconnected')
  expect(esRegistry.instances.every(es => es.closed)).toBe(true)
  await advance(120_000)
  expect(esRegistry.instances).toHaveLength(8) // 无残留重连定时器偷跑
})

it('B2 当前契约：quotes_updated 页面前缀过滤/开关门控、焦点股合并与焦点切换守卫、告警与复盘事件路由', async () => {
  const onAlert = vi.fn()
  await renderStream({
    pages: { 'watchlist-enriched': false, 'index-quotes': false },
    onAlert,
  })
  const es = esRegistry.instances[0]
  act(() => es.emitOpen())

  client.setQueryData(['watchlist-enriched', 'x'], { v: 1 })
  client.setQueryData(['watchlist'], { v: 1 })
  client.setQueryData(QK.quoteStatus, { v: 1 })
  client.setQueryData(['index-quotes'], { v: 1 })
  client.setQueryData(['screener-cached', 'k'], { v: 1 })
  client.setQueryData(['limit-ladder'], { v: 1 })

  // 真实 quotes_updated 载荷字段 {ts, symbol_count}（后端 intraday.py）
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_000_000, symbol_count: 5200 }))
  await settle()
  expect(isInvalidated(['watchlist-enriched', 'x'])).toBe(false) // pages 显式 false
  expect(isInvalidated(['index-quotes'])).toBe(false)
  expect(isInvalidated(QK.quoteStatus)).toBe(true) // quote-status 始终刷新
  expect(isInvalidated(['watchlist'])).toBe(false) // 精确前缀不误伤列表 key

  act(() => es.emitNamed('strategy_results_updated', { ts: 1_792_000_000_100 }))
  await settle()
  expect(isInvalidated(['screener-cached', 'k'])).toBe(true)

  act(() => es.emitNamed('depth_updated', {}))
  await settle()
  expect(isInvalidated(['limit-ladder'])).toBe(true)

  // strategy_alert / review_progress 不受 enabled=false 影响；quotes_updated 在 enabled=false 时直接忽略
  await renderStream({ enabled: false, onAlert })
  client.setQueryData(['watchlist-enriched', 'y'], { v: 1 })
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_000_200, symbol_count: 5200 }))
  await settle()
  expect(isInvalidated(['watchlist-enriched', 'y'])).toBe(false)

  const strategyEvent = {
    uid: 'u1', rule_id: 'r1', symbol: SYMBOL_A, message: '合成策略告警', source: 'strategy', ts: 1_792_000_000_300,
  } as unknown as StrategyAlertEvent
  act(() => es.emitNamed('strategy_alert', { alerts: [strategyEvent] }))
  expect(onAlert).toHaveBeenCalledTimes(1)
  expect(vi.mocked(pushAlertToasts)).toHaveBeenCalledTimes(1)

  act(() => es.emitNamed('strategy_alert', { alerts: [{ ...strategyEvent, source: 'depth', message: '合成五档接管' }] }))
  expect(vi.mocked(toast)).toHaveBeenCalledWith('合成五档接管', 'success')

  act(() => es.emitNamed('review_progress', { type: 'meta', as_of: D1 }))
  expect(vi.mocked(feedReviewEvent)).toHaveBeenCalledWith({ type: 'meta', as_of: D1 })

  // 焦点股合并正对照 + 焦点切走后的迟到响应守卫
  const aKey = QK.kline(SYMBOL_A, '2026-12-01', D1, '')
  seedDailyA(20)
  setFocusSymbol(SYMBOL_A)
  await renderStream({ enabled: true, onAlert })
  const esActive = esRegistry.instances[esRegistry.instances.length - 1]
  act(() => esActive.emitNamed('quotes_updated', { ts: 1_792_000_000_400, symbol_count: 5200 }))
  await settle()
  expect(latestState.calls.map(c => c.symbol)).toEqual([SYMBOL_A])

  // 焦点切到 B 后才释放 A 的 latest → 不得写入 A 缓存
  setFocusSymbol(SYMBOL_B)
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  expect(client.getQueryData<KlineDailyResponse>(aKey)?.rows.at(-1)?.close).toBe(20)

  // 焦点回到 A → 正常合并同日行
  setFocusSymbol(SYMBOL_A)
  act(() => esActive.emitNamed('quotes_updated', { ts: 1_792_000_000_500, symbol_count: 5200 }))
  await settle()
  expect(latestState.calls.map(c => c.symbol)).toEqual([SYMBOL_A])
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  expect(client.getQueryData<KlineDailyResponse>(aKey)?.rows.at(-1)?.close).toBe(PRICE_A)
})

it('B2 达标：首次建连不误报恢复，重连 onopen connected+recovering，旧包拒收仅单调新包转 fresh', async () => {
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20)
  await renderStream()
  const base = getQueryConfig().sse.reconnectDelay
  const es0 = esRegistry.instances[0]

  // 首次正常建连：connected + idle，不弹恢复中提示
  expect(dataStatusText()).toBe('idle')
  act(() => es0.emitOpen())
  expect(statusText()).toBe('connected')
  expect(dataStatusText()).toBe('idle')

  // 断线前首条有效 ts 推进水位 → fresh，并合并同日最新价 21.11
  const t0 = 1_792_000_001_000
  act(() => es0.emitNamed('quotes_updated', { ts: t0, symbol_count: 5200 }))
  expect(dataStatusText()).toBe('fresh')
  await settle()
  await resolveLatestAt(0, { date: D1, close: 21.11 })
  expect(readDailyALastClose()).toBe(21.11)

  // 断线 → 重连握手成功：connected 但 recovering
  act(() => es0.emitError())
  expect(statusText()).toBe('reconnecting')
  await advance(base)
  const es1 = esRegistry.instances[1]
  act(() => es1.emitOpen())
  expect(statusText()).toBe('connected')
  expect(dataStatusText()).toBe('recovering')
  expect(readDailyALastClose()).toBe(21.11)
  expect(latestState.calls).toHaveLength(0)

  // 重连后旧包（ts == lastAcceptedTs）与更旧包（ts < lastAcceptedTs）一律拒收
  client.setQueryData(['watchlist-enriched', 'probe'], { v: 1 })
  act(() => {
    es1.emitNamed('quotes_updated', { ts: t0, symbol_count: 5200 })
    es1.emitNamed('quotes_updated', { ts: t0 - 500, symbol_count: 5200 })
  })
  await settle()
  expect(dataStatusText()).toBe('recovering')
  expect(statusText()).toBe('connected')
  expect(isInvalidated(['watchlist-enriched', 'probe'])).toBe(false)
  expect(latestState.calls).toHaveLength(0)
  expect(readDailyALastClose()).toBe(21.11)

  // 严格推进的新包（ts > lastAcceptedTs）才转 fresh 并派发刷新
  act(() => es1.emitNamed('quotes_updated', { ts: t0 + 1000, symbol_count: 5200 }))
  expect(dataStatusText()).toBe('fresh')
  expect(isInvalidated(['watchlist-enriched', 'probe'])).toBe(true)
  await settle()
  expect(latestState.calls).toHaveLength(1)
  await resolveLatestAt(0, { date: D1, close: PRICE_B })
  expect(readDailyALastClose()).toBe(PRICE_B)
  expect(dataStatusText()).toBe('fresh')

  // 跨日更早日期即使 ts 推进仍被 mergeLatestKlineRow 跨日守卫拒写
  act(() => es1.emitNamed('quotes_updated', { ts: t0 + 2000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D0, close: 9.99 })
  expect(readDailyALastClose()).toBe(PRICE_B)
})

it('B2 达标：断线前无历史水线时重连后首条合法正数 ts 即视为推进', async () => {
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20)
  await renderStream()
  const base = getQueryConfig().sse.reconnectDelay
  const es0 = esRegistry.instances[0]
  act(() => es0.emitOpen())
  act(() => es0.emitError()) // 从未收到任何 quotes_updated（lastAcceptedTs === null）
  await advance(base)
  const es1 = esRegistry.instances[1]
  act(() => es1.emitOpen())
  expect(statusText()).toBe('connected')
  expect(dataStatusText()).toBe('recovering')

  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_009_999, symbol_count: 5200 }))
  expect(dataStatusText()).toBe('fresh')
  await settle()
  await resolveLatestAt(0, { date: D1, close: PRICE_B })
  expect(readDailyALastClose()).toBe(PRICE_B)
})

it('B2 达标：并发/乱序聚焦股拉取代次守卫丢弃迟到 gen1（11.11），缓存稳定保持 gen2（22.22）', async () => {
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20)
  await renderStream()
  act(() => esRegistry.instances[0].emitOpen())

  // gen1（ts 较小，将返回 11.11）挂起不释放
  act(() => esRegistry.instances[0].emitNamed('quotes_updated', { ts: 1_792_000_010_000, symbol_count: 5200 }))
  expect(latestState.calls).toHaveLength(1)
  // gen2（ts 更大）随后发出且先完成：两条独立在途请求不被 fetchQuery 同 key 去重吞并
  act(() => esRegistry.instances[0].emitNamed('quotes_updated', { ts: 1_792_000_011_000, symbol_count: 5200 }))
  expect(latestState.calls).toHaveLength(2)

  await resolveLatestAt(1, { date: D1, close: PRICE_B }) // gen2 → 22.22
  expect(readDailyALastClose()).toBe(PRICE_B)

  // 迟到 gen1 → 11.11 不得写回 kline 缓存或 klineLatest 缓存
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  expect(readDailyALastClose()).toBe(PRICE_B)
  expect(client.getQueryData<KlineDailyLatestResponse>(QK.klineLatest(SYMBOL_A))?.row?.close).toBe(PRICE_B)
})

it('B2 达标：畸形/缺 data/NaN/ts<=0 载荷零异常拒收 + enabled=false 门控 + unmount 全量重置', async () => {
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20)
  await renderStream()
  const base = getQueryConfig().sse.reconnectDelay
  const es0 = esRegistry.instances[0]
  act(() => es0.emitOpen())
  act(() => es0.emitNamed('quotes_updated', { ts: 1_792_000_020_000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: 21.11 })
  act(() => es0.emitError())
  await advance(base)
  const es1 = esRegistry.instances[1]
  act(() => es1.emitOpen())
  expect(dataStatusText()).toBe('recovering')
  client.setQueryData(['watchlist-enriched', 'guard'], { v: 1 })

  // recovering 下所有畸形载荷均不得抛错、不得转 fresh、不得失效缓存或触发拉取
  expect(() => act(() => {
    emitRawQuotes(es1, new Event('quotes_updated')) // 缺失 data
    for (const data of [
      '', 'not-json', '{"ts":NaN}', '{"ts":', 'null', '123', 'true', '[]', '{}',
      '{"ts":null}', '{"ts":"1792000021000"}', '{"ts":0}', '{"ts":-100}',
    ]) {
      emitRawQuotes(es1, new MessageEvent('quotes_updated', { data }))
    }
    emitRawQuotes(es1, new MessageEvent('quotes_updated', { data: { ts: NaN } }))
    emitRawQuotes(es1, new MessageEvent('quotes_updated', { data: { ts: Infinity } }))
    emitRawQuotes(es1, new MessageEvent('quotes_updated', { data: null }))
  })).not.toThrow()
  await settle()
  expect(dataStatusText()).toBe('recovering')
  expect(isInvalidated(['watchlist-enriched', 'guard'])).toBe(false)
  expect(latestState.calls).toHaveLength(0)
  expect(readDailyALastClose()).toBe(21.11)

  // enabled=false 门控：即便合法新 ts 也不消费（不推进水位、不转 fresh）
  await renderStream({ enabled: false })
  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_021_000, symbol_count: 5200 }))
  await settle()
  expect(dataStatusText()).toBe('recovering')
  expect(isInvalidated(['watchlist-enriched', 'guard'])).toBe(false)
  expect(latestState.calls).toHaveLength(0)
  await renderStream({ enabled: true })
  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_021_000, symbol_count: 5200 }))
  expect(dataStatusText()).toBe('fresh') // 门控期间未污染水位，启用后同 ts 仍可推进

  // unmount / 重新挂载：连接态、数据恢复态、断线标记与水线全部复位
  await act(async () => root.unmount())
  expect(es1.closed).toBe(true)
  root = createRoot(host)
  await renderStream()
  expect(statusText()).toBe('disconnected')
  expect(dataStatusText()).toBe('idle')
  const esNew = esRegistry.instances.at(-1)!
  act(() => esNew.emitOpen())
  expect(statusText()).toBe('connected')
  expect(dataStatusText()).toBe('idle') // 未残留曾断线标记
  // 旧 ts 在新挂载实例中视为首条正数 ts（水线已清空）
  act(() => esNew.emitNamed('quotes_updated', { ts: 1_792_000_020_000, symbol_count: 5200 }))
  expect(dataStatusText()).toBe('fresh')
})

// ===== 独立「连接恢复 vs 数据恢复」新鲜度契约校验器（不依赖被测 hook 内部实现） =====
interface B2AuditPacket {
  seq: number
  eventTime: string
  close: number
}
interface B2DataFreshnessAuditInput {
  conn: 'connected' | 'reconnecting' | 'disconnected'
  dataFreshClaimed: boolean
  receivedFreshSinceOpen: boolean
  appliedInOrder: B2AuditPacket[]
}

function assertB2DataFreshnessContract(s: B2DataFreshnessAuditInput): void {
  if (s.dataFreshClaimed && !s.receivedFreshSinceOpen) {
    throw new Error('B2_CONTRACT_PREMATURE_DATA_FRESH: 未收到连接后新鲜数据包即宣称行情最新')
  }
  let maxSeq = -Infinity
  let maxEventTime = ''
  for (const p of s.appliedInOrder) {
    if (p.seq <= maxSeq) {
      throw new Error(`B2_CONTRACT_STALE_SEQ_APPLIED: seq=${p.seq} 在已见最大 seq=${maxSeq} 之后被重复采纳/覆盖`)
    }
    if (maxEventTime && p.eventTime < maxEventTime) {
      throw new Error(`B2_CONTRACT_TIME_REGRESSED: event_time=${p.eventTime} 早于已采纳 ${maxEventTime}`)
    }
    maxSeq = p.seq
    if (p.eventTime > maxEventTime) maxEventTime = p.eventTime
  }
}

it('B2 独立校验器 + 故障注入：过早宣称数据最新、旧序号覆盖、时间倒退、重复序号均被捕获', async () => {
  const t1 = `${D1}T09:31:00+08:00`
  const t2 = `${D1}T10:15:00+08:00`
  const outcomes: { caseId: string; kind: 'assertion_caught' | 'unexpected_error' | 'not_caught'; detail: string }[] = []
  const runNegative = (caseId: string, fn: () => void) => {
    try {
      fn()
      outcomes.push({ caseId, kind: 'not_caught', detail: 'validator passed a violating trace' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      outcomes.push({
        caseId,
        kind: err instanceof Error && msg.startsWith('B2_CONTRACT_') ? 'assertion_caught' : 'unexpected_error',
        detail: msg,
      })
    }
  }

  // 纯契约夹具故障注入（不依赖产品代码）
  runNegative('premature-fresh-on-handshake', () => {
    assertB2DataFreshnessContract({
      conn: 'connected', dataFreshClaimed: true, receivedFreshSinceOpen: false, appliedInOrder: [],
    })
  })
  runNegative('stale-seq-10-overwrites-seq-20', () => {
    assertB2DataFreshnessContract({
      conn: 'connected', dataFreshClaimed: true, receivedFreshSinceOpen: true,
      appliedInOrder: [{ seq: 20, eventTime: t2, close: PRICE_B }, { seq: 10, eventTime: t1, close: PRICE_A }],
    })
  })
  runNegative('duplicate-same-seq-reapplied', () => {
    assertB2DataFreshnessContract({
      conn: 'connected', dataFreshClaimed: true, receivedFreshSinceOpen: true,
      appliedInOrder: [{ seq: 20, eventTime: t2, close: PRICE_B }, { seq: 20, eventTime: t2, close: PRICE_A }],
    })
  })
  runNegative('event-time-regression-despite-higher-seq', () => {
    assertB2DataFreshnessContract({
      conn: 'connected', dataFreshClaimed: true, receivedFreshSinceOpen: true,
      appliedInOrder: [{ seq: 20, eventTime: t2, close: PRICE_B }, { seq: 21, eventTime: t1, close: PRICE_A }],
    })
  })

  // 真实产品修复后轨迹接入同一独立校验器：握手未收新包时 dataFreshClaimed=false 合法；旧包未写入 appliedInOrder
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20)
  await renderStream()
  const base = getQueryConfig().sse.reconnectDelay
  act(() => esRegistry.instances[0].emitOpen())
  act(() => esRegistry.instances[0].emitNamed('quotes_updated', { ts: 1_792_000_001_000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: 20 })
  act(() => esRegistry.instances[0].emitError())
  await advance(base)
  const es1 = esRegistry.instances[1]
  act(() => es1.emitOpen()) // 握手成功但尚未收到恢复后新鲜包

  const liveHandshakeAudit: B2DataFreshnessAuditInput = {
    conn: statusText() as B2DataFreshnessAuditInput['conn'],
    dataFreshClaimed: dataStatusText() === 'fresh',
    receivedFreshSinceOpen: false,
    appliedInOrder: [],
  }
  expect(liveHandshakeAudit.dataFreshClaimed).toBe(false)
  expect(() => assertB2DataFreshnessContract(liveHandshakeAudit)).not.toThrow()

  // 旧包 ts=1_792_000_001_000（侧记 seq=12）被拒收；新包 ts=1_792_000_002_000（侧记 seq=20）被采纳
  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_001_000, symbol_count: 5200 }))
  await settle()
  expect(latestState.calls).toHaveLength(0)
  const realApplied: B2AuditPacket[] = []
  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_002_000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: PRICE_B })
  realApplied.push({ seq: 20, eventTime: t2, close: readDailyALastClose()! })
  expect(realApplied.map(p => p.close)).toEqual([PRICE_B])
  expect(() => assertB2DataFreshnessContract({
    conn: statusText() as B2DataFreshnessAuditInput['conn'],
    dataFreshClaimed: dataStatusText() === 'fresh',
    receivedFreshSinceOpen: true,
    appliedInOrder: realApplied,
  })).not.toThrow()

  // 正对照 1：独立参考模型（open 不清 lastSeq；旧包拒收；仅新包到达后才标数据恢复）
  const cleanAudit: B2DataFreshnessAuditInput = {
    conn: 'connected', dataFreshClaimed: true, receivedFreshSinceOpen: true,
    appliedInOrder: [{ seq: 21, eventTime: `${D1}T10:16:00+08:00`, close: 23.33 }],
  }
  expect(() => assertB2DataFreshnessContract(cleanAudit)).not.toThrow()

  // 正对照 2：连接恢复但仍在等首包（dataFreshClaimed=false）对契约是合法的
  expect(() => assertB2DataFreshnessContract({
    conn: 'connected', dataFreshClaimed: false, receivedFreshSinceOpen: false, appliedInOrder: [],
  })).not.toThrow()

  expect(outcomes).toHaveLength(4)
  expect(outcomes.every(o => o.kind === 'assertion_caught')).toBe(true)
})

it('B2 R2 边界：latest 抛错 / row=null / 跨日旧日期 / symbol 不一致均静默安全且不污染 klineLatest 与 kline 缓存', async () => {
  setFocusSymbol(SYMBOL_A)
  seedDailyA(22.22)
  client.setQueryData<KlineDailyLatestResponse>(QK.klineLatest(SYMBOL_A), {
    symbol: SYMBOL_A, source: 'live', row: { date: D1, open: 22.22, high: 22.22, low: 22.22, close: 22.22, volume: 1000 },
  })
  await renderStream()
  act(() => esRegistry.instances[0].emitOpen())
  const es = esRegistry.instances[0]

  // 1) 请求抛错：catch 静默吞掉，缓存与恢复状态不受污染
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_050_001, symbol_count: 5200 }))
  await settle()
  expect(latestState.calls).toHaveLength(1)
  const failed = latestState.calls.splice(0, 1)[0]
  await act(async () => { failed.reject(new Error('synthetic latest network error')) })
  await settle()
  expect(readDailyALastClose()).toBe(22.22)
  expect(client.getQueryData<KlineDailyLatestResponse>(QK.klineLatest(SYMBOL_A))?.row?.close).toBe(22.22)
  expect(dataStatusText()).toBe('fresh')

  // 2) row: null：不写缓存
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_050_002, symbol_count: 5200 }))
  await settle()
  await act(async () => { latestState.calls.splice(0, 1)[0].resolve({ symbol: SYMBOL_A, row: null, source: 'none' }) })
  await settle()
  expect(readDailyALastClose()).toBe(22.22)

  // 3) 跨日旧日期行（D0 < 已缓存 D1）：kline 与 klineLatest 双双保持 D1=22.22，绝不部分覆写
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_050_003, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D0, close: 9.99 })
  expect(readDailyALastClose()).toBe(22.22)
  const kl = client.getQueryData<KlineDailyLatestResponse>(QK.klineLatest(SYMBOL_A))
  expect(kl?.row?.date).toBe(D1)
  expect(kl?.row?.close).toBe(22.22)

  // 4) 响应 symbol 与请求不一致：拒写
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_050_004, symbol_count: 5200 }))
  await settle()
  const wrongSym = latestState.calls.splice(0, 1)[0]
  await act(async () => {
    wrongSym.resolve({ symbol: '999999.SH', source: 'live', row: { date: D1, open: 88, high: 88, low: 88, close: 88, volume: 1 } })
  })
  await settle()
  expect(readDailyALastClose()).toBe(22.22)
  expect(client.getQueryData<KlineDailyLatestResponse>(QK.klineLatest(SYMBOL_A))?.row?.close).toBe(22.22)
})

it('B2 R2 边界：A -> B -> A 跨股切回并发在途乱序回包，旧代次迟到不覆盖新代次', async () => {
  const keyFor = (sym: string) => QK.kline(sym, '2026-12-01', D1, '')
  client.setQueryData<KlineDailyResponse>(keyFor(SYMBOL_A), {
    symbol: SYMBOL_A, rows: [{ date: D1, open: 20, high: 20, low: 20, close: 20, volume: 1000 }],
  })
  client.setQueryData<KlineDailyResponse>(keyFor(SYMBOL_B), {
    symbol: SYMBOL_B, rows: [{ date: D1, open: 30, high: 30, low: 30, close: 30, volume: 1000 }],
  })
  await renderStream()
  const es = esRegistry.instances[0]
  act(() => es.emitOpen())

  // A(gen1, ts 小) 挂起 → 切 B(gen2) 挂起 → 切回 A(gen3, ts 大) 挂起
  setFocusSymbol(SYMBOL_A)
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_060_001, symbol_count: 5200 }))
  setFocusSymbol(SYMBOL_B)
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_060_002, symbol_count: 5200 }))
  setFocusSymbol(SYMBOL_A)
  act(() => es.emitNamed('quotes_updated', { ts: 1_792_000_060_003, symbol_count: 5200 }))

  expect(latestState.calls.map(c => c.symbol)).toEqual([SYMBOL_A, SYMBOL_B, SYMBOL_A])
  expect(latestState.calls).toHaveLength(3)

  // 最新 A gen3 先完成 → A 写入 22.22
  await resolveLatestAt(2, { date: D1, close: PRICE_B })
  expect(readDailyALastClose()).toBe(PRICE_B)

  // 迟到的 A gen1（A->B->A 第一次发起）后到 11.11：gen 落后于已提交 gen3，必须丢弃
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  expect(readDailyALastClose()).toBe(PRICE_B)
  expect(client.getQueryData<KlineDailyLatestResponse>(QK.klineLatest(SYMBOL_A))?.row?.close).toBe(PRICE_B)

  // B 的在途响应在当前焦点已切回 A 时亦不写 B 缓存
  await resolveLatestAt(0, { date: D1, close: 99.99 })
  expect(client.getQueryData<KlineDailyResponse>(keyFor(SYMBOL_B))?.rows.at(-1)?.close).toBe(30)
})

// @vitest-environment jsdom
/**
 * Item 153 ★B2：useQuoteStream 断线重连全周期契约 + KNOWN_PRODUCT_GAP_B2 行为表征与独立故障注入校验器。
 *
 * 当前已具备契约（绿灯实测）：
 * - onerror → 立即 reconnecting 并关闭旧 EventSource；第 3 次连续失败才弹 1 次 error toast（到阈值前不弹、锁存不刷屏、重连成功后重置）。
 * - onopen → 归零 failCount、复位 toastFired、置 connected；指数退避 base*2^(n-1) 且上限 60_000ms。
 * - cleanup / 停用 Hook → 关闭当前 ES、取消待执行重连定时器、置 disconnected。
 * - quotes_updated → 按 enabled 与 sseRefreshPages 过滤 SSE_INVALIDATE_PREFIXES（quote-status 始终刷新，watchlist-enriched 不误伤 watchlist）；
 *   焦点股 klineDailyLatest 合并受 _focusSymbol === symbol 守卫（切走焦点后迟到的旧焦点响应不写入）。
 *
 * KNOWN_PRODUCT_GAP_B2（仅行为表征，不修改产品源码）：
 * - 当前 `es.onopen` 未等任何首包即置 `connected`；QuoteStreamStatus 只有 connected/reconnecting/disconnected，无「数据恢复」独立状态。
 * - `quotes_updated` 监听回调未读事件载荷（真实后端载荷仅 {ts, symbol_count}，无序号/行情时间），也不校验序号/新鲜度；
 *   同交易日旧包 `mergeLatestKlineRow` 走同日覆盖分支（kline.ts 同日 replace），会把已更新的同日收盘价改回旧值。
 *   新鲜度阈值 τ = 待定（产品未定义，本文件不以任何 ms 数值充当 τ；5000ms 级数值仅来自产品 getQueryConfig().sse.reconnectDelay 退避参数）。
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

import { useQuoteStream, useQuoteStreamStatus, setFocusSymbol, clearFocusSymbol } from './useQuoteStream'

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
  return h(QueryClientProvider, { client: props.client },
    h('output', { 'data-testid': 'stream-status' }, status),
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

it('B2 KNOWN_PRODUCT_GAP_B2 行为表征：onopen 未等首包即 connected、同日旧包后到会覆盖新值（不改产品代码）', async () => {
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20) // 断线前缓存行情值
  await renderStream()
  const base = getQueryConfig().sse.reconnectDelay

  act(() => esRegistry.instances[0].emitOpen())
  act(() => esRegistry.instances[0].emitError())
  expect(statusText()).toBe('reconnecting')
  await advance(base)
  const esReconnect = esRegistry.instances[1]

  // KNOWN_PRODUCT_GAP_B2-1：重连 onopen 未收到任何首包即宣称 connected；
  // 连接态与数据新鲜度没有分离状态（行情缓存仍是断线前旧值，且未触发任何 latest 拉取/行情查询）。
  act(() => esReconnect.emitOpen())
  expect(statusText()).toBe('connected')
  expect(readDailyALastClose()).toBe(20)
  expect(latestState.calls).toHaveLength(0)

  // KNOWN_PRODUCT_GAP_B2-2：重连后先到旧包（侧记 seq=11），SSE quotes_updated 不解析载荷中的 ts，
  // 产品直接拉 latest 并合并；合成 latest 返回旧包同日值 11.11，状态仍标 connected。
  const sideMetaOld = { symbol: SYMBOL_A, trading_day: D1, event_time: `${D1}T09:31:00+08:00`, seq: 11, request_generation: 1 }
  act(() => esReconnect.emitNamed('quotes_updated', { ts: 1_792_000_001_000, symbol_count: 5200 }))
  await settle()
  expect(latestState.calls).toHaveLength(1)
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  expect(readDailyALastClose()).toBe(PRICE_A) // 旧包值已进缓存
  expect(statusText()).toBe('connected')

  // 再回新包（侧记 seq=20）：同日值更新为 22.22
  const sideMetaNew = { symbol: SYMBOL_A, trading_day: D1, event_time: `${D1}T10:15:00+08:00`, seq: 20, request_generation: 2 }
  expect(sideMetaNew.event_time > sideMetaOld.event_time && sideMetaNew.seq > sideMetaOld.seq).toBe(true)
  act(() => esReconnect.emitNamed('quotes_updated', { ts: 1_792_000_002_000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: PRICE_B })
  expect(readDailyALastClose()).toBe(PRICE_B)

  // KNOWN_PRODUCT_GAP_B2-3：随后再迟到一个同交易日更旧序号包（侧记 seq=12 < 20），
  // 产品无序号/事件时间守卫，mergeLatestKlineRow 同日 replace 分支把 22.22 回退覆盖成 11.11。
  const sideMetaLateOld = { symbol: SYMBOL_A, trading_day: D1, event_time: sideMetaOld.event_time, seq: 12, request_generation: 3 }
  act(() => esReconnect.emitNamed('quotes_updated', { ts: 1_792_000_001_500, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  expect(readDailyALastClose()).toBe(PRICE_A)
  expect(sideMetaLateOld.seq).toBeLessThan(sideMetaNew.seq)

  // 对照边界：产品对「跨交易日更早日期」有 mergeLatestKlineRow 日期守卫（latestDate < lastDate 拒写），
  // 说明缺口精确定位在「同日无 seq/event_time 新鲜度判据」而非所有日期比较都缺失。
  act(() => esReconnect.emitNamed('quotes_updated', { ts: 1_792_000_001_600, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D0, close: 9.99 })
  const lastRow = client.getQueryData<KlineDailyResponse>(QK.kline(SYMBOL_A, '2026-12-01', D1, ''))?.rows.at(-1)
  expect(lastRow?.date).toBe(D1)
  expect(lastRow?.close).toBe(PRICE_A)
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

  // 把真实产品 Hook 在 KNOWN_PRODUCT_GAP_B2 下的实际可观察轨迹接入独立校验器 → 同样必然被捕获
  setFocusSymbol(SYMBOL_A)
  seedDailyA(20)
  await renderStream()
  const base = getQueryConfig().sse.reconnectDelay
  act(() => esRegistry.instances[0].emitOpen())
  act(() => esRegistry.instances[0].emitError())
  await advance(base)
  const es1 = esRegistry.instances[1]

  act(() => es1.emitOpen()) // 真实 onopen 后未收到任何行情事件
  const liveHandshakeAudit: B2DataFreshnessAuditInput = {
    conn: statusText() as B2DataFreshnessAuditInput['conn'],
    dataFreshClaimed: statusText() === 'connected', // Layout 将 connected 直接作为「实时正常」徽标展示
    receivedFreshSinceOpen: latestState.calls.length > 0 || readDailyALastClose() !== 20,
    appliedInOrder: [],
  }
  expect(liveHandshakeAudit.receivedFreshSinceOpen).toBe(false)
  runNegative('live-product-handshake-mapped-to-audit', () => assertB2DataFreshnessContract(liveHandshakeAudit))

  // 真实产品先采纳新包(seq 20, 22.22) 再采纳迟到旧包(seq 12, 11.11) 的实际缓存写入序列
  const realApplied: B2AuditPacket[] = []
  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_002_000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: PRICE_B })
  realApplied.push({ seq: 20, eventTime: t2, close: readDailyALastClose()! })

  act(() => es1.emitNamed('quotes_updated', { ts: 1_792_000_001_000, symbol_count: 5200 }))
  await settle()
  await resolveLatestAt(0, { date: D1, close: PRICE_A })
  realApplied.push({ seq: 12, eventTime: t1, close: readDailyALastClose()! })
  expect(realApplied.map(p => p.close)).toEqual([PRICE_B, PRICE_A]) // 证明真实缓存确实发生了回退覆盖
  runNegative('live-product-stale-overwrite-mapped-to-audit', () => {
    assertB2DataFreshnessContract({
      conn: statusText() as B2DataFreshnessAuditInput['conn'],
      dataFreshClaimed: true,
      receivedFreshSinceOpen: true,
      appliedInOrder: realApplied,
    })
  })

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

  expect(outcomes).toHaveLength(6)
  expect(outcomes.every(o => o.kind === 'assertion_caught')).toBe(true)
})

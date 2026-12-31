// @vitest-environment jsdom
/**
 * Item 153 ★A1：StockPanel「打开 A 延迟首包 → 切 B → 先回 B 再回迟到 A」四联一致性。
 *
 * 四联 = 标题（代码+名称）、报价数值、图表数据序列（日K OHLC 序列 + 分时序列）、时间（日K末根日期 + 分时日期）。
 * 每次响应释放及切换中间帧都单独记录快照，避免最后一帧正确掩盖中间错配。
 * 故障注入仅在测试夹具/DOM 快照中构造错配，验证四联断言必捕获且区分「断言捕获 vs 崩溃/超时」。
 * 新鲜度阈值 τ = 待定（本文件不使用任何新鲜度 ms 阈值）。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { KlineDailyResponse } from '@/lib/api'
import { StockInfoBar } from './StockInfoBar'
import {
  D0,
  D1,
  PRICE_A,
  PRICE_B,
  D1_SENTINEL,
  SYMBOL_A,
  SYMBOL_B,
  createNetworkDenyGuard,
  type SyntheticMeta,
} from '@/test/item153SyntheticTestKit'

interface DailyCall {
  symbol: string
  dateRange: { start: string; end: string } | undefined
  meta: SyntheticMeta
  resolve: (value: KlineDailyResponse) => void
  reject: (reason?: unknown) => void
}
const state = vi.hoisted(() => ({
  dailyCalls: [] as {
    symbol: string
    dateRange: { start: string; end: string } | undefined
    meta: { symbol: string; trading_day: string; event_time: string; seq: number; request_generation: number }
    resolve: (value: unknown) => void
    reject: (reason?: unknown) => void
  }[],
  minuteCalls: [] as {
    symbol: string
    date: string | undefined
    meta: { symbol: string; trading_day: string; event_time: string; seq: number; request_generation: number }
    resolve: (value: unknown) => void
  }[],
  seq: 0,
  generation: 0,
}))

vi.mock('@/lib/api', () => ({
  api: {
    klineDaily: (symbol: string, _days?: number, dateRange?: { start: string; end: string }) =>
      new Promise((resolve, reject) => {
        state.seq += 1
        state.generation += 1
        state.dailyCalls.push({
          symbol,
          dateRange,
          meta: {
            symbol,
            trading_day: symbol === 'A' ? D0 : D1,
            event_time: symbol === 'A' ? `${D0}T10:00:00+08:00` : `${D1}T10:00:00+08:00`,
            seq: state.seq,
            request_generation: state.generation,
          },
          resolve,
          reject,
        })
      }),
    klineMinute: (symbol: string, date?: string) =>
      new Promise(resolve => {
        state.seq += 1
        state.minuteCalls.push({
          symbol,
          date,
          meta: {
            symbol,
            trading_day: date ?? D1,
            event_time: `${date ?? D1}T09:35:00+08:00`,
            seq: state.seq,
            request_generation: state.generation,
          },
          resolve,
        })
      }),
    klineDailyLatest: async (symbol: string) => ({ symbol, row: null, source: 'none' }),
    chipDistribution: async () => ({ computable: false, bins: [] }),
    financialMetrics: async () => ({ data: [] }),
  },
}))
vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilities: () => ({ data: { capabilities: {} } }),
}))
// 图表叶子用可核对的数据序列等价文本替代 canvas（验收地图允许「可核对的数据序列或可访问等价文本」）。
vi.mock('@/components/EChartsCandlestick', () => ({
  OVERLAY_INDICATORS: [],
  SUB_CHARTS: [{ key: 'vol', label: '成交量', height: 80 }],
  EChartsCandlestick: ({ data, symbol }: {
    data: { date: string; close: number }[]
    symbol?: string
  }) => (
    <div data-testid="stock-panel-daily-series" data-symbol={symbol ?? ''}>
      {JSON.stringify(data.map(r => ({ date: r.date, close: r.close })))}
    </div>
  ),
}))
vi.mock('@/components/EChartsIntraday', () => ({
  EChartsIntraday: ({ data, date }: {
    data: { datetime: string; close: number }[]
    date?: string | null
  }) => (
    <div data-testid="stock-panel-intraday-series" data-date={date ?? ''}>
      {JSON.stringify(data.map(r => ({ datetime: r.datetime, close: r.close })))}
    </div>
  ),
}))

import { StockPanel } from './StockPanel'

const RANGE = { start: '2026-12-01', end: D1 }

function dailyPayload(symbol: string, closes: number[], days: string[]): KlineDailyResponse {
  return {
    symbol,
    name: symbol === SYMBOL_A ? '标的甲' : '标的乙',
    stock_info: { name: symbol === SYMBOL_A ? '标的甲' : '标的乙', total_shares: 100_000_000, float_shares: 80_000_000 },
    rows: days.map((date, i) => ({
      date,
      open: closes[i],
      high: closes[i],
      low: closes[i],
      close: closes[i],
      volume: 1000 + i,
    })),
  }
}

interface FourTupleSnapshot {
  label: string
  titleSymbol: string | null
  titleName: string | null
  priceText: string | null
  dailySymbol: string | null
  dailySeries: { date: string; close: number }[] | null
  intradayDate: string | null
  intradaySeries: { datetime: string; close: number }[] | null
  rawText: string
}

function readSnapshot(label: string): FourTupleSnapshot {
  const infoBar = host.firstElementChild?.firstElementChild as HTMLElement | null
  const row1 = infoBar?.firstElementChild as HTMLElement | null
  const directSpans = row1 ? Array.from(row1.querySelectorAll<HTMLSpanElement>(':scope > span')) : []
  const dailyEl = host.querySelector<HTMLElement>('[data-testid="stock-panel-daily-series"]')
  const intradayEl = host.querySelector<HTMLElement>('[data-testid="stock-panel-intraday-series"]')
  return {
    label,
    titleSymbol: directSpans[0]?.textContent?.trim() ?? null,
    titleName: directSpans.length >= 3 ? (directSpans[1]?.textContent?.trim() ?? '') : null,
    priceText: directSpans.find(s => s.classList.contains('text-lg'))?.textContent?.trim() ?? null,
    dailySymbol: dailyEl ? (dailyEl.dataset.symbol ?? null) : null,
    dailySeries: dailyEl ? JSON.parse(dailyEl.textContent || '[]') : null,
    intradayDate: intradayEl ? (intradayEl.dataset.date ?? null) : null,
    intradaySeries: intradayEl ? JSON.parse(intradayEl.textContent || '[]') : null,
    rawText: host.textContent ?? '',
  }
}

/** 四联一致性断言：每个错配抛固定前缀 Error（便于与运行崩溃/超时/未执行区分）。 */
function assertFourTupleMatch(s: FourTupleSnapshot, expected: {
  symbol: string
  name: string
  price: number
  priceText: string
  lastDate: string
}) {
  const fail = (field: string) => {
    throw new Error(`A1_FOUR_TUPLE_MISMATCH ${field} @${s.label}: got=${JSON.stringify({
      titleSymbol: s.titleSymbol, titleName: s.titleName, priceText: s.priceText,
      dailySymbol: s.dailySymbol, dailySeries: s.dailySeries,
      intradayDate: s.intradayDate, intradaySeries: s.intradaySeries,
    })} expected=${JSON.stringify(expected)}`)
  }
  if (s.titleSymbol !== expected.symbol) fail('titleSymbol')
  if (s.titleName !== expected.name) fail('titleName')
  if (s.priceText !== expected.priceText) fail('priceText')
  if (!s.dailySeries || s.dailySeries.length === 0) fail('dailySeriesMissing')
  if (s.dailySymbol !== expected.symbol) fail('dailySymbol')
  if (s.dailySeries![s.dailySeries!.length - 1].close !== expected.price) fail('dailySeriesLastClose')
  if (s.dailySeries![s.dailySeries!.length - 1].date !== expected.lastDate) fail('dailyTime')
  // 分时若挂载，其选中日期与末根数值必须与标题/日K同股同时间一致
  if (s.intradayDate !== null) {
    if (s.intradayDate !== expected.lastDate) fail('intradayDate')
    if (!s.intradaySeries || s.intradaySeries.length === 0) fail('intradaySeriesMissing')
    if (s.intradaySeries![s.intradaySeries!.length - 1].close !== expected.price) fail('intradayClose')
  }
  if (s.rawText.includes(String(D1_SENTINEL))) fail('sentinel77.77')
}

/** 切到 B 后的任意中间帧：绝不许出现 A 的报价、A 的图表序列或 A 的时间。 */
function assertNoForeignAInBFrame(s: FourTupleSnapshot) {
  expect(s.titleSymbol, `intermediate ${s.label} titleSymbol`).toBe(SYMBOL_B)
  expect(s.priceText, `intermediate ${s.label} price must not be A's`).not.toBe(PRICE_A.toFixed(2))
  if (s.priceText !== null) expect(s.priceText).toBe(PRICE_B.toFixed(2))
  if (s.dailySeries) {
    expect(s.dailySymbol).toBe(SYMBOL_B)
    expect(s.dailySeries.some(r => r.close === PRICE_A)).toBe(false)
    expect(s.dailySeries.at(-1)?.date).toBe(D1)
  }
  if (s.intradayDate !== null) {
    expect(s.intradayDate).toBe(D1)
    expect(s.intradaySeries?.some(r => r.close === PRICE_A) ?? false).toBe(false)
  }
}

const EXPECT_A = {
  symbol: SYMBOL_A, name: '标的甲', price: PRICE_A, priceText: PRICE_A.toFixed(2), lastDate: D0,
}
const EXPECT_B = {
  symbol: SYMBOL_B, name: '标的乙', price: PRICE_B, priceText: PRICE_B.toFixed(2), lastDate: D1,
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
}

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5)
    })
  }
}

function takeDailyCall(symbol: string): DailyCall {
  const idx = state.dailyCalls.findIndex(c => c.symbol === symbol)
  expect(idx, `pending daily call for ${symbol}`).toBeGreaterThanOrEqual(0)
  return state.dailyCalls.splice(idx, 1)[0] as unknown as DailyCall
}

async function resolveDaily(symbol: string) {
  const call = takeDailyCall(symbol)
  const payload = symbol === SYMBOL_A
    ? dailyPayload(SYMBOL_A, [PRICE_A], [D0])
    : dailyPayload(SYMBOL_B, [20.0, PRICE_B], [D0, D1])
  await act(async () => { call.resolve(payload) })
  return call.meta
}

async function resolveReadyMinutes(symbol: string, price: number, day: string) {
  for (const call of [...state.minuteCalls]) {
    if (call.symbol !== symbol) continue
    const idx = state.minuteCalls.indexOf(call)
    state.minuteCalls.splice(idx, 1)
    await act(async () => {
      call.resolve({
        symbol,
        date: call.date ?? day,
        rows: [{ datetime: `${call.date ?? day}T09:35:00`, close: price, volume: 100 }],
        source: 'local',
      })
    })
  }
  await settle()
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-30T02:00:00.000Z'))
  state.dailyCalls.length = 0
  state.minuteCalls.length = 0
  state.seq = 0
  state.generation = 0
  guard = createNetworkDenyGuard()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = makeClient()
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.useRealTimers()
  expect(guard.blocked).toEqual([])
  vi.unstubAllGlobals()
})

it('A1 正常对照：A 首包挂起 → 切 B → 先回 B 再放迟到 A，稳定帧与中间帧四联始终归属 B', async () => {
  const metas: SyntheticMeta[] = []
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <StockPanel symbol={SYMBOL_A} showIntraday dateRange={RANGE} />
      </QueryClientProvider>,
    )
  })
  await settle()

  // 帧 0：A 首包仍挂起，标题已是 A，但不应有报价或任何图表序列
  const f0 = readSnapshot('mounted-A-pending')
  expect(f0.titleSymbol).toBe(SYMBOL_A)
  expect(f0.priceText).toBeNull()
  expect(f0.dailySeries).toBeNull()

  // 切到 B（A 首包仍未返回）
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <StockPanel symbol={SYMBOL_B} showIntraday dateRange={RANGE} />
      </QueryClientProvider>,
    )
  })
  await settle()

  // 中间帧 1：切到 B 后 B 尚未返回 —— 不得出现 A 的报价/图表/时间
  const midSwitch = readSnapshot('switched-to-B-before-B-resolves')
  assertNoForeignAInBFrame(midSwitch)

  // 先释放 B 响应 → 释放 B 分时 → 渲染稳定
  metas.push(await resolveDaily(SYMBOL_B))
  await settle()
  await resolveReadyMinutes(SYMBOL_B, PRICE_B, D1)
  const afterB = readSnapshot('B-released-settled')
  assertFourTupleMatch(afterB, EXPECT_B)

  // 再释放迟到的 A 首包 → A 只能落入 A 自己的缓存键，不能污染 B 四联
  metas.push(await resolveDaily(SYMBOL_A))
  await settle()
  await resolveReadyMinutes(SYMBOL_B, PRICE_B, D1)
  const afterLateA = readSnapshot('late-A-released-settled')
  assertFourTupleMatch(afterLateA, EXPECT_B)

  // 缓存级证据：A 响应确实已返回并写入 A 的 queryKey（排除「A 根本没回来」导致的假通过）
  const cachedA = client.getQueryData<KlineDailyResponse>(['kline', SYMBOL_A, RANGE.start, RANGE.end, ''])
  expect(cachedA?.rows.at(-1)?.close).toBe(PRICE_A)
  expect(metas).toHaveLength(2)
  expect(metas[0].symbol).toBe(SYMBOL_B)
  expect(metas[1].symbol).toBe(SYMBOL_A)
  // A 的请求代次更早却更晚释放（跨代次乱序），B 仍保持稳定
  expect(metas[1].request_generation).toBeLessThan(metas[0].request_generation)
})

it('A1 补充对照：A 已展示后再切 B，切换中间帧也不允许 B 标题配 A 报价/图表', async () => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <StockPanel symbol={SYMBOL_A} showIntraday dateRange={RANGE} />
      </QueryClientProvider>,
    )
  })
  await settle()
  await resolveDaily(SYMBOL_A)
  await settle()
  await resolveReadyMinutes(SYMBOL_A, PRICE_A, D0)
  assertFourTupleMatch(readSnapshot('A-loaded-before-switch'), EXPECT_A)

  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <StockPanel symbol={SYMBOL_B} showIntraday dateRange={RANGE} />
      </QueryClientProvider>,
    )
  })
  await settle()
  // placeholderData 同名守卫下，B 未回前 B 标题旁不应残留 A 的价格或 A 的 K 线
  assertNoForeignAInBFrame(readSnapshot('A-loaded-then-B-pending-mid-frame'))

  await resolveDaily(SYMBOL_B)
  await settle()
  await resolveReadyMinutes(SYMBOL_B, PRICE_B, D1)
  assertFourTupleMatch(readSnapshot('B-after-switch-settled'), EXPECT_B)
})

it('A1 故障注入必捕获：在真实 StockInfoBar DOM 与图表 DOM 上注入串股/串时反例，区分断言捕获与崩溃', () => {
  type Mode = 'title' | 'quote' | 'series' | 'time'
  type InjectionOutcome = { caseId: string; result: 'assertion_caught' | 'unexpected_error' | 'not_caught'; detail: string }
  const outcomes: InjectionOutcome[] = []

  // 外层统一包一层与 StockPanel 相同的壳：<div><StockInfoBar/><charts/></div>
  const renderFixture = (mode: Mode) => {
    act(() => {
      root.render(
        <div>
          {mode === 'quote' ? (
            // 真实 StockInfoBar：B 标题配 A 报价 11.11（跨字段错配）
            <StockInfoBar
              symbol={SYMBOL_B}
              name="标的乙"
              stockInfo={{ name: '标的乙' }}
              rows={[{ date: D1, open: 11.11, high: 11.11, low: 11.11, close: 11.11, volume: 100 }]}
              fields={[]}
              onFieldsChange={() => {}}
            />
          ) : (
            <div className="px-2 pb-3 font-mono">
              <div className="flex items-baseline gap-x-3">
                <span className="text-foreground font-bold text-sm tracking-wide">
                  {mode === 'title' ? SYMBOL_A : SYMBOL_B}
                </span>
                <span className="text-secondary font-medium">{mode === 'title' ? '标的甲' : '标的乙'}</span>
                <span className="text-lg font-bold">{PRICE_B.toFixed(2)}</span>
              </div>
            </div>
          )}
          <div data-testid="stock-panel-daily-series" data-symbol={mode === 'series' ? SYMBOL_A : SYMBOL_B}>
            {JSON.stringify(mode === 'time'
              ? [{ date: D0, close: PRICE_B }]
              : mode === 'series'
                ? [{ date: D1, close: PRICE_A }]
                : [{ date: D1, close: PRICE_B }])}
          </div>
        </div>,
      )
    })
  }

  const cases: { caseId: string; mode: Mode }[] = [
    { caseId: 'title-A-under-B-quote', mode: 'title' },
    { caseId: 'A-quote-11.11-under-B-title-real-StockInfoBar', mode: 'quote' },
    { caseId: 'A-chart-series-under-B-title', mode: 'series' },
    { caseId: 'A-bar-time-D0-under-B', mode: 'time' },
  ]
  for (const c of cases) {
    renderFixture(c.mode)
    const snap = readSnapshot(c.caseId)
    try {
      assertFourTupleMatch(snap, EXPECT_B)
      outcomes.push({ caseId: c.caseId, result: 'not_caught', detail: 'unexpected pass' })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      outcomes.push({
        caseId: c.caseId,
        result: err instanceof Error && message.startsWith('A1_FOUR_TUPLE_MISMATCH ')
          ? 'assertion_caught'
          : 'unexpected_error',
        detail: message.slice(0, 140),
      })
    }
  }

  // 正常对照快照不应被误伤（校验器不是「永远抛错」的假断言）
  expect(() => assertFourTupleMatch({
    label: 'clean-B-control',
    titleSymbol: SYMBOL_B,
    titleName: '标的乙',
    priceText: PRICE_B.toFixed(2),
    dailySymbol: SYMBOL_B,
    dailySeries: [{ date: D1, close: PRICE_B }],
    intradayDate: null,
    intradaySeries: null,
    rawText: 'B 22.22',
  }, EXPECT_B)).not.toThrow()

  expect(outcomes.map(o => [o.caseId, o.result])).toEqual(cases.map(c => [c.caseId, 'assertion_caught']))
})

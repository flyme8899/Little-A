// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Indices } from './Indices'
import { D1_SENTINEL, createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'

type MinuteResponse = {
  symbol: string
  date: string
  rows: { datetime: string; close: number }[]
}
const fixtures = vi.hoisted(() => ({
  pending: [] as { symbol: string; day: string; resolve: (value: MinuteResponse) => void }[],
  mounts: 0,
}))

vi.mock('@/lib/api', () => ({
  api: {
    indexQuotes: async () => ({ rows: [] }),
    indexDaily: async (symbol: string) => ({
      symbol,
      rows: ['2026-09-09', '2026-09-10', '2026-09-11'].map(date => ({
        date, open: 10, high: 12, low: 9, close: 11, volume: 1,
      })),
    }),
    indexMinute: (symbol: string, day: string) => new Promise<MinuteResponse>(resolve => {
      fixtures.pending.push({ symbol, day, resolve })
    }),
  },
}))
vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilities: () => ({ data: { capabilities: { 'kline.minute.batch': true } } }),
}))
vi.mock('@/components/EChartsCandlestick', () => ({
  EChartsCandlestick: ({ data, onDateClick }: {
    data: { date: string }[]; onDateClick: (date: string) => void
  }) => <div>{data.map(row => (
    <button key={row.date} data-day={row.date} onClick={() => onDateClick(row.date)}>{row.date}</button>
  ))}</div>,
}))
vi.mock('@/components/EChartsIntraday', () => ({
  EChartsIntraday: ({ data, date }: { data: MinuteResponse['rows']; date: string }) => {
    const [mount] = useState(() => ++fixtures.mounts)
    return <div data-chart data-mount={mount}>{`${date}|${data[0].datetime}|${data[0].close}`}</div>
  },
}))

let host: HTMLDivElement
let root: Root
let client: QueryClient

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  fixtures.pending.length = 0
  fixtures.mounts = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: {
    retry: false, staleTime: Infinity, gcTime: Infinity,
  } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
})

// React Query batches observer notifications on the next timer tick.
async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

async function resolveDay(day: string, close: number) {
  const index = fixtures.pending.findIndex(call => call.day === day)
  expect(index).toBeGreaterThanOrEqual(0)
  const [call] = fixtures.pending.splice(index, 1)
  await act(async () => call.resolve({
    symbol: call.symbol, date: day, rows: [{ datetime: `${day}T09:35:00`, close }],
  }))
  await settle()
}

async function clickDay(day: string) {
  const button = host.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)
  expect(button).not.toBeNull()
  await act(async () => button!.click())
  await settle()
}

it('keeps selected dates isolated across delayed, out-of-order and cached responses', async () => {
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><Indices /></QueryClientProvider></MemoryRouter>,
  ))
  await settle()
  const chart = () => host.querySelector<HTMLElement>('[data-chart]')
  await resolveDay('2026-09-11', 11)
  expect(chart()?.textContent).toBe('2026-09-11|2026-09-11T09:35:00|11')

  await clickDay('2026-09-10')
  expect(chart()).toBeNull()
  await clickDay('2026-09-09')
  await resolveDay('2026-09-10', 10)
  expect(chart()).toBeNull()
  await resolveDay('2026-09-09', 9)
  expect(chart()?.textContent).toBe('2026-09-09|2026-09-09T09:35:00|9')

  const mount9 = chart()?.dataset.mount
  await clickDay('2026-09-11')
  expect(chart()?.textContent).toBe('2026-09-11|2026-09-11T09:35:00|11')
  expect(chart()?.dataset.mount).not.toBe(mount9)

  const mount11 = chart()?.dataset.mount
  await act(async () => { void client.invalidateQueries({ queryKey: ['index-minute'] }) })
  await settle()
  expect(chart()?.textContent).toBe('2026-09-11|2026-09-11T09:35:00|11')
  await resolveDay('2026-09-11', 12)
  expect(chart()?.textContent).toBe('2026-09-11|2026-09-11T09:35:00|12')
  expect(chart()?.dataset.mount).toBe(mount11)
})

// ===== Item 153 ★C1 增补：D1→D0 哨兵 77.77 与 D1 时间隔离（复用上方延迟/乱序/缓存基线） =====
// 交易日对取本文件合成日K序列中的 D0='2026-09-10' < D1='2026-09-11'；D1 哨兵 77.77。
const C1_D0 = '2026-09-10'
const C1_D1 = '2026-09-11'

function readIntradayChartText(el: Element | null): string | null {
  return el ? (el.textContent ?? '') : null
}

function assertD0RegionIsolated(text: string | null, spec: { d0: string; d1: string; d0Close: string }) {
  if (text == null) throw new Error('C1_D0_CHART_MISSING: D0 分时图未渲染')
  if (text.includes(String(D1_SENTINEL))) {
    throw new Error(`C1_D1_SENTINEL_77_77_LEAK: D0 区域出现 D1 哨兵 77.77 -> ${text}`)
  }
  if (text.includes(spec.d1)) {
    throw new Error(`C1_D1_TIME_OR_DATE_LEAK: D0 区域出现 D1 日期/时间 -> ${text}`)
  }
  if (!text.includes(`${spec.d0}|`)) {
    throw new Error(`C1_D0_DATE_MISSING: 图表日期非 D0 -> ${text}`)
  }
  if (!text.endsWith(`|${spec.d0Close}`)) {
    throw new Error(`C1_D0_VALUE_MISMATCH: D0 数值不符 -> ${text}`)
  }
}

it('C1 正常对照：D1 切 D0，D1 响应携哨兵 77.77 与 D1 时间先到/后到均不污染 D0 区域与中间帧', async () => {
  const guard = createNetworkDenyGuard()
  vi.useFakeTimers()
  vi.setSystemTime(new Date(`${C1_D1}T02:00:00.000Z`))
  const settleFake = async () => {
    for (let i = 0; i < 8; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(5) })
    }
  }
  const clickDayFake = async (day: string) => {
    const button = host.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)
    expect(button).not.toBeNull()
    await act(async () => button!.click())
    await settleFake()
  }
  const resolveDayFake = async (day: string, close: number) => {
    const index = fixtures.pending.findIndex(call => call.day === day)
    expect(index).toBeGreaterThanOrEqual(0)
    const [call] = fixtures.pending.splice(index, 1)
    await act(async () => call.resolve({
      symbol: call.symbol, date: day, rows: [{ datetime: `${day}T09:35:00`, close }],
    }))
    await settleFake()
  }

  try {
    await act(async () => root.render(
      <MemoryRouter><QueryClientProvider client={client}><Indices /></QueryClientProvider></MemoryRouter>,
    ))
    await settleFake()
    const chart = () => host.querySelector<HTMLElement>('[data-chart]')

    // 初始选中 D1（其 index-minute 请求已挂起），切到 D0
    await clickDayFake(C1_D0)
    // 切换中间帧 1：D0 未返回前不渲染图表，且页面无 77.77
    expect(chart()).toBeNull()
    expect(host.textContent).not.toContain(String(D1_SENTINEL))

    // 先放迟到的 D1（哨兵 77.77 + D1 时间），再放 D0
    await resolveDayFake(C1_D1, D1_SENTINEL)
    // 切换中间帧 2：D1 响应已回但当前选中 D0 → D1 数据与 77.77 不得上屏
    expect(chart()).toBeNull()
    expect(host.textContent).not.toContain(String(D1_SENTINEL))

    await resolveDayFake(C1_D0, 11.11)
    const afterD0Text = readIntradayChartText(chart())
    expect(afterD0Text).toBe(`${C1_D0}|${C1_D0}T09:35:00|11.11`)
    assertD0RegionIsolated(afterD0Text, { d0: C1_D0, d1: C1_D1, d0Close: '11.11' })
    expect(afterD0Text).not.toContain(String(D1_SENTINEL))
    expect(afterD0Text).not.toContain(C1_D1)

    // 反证夹具非空转：D1 的 77.77 确实已写入缓存，选中 D1 时正常显示 D1 时间与 77.77
    await clickDayFake(C1_D1)
    expect(chart()?.textContent).toBe(`${C1_D1}|${C1_D1}T09:35:00|${D1_SENTINEL}`)
    // 再切回 D0（缓存回切）：D0 缓存仍是 11.11，无 77.77 也无 D1 时间
    await clickDayFake(C1_D0)
    assertD0RegionIsolated(readIntradayChartText(chart()), { d0: C1_D0, d1: C1_D1, d0Close: '11.11' })

    expect(guard.blocked).toEqual([])
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('C1 故障注入必捕获：D0 隔离校验器对 77.77 哨兵、D1 时间、错值反例逐一命中预期断言', () => {
  type CaseResult = { caseId: string; outcome: 'assertion_caught' | 'unexpected_error' | 'not_caught'; code: string }
  const results: CaseResult[] = []
  const spec = { d0: C1_D0, d1: C1_D1, d0Close: '11.11' }
  const cases: { caseId: string; domText: string; expectedCode: string }[] = [
    { caseId: 'sentinel-77.77-in-D0-value', domText: `${C1_D0}|${C1_D0}T09:35:00|${D1_SENTINEL}`, expectedCode: 'C1_D1_SENTINEL_77_77_LEAK' },
    { caseId: 'D1-datetime-under-D0-label', domText: `${C1_D0}|${C1_D1}T09:35:00|11.11`, expectedCode: 'C1_D1_TIME_OR_DATE_LEAK' },
    { caseId: 'D1-title-and-time-in-D0-chart', domText: `${C1_D1}|${C1_D1}T09:35:00|11.11`, expectedCode: 'C1_D1_TIME_OR_DATE_LEAK' },
    { caseId: 'wrong-value-under-D0', domText: `${C1_D0}|${C1_D0}T09:35:00|22.22`, expectedCode: 'C1_D0_VALUE_MISMATCH' },
  ]

  for (const c of cases) {
    // 在真实 jsdom 元素上构造违规输出并走同一 DOM 读取函数，而非只测纯对象
    const el = document.createElement('div')
    el.setAttribute('data-chart', '')
    el.textContent = c.domText
    document.body.append(el)
    try {
      assertD0RegionIsolated(readIntradayChartText(el), spec)
      results.push({ caseId: c.caseId, outcome: 'not_caught', code: '' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const isExpected = err instanceof Error && msg.startsWith(c.expectedCode)
      results.push({
        caseId: c.caseId,
        outcome: isExpected ? 'assertion_caught' : 'unexpected_error',
        code: msg.split(':')[0],
      })
    } finally {
      el.remove()
    }
  }

  // 正常对照不被误伤
  expect(() => assertD0RegionIsolated(`${C1_D0}|${C1_D0}T09:35:00|11.11`, spec)).not.toThrow()
  expect(results.every(r => r.outcome === 'assertion_caught')).toBe(true)
})

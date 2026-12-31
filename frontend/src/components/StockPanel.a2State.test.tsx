// @vitest-environment jsdom
/**
 * Item 164 A2 个股详情（StockPanel）离线状态机补测（纯测试，0 业务源码改动）。
 *
 * 走真实 api.klineDaily → request → 本地受控 fetch（不 mock api 模块），验证：
 * - 同股切换 dateRange 的 queryKey 隔离与旧窗口迟到包不覆写、失败重试恢复；
 * - KNOWN_PRODUCT_GAP_*：StockInfoBar 在请求失败/成功空数据后仍无限转圈冒充加载中，
 *   以及 klineDailyQueryOptions 未透传 React Query signal 导致改窗口/卸载不中止在途 fetch。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { D0, D1, PRICE_A, PRICE_B, SYMBOL_A, SYMBOL_B, createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'
import { StockPanel } from './StockPanel'

vi.mock('@/components/EChartsCandlestick', () => ({
  OVERLAY_INDICATORS: [],
  SUB_CHARTS: [{ key: 'vol', label: '成交量', height: 80 }],
  EChartsCandlestick: ({ data, symbol }: { data: { date: string; close: number }[]; symbol?: string }) => (
    <div data-testid="a2-daily-series" data-symbol={symbol ?? ''}>
      {JSON.stringify(data.map(r => ({ date: r.date, close: r.close })))}
    </div>
  ),
}))

interface KlineFetchCall {
  url: string
  signal: AbortSignal | undefined
  resolve: (res: Response) => void
  reject: (err: unknown) => void
}

const R0 = { start: '2026-12-01', end: D0 }
const R1 = { start: '2026-12-05', end: D1 }

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>
let klineCalls: KlineFetchCall[]
let externalAttempts: string[]

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function dailyPayload(symbol: string, name: string, closes: number[], dates: string[]) {
  return {
    symbol,
    name,
    stock_info: { name, total_shares: 100_000_000, float_shares: 80_000_000 },
    rows: dates.map((date, i) => ({ date, open: closes[i], high: closes[i], low: closes[i], close: closes[i], volume: 1000 + i })),
  }
}

async function flush(times = 10) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
  }
}

async function renderPanel(symbol: string, range: { start: string; end: string }) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <StockPanel symbol={symbol} dateRange={range} showIntraday={false} />
      </QueryClientProvider>,
    )
  })
  await flush(2)
}

function findKlineCall(predicate: (url: string) => boolean): KlineFetchCall {
  const hit = klineCalls.find(c => predicate(c.url))
  expect(hit, `expected matching kline fetch in ${klineCalls.map(c => c.url).join(', ')}`).toBeTruthy()
  return hit!
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  guard = createNetworkDenyGuard()
  klineCalls = []
  externalAttempts = []
  const fetchMock = vi.fn().mockImplementation((input: unknown, init?: RequestInit) => {
    const url = String(input)
    if (!url.startsWith('/')) {
      externalAttempts.push(url)
      return Promise.reject(new Error(`EXTERNAL_NETWORK_DENIED ${url}`))
    }
    if (url.startsWith('/api/capabilities')) return Promise.resolve(jsonResponse({ capabilities: {} }))
    if (url.startsWith('/api/chip/')) return Promise.resolve(jsonResponse({ computable: false, bins: [] }))
    if (url.startsWith('/api/kline/daily?')) {
      return new Promise<Response>((resolve, reject) => {
        klineCalls.push({ url, signal: init?.signal ?? undefined, resolve, reject })
      })
    }
    externalAttempts.push(url)
    return Promise.reject(new Error(`UNEXPECTED_LOCAL_FETCH ${url}`))
  })
  vi.stubGlobal('fetch', fetchMock)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(async () => {
  try {
    for (const c of klineCalls) c.reject(new Error('afterEach cleanup'))
    await act(async () => { root.unmount() })
    client.clear()
    host.remove()
    expect(guard.blocked).toEqual([])
    expect(externalAttempts).toEqual([])
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})

it('A2 正契约：同股改 dateRange 时 queryKey 隔离，旧窗口迟到响应不覆盖新窗口，切 B 后不受旧包污染', async () => {
  await renderPanel(SYMBOL_A, R0)
  const slowR0 = findKlineCall(u => u.includes('start_date=2026-12-01'))
  await renderPanel(SYMBOL_A, R1)
  const fastR1 = findKlineCall(u => u.includes('start_date=2026-12-05'))
  expect(fastR1).not.toBe(slowR0)

  await act(async () => { fastR1.resolve(jsonResponse(dailyPayload(SYMBOL_A, '标的甲', [33.33], [D1]))) })
  await flush(5)
  const seriesEl = host.querySelector('[data-testid="a2-daily-series"]')
  expect(seriesEl?.getAttribute('data-symbol')).toBe(SYMBOL_A)
  expect(JSON.parse(seriesEl?.textContent || '[]').at(-1)).toEqual({ date: D1, close: 33.33 })

  // 旧 R0 迟到：只落 R0 缓存键，不进入当前 R1 视图
  await act(async () => { slowR0.resolve(jsonResponse(dailyPayload(SYMBOL_A, '标的甲', [PRICE_A], [D0]))) })
  await flush(5)
  expect(JSON.parse(seriesEl?.textContent || '[]')).toEqual([{ date: D1, close: 33.33 }])
  expect(host.textContent).not.toContain(PRICE_A.toFixed(2))

  // 切到 B 后，A 的任何缓存也不进入 B 的信息条或日K序列
  await renderPanel(SYMBOL_B, R1)
  const bCall = findKlineCall(u => u.includes(`symbol=${SYMBOL_B}`))
  await act(async () => { bCall.resolve(jsonResponse(dailyPayload(SYMBOL_B, '标的乙', [22.0, PRICE_B], [D0, D1]))) })
  await flush(5)
  const seriesElB = host.querySelector('[data-testid="a2-daily-series"]')
  expect(seriesElB?.getAttribute('data-symbol')).toBe(SYMBOL_B)
  expect(JSON.parse(seriesElB?.textContent || '[]').at(-1)).toEqual({ date: D1, close: PRICE_B })
  expect(host.textContent).not.toContain('33.33')
})

it('A2 正契约：B 日K请求失败只显失败不冒充 A 报价或空序列，手动失效重试成功后恢复 B 报价', async () => {
  await renderPanel(SYMBOL_A, R0)
  const aCall = findKlineCall(u => u.includes(`symbol=${SYMBOL_A}`))
  await act(async () => { aCall.resolve(jsonResponse(dailyPayload(SYMBOL_A, '标的甲', [PRICE_A], [D0]))) })
  await flush(4)
  expect(host.textContent).toContain(PRICE_A.toFixed(2))

  await renderPanel(SYMBOL_B, R0)
  const bCall1 = findKlineCall(u => u.includes(`symbol=${SYMBOL_B}`))
  await act(async () => { bCall1.reject(new TypeError('synthetic network drop')) })
  await flush(6)
  expect(host.textContent).toContain('日K加载失败')
  expect(host.querySelector('[data-testid="a2-daily-series"]')).toBeNull()
  expect(host.textContent).not.toContain(PRICE_A.toFixed(2))

  // 重新触发同一 query 拉取（模拟手动重试/重新挂载触发 refetch）
  let retryPromise!: Promise<unknown>
  await act(async () => { retryPromise = client.refetchQueries({ queryKey: ['kline', SYMBOL_B], exact: false }) })
  await flush(2)
  const bCall2 = klineCalls.filter(u => u.url.includes(`symbol=${SYMBOL_B}`)).at(-1)!
  expect(bCall2).not.toBe(bCall1)
  await act(async () => {
    bCall2.resolve(jsonResponse(dailyPayload(SYMBOL_B, '标的乙', [20.0, PRICE_B], [D0, D1])))
    await retryPromise
  })
  await flush(6)
  expect(host.textContent).not.toContain('日K加载失败')
  expect(host.textContent).toContain(PRICE_B.toFixed(2))
  expect(host.querySelector('[data-testid="a2-daily-series"]')?.getAttribute('data-symbol')).toBe(SYMBOL_B)
})

it('KNOWN_PRODUCT_GAP_A2_StockInfoBar_在请求失败或成功空数据后仍永久转圈冒充加载中', async () => {
  // 失败分支：B 请求 settle 失败，图表显错误，但 StockInfoBar 因只拿 rows=[] 仍渲染 animate-spin 加载圈
  await renderPanel(SYMBOL_B, R0)
  const failCall = findKlineCall(u => u.includes(`symbol=${SYMBOL_B}`))
  await act(async () => { failCall.reject(new TypeError('synthetic failure for info bar')) })
  await flush(8)
  expect(host.textContent).toContain('日K加载失败')
  const spinnerOnError = host.querySelector('.animate-spin')
  expect(spinnerOnError).not.toBeNull() // 缺陷事实：失败后信息条仍在转圈；修复目标应为 null

  // 空数据分支：全新 symbol 返回 200 rows=[]，既非 loading 也非 error，信息条依旧无限转圈且无空态文案
  const symbolC = '000003.SZ'
  await renderPanel(symbolC, R0)
  const emptyCall = findKlineCall(u => u.includes(`symbol=${symbolC}`))
  await act(async () => {
    emptyCall.resolve(jsonResponse({ symbol: symbolC, name: '标的丙', rows: [] }))
  })
  await flush(8)
  expect(host.textContent).not.toContain('日K加载失败')
  const spinnerOnEmpty = host.querySelector('.animate-spin')
  expect(spinnerOnEmpty).not.toBeNull() // 缺陷事实：成功空数据仍转圈；期望 null（无数据空态/非加载指示）
  expect(spinnerOnEmpty?.parentElement?.parentElement?.textContent).not.toContain('暂无')
})

it('KNOWN_PRODUCT_GAP_A2_klineDailyQueryOptions_未透传ReactQuerySignal_改窗口与卸载均不中止在途fetch', async () => {
  await renderPanel(SYMBOL_A, R0)
  const r0Call = findKlineCall(u => u.includes('start_date=2026-12-01'))
  expect(r0Call.signal).toBeDefined() // core.ts 内部 30s 超时控制器 signal（非 React Query 传入）

  // 同股改窗口：旧 R0 在途请求没有被取消
  await renderPanel(SYMBOL_A, R1)
  const r1Call = findKlineCall(u => u.includes('start_date=2026-12-05'))
  expect(r0Call.signal?.aborted).toBe(false) // 期望 true（旧 key 在途请求随 key 切换被取消）

  // 完成 R1 并卸载整个 StockPanel：R0 的 fetch signal 依然未 aborted（仅靠 30s 超时兜底）
  await act(async () => { r1Call.resolve(jsonResponse(dailyPayload(SYMBOL_A, '标的甲', [33.33], [D1]))) })
  await flush(4)
  await act(async () => { root.unmount() })
  await flush(4)
  expect(r0Call.signal?.aborted).toBe(false) // 期望 true（卸载时 React Query 取消在途请求并中止 signal）

  // 清理：让 R0 真正返回，触发 performRequest finally 清理内部 30s 定时器
  r0Call.resolve(jsonResponse(dailyPayload(SYMBOL_A, '标的甲', [PRICE_A], [D0])))
  await flush(2)
})

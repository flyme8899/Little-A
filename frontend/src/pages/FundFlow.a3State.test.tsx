// @vitest-environment jsdom
/**
 * Item 164 A3 资金流向（FundFlow）离线口径与状态机补测（纯测试，0 业务源码改动）。
 *
 * 走真实 api.fundFlowBoard → request → 本地受控 fetch（仅本文件测试，不改 FundFlow 源码）：
 * - 正契约：缺失显「—」不补零、partial 样本不完整明示不冒充全市场排名、两融单市场标「仅沪市」不冒充沪深合计、
 *   收盘后定格快照标「收盘前快照」与具体时间、失败态不伪装「还没有…」空态；
 * - KNOWN_PRODUCT_GAP_*：fundFlowBoard 未 quiet 且未透传 React Query AbortSignal -> 失败全局 toast 与内联错误双弹，
 *   卸载页面后底层 fetch 仍不被中止。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import type { FundFlowBoard } from '@/lib/api'
import { FundFlow } from './FundFlow'
import { D0, D1, createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'

vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>
let externalAttempts: string[]

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
  }
}

async function renderFundFlow() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/fund-flow']}>
          <FundFlow />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await flush(2)
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  guard = createNetworkDenyGuard()
  externalAttempts = []
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(async () => {
  act(() => root.unmount())
  client.clear()
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  expect(guard.blocked).toEqual([])
  expect(externalAttempts).toEqual([])
})

it('A3 正契约：缺失显「—」不补零、partial 明示不冒充全市场、两融单市场不冒充沪深合计、收盘前快照时间明确', async () => {
  const board: FundFlowBoard = {
    industry: {
      trade_date: D1, snapshot: 'close',
      items: [
        { name: '半导体', net_inflow: 1.5e8 },
        { name: '缺数板块', net_inflow: null }, // 缺失必须显 — 而非 0
      ],
    },
    concept: { trade_date: D1, snapshot: 'close', items: [] },
    stocks_today: {
      trade_date: D1, snapshot: 'intraday', stale_after_close: true,
      captured_at: `${D1}T14:32:00+08:00`, partial: true,
      note: '盘中样本仅覆盖部分标的，不作为全市场排名。',
      items: [{ code: '000001', name: '不应被当作全市场榜首展示', main_net: 9e8 }],
    },
    stocks_5d: { trade_date: D1, items: [] },
    margin: {
      items: [{ trade_date: D1, market: 'sse', margin_balance: 5e11 }], // 只有沪市，无深市
    },
    southbound: { items: [{ trade_date: D1, net_flow: null }, { trade_date: D0, net_flow: 0 }] },
    etf_shares: {
      trade_date: D1, prev_trade_date: D0,
      items: [{ code: '510300', name: '沪深300ETF', shares: 1e10, change_1d: null, net_inflow_1d: null }],
    },
  }
  const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
    const url = String(input)
    if (!url.startsWith('/')) {
      externalAttempts.push(url)
      throw new Error(`EXTERNAL_NETWORK_DENIED ${url}`)
    }
    return new Response(JSON.stringify(board), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)

  await renderFundFlow()
  const text = host.textContent ?? ''
  expect(text).toContain('只读本地落盘。没有数据的块留空，不把缺失写成 0。')

  // 板块缺失值显 — 而非 0.00亿
  const sectorCard = Array.from(host.querySelectorAll('section')).find(s => s.textContent?.includes('板块 / 概念资金排行'))!
  expect(sectorCard.textContent).toContain('缺数板块')
  expect(sectorCard.textContent).toContain(`${D1} · 收盘`)
  expect(sectorCard.textContent).not.toContain('0.00亿')

  // 个股样本不完整：显式提示且不把部分样本伪装成全市场排行
  expect(text).toContain(`${D1} · 收盘前快照 · 14:32`)
  expect(text).toContain('盘中样本仅覆盖部分标的，不作为全市场排名。')
  expect(text).not.toContain('不应被当作全市场榜首展示')

  // 两融仅沪市：不显示「沪深合计」，也不伪造深市 0
  expect(text).toContain('仅沪市')
  expect(text).not.toContain('沪深合计')
  expect(text).not.toContain('· 深 ')

  // 南向：真 0 与缺失 null 区分
  const southCard = Array.from(host.querySelectorAll('section')).find(s => s.textContent?.includes('南向资金'))!
  expect(southCard.textContent).toContain('0.00')
  expect(southCard.textContent).toContain('—')
  expect(toast).not.toHaveBeenCalled()
})

it('KNOWN_PRODUCT_GAP_A3_fundFlowBoard_非quiet且无signal_500双弹toast与内联错误且卸载不中止在途fetch', async () => {
  // 第一段：HTTP 500 -> core.ts request 未 quiet 弹全局 toast，页面又渲染「资金流向加载失败」内联错误（双错误面）
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'fund flow store busy' }), {
    status: 500, headers: { 'Content-Type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  await renderFundFlow()
  await flush(4)

  expect(toast).toHaveBeenCalledTimes(1) // 期望 0（内联已展示失败，请求层不应再全局 toast 双弹）
  expect(toast).toHaveBeenCalledWith('fund flow store busy', 'error')
  expect(host.textContent).toContain('资金流向加载失败')
  expect(host.textContent).not.toContain('还没有南向净流入。')
  expect(host.textContent).not.toContain('还没有融资融券汇总。')
  expect(host.textContent).not.toContain('还没有 ETF 份额')

  // 第二段：全新 QueryClient + 挂起请求，卸载 FundFlow 后 React Query 无法取消底层 fetch
  act(() => root.unmount())
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  vi.clearAllMocks()
  let capturedSignal: AbortSignal | undefined
  let releaseFetch!: (res: Response) => void
  const hangMock = vi.fn().mockImplementation((_input: unknown, init?: RequestInit) => {
    capturedSignal = init?.signal ?? undefined
    return new Promise<Response>(resolve => { releaseFetch = resolve })
  })
  vi.stubGlobal('fetch', hangMock)
  await renderFundFlow()
  expect(hangMock).toHaveBeenCalledTimes(1)
  expect(capturedSignal).toBeDefined()

  await act(async () => { root.unmount() })
  await flush(4)
  expect(capturedSignal?.aborted).toBe(false) // 期望 true（组件卸载/查询取消应中止底层 HTTP 连接）

  // 清理：释放挂起响应，触发 performRequest finally 清除内部 30s 超时 timer
  releaseFetch(new Response(JSON.stringify({ industry: { trade_date: null, snapshot: null, items: [] } }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }))
  await flush(2)
})

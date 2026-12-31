// @vitest-environment jsdom
/**
 * Item 164 A2 监控中心告警列表状态机边界（纯测试，0 业务源码改动）。
 *
 * - 正契约：已有旧告警数据但查询进入 error 时，列表只显 ErrorState 不伪装「暂无触发记录」，手动重试回调 refetch；
 * - KNOWN_PRODUCT_GAP_*：alertsList（Monitor 10s 兜底轮询唯一接口）未 quiet:true 且无 signal 参数，
 *   连续轮询失败每次弹全局错误 toast，且调用方无法传入 AbortSignal 取消在途请求。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { api, type AlertEvent } from '@/lib/api'
import { AlertsList } from './Monitor'

vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))
vi.mock('@/lib/useCustomSignalNames', () => ({ useCustomSignalNames: () => ({}) }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))

const staleAlert: AlertEvent = {
  uid: 'u-old', ts: 1_700_000_000_000, rule_id: 'mr_1', rule_name: '旧规则', source: 'signal', type: 'signal_demo',
  symbol: '000001.SZ', name: '旧告警标的', message: '旧缓存告警正文标记OLD', severity: 'info',
}

let host: HTMLDivElement
let root: Root
let client: QueryClient

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  client.clear()
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('A2 正契约：持有旧缓存但查询失败时只显「触发记录加载失败」与重试，绝不伪装「暂无触发记录」', async () => {
  const refetch = vi.fn()
  const alertsQuery = {
    data: { alerts: [staleAlert], total: 1 },
    isLoading: false,
    isFetching: false,
    isError: true,
    refetch,
  } as never

  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/monitor']}>
          <AlertsList
            alertsQuery={alertsQuery}
            confirmClear={false}
            setConfirmClear={() => {}}
            total={1}
            enterTs={0}
            monitorExtFields={{ concept: null, industry: null }}
            evidenceCardEnabled={false}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })

  const text = host.textContent ?? ''
  expect(text).toContain('触发记录加载失败')
  expect(text).not.toContain('暂无触发记录')
  expect(text).not.toContain('旧缓存告警正文标记OLD')

  const retryBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('重试') || b.textContent?.includes('重新加载') || b.textContent?.includes('重试加载'))
  expect(retryBtn).toBeTruthy()
  await act(async () => { retryBtn!.click() })
  expect(refetch).toHaveBeenCalledTimes(1)
})

it('KNOWN_PRODUCT_GAP_A2_alertsList轮询接口非quiet且无signal_连续两次后台轮询500反复弹全局toast', async () => {
  const external: string[] = []
  const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
    const url = String(input)
    if (!url.startsWith('/')) {
      external.push(url)
      throw new Error(`EXTERNAL_NETWORK_DENIED ${url}`)
    }
    return new Response(JSON.stringify({ detail: 'alerts backend 500' }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fetchMock)

  await expect(api.alertsList({ days: 7, limit: 500 })).rejects.toMatchObject({ status: 500 })
  await expect(api.alertsList({ days: 7, limit: 500 })).rejects.toMatchObject({ status: 500 })

  expect(fetchMock).toHaveBeenCalledTimes(2)
  // 当前缺陷事实：alertsList 不传 quiet -> 每次失败都弹一次全局错误 toast（10s 轮询下周期性刷屏）；
  // 也不接受调用方 signal -> 切 filter/卸载页面无法中止在途 alertsList。
  expect(toast).toHaveBeenCalledTimes(2) // 期望 1 或 0（告警列表已有内联 ErrorState + 重试，轮询失败不应反复全局弹窗）
  expect(external).toEqual([])
})

// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { MonitorWidget } from '@/components/dashboard/widgets'
import { Review } from './Review'
import { StockPicker } from './StockPicker'

vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/lib/reviewStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/reviewStore')>(),
  startReviewGeneration: vi.fn(),
  isReviewGenerating: () => false,
}))
vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))
vi.mock('@/components/picker/SourceDropdown', () => ({
  SourceDropdown: ({ label, onToggle }: { label: string; onToggle: (id: string) => void }) =>
    label === '技术面/短线' && ['A', 'B'].map(id =>
      <button key={id} onClick={() => onToggle(id)}>选{id}</button>),
}))
vi.mock('@/components/WatchlistAddMenu', () => ({
  WatchlistAddMenu: ({ disabled, onSelect }: { disabled: boolean; onSelect: () => void }) =>
    <button disabled={disabled} onClick={() => onSelect()}>批量加自选</button>,
}))
vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: {
    ...actual.api,
    pickerSources: async () => ({ groups: [{ id: 'technical', items: ['A', 'B'].map(id => ({ id, name: id })) }] }),
    pickerRun: vi.fn(async ({ sources }: { sources: { id: string }[] }) => ({
      rows: sources.map(({ id }) => ({ symbol: id + '股', strategies: [] })),
    })),
    watchlistBatchAdd: vi.fn(async () => ({ added: 1 })),
    preferences: async () => ({}),
    dragonTiger: async () => ({}),
    overviewMarket: vi.fn(async () => ({ as_of: '2026-12-28', emotion: { label: '亢奋' } })),
    reviewReportsList: vi.fn(),
    alertsList: vi.fn(async () => ({ alerts: [] })),
    customSignalsList: async () => ({ signals: [] }),
  } }
})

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
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  host.remove()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function Location() {
  return <output>{useLocation().search}</output>
}
async function mount(node: ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <MemoryRouter>{node}<Location /></MemoryRouter>
  </QueryClientProvider>))
}
function button(label: string) {
  const target = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  if (!target) throw Error(label)
  return target
}
async function click(label: string) {
  await act(async () => button(label).click())
}
async function waitForText(text: string) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)) })
    expect(host.textContent).toContain(text)
  })
}

async function runA() {
  await mount(<StockPicker />)
  await waitForText('选A')
  await click('选A')
  await click('运行')
  await waitForText('A股')
}

it.each(['切换策略', '运行失败', '修改参数'])('%s后锁定快照，重跑绑定 B', async reason => {
  const download = vi.fn()
  vi.stubGlobal('URL', class extends URL { static createObjectURL = download })
  await runA()
  if (reason === '运行失败') {
    vi.mocked(api.pickerRun).mockRejectedValueOnce(Error('offline'))
    await click('运行')
  } else if (reason === '修改参数') {
    await click('交集')
  } else {
    await click('选A')
    await click('选B')
  }
  await waitForText('已过期')
  for (const label of ['一键回测', '批量加自选', '导出CSV']) {
    const target = button(label)
    expect(target.disabled).toBe(true)
    // 直接调用 React 绑定的回调，绕过原生 disabled。
    const key = Object.keys(target).find(k => k.startsWith('__reactProps$'))!
    await act(async () => Reflect.get(target, key).onClick())
  }
  expect(host.querySelector('output')!.textContent).toBe('')
  expect(api.watchlistBatchAdd).not.toHaveBeenCalled()
  expect(download).not.toHaveBeenCalled()
  if (reason === '修改参数') {
    await click('并集')
    expect(button('一键回测').disabled).toBe(true)
  }
  if (reason !== '切换策略') {
    await click('选A')
    await click('选B')
  }
  await click('运行')
  await waitForText('B股')
  expect(host.textContent).not.toContain('已过期')
  await click('一键回测')
  expect(decodeURIComponent(host.querySelector('output')!.textContent!)).toBe('?symbols=B股&strategy=B')
})

it('多来源显示完整名单并阻止首条回测', async () => {
  await runA()
  await click('选B')
  await click('运行')
  await waitForText('B股')
  expect(host.textContent).toContain('A、B')
  expect(host.textContent).toContain('单一策略')
  expect(button('一键回测').disabled).toBe(true)
  expect(button('导出CSV').disabled).toBe(false)
  await click('批量加自选')
  expect(vi.mocked(api.watchlistBatchAdd).mock.calls[0][0]).toEqual(['A股', 'B股'])
})

it('固定名单提示事后偏差', async () => {
  await runA()
  expect(host.textContent).toContain('事后/幸存者偏差')
})

it.each(['冷静', ''])('历史报告只用归档情绪 [%s]', async label => {
  vi.mocked(api.reviewReportsList).mockResolvedValueOnce({ reports: [{
    id: '1', as_of: '2024-05-10', content: '历史正文', emotion_label: label, emotion_score: 0,
  }] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
  await mount(<Review />)
  await waitForText('2026-12-28 · 情绪 亢奋')
  expect(host.textContent).toContain('亢奋')
  expect(host.textContent).toContain('情绪温度')
  const date = [...host.querySelectorAll('span')].find(s => s.textContent === '2024-05-10')!
  await act(async () => date.click())
  await click('刷新')
  await waitForText('历史正文')
  expect(api.overviewMarket).toHaveBeenCalledWith(undefined)
  expect(host.textContent).not.toContain('亢奋')
  expect(host.textContent).not.toContain('情绪温度')
  expect(host.textContent).not.toContain('2024-05-10 · 情绪 亢奋')
  expect(host.textContent).toContain('2024-05-10 · ' + (label ? '情绪 冷静 0' : '历史情绪未知'))
  await click('生成复盘')
  await waitForText('情绪温度')
  expect(host.textContent).toContain('2026-12-28 · 情绪 亢奋')
  expect(host.textContent).toContain('亢奋')
  expect(host.textContent).toContain('情绪温度')
})

it('监控首次请求中不显示空态', async () => {
  vi.mocked(api.alertsList).mockImplementationOnce(() => new Promise(() => {}))
  await mount(<MonitorWidget onStockClick={vi.fn()} />)
  expect(host.textContent).toContain('加载中')
  expect(host.textContent).not.toContain('暂无')
})

it('监控失败可重试，成功空响应才显示暂无', async () => {
  vi.mocked(api.alertsList).mockRejectedValueOnce(Error('offline'))
  await mount(<MonitorWidget onStockClick={vi.fn()} />)
  await waitForText('加载失败')
  expect(host.textContent).toContain('offline')
  expect(host.textContent).not.toContain('暂无')
  await click('重试')
  await waitForText('暂无触发记录')
  expect(api.alertsList).toHaveBeenCalledTimes(2)
  expect(host.textContent).not.toContain('加载失败')
})

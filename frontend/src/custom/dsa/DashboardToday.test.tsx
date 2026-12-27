// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DashboardPanel } from './DashboardPanel'
import { dsaUpstream } from './client'

vi.mock('./client', async importOriginal => ({
  ...await importOriginal<typeof import('./client')>(), dsaUpstream: vi.fn(),
}))
vi.mock('@/lib/api', () => ({ api: { watchlistList: async () => ({ symbols: [] }) } }))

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

async function mount(node: ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <MemoryRouter>{node}</MemoryRouter>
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

it.each([true, false])('今日决策与历史翻页独立，有今日记录=%s', async present => {
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
  const old = { id: 1, stock_code: '600001', created_at: '2024-05-10' }
  const unknown = [{ id: 2, stock_code: '600002' }, { id: 3, stock_code: '600003', created_at: '2024-02-31' }]
  const midnight = new Date(day + 'T00:01:00+08:00').toISOString()
  const current = present ? [{ id: 4, stock_code: '600004', created_at: midnight }] : []
  vi.mocked(dsaUpstream).mockImplementation(async path => ({
    items: path.includes('limit=100') ? [old, ...unknown, ...current]
      : path.includes('page=2') ? current : [old, ...unknown], total: 80,
  }))
  await mount(<DashboardPanel reachable sample={false} />)
  await waitForText('600001')
  const section = (label: string) => [...host.querySelectorAll('h2')].find(h => h.textContent === label)!.closest('section')!
  await waitForText(present ? '600004' : '今日暂无决策')
  const today = section('今日决策').textContent
  expect(today).not.toContain('600001')
  expect(today).not.toContain('日期未知')
  expect(today).toContain(present ? '600004' : '今日暂无决策')
  if (present) expect(today).toContain(day)
  expect(section('历史决策').textContent).toContain('2024-05-10')
  expect(section('历史决策').textContent?.match(/日期未知/g)).toHaveLength(2)
  await click('更早的记录')
  await waitForText('第 2 /')
  expect(section('今日决策').textContent).toBe(today)
  expect(section('历史决策').textContent).not.toContain('600001')
})

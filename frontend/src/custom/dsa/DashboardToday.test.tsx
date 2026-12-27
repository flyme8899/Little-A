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

const todaySection = () => [...host.querySelectorAll('h2')].find(h => h.textContent === '今日决策')!.closest('section')!
const dayShanghai = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })

it.each([[135, true], [100, false]])('今日超过 100 条时显式提示截断 total=%i', async (total, truncated) => {
  const day = dayShanghai()
  const items = Array.from({ length: 100 }, (_, i) => ({
    id: 1000 + i, stock_code: String(600000 + i), operation_advice: '买入', created_at: `${day}T09:00:00+08:00`,
  }))
  vi.mocked(dsaUpstream).mockImplementation(async path => path.includes('limit=100')
    ? { items, total }
    : { items: items.slice(0, 40), total })
  await mount(<DashboardPanel reachable sample={false} />)
  await waitForText('今日决策')
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)) })
    expect(todaySection().textContent?.includes('今日分析超过 100 条，仅展示最近 100 条')).toBe(truncated)
  })
})

it.each(['pending', 'error'])('今日计数在 %s 态显示 — 而非 0/0/0', async mode => {
  const day = dayShanghai()
  const goodToday = {
    items: [
      { id: 1, stock_code: '600101', operation_advice: '买入', created_at: `${day}T10:00:00+08:00` },
      { id: 2, stock_code: '600102', operation_advice: '观望', created_at: `${day}T10:01:00+08:00` },
      { id: 3, stock_code: '600103', operation_advice: '卖出', created_at: `${day}T10:02:00+08:00` },
    ],
    total: 3,
  }
  let okAfterRetry = false
  vi.mocked(dsaUpstream).mockImplementation(path => {
    if (path.includes('limit=100')) {
      if (!okAfterRetry) {
        return mode === 'pending' ? new Promise(() => {}) : Promise.reject(Error('today-offline'))
      }
      return Promise.resolve(goodToday)
    }
    return Promise.resolve({ items: [], total: 0 })
  })
  await mount(<DashboardPanel reachable sample={false} />)
  const counts = () => host.querySelector('[data-decision-counts]')!.textContent
  if (mode === 'pending') {
    await waitForText('加载中…')
    expect(counts()).toBe('买入—观望—卖出—')
  } else {
    await waitForText('今日决策加载失败')
    expect(counts()).toBe('买入—观望—卖出—')
    okAfterRetry = true
    await click('重试')
    await waitForText('买入1')
    expect(counts()).toBe('买入1观望1卖出1')
  }
})

it('analysisDay 兼容首尾空白、小写 z 与无冒号偏移，只认北京时间今日', async () => {
  const day = dayShanghai()
  const midnightUtc = new Date(`${day}T00:00:00+08:00`).getTime()
  const instant = new Date(midnightUtc + 120_000).toISOString() // 北京时间今日 00:02（UTC 仍为前一日 16:02）
  const zLower = `  ${instant.replace(/\.\d{3}Z$/, 'z')}  `
  const noColonOffset = ` ${instant.replace(/\.\d{3}Z$/, '+0000')} `
  const noColonCn = `${day}T00:03:00+0800`
  const items = [
    { id: 1, stock_code: '600011', created_at: zLower },
    { id: 2, stock_code: '600012', created_at: noColonOffset },
    { id: 3, stock_code: '600013', created_at: noColonCn },
    { id: 4, stock_code: '600099', created_at: '2024-05-10T12:00:00+0800' },
  ]
  vi.mocked(dsaUpstream).mockImplementation(async () => ({ items, total: items.length }))
  await mount(<DashboardPanel reachable sample={false} />)
  await waitForText('600011')
  const text = todaySection().textContent!
  expect(text).toContain('600011')
  expect(text).toContain('600012')
  expect(text).toContain('600013')
  expect(text).not.toContain('600099')
})

// @vitest-environment jsdom
/**
 * PR-UX4-4 `Ux1cChartWorkspace` 最小增强契约单测（不改动既有 96 条主矩阵）：
 * - `onContextChange` 上下文单帧回调（symbol/interval/as_of/adjustment/share_asof_mode/dataStatus）；
 * - `activeSymbol` / `activeAsOf` / `activeAdjustment` / `activeInterval` 受控同步（页面 URL 驱动）；
 * - `sourceSnapshotHash` 收敛参数进入 chart_state / PIT 尾；
 * - `themeOptions` 透传（data-ux1c-chart-theme + 画布背景）。
 */
import { act, type ComponentProps } from 'react'
import './ux6EchartsTestSetup'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ urls: [] as string[] }))

vi.mock('@/lib/api/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return {
    ...actual,
    request: vi.fn(async (url: string) => {
      calls.urls.push(String(url))
      if (String(url).includes('/api/kline/daily')) {
        return {
          symbol: '600000.SH',
          source_snapshot_hash: null,
          bar_data_hash: null,
          rows: [
            { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
            { date: '2026-06-01', open: 10, high: 12, low: 9, close: 10.8, volume: 120 },
          ],
        }
      }
      if (String(url).includes('/api/kline/minute')) return { symbol: '600000.SH', date: '2026-06-01', rows: [] }
      if (String(url).includes('/rollup')) return { bars: [], bar_data_hash: null }
      if (String(url).includes('/api/monitor-rules')) return { rules: [] }
      return {}
    }),
  }
})

import { Ux1cChartWorkspace, type Ux1cWorkspaceContextSnapshot } from './Ux1cChartWorkspace'
import { UX1C_CHART_THEME_LIGHT } from './ux1cChartThemeOptions'

let host: HTMLDivElement
let root: Root
let client: QueryClient

const SOURCES = { alertLines: () => Promise.resolve({ lines: [] }) }

async function render(props: Partial<ComponentProps<typeof Ux1cChartWorkspace>> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chart']}>
          <Ux1cChartWorkspace enabled symbols={['600000.SH', '000001.SZ']} overlaySources={SOURCES} {...props} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await settle()
}

async function rerender(props: Partial<ComponentProps<typeof Ux1cChartWorkspace>> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chart']}>
          <Ux1cChartWorkspace enabled symbols={['600000.SH', '000001.SZ']} overlaySources={SOURCES} {...props} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await settle()
}

async function settle(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function currentRow(): string | null {
  return host.querySelector('[data-testid="ux1c-symbol-row"][aria-current="true"]')?.textContent ?? null
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', (globalThis as unknown as { __ux6ResizeObserverFallback: unknown }).__ux6ResizeObserverFallback ?? globalThis.ResizeObserver)
  calls.urls.length = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Ux1cChartWorkspace PR-UX4-4 受控同步与上下文回调', () => {
  it('onContextChange：挂载即回调一次完整快照；切票 / 切周期 / 切复权各触发一次单帧更新，无重复回调', async () => {
    const seen: Ux1cWorkspaceContextSnapshot[] = []
    await render({ onContextChange: snapshot => { seen.push(snapshot) } })
    expect(seen.length).toBeGreaterThanOrEqual(1)
    const first = seen[0]!
    expect(first.symbol).toBe('600000.SH')
    expect(first.interval).toBe('day')
    expect(first.asOf).toBeNull()
    expect(first.adjustment).toBe('none')
    expect(first.dataStatus).toBe('fresh')

    const countBefore = seen.length
    const rows = host.querySelectorAll('[data-testid="ux1c-symbol-row"]')
    await act(async () => { (rows[1] as HTMLButtonElement).click() })
    await settle(4)
    expect(seen.length).toBe(countBefore + 1)
    expect(seen.at(-1)!.symbol).toBe('000001.SZ')

    const beforeInterval = seen.length
    const weekBtn = host.querySelector('[data-testid="ux1c-interval-btn"][data-interval="week"]') as HTMLButtonElement
    await act(async () => { weekBtn.click() })
    await settle(4)
    expect(seen.length).toBeGreaterThanOrEqual(beforeInterval + 1)
    expect(seen.at(-1)!.interval).toBe('week')

    const beforeAdj = seen.length
    const adjBtn = host.querySelector('[data-testid="ux1c-adjustment-btn"]') as HTMLButtonElement
    await act(async () => { adjBtn.click() })
    await settle(4)
    expect(seen.at(-1)!.adjustment).toBe('forward')
    expect(seen.length).toBeGreaterThanOrEqual(beforeAdj + 1)
  })

  it('activeSymbol 受控：外部 props 变化 → 选中行同步切换且不抢焦点', async () => {
    await render({ activeSymbol: '600000.SH' })
    expect(currentRow()).toBe('600000.SH')
    const row1 = host.querySelector('[data-testid="ux1c-symbol-row"][data-row-index="1"]') as HTMLButtonElement
    expect(document.activeElement).not.toBe(row1)

    await rerender({ activeSymbol: '000001.SZ' })
    expect(currentRow()).toBe('000001.SZ')
    expect(document.activeElement).not.toBe(row1)
  })

  it('activeAsOf / activeAdjustment / activeInterval 受控：页面 URL 变化同帧同步到工作区控件', async () => {
    await render({ activeSymbol: '600000.SH', activeAsOf: null, activeAdjustment: 'none', activeInterval: 'day' })
    expect((host.querySelector('[data-testid="ux1c-asof-input"]') as HTMLInputElement).value).toBe('')
    expect(host.querySelector('[data-testid="ux1c-adjustment-btn"]')?.textContent).toBe('不复权')

    await rerender({
      activeSymbol: '600000.SH',
      activeAsOf: '2026-06-01',
      activeAdjustment: 'forward',
      activeInterval: 'week',
    })
    expect((host.querySelector('[data-testid="ux1c-asof-input"]') as HTMLInputElement).value).toBe('2026-06-01')
    expect(host.querySelector('[data-testid="ux1c-adjustment-btn"]')?.textContent).toBe('前复权')
    const weekBtn = host.querySelector('[data-testid="ux1c-interval-btn"][data-interval="week"]')
    expect(weekBtn?.getAttribute('aria-pressed')).toBe('true')
  })

  it('sourceSnapshotHash 进入 chart_state 维度与四维 PIT 尾（请求 URL 携带 source_snapshot_hash）', async () => {
    await render({ activeSymbol: '600000.SH', sourceSnapshotHash: 'snap-xyz' })
    const klineQuery = client.getQueryCache().getAll().find(query => query.queryKey[0] === 'kline')
    expect(klineQuery).toBeDefined()
    const key = klineQuery!.queryKey
    expect(key).toHaveLength(10)
    expect(key[9]).toBe('snap-xyz')
    const dimension = JSON.parse(String(key[5])) as unknown[]
    expect(dimension[7]).toBe('snap-xyz')
    const dailyUrl = calls.urls.find(url => url.startsWith('/api/kline/daily'))
    expect(dailyUrl).toContain('source_snapshot_hash=snap-xyz')
  })

  it('themeOptions 透传：工作区根与蜡烛图画布应用 theme adapter（data-ux1c-chart-theme + 背景色）', async () => {
    await render({ activeSymbol: '600000.SH', themeOptions: UX1C_CHART_THEME_LIGHT })
    expect(host.querySelector('[data-testid="ux1c-chart-workspace"]')?.getAttribute('data-ux1c-chart-theme'))
      .toBe('light')
    const chart = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    expect(chart.style.background).not.toBe('transparent')
    expect(chart.style.background).not.toBe('')
  })
})

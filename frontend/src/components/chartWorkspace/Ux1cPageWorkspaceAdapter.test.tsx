// @vitest-environment jsdom
/**
 * PR-UX4-4 共用挂载适配器 `Ux1cPageWorkspaceAdapter` 单测：
 * - 单实例互斥（工作区 ON 且未切回经典时仅挂载 Ux1cChartWorkspace，经典 0 挂载 / 0 激活查询）；
 * - 胶囊「专业图表工作区 / 经典图表」原地单实例互切且不改写 URL（收敛参数不丢）；
 * - 直连 `ux4CanonicalContext.tsx`：外层 Provider 单事务同帧 commit；无 Provider 兜底不抛错；
 * - 页面初始化 / URL 变化 / 工作区内切票 / as_of / interval / adjustment → canonical + URL 同帧同步；
 * - 图表主题响应当前 `[data-la-theme]`（theme/options adapter，非 CSS 改画布）；
 * - 浮层（抽屉/弹窗/命令面板）打开联动 shortcutSuppressed 静默快捷键；
 * - gateBlocked：两视图均不挂载、0 请求、URL 原样保留（绝不静默修复非法收敛参数）。
 */
import { act, useCallback, useState, type ReactNode } from 'react'
import './ux6EchartsTestSetup'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const net = vi.hoisted(() => ({
  calls: [] as string[],
  handler: null as null | ((path: string) => unknown),
}))

function respondDefault(path: string): unknown {
  if (path.startsWith('/api/kline/daily')) {
    return {
      symbol: '600000.SH',
      source: 'local',
      source_snapshot_hash: null,
      bar_data_hash: 'b'.repeat(64),
      rows: [
        { date: '2026-05-29', open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
        { date: '2026-06-01', open: 10, high: 12, low: 9, close: 10.8, volume: 120 },
      ],
    }
  }
  if (path.startsWith('/api/kline/minute')) {
    return { symbol: '600000.SH', date: '2026-06-01', rows: [] }
  }
  if (path.includes('/rollup')) {
    return { bars: [], bar_data_hash: null }
  }
  if (path.startsWith('/api/monitor-rules')) return { rules: [] }
  if (path.startsWith('/api/watchlist')) return { symbols: [] }
  return {}
}

vi.mock('@/lib/api/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return {
    ...actual,
    request: vi.fn(async (path: string) => {
      net.calls.push(String(path))
      return net.handler ? net.handler(String(path)) : respondDefault(String(path))
    }),
  }
})

import { Ux1cPageWorkspaceAdapter, type Ux1cPageWorkspaceAdapterProps } from './Ux1cPageWorkspaceAdapter'
import {
  DEFAULT_UX4_DECISION_STEPS,
  Ux4CanonicalProvider,
  useUx4CanonicalCommit,
  useUx4CanonicalContext,
  type Ux4CanonicalContextValue,
} from '@/lib/ux4CanonicalContext'

let host: HTMLDivElement
let root: Root
let client: QueryClient
let canonicalSeen: Ux4CanonicalContextValue[] = []
let themeShell: HTMLDivElement | null = null

const DEFAULT_ENTRY = '/stock-analysis?ux_preview=1&chart_workspace=1'

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location-search" data-search={location.search} />
}

function CanonicalProbe() {
  const ctx = useUx4CanonicalContext()
  canonicalSeen.push(ctx)
  return (
    <div
      data-testid="canonical-probe"
      data-route={ctx.route}
      data-symbol={ctx.symbol ?? ''}
      data-asof={ctx.asOf ?? ''}
      data-share-asof-mode={ctx.shareAsofMode}
      data-adjustment={ctx.adjustment}
      data-strict-pit={String(ctx.strictPit)}
      data-hash={ctx.sourceSnapshotHash ?? ''}
      data-data-status={ctx.dataStatus}
      data-shortcut-suppressed={String(ctx.shortcutSuppressed)}
    />
  )
}

function NavProbe({ to }: { to: string }) {
  const navigate = useNavigate()
  return <button data-testid="nav-to" onClick={() => navigate(to)}>nav</button>
}

/** R3 P3：可切换 route / 有效 symbol 的受控宿主。 */
function DecisionStepsHost() {
  const [route, setRoute] = useState('/stock-analysis')
  const [symbol, setSymbol] = useState('600000.SH')
  const renderClassic = useCallback(() => <div data-testid="classic-stub">经典</div>, [])
  return (
    <div>
      <button type="button" data-testid="steps-switch-symbol" onClick={() => setSymbol('000001.SZ')}>switch-symbol</button>
      <button type="button" data-testid="steps-switch-route" onClick={() => setRoute('/indices')}>switch-route</button>
      <Ux1cPageWorkspaceAdapter
        route={route}
        symbols={['600000.SH', '000001.SZ']}
        activeSymbol={symbol}
        renderClassic={renderClassic}
      />
    </div>
  )
}

/** R3 P3：外部消费者置位 decisionSteps（模拟决策流程确认）。 */
function StepsMutator() {
  const commit = useUx4CanonicalCommit()
  return (
    <button
      type="button"
      data-testid="steps-set-all"
      onClick={() => commit({
        decisionSteps: { step1Confirmed: true, step2Confirmed: true, step3Acknowledged: true },
      })}
    >
      set-steps
    </button>
  )
}

function baseProps(overrides: Partial<Ux1cPageWorkspaceAdapterProps> = {}): Ux1cPageWorkspaceAdapterProps {
  return {
    route: '/stock-analysis',
    symbols: ['600000.SH', '000001.SZ'],
    activeSymbol: '600000.SH',
    asOf: null,
    shareAsofMode: null,
    adjustment: 'none',
    strictPit: false,
    sourceSnapshotHash: null,
    renderClassic: () => <div data-testid="classic-stub">经典图表节点</div>,
    ...overrides,
  }
}

async function renderAdapter(opts: {
  entry?: string
  props?: Partial<Ux1cPageWorkspaceAdapterProps>
  withProvider?: boolean
  extra?: ReactNode
} = {}) {
  const { entry = DEFAULT_ENTRY, props, withProvider = false, extra } = opts
  await act(async () => {
    const adapter = <Ux1cPageWorkspaceAdapter {...baseProps(props)} />
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <QueryClientProvider client={client}>
          {withProvider ? (
            <Ux4CanonicalProvider>
              {adapter}
              <CanonicalProbe />
            </Ux4CanonicalProvider>
          ) : adapter}
          <LocationProbe />
          {extra}
        </QueryClientProvider>
      </MemoryRouter>,
    )
  })
  await settle()
}

async function settle(times = 8) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

function searchOfHost(): string {
  return host.querySelector('[data-testid="location-search"]')?.getAttribute('data-search') ?? ''
}

function activeKlineQueryCount(): number {
  return client.getQueryCache().getAll()
    .filter(query => query.queryKey[0] === 'kline' && query.getObserversCount() > 0)
    .length
}

function canonicalProbe() {
  return host.querySelector('[data-testid="canonical-probe"]')
}

async function click(testId: string) {
  const el = host.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null
  expect(el).not.toBeNull()
  await act(async () => { el!.click() })
}

function pressKey(key: string) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', (globalThis as unknown as { __ux6ResizeObserverFallback: unknown }).__ux6ResizeObserverFallback ?? globalThis.ResizeObserver)
  net.calls.length = 0
  net.handler = null
  canonicalSeen = []
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  themeShell?.remove()
  themeShell = null
  document.querySelectorAll('[role="dialog"]').forEach(el => el.remove())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

describe('单实例互斥 + 胶囊切换（严禁双渲染）', () => {
  it('工作区 ON 默认仅挂载 Ux1cChartWorkspace（经典 0 挂载 / 0 激活 K 线查询）；点「经典图表」原地切回且 URL 收敛参数不丢；再切回仍单实例', async () => {
    const entry = '/stock-analysis?ux_preview=1&chart_workspace=1&chart_state=keep-me'
      + '&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=forward&source_snapshot_hash=snap-abc'
    await renderAdapter({
      entry,
      props: {
        asOf: '2026-06-01',
        shareAsofMode: 'display_compat',
        adjustment: 'forward',
        sourceSnapshotHash: 'snap-abc',
      },
    })

    // 单实例：仅工作区，经典 0 挂载；且仅 1 条激活 K 线查询（无重复 K 线请求）
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="classic-stub"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux1c-page-workspace-adapter"]')?.getAttribute('data-ux1c-adapter-view'))
      .toBe('workspace')
    expect(activeKlineQueryCount()).toBe(1)
    expect(net.calls.filter(path => path.startsWith('/api/kline/daily'))).toHaveLength(1)

    // 点「经典图表」：原地单实例切回，工作区卸载（激活 kline 查询归零），URL 收敛参数原样保留
    await click('ux1c-view-classic')
    await settle(4)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelectorAll('[data-testid="classic-stub"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-classic-chart-view"]')).not.toBeNull()
    expect(activeKlineQueryCount()).toBe(0)
    const paramsAfterClassic = new URLSearchParams(searchOfHost())
    expect(paramsAfterClassic.get('ux_preview')).toBe('1')
    expect(paramsAfterClassic.get('chart_workspace')).toBe('1')
    expect(paramsAfterClassic.get('chart_state')).toBe('keep-me')
    expect(paramsAfterClassic.get('as_of')).toBe('2026-06-01')
    expect(paramsAfterClassic.get('share_asof_mode')).toBe('display_compat')
    expect(paramsAfterClassic.get('adjustment')).toBe('forward')
    expect(paramsAfterClassic.get('source_snapshot_hash')).toBe('snap-abc')
    expect(paramsAfterClassic.get('symbol')).toBe('600000.SH')

    // 再点「专业图表工作区」：秒切回且仍单实例
    await click('ux1c-view-workspace')
    await settle(4)
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="classic-stub"]')).toBeNull()
    expect(activeKlineQueryCount()).toBe(1)
  })

  it('经典视图下工作区保持卸载：切回经典后 0 工作区 DOM 且不再发起工作区查询', async () => {
    await renderAdapter()
    await click('ux1c-view-classic')
    await settle(6)
    const callsAfterClassic = net.calls.length
    await settle(6)
    expect(net.calls.length).toBe(callsAfterClassic)
    expect(host.querySelector('[data-testid="ux1c-chart-workspace"]')).toBeNull()
  })
})

describe('canonical context 单事务同帧同步 + 无 Provider 兜底', () => {
  it('无外层 Provider 兜底：适配器内部挂载 Ux4CanonicalProvider，不抛错、正常渲染工作区', async () => {
    await renderAdapter()
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="ux1c-view-switch"]')).not.toBeNull()
  })

  it('外层 Provider：初始化提交全部字段；工作区内切票/切 as_of 与 URL 同帧同步（同一 act 内可读到新值）', async () => {
    await renderAdapter({
      entry: '/stock-analysis?ux_preview=1&chart_workspace=1',
      props: { adjustment: 'none', sourceSnapshotHash: 'snap-init' },
      withProvider: true,
    })
    expect(canonicalProbe()?.getAttribute('data-route')).toBe('/stock-analysis')
    expect(canonicalProbe()?.getAttribute('data-symbol')).toBe('600000.SH')
    expect(canonicalProbe()?.getAttribute('data-share-asof-mode')).toBe('display_compat')
    expect(canonicalProbe()?.getAttribute('data-adjustment')).toBe('none')
    expect(canonicalProbe()?.getAttribute('data-strict-pit')).toBe('false')
    expect(canonicalProbe()?.getAttribute('data-hash')).toBe('snap-init')
    expect(['fresh', 'reconnecting']).toContain(canonicalProbe()?.getAttribute('data-data-status'))

    // 工作区内切票：同一 act 内 canonical 与 URL 同帧更新（无中间部分状态）
    const beforeSnapshots = canonicalSeen.length
    const rows = host.querySelectorAll('[data-testid="ux1c-symbol-row"]')
    await act(async () => { (rows[1] as HTMLButtonElement).click() })
    expect(canonicalProbe()?.getAttribute('data-symbol')).toBe('000001.SZ')
    expect(new URLSearchParams(searchOfHost()).get('symbol')).toBe('000001.SZ')
    const firstAfter = canonicalSeen.slice(beforeSnapshots).find(s => s.symbol === '000001.SZ')
    expect(firstAfter).toBeDefined()
    expect(firstAfter!.route).toBe('/stock-analysis')
    expect(firstAfter!.shareAsofMode).toBe('display_compat')
    expect(firstAfter!.adjustment).toBe('none')
    expect(firstAfter!.strictPit).toBe(false)
    expect(firstAfter!.sourceSnapshotHash).toBe('snap-init')
    await settle(6)

    // 工作区内切 as_of：canonical asOf + URL as_of 同步
    const input = host.querySelector('[data-testid="ux1c-asof-input"]') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '2026-06-05')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await settle(6)
    expect(canonicalProbe()?.getAttribute('data-asof')).toBe('2026-06-05')
    expect(canonicalProbe()?.getAttribute('data-share-asof-mode')).toBe('display_compat')
    expect(new URLSearchParams(searchOfHost()).get('as_of')).toBe('2026-06-05')
    expect(new URLSearchParams(searchOfHost()).get('share_asof_mode')).toBe('display_compat')
  })

  it('工作区内切周期（周 K）与复权口径（前复权）：URL chart_interval / adjustment 同步，canonical adjustment 同步', async () => {
    await renderAdapter({ withProvider: true })

    const weekBtn = host.querySelector('[data-testid="ux1c-interval-btn"][data-interval="week"]') as HTMLButtonElement
    await act(async () => { weekBtn.click() })
    await settle(4)
    expect(new URLSearchParams(searchOfHost()).get('chart_interval')).toBe('week')
    expect(new URLSearchParams(searchOfHost()).get('adjustment')).toBeNull()

    const adjBtn = host.querySelector('[data-testid="ux1c-adjustment-btn"]') as HTMLButtonElement
    await act(async () => { adjBtn.click() })
    await settle(4)
    expect(canonicalProbe()?.getAttribute('data-adjustment')).toBe('forward')
    expect(new URLSearchParams(searchOfHost()).get('adjustment')).toBe('forward')
    expect(new URLSearchParams(searchOfHost()).get('chart_interval')).toBe('week')
  })

  it('URL 变化（导航）→ 工作区受控同步 as_of / share_asof_mode / adjustment 并单事务提交 canonical', async () => {
    // 由 URL 派生 props 的宿主（与两页真实用法一致）
    function UrlDrivenHarness() {
      const location = useLocation()
      const params = new URLSearchParams(location.search)
      const asOf = params.get('as_of')
      const shareRaw = params.get('share_asof_mode')
      const shareAsofMode = shareRaw === 'strict_pit' || shareRaw === 'display_compat' ? shareRaw : null
      const adjRaw = params.get('adjustment')
      const adjustment = adjRaw === 'forward' ? 'forward' : 'none'
      const symbol = params.get('symbol') ?? '600000.SH'
      const renderClassic = useCallback(() => <div data-testid="classic-stub">经典</div>, [])
      return (
        <Ux1cPageWorkspaceAdapter
          route="/stock-analysis"
          symbols={['600000.SH', '000001.SZ']}
          activeSymbol={symbol}
          asOf={asOf}
          shareAsofMode={shareAsofMode}
          adjustment={adjustment}
          renderClassic={renderClassic}
        />
      )
    }
    const target = '/stock-analysis?ux_preview=1&chart_workspace=1&symbol=600000.SH'
      + '&as_of=2026-06-05&share_asof_mode=display_compat&adjustment=forward'
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/stock-analysis?ux_preview=1&chart_workspace=1&symbol=600000.SH']}>
          <QueryClientProvider client={client}>
            <Ux4CanonicalProvider>
              <UrlDrivenHarness />
              <NavProbe to={target} />
              <CanonicalProbe />
              <LocationProbe />
            </Ux4CanonicalProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      )
    })
    await settle()
    expect(canonicalProbe()?.getAttribute('data-asof')).toBe('')

    await click('nav-to')
    await settle(6)
    expect(canonicalProbe()?.getAttribute('data-asof')).toBe('2026-06-05')
    expect(canonicalProbe()?.getAttribute('data-share-asof-mode')).toBe('display_compat')
    expect(canonicalProbe()?.getAttribute('data-adjustment')).toBe('forward')
    const asOfInput = host.querySelector('[data-testid="ux1c-asof-input"]') as HTMLInputElement
    expect(asOfInput.value).toBe('2026-06-05')
    expect(host.querySelector('[data-testid="ux1c-adjustment-btn"]')?.textContent).toBe('前复权')
  })

  it('R3 P3：route/有效 symbol 真变化时 decisionSteps 归零默认；同股同路由重复同步不重置', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[DEFAULT_ENTRY]}>
          <QueryClientProvider client={client}>
            <Ux4CanonicalProvider>
              <DecisionStepsHost />
              <StepsMutator />
              <CanonicalProbe />
              <LocationProbe />
            </Ux4CanonicalProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      )
    })
    await settle()
    const steps = () => canonicalSeen.at(-1)?.decisionSteps
    expect(steps()).toEqual(DEFAULT_UX4_DECISION_STEPS)

    await click('steps-set-all')
    await settle(3)
    expect(steps()).toEqual({ step1Confirmed: true, step2Confirmed: true, step3Acknowledged: true })

    // 同股同路由重复同步（视图切换触发 props 同步 / URL 规范化）：不重置
    await click('ux1c-view-classic')
    await settle(4)
    await click('ux1c-view-workspace')
    await settle(4)
    expect(steps()).toEqual({ step1Confirmed: true, step2Confirmed: true, step3Acknowledged: true })

    // 有效 symbol 真变化：归零默认
    await click('steps-switch-symbol')
    await settle(6)
    expect(canonicalProbe()?.getAttribute('data-symbol')).toBe('000001.SZ')
    expect(steps()).toEqual(DEFAULT_UX4_DECISION_STEPS)

    // 再置位后 route 真变化：归零默认
    await click('steps-set-all')
    await settle(3)
    expect(steps()).toEqual({ step1Confirmed: true, step2Confirmed: true, step3Acknowledged: true })
    await click('steps-switch-route')
    await settle(6)
    expect(canonicalProbe()?.getAttribute('data-route')).toBe('/indices')
    expect(steps()).toEqual(DEFAULT_UX4_DECISION_STEPS)
  })
})

describe('theme/options adapter 响应 [data-la-theme]（非 CSS 改画布）', () => {
  it('dark → light → OFF：工作区根与蜡烛图画布随 theme adapter 实时变化，无 [data-la-theme] 时零主题属性', async () => {
    themeShell = document.createElement('div')
    themeShell.className = 'la-ux-scope'
    themeShell.setAttribute('data-la-shell', 'true')
    themeShell.setAttribute('data-la-theme', 'dark')
    document.body.append(themeShell)

    await renderAdapter()
    const ws = () => host.querySelector('[data-testid="ux1c-chart-workspace"]')
    expect(ws()?.getAttribute('data-ux1c-chart-theme')).toBe('dark')
    const chart = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    expect(chart.style.background).not.toBe('')
    expect(chart.style.background).not.toBe('transparent')
    const darkBg = chart.style.background

    await act(async () => { themeShell!.setAttribute('data-la-theme', 'light') })
    expect(ws()?.getAttribute('data-ux1c-chart-theme')).toBe('light')
    const lightBg = (host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement).style.background
    expect(lightBg).not.toBe(darkBg)

    await act(async () => { themeShell!.removeAttribute('data-la-theme') })
    expect(ws()?.hasAttribute('data-ux1c-chart-theme')).toBe(false)
    expect((host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement).style.background)
      .toBe('transparent')
  })
})

describe('shortcutSuppressed 统一联动浮层 + gateBlocked fail-closed', () => {
  it('抽屉/弹窗（role=dialog）打开 → canonical shortcutSuppressed=true 且工作区快捷键静默；关闭后快捷键恢复', async () => {
    await renderAdapter({ withProvider: true })
    expect(canonicalProbe()?.getAttribute('data-shortcut-suppressed')).toBe('false')

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    await act(async () => { document.body.append(dialog) })
    await settle(2)
    expect(canonicalProbe()?.getAttribute('data-shortcut-suppressed')).toBe('true')

    // 浮层打开时按周期快捷键 '6'（周 K）应静默：URL 不出现 chart_interval
    pressKey('6')
    await settle(2)
    expect(new URLSearchParams(searchOfHost()).get('chart_interval')).toBeNull()

    // 关闭浮层后快捷键恢复：'6'（周 K）生效并写入 URL
    await act(async () => { dialog.remove() })
    await settle(2)
    expect(canonicalProbe()?.getAttribute('data-shortcut-suppressed')).toBe('false')
    pressKey('6')
    await settle(4)
    expect(new URLSearchParams(searchOfHost()).get('chart_interval')).toBe('week')
  })

  it('gateBlocked：两视图均不挂载（工作区/经典 0 DOM）、0 请求、URL 原样保留（绝不静默修复非法参数）、canonical 仍提交', async () => {
    const invalidEntry = '/stock-analysis?chart_workspace=1&as_of=2026-02-30&share_asof_mode=display_compat&adjustment=raw'
    await renderAdapter({
      entry: invalidEntry,
      props: {
        gateBlocked: true,
        gateFallback: <div data-testid="gate-block">非法 chart_state_v1</div>,
      },
      withProvider: true,
    })
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
    expect(host.querySelector('[data-testid="classic-stub"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux1c-view-switch"]')).toBeNull()
    expect(host.querySelector('[data-testid="gate-block"]')).not.toBeNull()
    expect(net.calls).toEqual([])
    // fail-closed：URL 原样保留非法参数（绝不静默删除 as_of / 改 adjustment）
    expect(searchOfHost()).toBe('?chart_workspace=1&as_of=2026-02-30&share_asof_mode=display_compat&adjustment=raw')
    // canonical 仍单事务提交可判定字段（route/symbol/strictPit/dataStatus）
    expect(canonicalProbe()?.getAttribute('data-route')).toBe('/stock-analysis')
    expect(canonicalProbe()?.getAttribute('data-symbol')).toBe('600000.SH')
    expect(canonicalProbe()?.getAttribute('data-data-status')).toBe('unavailable')
  })

  it('strictPit 透传：shareAsofMode=strict_pit 时 canonical strictPit=true（无工作区挂载时也同帧可读）', async () => {
    await renderAdapter({
      entry: '/stock-analysis?chart_workspace=1&as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none',
      props: {
        asOf: '2026-06-01',
        shareAsofMode: 'strict_pit',
        strictPit: true,
        gateBlocked: true,
        gateFallback: <div data-testid="gate-block">strict_pit</div>,
      },
      withProvider: true,
    })
    expect(canonicalProbe()?.getAttribute('data-strict-pit')).toBe('true')
    expect(canonicalProbe()?.getAttribute('data-share-asof-mode')).toBe('strict_pit')
    expect(canonicalProbe()?.getAttribute('data-asof')).toBe('2026-06-01')
    expect(host.querySelectorAll('[data-testid="ux1c-chart-workspace"]')).toHaveLength(0)
  })
})

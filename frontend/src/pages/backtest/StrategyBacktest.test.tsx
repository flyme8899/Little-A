// @vitest-environment jsdom
/**
 * 回测页冒烟测试：
 * - 无策略时空态可渲染（不伪造成有数据，也不抛错）
 * - 有策略时展示列表 → 选中策略 → 点击「运行回测」触发 startBacktest 且参数正确
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { storage } from '@/lib/storage'
import { StrategyBacktest } from './StrategyBacktest'

const state = vi.hoisted(() => ({
  presets: [] as any[],
  startBacktestCalls: [] as any[],
  stopBacktestCalls: 0,
  taskError: null as string | null,
  taskResult: null as any,
  taskCache: null as any,
  taskIsPending: false,
  tryReconnectValue: false,
  reconnectShareAsofMode: 'display_compat' as string,
  pendingTask: false,
  strategyGetCalls: [] as string[],
  screenerCalls: 0,
}))

function preset(id: string, source: string, name = id) {
  return {
    id,
    name,
    description: '',
    tags: [],
    source,
    execution_backend: 'matrix_native',
    asset_types: ['stock'],
    timeframes: ['1d'],
    version: '1',
    basic_filter: {},
    params: [],
    params_defaults: {},
    scoring: {},
    scoring_directions: {},
    entry_signals: [],
    exit_signals: [],
    minute_exit_trigger_supported_signals: [],
    stop_loss: null,
    take_profit: null,
    trailing_stop: null,
    trailing_take_profit_activate: null,
    trailing_take_profit_drawdown: null,
    max_hold_days: null,
  }
}

vi.mock('@/lib/backtestTask', () => ({
  startBacktest: (params: any) => { state.startBacktestCalls.push(params) },
  stopBacktest: () => { state.stopBacktestCalls += 1 },
  tryReconnect: () => state.tryReconnectValue,
  getReconnectShareAsofMode: () => state.reconnectShareAsofMode,
  useBacktestTask: () => {
    const key = `${state.taskError}|${state.pendingTask}|${state.taskIsPending}|${!!state.taskResult}`
    if (state.taskCache?.key !== key) {
      state.taskCache = {
        key,
        val: (state.taskError || state.pendingTask || state.taskResult)
          ? { id: 1, isPending: state.taskResult ? state.taskIsPending : !!state.pendingTask, result: state.taskResult, progress: null, error: state.taskError, reconnecting: false }
          : null,
      }
    }
    return state.taskCache.val
  },
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<any>('@/lib/api')
  return {
    ...actual,
    api: {
      ...actual.api,
      screenerStrategies: async () => {
        state.screenerCalls += 1
        return { presets: state.presets, load_errors: [] }
      },
      strategyGet: async (id: string) => {
        state.strategyGetCalls.push(id)
        return state.presets.find(p => p.id === id) ?? state.presets[0]
      },
      dataStatus: async () => ({
        stock: { earliest_date: '2020-01-02', latest_date: '2025-06-30' },
        etf: { earliest_date: '2020-01-02', latest_date: '2025-06-30' },
        enriched: { earliest_date: '2020-01-02', latest_date: '2025-06-30' },
        etf_enriched: { earliest_date: '2020-01-02', latest_date: '2025-06-30' },
      }),
      dataHealth: async () => ({}),
      capabilities: async () => ({ label: 'test', capabilities: {} }),
      strategyAiStatus: async () => ({ configured: true, has_key: true, has_model: true }),
      factorColumns: async () => ({ columns: [] }),
      factorLibrary: async () => ({ factors: [] }),
      watchlistList: async () => ({ symbols: [] }),
      instrumentSearch: async () => ({ results: [] }),
      customSignalsList: async () => ({ signals: [] }),
    },
  }
})

vi.mock('@/components/screener/StrategyBuilderDialog', () => ({
  StrategyBuilderDialog: () => null,
}))

let container: HTMLDivElement
let root: Root
let client: QueryClient

function mount(props?: React.ComponentProps<typeof StrategyBacktest>) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: Infinity } },
  })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtest']}>
          <StrategyBacktest {...props} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(b => b.textContent?.includes(text)) as HTMLButtonElement | undefined
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  state.presets = []
  state.startBacktestCalls.length = 0
  state.stopBacktestCalls = 0
  state.taskError = null
  state.taskResult = null
  state.taskCache = null
  state.taskIsPending = false
  state.tryReconnectValue = false
  state.reconnectShareAsofMode = 'display_compat'
  state.pendingTask = false
  state.strategyGetCalls.length = 0
  state.screenerCalls = 0
  storage.strategyBacktestLast.remove()
  storage.strategyBacktestQuickRanges.remove()
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  client?.clear()
})

describe('StrategyBacktest 冒烟', () => {
  it('无策略时渲染空态提示，运行按钮禁用且不抛错', async () => {
    mount()
    await flush()

    expect(container.textContent).toContain('当前分组暂无策略')
    const run = buttonByText('运行回测')
    expect(run).toBeTruthy()
    expect(run!.disabled).toBe(true)
    expect(state.screenerCalls).toBeGreaterThanOrEqual(1)
  })

  it('有策略时展示列表，选中后运行回测并断言 startBacktest 参数', async () => {
    state.presets = [preset('ma_golden_cross', 'builtin', '均线金叉')]
    mount()
    await flush()

    expect(container.textContent).toContain('均线金叉')
    const chip = container.querySelector('[data-strategy-id="ma_golden_cross"]') as HTMLButtonElement | null
    expect(chip).toBeTruthy()
    await act(async () => { chip!.click() })
    await flush()

    expect(state.strategyGetCalls).toContain('ma_golden_cross')
    const run = buttonByText('运行回测')
    expect(run).toBeTruthy()
    expect(run!.disabled).toBe(false)
    await act(async () => { run!.click() })
    await flush()

    expect(state.startBacktestCalls).toHaveLength(1)
    expect(state.startBacktestCalls[0]).toMatchObject({
      strategy_id: 'ma_golden_cross',
      asset_type: 'stock',
      overlay_children: null,
    })
  })
})

describe('StrategyBacktest share_asof_mode UI 开关', () => {
  it('默认选中「显示兼容（默认）」且 startBacktest 携带 display_compat；切「严格时点（PIT）」后回测与停止均携带 strict_pit；400 错误原样透出不静默降级', async () => {
    state.presets = [preset('ma_golden_cross', 'builtin', '均线金叉')]
    mount()
    await flush()

    const sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel).toBeTruthy()
    expect(sel.value).toBe('display_compat')
    expect(Array.from(sel.options).map(o => o.textContent)).toEqual(['显示兼容（默认）', '严格时点（PIT）'])
    expect(container.textContent).toContain('股本与换手率口径')
    expect(container.textContent).toContain('严格时点仅使用回测当日已公告股本与不复权价重算市值/换手率，缺数据时不回填')

    // 默认运行携带 display_compat
    await act(async () => { (container.querySelector('[data-strategy-id="ma_golden_cross"]') as HTMLButtonElement).click() })
    await flush()
    await act(async () => { buttonByText('运行回测')!.click() })
    await flush()
    expect(state.startBacktestCalls[0].share_asof_mode).toBe('display_compat')

    // 切 strict_pit
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
    act(() => { setter.call(sel, 'strict_pit'); sel.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(sel.value).toBe('strict_pit')
    await act(async () => { buttonByText('运行回测')!.click() })
    await flush()
    expect(state.startBacktestCalls[1].share_asof_mode).toBe('strict_pit')

    // 运行中点击停止回测：触发 stopBacktest（内部用含 strict_pit 的 qs 请求 cancel）
    state.pendingTask = true
    await act(async () => { root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtest']}><StrategyBacktest /></MemoryRouter>
      </QueryClientProvider>,
    ) })
    const stopBtn = buttonByText('停止回测') ?? buttonByText('停止')
    expect(stopBtn).toBeTruthy()
    await act(async () => { stopBtn!.click() })
    expect(state.stopBacktestCalls).toBe(1)

    // 后端 400 拒绝（非矩阵策略不支持严格时点）：原样透出错误提示，选择保持 strict_pit 不降级
    state.pendingTask = false
    state.taskError = '严格时点（strict_pit）仅支持矩阵类策略回测'
    await act(async () => { root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtest']}><StrategyBacktest /></MemoryRouter>
      </QueryClientProvider>,
    ) })
    await flush(2)
    expect(container.textContent).toContain('严格时点（strict_pit）仅支持矩阵类策略回测')
    const selAfter = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(selAfter.value).toBe('strict_pit')
  })
})

describe('PR #332 R2 P3-2 / P3-3：旧候选复位与持久化/重连回填', () => {
  const setSelect = (sel: HTMLSelectElement, v: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
    act(() => { setter.call(sel, v); sel.dispatchEvent(new Event('change', { bubbles: true })) })
  }

  it('P3-3 先切 strict_pit 再加载不含 share_asof_mode 的旧候选 → 自动复位 display_compat', async () => {
    state.presets = [preset('ma_golden_cross', 'builtin', '均线金叉')]
    mount({ loadCandidate: { config: { strategy_id: 'ma_golden_cross' } } as any, onLoadConsumed: () => {} })
    await flush()
    let sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    setSelect(sel, 'strict_pit')
    expect(sel.value).toBe('strict_pit')

    // 重新挂载并传入不含 share_asof_mode 的旧候选（模拟父组件更新 loadCandidate prop）
    act(() => root.unmount())
    container.remove()
    mount({ loadCandidate: { config: { strategy_id: 'ma_golden_cross', share_asof_mode: 'strict_pit' } } as any, onLoadConsumed: () => {} })
    await flush()
    sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel.value).toBe('strict_pit')

    act(() => { root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtest']}>
          <StrategyBacktest loadCandidate={{ config: { strategy_id: 'ma_golden_cross' } } as any} onLoadConsumed={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    ) })
    await flush()
    sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel.value).toBe('display_compat')
  })

  it('P3-2 持久化 strategyBacktestLast 恢复 strict_pit；无保存时严格默认 display_compat；重连任务回填表单', async () => {
    storage.strategyBacktestLast.set({ ...({} as any), selectedStrategy: null, symbols: '', start: '2026-01-01', end: '2026-04-01', matching: 'open_t+1', entryFill: 'open_t+1', exitFill: 'open_t+1', fees: '2.5', slippage: '5', maxPositions: '10', maxExposure: '100', initialCapital: '1000000', positionSizing: 'equal', mode: 'position', holdingDays: '5', shareAsofMode: 'strict_pit', result: null })
    state.tryReconnectValue = false // 无运行中任务 → 保留 saved 偏好
    mount()
    await flush()
    let sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel.value).toBe('strict_pit')

    // 有运行中任务且 reconnect qs 为 display_compat → 回填 display_compat 与运行口径一致
    act(() => root.unmount())
    container.remove()
    storage.strategyBacktestLast.set(null)
    state.tryReconnectValue = true
    state.reconnectShareAsofMode = 'display_compat'
    mount()
    await flush()
    sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel.value).toBe('display_compat')

    // 重连任务为 strict_pit 时回填 strict_pit
    act(() => root.unmount())
    container.remove()
    state.reconnectShareAsofMode = 'strict_pit'
    mount()
    await flush()
    sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel.value).toBe('strict_pit')
  })
})

describe('PR #332 R3 P3-N1：切口径不覆写旧结果口径与页签', () => {
  it('回测完成后切换口径选择框：strategyBacktestLast.shareAsofMode 保持原运行口径，结果页签不重置回 daily', async () => {
    state.presets = [preset('ma_golden_cross', 'builtin', '均线金叉')]
    // 先以 display_compat 运行
    mount()
    await flush()
    await act(async () => { (container.querySelector('[data-strategy-id="ma_golden_cross"]') as HTMLButtonElement).click() })
    await flush()

    const sel = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    expect(sel.value).toBe('display_compat')
    await act(async () => { buttonByText('运行回测')!.click() })
    await flush()
    expect(state.startBacktestCalls[0].share_asof_mode).toBe('display_compat')

    // 模拟任务完成返回 result（需触发 backtestTask 引用变化以跑持久化 effect）
    state.taskResult = {
      run_id: 'r1', config: {}, stats: {}, equity_curve: [],
      trades: [{ symbol: '000001', entry_date: '2026-01-01', exit_date: '2026-01-02', entry_price: 1, exit_price: 1.1, pnl_pct: 10, duration: 1, exit_reason: 'sell' }],
      per_symbol_stats: [{ symbol: '000001', n_trades: 1, total_return: 10, win_rate: 100, best: 10, worst: 10 }],
      strategy_info: { id: 'ma_golden_cross', name: '均线金叉' }, elapsed_ms: 100, error: null,
    }
    state.taskIsPending = false
    const renderWithTask = () => act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/backtest']}><StrategyBacktest /></MemoryRouter>
        </QueryClientProvider>,
      )
    })
    renderWithTask()
    await flush()

    const savedAfterRun = storage.strategyBacktestLast.get(null)
    expect(savedAfterRun?.shareAsofMode).toBe('display_compat')

    // 切结果页签到「交易明细」
    const tradesTabBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.startsWith('交易明细')) as HTMLButtonElement | undefined
    expect(tradesTabBtn, 'trades tab button').toBeTruthy()
    await act(async () => { tradesTabBtn!.click() })
    const beforeActive = Array.from(container.querySelectorAll('button')).find(b => b.className.includes('border-accent') && b.textContent?.startsWith('交易明细'))
    expect(beforeActive).toBeTruthy()

    // 用户切换口径选择框为 strict_pit
    const selNow = container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
    act(() => { setter.call(selNow, 'strict_pit'); selNow.dispatchEvent(new Event('change', { bubbles: true })) })
    await flush(3)

    // 1) 存储 shareAsofMode 不被错配成 strict_pit
    expect(storage.strategyBacktestLast.get(null)?.shareAsofMode).toBe('display_compat')
    // 2) 结果页签不被重置回 daily（交易明细面板仍在）
    expect(container.textContent).toContain('000001')
    const activeTab = Array.from(container.querySelectorAll('button')).find(b =>
      (b.textContent?.startsWith('交易明细') || b.textContent?.startsWith('每日交易')) && b.className.includes('border-accent'),
    )
    expect(activeTab?.textContent).toContain('交易明细')
  })
})

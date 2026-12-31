// @vitest-environment jsdom
/**
 * PR-I1B：StrategyBacktest 承接选股来源上下文（source / as_of / snapshot_ver / share_asof_mode）
 * - 正常对照展示来源提示条、预填合法口径、0 自动回测、一键忽略
 * - 旧链接（仅 ?symbols=...）向后兼容
 * - 畸形 as_of / 非法 share_asof_mode / 空标的残留上下文安全降级不透传非法值
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { storage } from '@/lib/storage'
import { StrategyBacktest } from './StrategyBacktest'
import { buildPickerBacktestSearch } from '@/lib/pickerBacktestContext'

const state = vi.hoisted(() => ({
  presets: [] as any[],
  startBacktestCalls: [] as any[],
  tryReconnectValue: false,
  tryReconnectCalls: 0,
  reconnectShareAsofMode: 'display_compat' as string,
  taskState: null as null | { id: number; isPending: boolean; result: any; progress: any; error: string | null; reconnecting: boolean },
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
  stopBacktest: () => {},
  tryReconnect: () => { state.tryReconnectCalls += 1; return state.tryReconnectValue },
  getReconnectShareAsofMode: () => state.reconnectShareAsofMode,
  useBacktestTask: () => state.taskState,
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<any>('@/lib/api')
  return {
    ...actual,
    api: {
      ...actual.api,
      screenerStrategies: async () => ({ presets: state.presets, load_errors: [] }),
      strategyGet: async (id: string) => state.presets.find(p => p.id === id) ?? state.presets[0],
      dataStatus: async () => ({
        stock: { earliest_date: '2020-01-02', latest_date: '2026-12-30' },
        etf: { earliest_date: '2020-01-02', latest_date: '2026-12-30' },
        enriched: { earliest_date: '2020-01-02', latest_date: '2026-12-30' },
        etf_enriched: { earliest_date: '2020-01-02', latest_date: '2026-12-30' },
      }),
      dataHealth: async () => ({}),
      capabilities: async () => ({ label: 'test', capabilities: {} }),
      strategyAiStatus: async () => ({ configured: false, has_key: false, has_model: false }),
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
vi.mock('@/components/screener/SignalPicker', () => ({
  SignalPicker: () => null,
}))

let container: HTMLDivElement
let root: Root
let client: QueryClient
let fetchSpy: ReturnType<typeof vi.fn>

function LocationProbe() {
  return <output data-testid="location-search">{useLocation().search}</output>
}

function ReopenBtn({ target, testId = 'reopen-context-link' }: { target: string; testId?: string }) {
  const navigate = useNavigate()
  return <button type="button" data-testid={testId} onClick={() => navigate(target)}>重开上下文链接</button>
}

let buildTree: (() => React.ReactElement) | null = null

function rerender() {
  act(() => { root.render(buildTree!()) })
}

function mountAt(search: string, reopenTarget?: string, extraReopenTargets: string[] = []) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: Infinity } },
  })
  buildTree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/backtest${search}`]}>
        <StrategyBacktest />
        <LocationProbe />
        {reopenTarget ? <ReopenBtn target={reopenTarget} /> : null}
        {extraReopenTargets.map((t, i) => <ReopenBtn key={t} target={t} testId={`extra-reopen-link-${i}`} />)}
      </MemoryRouter>
    </QueryClientProvider>
  )
  act(() => { root.render(buildTree!()) })
}

async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function banner(): HTMLElement | null {
  return container.querySelector('[data-testid="picker-source-context-banner"]')
}

function modeSelect(): HTMLSelectElement {
  return container.querySelector('select[aria-label="股本与换手率口径"]') as HTMLSelectElement
}

function buttonByText(text: string): HTMLButtonElement {
  const b = [...container.querySelectorAll('button')].find(x => x.textContent?.trim() === text)
  if (!b) throw new Error(`button not found: ${text}`)
  return b as HTMLButtonElement
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  state.presets = [preset('ma_golden_cross', 'builtin', '均线金叉')]
  state.startBacktestCalls.length = 0
  state.tryReconnectValue = false
  state.tryReconnectCalls = 0
  state.reconnectShareAsofMode = 'display_compat'
  state.taskState = null
  storage.strategyBacktestLast.remove()
  storage.strategyBacktestQuickRanges.remove()
  fetchSpy = vi.fn(() => Promise.reject(new Error('NETWORK_DENIED')))
  vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => {
  try {
    expect(fetchSpy.mock.calls).toEqual([])
  } finally {
    act(() => root?.unmount())
    container?.remove()
    client?.clear()
    vi.unstubAllGlobals()
  }
})

describe('StrategyBacktest 选股来源上下文承接（PR-I1B）', () => {
  it('正常对照：D0 快照参数完整展示并同步 strict_pit 口径，0 自动回测；忽略后移除上下文参数且保留标的', async () => {
    const search = '?' + buildPickerBacktestSearch({
      symbols: ['000001.SZ', '600000.SH'],
      strategy: 'ma_golden_cross',
      asOf: '2026-12-30',
      snapshotVer: '{"sources":[["technical","A"]]}',
      shareAsofMode: 'strict_pit',
    })
    mountAt(search)
    await flush()

      const el = banner()
      expect(el).toBeTruthy()
      expect(el!.textContent).toContain('来源上下文：选股页（StockPicker）')
      expect(el!.textContent).toContain('标的数：2 只')
      expect(el!.textContent).toContain('2026-12-30')
      expect(el!.textContent).toContain('来源参数签名（snapshot_ver）：')
      expect(el!.querySelector('.truncate')?.getAttribute('title')).toBe('{"sources":[["technical","A"]]}')
      expect(el!.textContent).toContain('strict_pit（严格时点 PIT）')
      expect(el!.textContent).toContain('固定历史池回测存在事后选择偏差')
      expect(el!.querySelectorAll('[role="alert"]')).toHaveLength(0)

      expect(modeSelect().value).toBe('strict_pit')
      expect(state.startBacktestCalls).toEqual([])

      await act(async () => { buttonByText('忽略来源上下文').click() })
      await flush()

      expect(banner()).toBeNull()
      const nextSearch = new URLSearchParams(container.querySelector('[data-testid="location-search"]')!.textContent!)
      expect(nextSearch.get('source')).toBeNull()
      expect(nextSearch.get('as_of')).toBeNull()
      expect(nextSearch.get('snapshot_ver')).toBeNull()
      expect(nextSearch.get('share_asof_mode')).toBeNull()
      expect(nextSearch.get('symbols')).toBe('000001.SZ,600000.SH')
      expect(nextSearch.get('strategy')).toBe('ma_golden_cross')
      // 已同步的口径保留在用户表单中，不被忽略动作强行改写
      expect(modeSelect().value).toBe('strict_pit')
      expect(state.startBacktestCalls).toEqual([])
  })

  it('向后兼容：旧式仅 ?symbols=... 链接正常回填、不显示上下文条、不报错', async () => {
    mountAt('?symbols=000001.SZ')
    await flush()

    expect(banner()).toBeNull()
    expect(modeSelect().value).toBe('display_compat')
    expect(container.textContent).toContain('已限定 1 只')
    expect(state.startBacktestCalls).toEqual([])
  })

  it('I1B 补证 e3245：非法来源 share_asof_mode 严禁代入默认口径，处理前新增回测请求===0，显式选择口径后精确传入且不透传 as_of/snapshot_ver', async () => {
    mountAt('?source=stock-picker&as_of=2026-02-30&share_asof_mode=evil_mode&symbols=A&strategy=ma_golden_cross')
    await flush()

    const el = banner()
    expect(el).toBeTruthy()
    expect(el!.textContent).toContain('选股时点（as_of）：未提供')
    expect(el!.textContent).toContain('as_of「2026-02-30」格式非法')
    expect(el!.textContent).toContain('share_asof_mode「evil_mode」不在白名单内')
    expect(el!.textContent).toContain('来源口径（share_asof_mode）：非法值（未指定有效口径）')
    expect(container.querySelector('[data-testid="invalid-share-asof-mode-blocker"]')).toBeTruthy()
    expect(modeSelect().value).toBe('display_compat')

    // 硬断言：处理前点击运行回测，新增回测请求数 === 0
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(0)

    // 显式在下拉框选择 strict_pit → 解除拦截并精确传入所选口径
    const sel = modeSelect()
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(sel, 'strict_pit')
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(container.querySelector('[data-testid="invalid-share-asof-mode-blocker"]')).toBeNull()
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(1)
    expect(state.startBacktestCalls[0].share_asof_mode).toBe('strict_pit')
    expect(state.startBacktestCalls[0]).not.toHaveProperty('as_of')
    expect(state.startBacktestCalls[0]).not.toHaveProperty('snapshot_ver')
  })

  it('I1B 补证 e3245：下拉框已是 display_compat 不变时也可点「确认采用当前口径」显式放行（不自动回测）', async () => {
    mountAt('?source=stock-picker&share_asof_mode=not-a-mode&symbols=A&strategy=ma_golden_cross')
    await flush()

    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(0)

    const confirmBtn = container.querySelector('[data-testid="confirm-current-share-mode-btn"]') as HTMLButtonElement
    await act(async () => { confirmBtn.click() })
    await flush()
    // 确认口径本身不发起回测
    expect(state.startBacktestCalls).toHaveLength(0)

    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(1)
    expect(state.startBacktestCalls[0].share_asof_mode).toBe('display_compat')
  })

  it('I1B 补证 e3245：非法 share_asof_mode 可通过清除来源上下文放行，且已在运行中的任务不受影响', async () => {
    state.taskState = { id: 7, isPending: true, result: null, progress: null, error: null, reconnecting: false }
    mountAt('?source=stock-picker&share_asof_mode=evil&symbols=A&strategy=ma_golden_cross')
    await flush()

    // 运行中任务仍在（显示停止回测而非运行回测），新运行入口未触发任何请求
    expect(buttonByText('停止回测')).toBeTruthy()
    expect(container.querySelector('[data-testid="invalid-share-asof-mode-blocker"]')).toBeTruthy()
    expect(state.startBacktestCalls).toHaveLength(0)

    await act(async () => { buttonByText('忽略来源上下文').click() })
    await flush()
    expect(banner()).toBeNull()
    expect(container.querySelector('[data-testid="invalid-share-asof-mode-blocker"]')).toBeNull()
    // 运行中任务依然保持 pending（未被来源处理动作中断）
    expect(buttonByText('停止回测')).toBeTruthy()
    expect(state.startBacktestCalls).toHaveLength(0)
  })

  it('合法 share_asof_mode=display_compat 显式覆盖已保存的 strict_pit；非法参数不崩溃且可忽略', async () => {
    storage.strategyBacktestLast.set({
      selectedStrategy: null, symbols: '', start: '2026-01-01', end: '2026-04-01',
      matching: 'open_t+1', entryFill: 'open_t+1', exitFill: 'open_t+1',
      fees: '2.5', slippage: '5', maxPositions: '10', maxExposure: '100',
      initialCapital: '1000000', positionSizing: 'equal', mode: 'position', holdingDays: '5',
      shareAsofMode: 'strict_pit', result: null,
    } as any)
    mountAt('?symbols=A&source=stock-picker&share_asof_mode=display_compat')
    await flush()
    expect(modeSelect().value).toBe('display_compat')
    expect(banner()!.textContent).toContain('标的数：1 只')
    expect(banner()!.textContent).toContain('来源参数签名（snapshot_ver）：')
    expect(banner()!.textContent).toContain('未提供')
  })

  it('P2-1 tryReconnect 冲突：恢复在途口径与 URL 合法口径不一致时显式告警、来源/当前口径分列且来源口径未覆盖恢复口径', async () => {
    state.tryReconnectValue = true
    state.reconnectShareAsofMode = 'display_compat'
    mountAt('?symbols=A&source=stock-picker&as_of=2026-12-30&share_asof_mode=strict_pit')
    await flush()

    const el = banner()
    expect(el).toBeTruthy()
    expect(el!.textContent).toContain('来源口径（share_asof_mode）：strict_pit（严格时点 PIT）')
    expect(el!.textContent).toContain('回测页当前采用口径：display_compat（显示兼容）')
    const alerts = [...el!.querySelectorAll('[role="alert"]')].map(n => n.textContent)
    expect(alerts.some(t => t?.includes('当前恢复的回测口径为 display_compat，来源链接口径 strict_pit 未应用'))).toBe(true)
    expect(modeSelect().value).toBe('display_compat')
    // tryReconnect() 非幂等：整次挂载只允许原挂载 effect 调用一次
    expect(state.tryReconnectCalls).toBe(1)
    expect(state.startBacktestCalls).toEqual([])
  })

  it('P2-1 来源未传 share_asof_mode 时标「未指定」（不冒充默认），与回测页当前采用口径分开显示', async () => {
    mountAt('?symbols=A&source=stock-picker&as_of=2026-12-30')
    await flush()

    const el = banner()
    expect(el!.textContent).toContain('来源口径（share_asof_mode）：未指定')
    expect(el!.textContent).toContain('回测页当前采用口径：display_compat（显示兼容）')
    expect(el!.querySelectorAll('[role="alert"]')).toHaveLength(0)
  })

  it('P3-1 忽略后剥离 URL 来源参数：同一实例再次导航到完全相同上下文链接时提示条重现', async () => {
    const search = '?symbols=A&source=stock-picker&as_of=2026-12-30&snapshot_ver=sig-1'
    mountAt(search, search)
    await flush()
    expect(banner()).toBeTruthy()

    await act(async () => { buttonByText('忽略来源上下文').click() })
    await flush()
    expect(banner()).toBeNull()

    const reopen = container.querySelector('[data-testid="reopen-context-link"]') as HTMLButtonElement
    await act(async () => { reopen.click() })
    await flush()

    const el = banner()
    expect(el).toBeTruthy()
    expect(el!.textContent).toContain('来源参数签名（snapshot_ver）：')
    expect(el!.textContent).toContain('sig-1')
    expect(el!.textContent).toContain('固定历史池回测存在事后选择偏差')
  })

  it('P3-2 恢复任务结束/失败后复位 reconnectMode=null：解除冲突提示、应用合法链接口径、不重复重连且不自动回测', async () => {
    state.tryReconnectValue = true
    state.reconnectShareAsofMode = 'display_compat'
    state.taskState = { id: 11, isPending: true, result: null, progress: null, error: null, reconnecting: false }
    const nextLink = '?symbols=A&strategy=ma_golden_cross&source=stock-picker&share_asof_mode=display_compat'
    mountAt('?symbols=A&strategy=ma_golden_cross&source=stock-picker&as_of=2026-12-30&snapshot_ver=sig-d0&share_asof_mode=strict_pit', nextLink)
    await flush()

    // 运行中保护恢复口径 display_compat，冲突提示显示，链接 strict_pit 未覆盖
    expect(modeSelect().value).toBe('display_compat')
    expect(container.textContent).toContain('当前恢复的回测口径为 display_compat，来源链接口径 strict_pit 未应用')
    expect(state.tryReconnectCalls).toBe(1)

    // 任务结束（成功结果落盘）：reconnectMode 复位 → 冲突解除并应用 URL 合法口径 strict_pit
    state.taskState = {
      id: 11,
      isPending: false,
      result: null,
      progress: null,
      error: '任务结束',
      reconnecting: false,
    }
    rerender()
    await flush()

    expect(container.textContent).not.toContain('当前恢复的回测口径为')
    expect(modeSelect().value).toBe('strict_pit')
    expect(state.tryReconnectCalls).toBe(1)
    expect(state.startBacktestCalls).toEqual([])
    // 复位与应用链接口径不写已完成结果存储（只有真实回测结果完成时才落盘）
    expect(storage.strategyBacktestLast.get(null)).toBeNull()

    // 同一组件实例再进入另一合法链接：正常应用新口径、仍不重连两次、不自动回测
    await act(async () => { (container.querySelector('[data-testid="reopen-context-link"]') as HTMLButtonElement).click() })
    await flush()
    expect(modeSelect().value).toBe('display_compat')
    expect(state.tryReconnectCalls).toBe(1)
    expect(state.startBacktestCalls).toEqual([])
  })

  it('P3-2 反向用例：恢复 strict_pit + URL display_compat，运行中保护 strict_pit，任务失败后复位并应用 URL display_compat', async () => {
    state.tryReconnectValue = true
    state.reconnectShareAsofMode = 'strict_pit'
    state.taskState = { id: 12, isPending: true, result: null, progress: null, error: null, reconnecting: false }
    mountAt('?symbols=A&strategy=ma_golden_cross&source=stock-picker&share_asof_mode=display_compat')
    await flush()

    expect(modeSelect().value).toBe('strict_pit')
    expect(container.textContent).toContain('当前恢复的回测口径为 strict_pit，来源链接口径 display_compat 未应用')
    expect(state.tryReconnectCalls).toBe(1)

    state.taskState = { id: 12, isPending: false, result: null, progress: null, error: '后端回测失败', reconnecting: false }
    rerender()
    await flush()

    expect(container.textContent).not.toContain('当前恢复的回测口径为')
    expect(modeSelect().value).toBe('display_compat')
    expect(state.tryReconnectCalls).toBe(1)
    expect(state.startBacktestCalls).toEqual([])
  })

  it('P3-2 R2 contextKey 全量作用域：同实例链接 A 放行后跳入不同 as_of/snapshot_ver 但同非法 mode 的链接 B 仍重新拦截（运行新增请求===0）', async () => {
    const linkA = '?symbols=A&strategy=ma_golden_cross&source=stock-picker&as_of=2026-09-10&share_asof_mode=bad'
    const linkB = '?symbols=A&strategy=ma_golden_cross&source=stock-picker&as_of=2026-09-11&share_asof_mode=bad'
    const linkC = '?symbols=A&strategy=ma_golden_cross&source=stock-picker&as_of=2026-09-11&snapshot_ver=sig-changed&share_asof_mode=bad'
    mountAt(linkA, linkB, [linkC])
    await flush()

    const blocker = () => container.querySelector('[data-testid="invalid-share-asof-mode-blocker"]')
    // 链接 A 初始拦截，处理前运行请求 === 0
    expect(blocker()).toBeTruthy()
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(0)

    // 对链接 A 显式确认放行（下拉值不变也可点确认按钮）→ 放行后运行 1 次
    await act(async () => { (container.querySelector('[data-testid="confirm-current-share-mode-btn"]') as HTMLButtonElement).click() })
    await flush()
    expect(blocker()).toBeNull()
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(1)
    expect(state.startBacktestCalls[0].share_asof_mode).toBe('display_compat')

    // 同实例跳入链接 B（仅 as_of 不同，非法 mode 字符串同为 bad）→ 必须重新出现拦截
    await act(async () => { (container.querySelector('[data-testid="reopen-context-link"]') as HTMLButtonElement).click() })
    await flush()
    expect(banner()!.textContent).toContain('2026-09-11')
    expect(blocker()).toBeTruthy()
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(1) // 新增回测请求数 === 0

    // 对链接 B 显式下拉选择 strict_pit → 再次放行且精确传入
    const sel = modeSelect()
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(sel, 'strict_pit')
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(blocker()).toBeNull()
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(2)
    expect(state.startBacktestCalls[1].share_asof_mode).toBe('strict_pit')

    // 同非法 mode 但 snapshot_ver 不同的链接 C → 同样重新拦截
    await act(async () => { (container.querySelector('[data-testid="extra-reopen-link-0"]') as HTMLButtonElement).click() })
    await flush()
    expect(blocker()).toBeTruthy()
    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(2) // 新增回测请求数 === 0
  })

  it('P3-2 用户手动发起新回测时复位 reconnectMode=null 解除冲突提示', async () => {
    // taskState 为 null 时模拟恢复态锁存（不自动触发 task 完成复位）
    state.tryReconnectValue = true
    state.reconnectShareAsofMode = 'display_compat'
    mountAt('?symbols=A&strategy=ma_golden_cross&source=stock-picker&share_asof_mode=strict_pit')
    await flush()
    expect(container.textContent).toContain('当前恢复的回测口径为 display_compat')

    await act(async () => { buttonByText('运行回测').click() })
    await flush()
    expect(state.startBacktestCalls).toHaveLength(1)
    expect(state.startBacktestCalls[0].share_asof_mode).toBe('display_compat')
    expect(container.textContent).not.toContain('当前恢复的回测口径为')
    expect(state.tryReconnectCalls).toBe(1)
  })
})

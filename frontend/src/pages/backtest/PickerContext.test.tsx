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
  useBacktestTask: () => null,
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

function ReopenBtn({ target }: { target: string }) {
  const navigate = useNavigate()
  return <button type="button" data-testid="reopen-context-link" onClick={() => navigate(target)}>重开上下文链接</button>
}

function mountAt(search: string, reopenTarget?: string) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: Infinity } },
  })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/backtest${search}`]}>
          <StrategyBacktest />
          <LocationProbe />
          {reopenTarget ? <ReopenBtn target={reopenTarget} /> : null}
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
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

  it('故障注入：非法日期 as_of + 非法 share_asof_mode + 空标的残留上下文安全降级，不透传非法值给后端', async () => {
    mountAt('?source=stock-picker&as_of=2026-02-30&share_asof_mode=evil_mode&symbols=')
    await flush()

    const el = banner()
    expect(el).toBeTruthy()
    expect(el!.textContent).toContain('选股时点（as_of）：未提供')
    expect(el!.textContent).toContain('as_of「2026-02-30」格式非法')
    expect(el!.textContent).toContain('share_asof_mode「evil_mode」不在白名单内')
    expect(el!.textContent).toContain('symbols 为空')
    expect(modeSelect().value).toBe('display_compat')
    expect(state.startBacktestCalls).toEqual([])

    // 显式点击运行：只允许携带白名单 share_asof_mode，绝不把 as_of / 非法枚举传给后端
    const runBtn = buttonByText('运行回测')
    if (!runBtn.disabled) {
      await act(async () => { runBtn.click() })
      await flush()
      expect(state.startBacktestCalls).toHaveLength(1)
      expect(state.startBacktestCalls[0].share_asof_mode).toBe('display_compat')
      expect(state.startBacktestCalls[0]).not.toHaveProperty('as_of')
      expect(state.startBacktestCalls[0]).not.toHaveProperty('snapshot_ver')
    }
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

  it('P3-1 忽略后剥离 URL 并复位 dismissed 标记：同一实例再次导航到完全相同上下文链接时提示条重现', async () => {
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
})

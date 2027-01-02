// @vitest-environment jsdom
import { act, createElement, Profiler } from 'react'
import './ux6EchartsTestSetup'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/core'
import { isSseMergeAllowedForKey } from '@/lib/useQuoteStream'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { buildKlineRollupQueryKey, buildKlineQueryKey } from '@/api/kline'
import { Ux1cChartWorkspace } from './Ux1cChartWorkspace'
import { LaCrosshairBar, ux1cCompactMinuteTime, ux1cCompactStamp, ux1cCompactVolume } from './LaCrosshairBar'

// ===== 传输层 mock：全部 HTTP 行为由 requestMock 集中控制（0 真网络） =====
vi.mock('@/lib/api/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return { ...actual, request: (url: string, init?: RequestInit) => requestMock(url, init) }
})

// jsdom 无真实 Canvas 2D 上下文：以最小兼容 mock 替代 echarts.init，保留 EChartsCandlestick 生命周期
const echartsChartMock = vi.hoisted(() => ({
  setOption: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  dispatchAction: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  getZr: vi.fn(() => ({ off: vi.fn(), on: vi.fn() })),
  getOption: vi.fn(() => ({})),
  containPixel: vi.fn(() => false),
  convertFromPixel: vi.fn(() => []),
}))
vi.mock('echarts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('echarts')>()
  return { ...actual, init: vi.fn(() => echartsChartMock) }
})

const requestMock = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>()

type Handler = ((url: string, init?: RequestInit) => Promise<unknown>) | null

let dailyHandler: Handler = null
let minuteHandler: Handler = null
let rollupHandler: Handler = null
let otherHandler: Handler = null

function wireDefaults() {
  requestMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/api/kline/daily?') && !url.includes('daily/latest')) {
      if (dailyHandler) return dailyHandler(url, init)
      return Promise.resolve({ symbol: '600000.SH', rows: makeDailyRows() })
    }
    if (url.includes('/api/kline/minute')) {
      if (minuteHandler) return minuteHandler(url, init)
      return Promise.resolve({ symbol: '600000.SH', date: '2026-12-31', rows: makeMinuteRows() })
    }
    if (url.includes('/rollup')) {
      if (rollupHandler) return rollupHandler(url, init)
      return Promise.resolve({ symbol: '600000.SH', bars: makeRollupBars(), has_provisional_bar: false, exclude_provisional: false, bar_data_hash: null })
    }
    if (url.includes('/api/monitor-rules')) {
      if (otherHandler) return otherHandler(url, init)
      return Promise.resolve({ rules: [] })
    }
    return Promise.reject(new ApiError('未路由的请求', 500))
  })
}

function makeDailyRows() {
  return Array.from({ length: 5 }, (_, i) => ({
    date: `2026-12-${25 + i}`,
    open: 10 + i,
    high: 11 + i,
    low: 9 + i,
    close: 10.5 + i,
    volume: 1000 + i,
  }))
}

function makeMinuteRows() {
  return Array.from({ length: 4 }, (_, i) => ({
    datetime: `2026-12-31 09:3${i}:00`,
    open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 100 + i,
  }))
}

function makeRollupBars() {
  return [
    { first_bar_time: '2026-12-01 09:30:00', last_bar_time: '2026-12-05 15:00:00', open: 9, high: 11, low: 8.5, close: 10, is_closed: true, bar_count: 5 },
    { first_bar_time: '2026-12-08 09:30:00', last_bar_time: '2026-12-12 15:00:00', open: 10, high: 12, low: 9.5, close: 11, is_closed: true, bar_count: 5 },
  ]
}

const BAR_HASH_64 = 'c'.repeat(64)

function makeDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// ===== 渲染工具 =====

let host: HTMLDivElement
let root: Root
let client: QueryClient

const noopSources = {
  alertLines: () => Promise.resolve({ lines: [] }),
}

async function renderWorkspace(props: Partial<Parameters<typeof Ux1cChartWorkspace>[0]> = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          { initialEntries: ['/chart'] },
          createElement(Ux1cChartWorkspace, {
            enabled: true,
            symbols: ['600000.SH'],
            overlaySources: noopSources,
            ...props,
          }),
        ),
      ),
    )
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function chartAttr(root: HTMLElement, attr: string): string | null {
  const node = root.querySelector('[data-testid="ux1c-candle-chart"]')
  if (!node) throw new Error('missing chart host')
  return node.getAttribute(attr)
}

function q(id: string): Element {
  const el = host.querySelector(`[data-testid="${id}"]`)
  if (!el) throw new Error(`missing testid ${id}`)
  return el
}

function pressKey(key: string, init: Partial<KeyboardEventInit> = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  })
}

// ===== LaCrosshairBar 独立渲染工具（P3-4②③ 压缩断言） =====
let barHost: HTMLDivElement | null = null
let barRoot: Root | null = null
function renderBar(datum: Parameters<typeof LaCrosshairBar>[0]['datum']): HTMLDivElement {
  if (!barHost) {
    barHost = document.createElement('div')
    document.body.append(barHost)
    barRoot = createRoot(barHost)
  }
  act(() => { barRoot!.render(createElement(LaCrosshairBar, { datum, isLive: true })) })
  return barHost.firstElementChild as HTMLDivElement
}
function cleanupBar(): void {
  if (barRoot) {
    act(() => { barRoot!.unmount() })
    barHost?.remove()
    barRoot = null
    barHost = null
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', globalThis.ResizeObserver)
  requestMock.mockReset()
  dailyHandler = minuteHandler = rollupHandler = otherHandler = null
  wireDefaults()
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

/** 轮询等待（React act 包裹）：测试时序抖动不依赖单个宏任务 tick。 */
async function waitFor(condition: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
}

const UNSUPPORTED_ZH = '该周期后端未提供接口契约，已本地标记不可用，未发任何请求，也未做前端聚合。'

describe('OFF 物理四零', () => {
  it('enabled=false：0 挂载、0 请求、0 存储写入、0 键盘监听', async () => {
    await renderWorkspace({ enabled: false })
    expect(host.querySelector('[data-testid="ux1c-chart-workspace"]')).toBeNull()
    expect(requestMock).not.toHaveBeenCalled()
    expect(window.sessionStorage.length).toBe(0)
    pressKey('ArrowDown')
    expect(requestMock).not.toHaveBeenCalled()
    expect(client.getQueryCache().getAll().every(query => query.state.fetchStatus === 'idle' && query.state.data === undefined)).toBe(true)
  })
})

describe('模块 A：快切 10 票 + 重复 symbol 串票反例', () => {
  it('连续切 10 票（含重复 symbol）：旧请求 abort + 迟到响应物理丢弃，仅当前行数据生效', async () => {
    const signals: AbortSignal[] = []
    const deferreds: ReturnType<typeof makeDeferred<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }>>[] = []
    const symbols = ['600000.SH', '000001.SZ', '600000.SH', '600519.SH', '000001.SZ', '600000.SH', '300750.SZ', '601318.SH', '000002.SZ', '600036.SH']
    await renderWorkspace({
      symbols,
      overlaySources: {
        alertLines: (_symbol, signal) => {
          signals.push(signal)
          const d = makeDeferred<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }>()
          deferreds.push(d)
          return d.promise
        },
      },
    })

    // 连续 ↑/↓ 快切到第 10 行（索引 9）
    for (let i = 0; i < 9; i += 1) {
      pressKey('ArrowDown')
    }
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })

    const rows = [...host.querySelectorAll('[data-testid="ux1c-symbol-row"]')]
    expect(rows[9]!.getAttribute('aria-current')).toBe('true')
    // 每次切票都中止前一请求：共 10 次调用，前 9 个 signal 已 aborted
    expect(signals.length).toBe(10)
    for (let i = 0; i < 9; i += 1) expect(signals[i]!.aborted).toBe(true)
    expect(signals[9]!.aborted).toBe(false)

    // 第 1 票（600000.SH）响应迟到：物理丢弃，0 改写可见状态（空标签展示，非迟到数据）
    deferreds[0]!.resolve({ lines: [{ price: 999, direction: 'up', label: '预警线 上穿 999' }] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const alerts = q('ux1c-layer-alerts').textContent ?? ''
    expect(alerts).toContain('暂无预警')
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('0')

    // 当前行（第 10 票）响应正常生效
    deferreds[9]!.resolve({ lines: [{ price: 12.5, direction: 'down', label: '预警线 下穿 12.5' }] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-layer-alerts').textContent).toContain('正常')
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('1')
    // 重复 symbol：列表内 600000.SH 出现 3 次但唯一行上下文定位（row-index 键）
    expect(rows.filter(r => r.textContent === '600000.SH').length).toBe(3)
  })
})

describe('模块 A：快捷键防抢焦点与焦点归还', () => {
  it('焦点在 input 时快捷键全静默；defaultPrevented / Ctrl 修饰 / 高层浮层打开也静默', async () => {
    await renderWorkspace({ symbols: ['A', 'B', 'C'] })
    const input = host.querySelector('[data-testid="ux1c-asof-input"]') as HTMLInputElement
    input.focus()
    const before = host.querySelector('[aria-current="true"]')!.getAttribute('data-row-index')
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect(host.querySelector('[aria-current="true"]')!.getAttribute('data-row-index')).toBe(before)

    // defaultPrevented=true：静默跳过（焦点仍在 input 上，target 为 input 不处理也不阻止）
    input.focus()
    const blocked = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    act(() => { input.dispatchEvent(blocked) })
    expect(blocked.defaultPrevented).toBe(false)
    expect(host.querySelector('[aria-current="true"]')!.getAttribute('data-row-index')).toBe(before)

    // Ctrl+ArrowDown：静默（未切票）
    input.blur()
    pressKey('ArrowDown', { ctrlKey: true })
    expect(host.querySelector('[aria-current="true"]')!.getAttribute('data-row-index')).toBe(before)
  })

  it('shortcutSuppressed（高层弹窗/命令面板打开）：快捷键全静默', async () => {
    await renderWorkspace({ symbols: ['A', 'B', 'C'], shortcutSuppressed: true })
    pressKey('ArrowDown')
    expect(host.querySelector('[aria-current="true"]')!.getAttribute('data-row-index')).toBe('0')
  })

  it('正常按键生效：ArrowDown 切票 + 数字键切周期；折页关闭后焦点精准归还触发按钮', async () => {
    await renderWorkspace({ symbols: ['A', 'B', 'C'] })
    pressKey('ArrowDown')
    expect(host.querySelector('[aria-current="true"]')!.getAttribute('data-row-index')).toBe('1')
    pressKey('2')
    expect(host.querySelector('[data-testid="ux1c-interval-btn"][data-interval="5m"]')!.getAttribute('aria-pressed')).toBe('true')

    const trigger = host.querySelector('[data-testid="ux1c-fold-trigger-chip"]') as HTMLButtonElement
    await act(async () => { trigger.click() })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const content = host.querySelector('[data-testid="ux1c-fold-content-chip"]')
    expect(content).not.toBeNull()
    // 打开折页后焦点移入内容区（点内容元素），关闭后归还触发按钮
    await act(async () => { trigger.click() })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
  })
})

describe('模块 B：静态 allowlist 与禁跨周期静默降级', () => {
  it('按 2/3/4 切到 5m/15m/60m：本地 unavailable + unsupported_interval，0 发 HTTP', async () => {
    await renderWorkspace({ symbols: ['600000.SH'] })
    const callsBefore = requestMock.mock.calls.length
    pressKey('2')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-unavailable-note').textContent).toBe(UNSUPPORTED_ZH)
    pressKey('3')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-unavailable-note').textContent).toBe(UNSUPPORTED_ZH)
    pressKey('4')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-unavailable-note').textContent).toBe(UNSUPPORTED_ZH)
    // 全程 0 新增 HTTP（5m/15m/60m 未发任何请求，也未静默聚合成任何周期）
    expect(requestMock.mock.calls.length).toBe(callsBefore)
    // 主图无蜡烛渲染（0 伪造数据）
    expect(chartAttr(host, 'data-bar-count')).toBe('0')
  })

  it('已支持周期 403 → forbidden 中文错态，绝不回退日K或 1m 伪聚合', async () => {
    dailyHandler = () => Promise.reject(new ApiError('无权限', 403))
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-unavailable-note').textContent).toContain('403')
    // 未发任何回退请求：仅有 daily 一次调用
    const klineCalls = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/'))
    expect(klineCalls.length).toBe(1)
  })

  it('HTTP 422 原样中文错态不降级：不回退 none、不重发其他周期', async () => {
    dailyHandler = () => Promise.reject(new ApiError('adjustment 仅支持 none 或 forward；非法口径已拒收', 422))
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-unavailable-note').textContent).toContain('422')
    // 切到前复权仍显式请求 forward（不静默回退 none）
    const callsBefore = requestMock.mock.calls.length
    const adjBtn = host.querySelector('[data-testid="ux1c-adjustment-btn"]') as HTMLButtonElement
    await act(async () => { adjBtn.click() })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(requestMock.mock.calls.length).toBeGreaterThan(callsBefore)
    const lastDaily = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/daily?')).at(-1)![0] as string
    expect(lastDaily).toContain('adjustment=forward')
    expect(q('ux1c-unavailable-note').textContent).toContain('422')
  })

  it('1m + forward：分钟端点不支持复权 → 本地 unavailable，0 发 HTTP，不静默降级', async () => {
    await renderWorkspace({ symbols: ['600000.SH'] })
    pressKey('1')
    const callsBefore = requestMock.mock.calls.length
    const adjBtn = host.querySelector('[data-testid="ux1c-adjustment-btn"]') as HTMLButtonElement
    await act(async () => { adjBtn.click() })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-unavailable-note').textContent).toContain('分钟线接口不支持该复权口径')
    expect(requestMock.mock.calls.length).toBe(callsBefore)
  })
})

describe('模块 B：周/月临时桶与双哈希隔离', () => {
  it('周K 未收盘临时桶：is_closed=false 角标 + provisional_notice + exclude_provisional 真实透传', async () => {
    rollupHandler = () => Promise.resolve({
      symbol: '600000.SH',
      bars: [...makeRollupBars(), { first_bar_time: '2026-12-28 09:30:00', last_bar_time: '2026-12-31 15:00:00', open: 11, high: 12, low: 10, close: 11.5, is_closed: false, bar_count: 2 }],
      has_provisional_bar: true,
      provisional_notice: '周K最后一根未收盘，数据可能变化',
      exclude_provisional: false,
      bar_data_hash: BAR_HASH_64,
      source_snapshot_hash: null,
    })
    await renderWorkspace({ symbols: ['600000.SH'] })
    pressKey('6')
    await waitFor(() => host.querySelector('[data-testid="ux1c-provisional-badge"]') !== null)
    expect(q('ux1c-provisional-badge').textContent).toContain('未收盘临时桶')
    expect(q('ux1c-provisional-badge').textContent).toContain('周K最后一根未收盘')
    // 双哈希隔离：rollup 仅透出 bar_data_hash，source_snapshot_hash 严格 null
    expect(q('ux1c-dual-hash').textContent).toContain(`柱哈希 ${BAR_HASH_64}`)
    expect(q('ux1c-dual-hash').textContent).toContain('快照哈希 null')

    // exclude_provisional 切换：真实透传 exclude_provisional=true
    const toggle = host.querySelector('[data-testid="ux1c-exclude-provisional-toggle"]') as HTMLButtonElement
    await act(async () => { toggle.click() })
    await waitFor(() => requestMock.mock.calls.some(([url]) => String(url).includes('exclude_provisional=true')))
    const lastRollup = requestMock.mock.calls.filter(([url]) => String(url).includes('/rollup')).at(-1)![0] as string
    expect(lastRollup).toContain('exclude_provisional=true')
    expect(q('ux1c-exclude-provisional-toggle').getAttribute('aria-pressed')).toBe('true')
  })
})

describe('模块 B：queryKey 尾部四维 / latest_bar_time 禁入 / shouldPersistQuery === false', () => {
  it('全部 kline / rollup 查询键排除持久化、latest_bar_time 禁入、四维 PIT 尾追加', async () => {
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const queries = client.getQueryCache().getAll()
    expect(queries.length).toBeGreaterThan(0)
    for (const query of queries) {
      expect(shouldPersistQuery({ queryKey: query.queryKey, state: { status: 'success' } })).toBe(false)
      expect(JSON.stringify(query.queryKey)).not.toContain('latest_bar_time')
    }
    const klineKeys = queries.filter(q => q.queryKey[0] === 'kline')
    expect(klineKeys.length).toBeGreaterThan(0)
    for (const query of klineKeys) {
      // QK.kline 6 维 + 四维 PIT 尾 = 10 维
      expect(query.queryKey.length).toBe(10)
    }
    const rollupKeys = queries.filter(q => q.queryKey[0] === 'kline-rollup')
    // 当前默认周期 day，无 rollup 查询时跳过
    for (const query of rollupKeys) expect(query.queryKey.length).toBe(8)
  })

  it('契约函数级锁定：buildKlineQueryKey / buildKlineRollupQueryKey 四维尾、无 latest_bar_time', () => {
    const dailyKey = buildKlineQueryKey('600000.SH', '2026-01-01', '2026-12-31', undefined, null, { as_of: '2026-12-31', share_asof_mode: 'display_compat', adjustment: 'forward', source_snapshot_hash: null })
    expect(dailyKey.length).toBe(10)
    expect(dailyKey.slice(-4)).toEqual(['2026-12-31', 'display_compat', 'forward', null])
    const rollupKey = buildKlineRollupQueryKey('600000.SH', 'week', { period: 'week', adjustment: 'none', as_of: null, exclude_provisional: true })
    expect(rollupKey.length).toBe(8)
    expect(rollupKey[3]).toBe(true)
    expect(JSON.stringify([dailyKey, rollupKey])).not.toContain('latest_bar_time')
  })
})

describe('模块 B：SSE 白名单逐字节隔离', () => {
  it('工作区键（历史 as_of / strict_pit / 异复权）全部拒绝 SSE 合并；正向对照 display_compat 当日键放行', () => {
    const today = '2027-01-01'
    // 工作区历史视图键（as_of 历史）→ 拒绝
    const historyKey = buildKlineQueryKey('600000.SH', '2026-01-01', '2026-12-31', undefined, null, { as_of: '2026-12-31', share_asof_mode: 'display_compat', adjustment: 'none', source_snapshot_hash: null })
    expect(isSseMergeAllowedForKey(historyKey, 'none', today, '600000.SH')).toBe(false)
    // strict_pit 键 → 拒绝
    const strictKey = buildKlineQueryKey('600000.SH', '2026-01-01', '2026-12-31', undefined, null, { as_of: null, share_asof_mode: 'strict_pit', adjustment: 'none', source_snapshot_hash: null })
    expect(isSseMergeAllowedForKey(strictKey, 'none', today, '600000.SH')).toBe(false)
    // 异复权（forward 缓存 vs none tick）→ 拒绝
    const forwardKey = buildKlineQueryKey('600000.SH', '2026-01-01', '2026-12-31', undefined, null, { as_of: null, share_asof_mode: null, adjustment: 'forward', source_snapshot_hash: null })
    expect(isSseMergeAllowedForKey(forwardKey, 'none', today, '600000.SH')).toBe(false)
    // 异 symbol → 拒绝
    expect(isSseMergeAllowedForKey(forwardKey, 'forward', today, '000001.SZ')).toBe(false)
    // 正向对照：display_compat + 当日 + 同复权 → 允许（证明判定器真实工作）
    const liveKey = buildKlineQueryKey('600000.SH', '2026-01-01', '2026-12-31', undefined, null, { as_of: today, share_asof_mode: 'display_compat', adjustment: 'forward', source_snapshot_hash: null })
    expect(isSseMergeAllowedForKey(liveKey, 'forward', today, '600000.SH')).toBe(true)
    // rollup 键首非 'kline' → 拒绝
    expect(isSseMergeAllowedForKey(buildKlineRollupQueryKey('600000.SH', 'week', { period: 'week', adjustment: 'none' }), 'none', today, '600000.SH')).toBe(false)
  })
})

describe('模块 C：三类叠加层独立 fail-closed 与 B-02 门禁', () => {
  it('预警线 403 仅该层中文降级，不阻塞主图与观察计划位', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => Promise.reject(new ApiError('无权限', 403)),
        watchPlans: () => Promise.resolve({
          plans: [
            { plan_id: 'p1', symbol: '600000.SH', price: 9.8, as_of: null, share_asof_mode: null, status: 'active' },
            { plan_id: 'p2', symbol: '600000.SH', price: 12, as_of: null, share_asof_mode: null, status: 'archived' },
          ],
        }),
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-layer-alerts').textContent).toContain('不可用')
    expect(q('ux1c-layer-plans').textContent).toContain('正常')
    // 主图仍然渲染（5 根日K蜡烛）
    expect(chartAttr(host, 'data-bar-count')).toBe('5')
    // 计划位线渲染（archived 已排除），中文标签经 host aria-description 暴露
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('1')
    expect(chartAttr(host, 'aria-description')).toContain('观察计划位 p1')
  })

  it('事件证据锚点：缺 source_snapshot_hash 诚实标不可用；跨日 stale 提示；不猜坐标', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      initialAsOf: '2026-12-25',
      overlaySources: {
        eventAnchors: () => Promise.resolve({
          anchors: [
            { symbol: '600000.SH', bar_time: '2026-12-25 10:00:00', adjustment: 'none', as_of: '2026-12-25', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
            { symbol: '600000.SH', bar_time: '2026-12-26 10:00:00', adjustment: 'none', as_of: '2026-12-26', source_snapshot_hash: null },
            { symbol: '600000.SH', bar_time: '2026-12-27 10:00:00', adjustment: 'none', as_of: '2026-12-27', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
          ],
        }),
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-event-anchor-notice')?.textContent).toContain('诚实标记不可用')
    expect(q('ux1c-event-anchor-notice')?.textContent).toContain('跨日过期')
    // 仅合法且未跨日的锚点落坐标（第 1 条 as_of=2026-12-25 无视图 as_of → 当日模式可用）
    expect(chartAttr(host, 'data-event-marker-count')).toBe('1')
    expect(chartAttr(host, 'aria-description')).toContain('事件锚点 2026-12-25')
    expect(q('ux1c-event-anchor-notice').textContent).toContain('诚实标记不可用')
  })
})

describe('模块 D：28px 信息条 / 双哈希 / 中文文案', () => {
  it('LaCrosshairBar 28px 且 tabular-nums；日K渲染；双哈希缺省 null；0 英文 unknown', async () => {
    dailyHandler = () => Promise.resolve({
      symbol: '600000.SH',
      rows: makeDailyRows(),
      source_snapshot_hash: null,
      bar_data_hash: BAR_HASH_64,
    })
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const bar = q('ux1c-crosshair-bar') as HTMLElement
    expect(bar.style.height).toBe('28px')
    expect(bar.style.fontVariantNumeric).toBe('tabular-nums')
    expect(chartAttr(host, 'data-bar-count')).toBe('5')
    expect(q('ux1c-dual-hash').textContent).toContain('快照哈希 null')
    expect(q('ux1c-dual-hash').textContent).toContain(`柱哈希 ${BAR_HASH_64}`)
    const text = host.textContent ?? ''
    expect(text).not.toMatch(/unknown/i)
  })

  it('十字星 pointer 路径：pointerdown/move 更新信息条，pointercancel 复位', async () => {
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const chart = q('ux1c-candle-chart') as HTMLElement
    // jsdom 无布局：mock 矩形以驱动 indexFromClientX
    chart.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 200, width: 1000, height: 200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    const fire = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 0 })
      act(() => { chart.dispatchEvent(event) })
    }
    expect((q('ux1c-crosshair-bar').textContent ?? '').startsWith('最新')).toBe(true)
    fire('pointerdown', 0)
    expect((q('ux1c-crosshair-bar').textContent ?? '').startsWith('选中')).toBe(true)
    fire('pointermove', 100)
    expect((q('ux1c-crosshair-bar').textContent ?? '').startsWith('选中')).toBe(true)
    expect(chartAttr(host, 'data-crosshair-active')).toBe('true')
    fire('pointercancel', 100)
    expect(chartAttr(host, 'data-crosshair-active')).toBe('false')
    expect((q('ux1c-crosshair-bar').textContent ?? '').startsWith('最新')).toBe(true)
  })
})

describe('R1 追加防线', () => {
  it('默认 overlaySources：挂载后 monitor-rules 仅请求 1 次，无关重渲染不重拉（防 useEffect 循环）', async () => {
    await renderWorkspace({ symbols: ['600000.SH'], overlaySources: undefined })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const countAfterMount = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/monitor-rules')).length
    expect(countAfterMount).toBe(1)
    // 触发与叠加层 effect 依赖无关的重渲染（Space 锁定切换）：不得再次重拉
    pressKey(' ')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const countAfterRerender = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/monitor-rules')).length
    expect(countAfterRerender).toBe(1)
  })

  it('历史视图跨日观察计划：stale 计划保留渲染并带（跨日过期）标签，层状态显示过期', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      initialAsOf: '2026-12-31',
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        watchPlans: () => Promise.resolve({
          plans: [
            { plan_id: 'p-live', symbol: '600000.SH', price: 9.9, as_of: '2026-12-31', share_asof_mode: null, status: 'active' },
            { plan_id: 'p-stale', symbol: '600000.SH', price: 8.8, as_of: '2026-12-30', share_asof_mode: null, status: 'active' },
          ],
        }),
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const labels = (chartAttr(host, 'aria-description') ?? '').split('；').filter(t => t.includes('预警线') || t.includes('观察计划位'))
    expect(labels.some(t => t.includes('p-live'))).toBe(true)
    expect(labels.some(t => t.includes('p-stale（跨日过期）'))).toBe(true)
    expect(q('ux1c-layer-plans').textContent).toContain('过期')
    expect(q('ux1c-layer-plans').textContent).toContain('其他交易日')
  })

  it('Space 锁定十字星：pointermove/pointerup 不改写不清零，pointercancel 复位', async () => {
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const chart = q('ux1c-candle-chart') as HTMLElement
    chart.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 200, width: 1000, height: 200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    const fire = (type: string, clientX: number) => {
      act(() => { chart.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY: 0 })) })
    }
    const barText = () => (q('ux1c-crosshair-bar').textContent ?? '')
    fire('pointerdown', 100)
    expect(barText().startsWith('选中')).toBe(true)
    const lockedTime = barText()
    pressKey(' ')
    fire('pointermove', 900)
    expect(barText()).toBe(lockedTime)
    fire('pointerup', 900)
    expect(barText()).toBe(lockedTime)
    expect(chartAttr(host, 'data-crosshair-active')).toBe('true')
    fire('pointercancel', 900)
    expect(chartAttr(host, 'data-crosshair-active')).toBe('false')
    expect(barText().startsWith('最新')).toBe(true)
  })

  it('ArrowDown 切票后焦点精准移至新选中行按钮', async () => {
    await renderWorkspace({ symbols: ['A', 'B', 'C'] })
    pressKey('ArrowDown')
    expect(document.activeElement).toBe(host.querySelector('[data-testid="ux1c-symbol-row"][data-row-index="1"]'))
    pressKey('ArrowUp')
    expect(document.activeElement).toBe(host.querySelector('[data-testid="ux1c-symbol-row"][data-row-index="0"]'))
  })

  it('非法 asOf（2024-02-30）下周K：0 发 HTTP（rollup/daily 均被 chart_state 门禁拦下）', async () => {
    // overlaySources=undefined → 默认预警线源接真实 /api/monitor-rules，验证叠加层同步阻断
    await renderWorkspace({ symbols: ['600000.SH'], initialAsOf: '2024-02-30', overlaySources: undefined })
    pressKey('6')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const klineCalls = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/'))
    expect(klineCalls.length).toBe(0)
    // P3-8：叠加层请求同步阻断（0 发 /api/monitor-rules）+ 本地参数非法中文提示（不谎称接口 422）
    const monitorCalls = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/monitor-rules'))
    expect(monitorCalls.length).toBe(0)
    expect(q('ux1c-unavailable-note').textContent).toContain('本地拦截')
    expect(q('ux1c-unavailable-note').textContent).not.toContain('422')
    expect(q('ux1c-overlay-invalid-note')).not.toBeNull()
  })

  it('异标事件锚点拒画：000001.SZ 锚点不得画在 600000.SH 主图', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        eventAnchors: () => Promise.resolve({
          anchors: [
            { symbol: '000001.SZ', bar_time: '2026-12-25 10:00:00', adjustment: 'none', as_of: '2026-12-25', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
          ],
        }),
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(chartAttr(host, 'data-event-marker-count')).toBe('0')
    expect(q('ux1c-event-anchor-notice').textContent).toContain('诚实标记不可用')
  })
})

describe('R2（Grok R1 15 项）追加防线', () => {
  it('P2-1 display_compat 历史日K：end_date=asOf、未来行客户端截断 0 渲染 + 中文提示', async () => {
    dailyHandler = () => Promise.resolve({
      symbol: '600000.SH',
      rows: [...makeDailyRows(), { date: '2026-12-30', open: 99, high: 100, low: 98, close: 99.5, volume: 1 }],
      source_snapshot_hash: null,
      bar_data_hash: BAR_HASH_64,
    })
    await renderWorkspace({ symbols: ['600000.SH'], initialAsOf: '2026-12-25' })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const lastDaily = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/daily?')).at(-1)![0] as string
    expect(lastDaily).toContain('end_date=2026-12-25')
    // 绝不渲染 date > asOf 的未来蜡烛：仅 2026-12-25 一根
    expect(chartAttr(host, 'data-bar-count')).toBe('1')
    expect(q('ux1c-future-rows-note').textContent).toContain('未来K线行')
  })

  it('P2-1 strict_pit 历史日K：本地拦截 0 发 HTTP 且显示不可用', async () => {
    await renderWorkspace({ symbols: ['600000.SH'], initialAsOf: '2026-12-25', initialShareAsofMode: 'strict_pit' })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/daily')).length).toBe(0)
    expect(q('ux1c-unavailable-note').textContent).toContain('本地拦截')
    expect(chartAttr(host, 'data-bar-count')).toBe('0')
  })

  it('P2-2 周/月真实 first_bar_time/last_bar_time：信息条展示真实区间非「—」，区间内锚点画出', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        eventAnchors: () => Promise.resolve({
          anchors: [
            { symbol: '600000.SH', bar_time: '2026-12-03 10:00:00', adjustment: 'none', as_of: '2026-12-03', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
            { symbol: '600000.SH', bar_time: '2027-06-01 10:00:00', adjustment: 'none', as_of: '2027-06-01', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
          ],
        }),
      },
    })
    pressKey('6')
    await waitFor(() => Number(chartAttr(host, 'data-bar-count')) >= 2)
    const barText = q('ux1c-crosshair-bar').textContent ?? ''
    expect(barText).toContain('~')
    expect(barText).not.toContain('时间 —')
    // 区间内锚点画出 1 个；区间外锚点拒绝绘制并提示
    expect(chartAttr(host, 'data-event-marker-count')).toBe('1')
    expect(q('ux1c-event-unmatched-note').textContent).toContain('未落在当前视图周期内')
  })

  it('P2-3 外部替换 symbols：旧预警线立即消失 0 残留（新请求未返回即清空）', async () => {
    const deferred = makeDeferred<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }>()
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => deferred.promise,
      },
    })
    deferred.resolve({ lines: [{ price: 12.5, direction: 'down', label: '预警线 下穿 12.5' }] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('1')
    // 外部替换 symbols：同一 act 内立即断言旧线 0 残留（新请求尚未返回）
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ['/chart'] },
            createElement(Ux1cChartWorkspace, {
              enabled: true,
              symbols: ['000001.SZ'],
              overlaySources: { alertLines: (): Promise<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }> => new Promise(() => {}) },
            }),
          ),
        ),
      )
    })
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('0')
    expect(q('ux1c-layer-alerts').textContent).not.toContain('正常')
  })

  it('P2-4 null/非法 OHLC 严格拒收：绝不画 0 价蜡烛并中文提示跳过条数', async () => {
    dailyHandler = () => Promise.resolve({
      symbol: '600000.SH',
      rows: [
        { date: '2026-12-25', open: null, high: 11, low: 9, close: 10.5, volume: 100 },
        { date: '2026-12-26', open: '10.5', high: '11', low: '9', close: '10.8', volume: 120 },
        { date: '2026-12-27', open: Number.NaN, high: 11, low: 9, close: 10.5, volume: 100 },
      ],
      source_snapshot_hash: null,
      bar_data_hash: BAR_HASH_64,
    })
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    // 仅 12-26（合法数字字符串）画出；null/NaN 两行被跳过，绝不画 0 价蜡烛
    expect(chartAttr(host, 'data-bar-count')).toBe('1')
    expect(q('ux1c-skipped-rows-note').textContent).toContain('已跳过 2 条')
    expect(q('ux1c-skipped-rows-note').textContent).toContain('缺失价格数据')
  })

  it('P3-1 再点已选行：恢复焦点即返回，叠加层不清空不重发', async () => {
    let alertCalls = 0
    await renderWorkspace({
      symbols: ['600000.SH', '000001.SZ'],
      overlaySources: {
        alertLines: () => {
          alertCalls += 1
          return Promise.resolve({ lines: [{ price: 10.5, direction: 'up', label: '预警线 上穿 10.5' }] })
        },
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(alertCalls).toBe(1)
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('1')
    const row0 = host.querySelector('[data-testid="ux1c-symbol-row"][data-row-index="0"]') as HTMLButtonElement
    await act(async () => { row0.click() })
    expect(document.activeElement).toBe(row0)
    expect(alertCalls).toBe(1)
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('1')
  })

  it('P3-2 日K空数组：显示空数据集中文提示', async () => {
    dailyHandler = () => Promise.resolve({ symbol: '600000.SH', rows: [], source_snapshot_hash: null, bar_data_hash: BAR_HASH_64 })
    await renderWorkspace({ symbols: ['600000.SH'] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-empty-note').textContent).toContain('空数据集')
  })

  it('P3-3 三类叠加层空数组：各自显示独立中文空标签而非「正常」', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        watchPlans: () => Promise.resolve({ plans: [] }),
        eventAnchors: () => Promise.resolve({ anchors: [] }),
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-layer-alerts').textContent).toContain('暂无预警')
    expect(q('ux1c-layer-plans').textContent).toContain('暂无观察计划')
    expect(q('ux1c-layer-events').textContent).toContain('暂无事件锚点')
    expect(q('ux1c-layer-alerts').textContent).not.toContain('正常')
  })

  it('P3-4 切票同步清空 eventAnchorNotice', async () => {
    let anchorCalls = 0
    await renderWorkspace({
      symbols: ['600000.SH', '000001.SZ'],
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        eventAnchors: (_symbol: string) => {
          anchorCalls += 1
          if (anchorCalls === 1) {
            return Promise.resolve({
              anchors: [
                { symbol: '600000.SH', bar_time: '2026-12-26 10:00:00', adjustment: 'none', as_of: '2026-12-26', source_snapshot_hash: null, rule_version: 'v1' },
              ],
            })
          }
          // 切票后的新数据源尚未返回：旧提示必须已立即清空
          return new Promise<{ anchors: unknown[] }>(() => {})
        },
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(anchorCalls).toBe(1)
    expect(q('ux1c-event-anchor-notice').textContent).toContain('诚实标记不可用')
    pressKey('ArrowDown')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(anchorCalls).toBe(2)
    expect(host.querySelector('[data-testid="ux1c-event-anchor-notice"]')).toBeNull()
  })

  it('P3-6 分钟周期锚点精确匹配：非当前分钟锚点不绘制并提示', async () => {
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        eventAnchors: () => Promise.resolve({
          anchors: [
            { symbol: '600000.SH', bar_time: '2026-12-31 09:31:00', adjustment: 'none', as_of: '2026-12-31', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
            { symbol: '600000.SH', bar_time: '2026-12-31 09:35:00', adjustment: 'none', as_of: '2026-12-31', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
          ],
        }),
      },
    })
    pressKey('1')
    await waitFor(() => Number(chartAttr(host, 'data-bar-count')) >= 4)
    // 仅 09:31 精确匹配绘制；09:35 不存在对应分钟 → 拒绝绘制（绝不把 09:35 画到 09:30）
    expect(chartAttr(host, 'data-event-marker-count')).toBe('1')
    expect(q('ux1c-event-unmatched-note').textContent).toContain('未落在当前视图周期内')
  })
})

describe('R3（Grok R2 2 P2 + 4 P3）追加防线', () => {
  it('P2-2 start_date 以 as_of 为终点安全回推 6 个月（不倒挂，月底不溢出）', async () => {
    await renderWorkspace({ symbols: ['600000.SH'], initialAsOf: '2026-06-01' })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const lastDaily = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/daily?')).at(-1)![0] as string
    expect(lastDaily).toContain('start_date=2025-12-01')
    expect(lastDaily).toContain('end_date=2026-06-01')
    const start = lastDaily.match(/start_date=([\d-]+)/)![1]
    const end = lastDaily.match(/end_date=([\d-]+)/)![1]
    expect(start < end).toBe(true)

    // 同一实例上通过 as_of 输入框切换到月底日期（组件状态保持，验证月底回推）
    const asOfInput = q('ux1c-asof-input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(asOfInput, '2026-08-31')
      asOfInput.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 0))
    })
    await waitFor(() => requestMock.mock.calls.some(([url]) => String(url).includes('start_date=2026-02-28')))
    const lastDaily2 = requestMock.mock.calls.filter(([url]) => String(url).includes('/api/kline/daily?')).at(-1)![0] as string
    expect(lastDaily2).toContain('start_date=2026-02-28')
    expect(lastDaily2).toContain('end_date=2026-08-31')
  })

  it('P3-1 strict_pit：主图与默认叠加层严格 0 发任何 HTTP + 阻断中文文案', async () => {
    await renderWorkspace({ symbols: ['600000.SH'], initialAsOf: '2026-12-25', initialShareAsofMode: 'strict_pit' })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(requestMock.mock.calls.length).toBe(0)
    expect(q('ux1c-layer-alerts').textContent).toContain('严格时点模式已阻断实时预警规则请求')
  })

  it('P3-3 ①首帧归属门控：外部换票后首帧旧叠加线/旧锚点提示/旧层状态均不出现', async () => {
    const deferredAlert = makeDeferred<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }>()
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => deferredAlert.promise,
        eventAnchors: () => Promise.resolve({
          anchors: [
            { symbol: '600000.SH', bar_time: '2026-12-26 10:00:00', adjustment: 'none', as_of: '2026-12-26', source_snapshot_hash: null, rule_version: 'v1' },
          ],
        }),
      },
    })
    deferredAlert.resolve({ lines: [{ price: 12.5, direction: 'down', label: '预警线 下穿 12.5' }] })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('1')
    expect(q('ux1c-event-anchor-notice')).not.toBeNull()
    // 先隐藏叠加层（叠加层 effect 短路，不清状态），再外部换票：归属门控必须让旧状态在首帧即不可见
    pressKey('E')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ['/chart'] },
            createElement(Ux1cChartWorkspace, {
              enabled: true,
              symbols: ['000001.SZ'],
              overlaySources: {
                alertLines: (): Promise<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }> => new Promise(() => {}),
                eventAnchors: (): Promise<{ anchors: unknown[] }> => new Promise(() => {}),
              },
            }),
          ),
        ),
      )
    })
    expect(chartAttr(host, 'data-overlay-line-count')).toBe('0')
    expect(host.querySelector('[data-testid="ux1c-event-anchor-notice"]')).toBeNull()
    expect(q('ux1c-layer-alerts').textContent).not.toContain('预警线 下穿')
    expect(q('ux1c-layer-alerts').textContent).not.toContain('正常')
  })

  it('P3-4 ②时间压缩：周/月区间压 MM-DD~MM-DD，aria-label 保留完整原文', () => {
    const datum = {
      time: '2026-12-08 09:30:00',
      startTime: '2026-12-08 09:30:00',
      endTime: '2026-12-12 15:00:00',
      open: 1688.88, high: 1690, low: 1680.5, close: 1688.88, volume: 123456789,
    }
    const el = renderBar(datum)
    expect(el.textContent).toContain('12-08~12-12')
    const label = el.getAttribute('aria-label') ?? ''
    expect(label).toContain('2026-12-08 09:30:00 ~ 2026-12-12 15:00:00')
    expect(label).toContain('开 1688.88')
    expect(label).toContain('收 1688.88')
    expect(label).toContain('量 123456789')
    expect(ux1cCompactMinuteTime('2026-12-31 09:30:00')).toBe('09:30')
    expect(ux1cCompactStamp('2026-12-25')).toBe('12-25')
    cleanupBar()
  })

  it('P3-4 ③成交量压缩：123456→12.3万、123456789→1.23亿，aria-label 保留原文', () => {
    expect(ux1cCompactVolume(123456)).toBe('12.3万')
    expect(ux1cCompactVolume(123456789)).toBe('1.23亿')
    const el = renderBar({ time: '2026-12-25', open: 10.21, high: 10.5, low: 10, close: 10.21, volume: 123456 })
    expect(el.textContent).toContain('12.3万')
    expect(el.getAttribute('aria-label')).toContain('量 123456')
    const el2 = renderBar({ time: '2026-12-25', open: 10.21, high: 10.5, low: 10, close: 10.21, volume: 123456789 })
    expect(el2.textContent).toContain('1.23亿')
    expect(el2.getAttribute('aria-label')).toContain('量 123456789')
    cleanupBar()
    cleanupBar()
  })
})

describe('R4（Grok R3 最后 3 项 P3）追加防线', () => {
  it('P3-1 a) 日K三层失败后切周K：周K请求挂起期间不再显示旧失败文案', async () => {
    const deferredAlert = makeDeferred<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }>()
    let alertCalls = 0
    const deferredRollup = makeDeferred<{ bars: unknown[] }>()
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => {
          alertCalls += 1
          if (alertCalls === 1) return Promise.reject(new ApiError('无权限', 403))
          // 切周K后的新预警源挂起：旧失败文案必须已被三层重置清掉
          return deferredAlert.promise
        },
      },
    })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-layer-alerts').textContent).toContain('不可用')
    rollupHandler = () => deferredRollup.promise
    pressKey('6')
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-layer-alerts').textContent).not.toContain('不可用')
    expect(q('ux1c-layer-alerts').textContent).toContain('暂无预警')
  })

  it('P3-1 b) strict_pit 切回 display_compat：新请求挂起期间不再显示严格模式阻断文案', async () => {
    const deferredAlert = makeDeferred<{ lines: { price: number; direction: 'up' | 'down'; label: string }[] }>()
    const renderProps = (shareMode: 'display_compat' | 'strict_pit' | null) => ({
      enabled: true as const,
      symbols: ['600000.SH'],
      initialAsOf: '2026-12-25',
      initialShareAsofMode: shareMode,
      overlaySources: {
        alertLines: () => deferredAlert.promise,
      },
    })
    await renderWorkspace(renderProps('strict_pit'))
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(q('ux1c-layer-alerts').textContent).toContain('严格时点模式已阻断')
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ['/chart'] },
            createElement(Ux1cChartWorkspace, renderProps(null)),
          ),
        ),
      )
      await new Promise(r => setTimeout(r, 0))
    })
    expect(q('ux1c-layer-alerts').textContent).not.toContain('严格时点模式已阻断')
    expect(q('ux1c-layer-alerts').textContent).toContain('暂无预警')
  })

  it('P3-2 含非法分钟时间的行被跳过：不渲染蜡烛并计入跳过提示，合法锚点不绘制其上', async () => {
    minuteHandler = () => Promise.resolve({
      symbol: '600000.SH',
      date: '2026-02-30',
      rows: [
        { datetime: '2026-02-30T10:00:00Z', open: 99, high: 100, low: 98, close: 99.5, volume: 1 },
        { datetime: '2026-03-02 18:00:00', open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 2 },
      ],
    })
    await renderWorkspace({
      symbols: ['600000.SH'],
      overlaySources: {
        alertLines: () => Promise.resolve({ lines: [] }),
        eventAnchors: () => Promise.resolve({
          anchors: [
            { symbol: '600000.SH', bar_time: '2026-03-02 18:00:00', adjustment: 'none', as_of: '2026-03-02', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' },
          ],
        }),
      },
    })
    pressKey('1')
    await waitFor(() => Number(chartAttr(host, 'data-bar-count')) >= 1)
    // 非法分钟行被跳过：仅合法行渲染蜡烛；合法锚点绘制在合法行上（1 个 marker）
    expect(chartAttr(host, 'data-bar-count')).toBe('1')
    expect(q('ux1c-skipped-rows-note').textContent).toContain('已跳过 1 条')
    expect(chartAttr(host, 'data-event-marker-count')).toBe('1')
  })

  it('P3-3① 真正首帧（Profiler onRender 同步 commit 抓拍，被动 effect 前）5 维门控与中立态', async () => {
    type OverlaySnapshot = {
      alert: number
      plan: number
      markers: number
      notice: boolean
      alertsBadge: string
      plansBadge: string
      eventsBadge: string
    }
    let snapshot: OverlaySnapshot | null = null
    // 每次维度变更前置 null，仅抓取该次变更的第一个 commit（被动 effect 前的首帧）
    const captureFrame = () => {
      if (snapshot !== null) return
      const lines = (chartAttr(host, 'aria-description') ?? '').split('；').filter(t => t.includes('预警线') || t.includes('观察计划位'))
      snapshot = {
        alert: lines.filter(l => l.includes('预警线')).length,
        plan: lines.filter(l => l.includes('观察计划位')).length,
        markers: Number(chartAttr(host, 'data-event-marker-count') ?? 0),
        notice: !!host.querySelector('[data-testid="ux1c-event-anchor-notice"]'),
        alertsBadge: host.querySelector('[data-testid="ux1c-layer-alerts"]')?.textContent ?? '',
        plansBadge: host.querySelector('[data-testid="ux1c-layer-plans"]')?.textContent ?? '',
        eventsBadge: host.querySelector('[data-testid="ux1c-layer-events"]')?.textContent ?? '',
      }
    }
    const baseSources = () => ({
      alertLines: () => Promise.resolve({ lines: [{ price: 10.5, direction: 'up' as const, label: '预警线 上穿 10.5' }] }),
      watchPlans: () => Promise.resolve({ plans: [{ plan_id: 'p1', symbol: '600000.SH', price: 9.9, as_of: null, share_asof_mode: null, status: 'active' }] }),
      eventAnchors: () => Promise.resolve({
        anchors: [{ symbol: '600000.SH', bar_time: '2026-12-26 10:30:00', adjustment: 'none', as_of: '2026-12-26', source_snapshot_hash: 'a'.repeat(64), rule_version: 'v1' }],
      }),
    })
    const renderWith = async (props: Record<string, unknown>) => {
      await act(async () => {
        root.render(
          createElement(Profiler, { id: 'ux1c-probe', onRender: captureFrame },
            createElement(QueryClientProvider, { client },
              createElement(MemoryRouter, { initialEntries: ['/chart'] },
                createElement(Ux1cChartWorkspace, props as never)))),
        )
        await new Promise(r => setTimeout(r, 0))
      })
    }
    await renderWith({ enabled: true, symbols: ['600000.SH', '600000.SH'], overlaySources: baseSources() })
    await waitFor(() => chartAttr(host, 'data-overlay-line-count') === '2')
    expect(chartAttr(host, 'data-event-marker-count')).toBe('1')

    const expectGated = () => {
      expect(snapshot).not.toBeNull()
      expect(snapshot!.alert).toBe(0)
      expect(snapshot!.plan).toBe(0)
      expect(snapshot!.markers).toBe(0)
      expect(snapshot!.notice).toBe(false)
      expect(snapshot!.alertsBadge).toBe('预警线：—')
      expect(snapshot!.plansBadge).toBe('观察计划位：—')
      expect(snapshot!.eventsBadge).toBe('事件证据锚点：—')
    }

    // 维度 1：symbol
    snapshot = null
    await renderWith({ enabled: true, symbols: ['999999.SZ', '600000.SH'], overlaySources: baseSources() })
    expectGated()
    // 维度 2：rowIndex（重复 symbol 列表切行）
    snapshot = null
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 0))
    })
    expectGated()
    // 维度 3：interval
    snapshot = null
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '6', bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 0))
    })
    expectGated()
    // 维度 4：asOf
    snapshot = null
    await act(async () => {
      const input = host.querySelector('[data-testid="ux1c-asof-input"]') as HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '2026-12-25')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 0))
    })
    expectGated()
    // 维度 5：shareAsofMode
    snapshot = null
    await renderWith({ enabled: true, symbols: ['600000.SH', '600000.SH'], initialShareAsofMode: 'strict_pit', overlaySources: baseSources() })
    expectGated()
  })

  it('P3-3② jsdom matchMedia 窄屏：两行排布 + 分钟压缩 10:30 + aria 完整原文', () => {
    const addEventListener = vi.fn()
    const removeEventListener = vi.fn()
    const mqStub = { matches: true, media: '(max-width: 480px)', addEventListener, removeEventListener }
    const original = window.matchMedia
    ;(window as unknown as Record<string, unknown>).matchMedia = vi.fn().mockReturnValue(mqStub)
    try {
      const el = renderBar({ time: '2026-12-30 10:30:00', open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 900000 })
      expect(el.style.flexDirection).toBe('column')
      const rows = [...el.children].filter(c => c.tagName === 'DIV')
      expect(rows.length).toBe(2)
      const timeField = el.querySelector('[data-la-bar-field="time"]')
      expect(timeField?.textContent).toContain('10:30')
      expect(timeField?.textContent).not.toContain('12-30 10:30')
      expect(el.getAttribute('aria-label')).toContain('2026-12-30 10:30:00')
      expect(addEventListener).toHaveBeenCalled()
    } finally {
      ;(window as unknown as Record<string, unknown>).matchMedia = original
      cleanupBar()
    }
  })
})

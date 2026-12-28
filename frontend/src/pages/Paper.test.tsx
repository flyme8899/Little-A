// @vitest-environment jsdom
/**
 * 模拟盘页冒烟测试：
 * - 无对比账户时空态渲染
 * - 有账户时展示对比表；刷新触发回源；批量创建弹窗提交调用 api.paperArenaCreate
 * - 展开账户行展示账户操作面板，切换订单/成交台账 tab
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Paper } from './Paper'
import { PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY } from '@/lib/uiV9Flags'
import { loadAuditTrail } from '@/lib/paperPlanGuard'

function LocationProbe() {
  const loc = useLocation()
  return <output data-testid="router-loc">{`${loc.pathname}${loc.search}${loc.hash}`}</output>
}

const mocks = vi.hoisted(() => {
  const asyncFn = () => vi.fn(async (..._args: any[]): Promise<any> => ({}))
  return {
    api: {
      quoteStatus: asyncFn(),
      paperCompare: asyncFn(),
      paperAccounts: asyncFn(),
      paperCreateAccount: asyncFn(),
      paperOverview: asyncFn(),
      paperOrders: asyncFn(),
      paperTrades: asyncFn(),
      paperNav: asyncFn(),
      paperStats: asyncFn(),
      paperAutoRules: asyncFn(),
      paperAutoRuleCreate: asyncFn(),
      paperAutoRuleSetEnabled: asyncFn(),
      paperAutoRuleDelete: asyncFn(),
      paperSettings: asyncFn(),
      paperOrderCreate: asyncFn(),
      paperOrderCancel: asyncFn(),
      paperFreeze: asyncFn(),
      paperArenaCreate: asyncFn(),
      instrumentSearch: asyncFn(),
      instrumentNames: asyncFn(),
      backtestCandidates: asyncFn(),
      screenerStrategies: asyncFn(),
      monitorRulesList: asyncFn(),
    },
  }
})

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<any>('@/lib/api')
  return { ...actual, api: { ...actual.api, ...mocks.api } }
})

vi.mock('@/lib/useSharedQueries', () => ({
  useQuoteStatus: () => ({ data: { is_trading_hours: false, running: false } }),
  useCapabilities: () => ({ data: undefined }),
  usePreferences: () => ({ data: undefined }),
  useIntradayFundFlow: () => ({ data: null }),
  useSettings: () => ({ data: undefined }),
  useCapabilityMatrix: () => ({ data: undefined }),
  useQuoteInterval: () => ({ data: undefined }),
  useVersion: () => ({ data: undefined }),
  useDataStatus: () => ({ data: undefined, isSuccess: false }),
}))

vi.mock('@/extensions/ExtensionSlot', () => ({
  ExtensionSlot: () => null,
}))

// jsdom 无 canvas 实现：图表库只需要提供最小实例接口（不实际绘制）。
vi.mock('echarts', () => ({
  init: () => ({
    setOption: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
  }),
}))

function compareRow(account: string, name: string, pnlPct: number) {
  return {
    account,
    name,
    status: 'active' as const,
    initial_cash: 1_000_000,
    fees: { commission_pct: 0.00025, stamp_tax_pct: 0.0005, slippage_bps: 5 },
    total: 1_000_000 * (1 + pnlPct / 100),
    cash: 500_000,
    market_value: 500_000,
    total_pnl: 10_000,
    pnl_pct: pnlPct,
    rounds: 2,
    win_rate: 50,
    profit_loss_ratio: 1.5,
    avg_holding_days: 3,
    realized_pnl: 10_000,
    max_drawdown: 2.5,
    nav: [
      { date: '2026-01-02', nav: 1 },
      { date: '2026-01-03', nav: 1 + pnlPct / 100 },
    ],
    holdings_count: 0,
    last_nav_date: '2026-01-03',
    day_change_pct: 0.5,
  }
}

function resetApiMocks() {
  Object.values(mocks.api).forEach(fn => fn.mockReset())
  mocks.api.quoteStatus.mockResolvedValue({ is_trading_hours: false, running: false })
  mocks.api.paperCompare.mockResolvedValue({ accounts: [] })
  mocks.api.paperAccounts.mockResolvedValue({ accounts: [] })
  mocks.api.paperCreateAccount.mockResolvedValue({ account: { id: 'acc_new' } })
  mocks.api.paperOverview.mockResolvedValue({
    initialized: true,
    status: 'active',
    queue_limit_orders: false,
    total: 1_010_000,
    cash: 500_000,
    market_value: 510_000,
    total_pnl: 10_000,
    initial_cash: 1_000_000,
    fees: { commission_pct: 0.00025, stamp_tax_pct: 0.0005, slippage_bps: 5 },
    holdings: [],
  })
  mocks.api.paperOrders.mockResolvedValue({ orders: [] })
  mocks.api.paperTrades.mockResolvedValue({ fills: [] })
  mocks.api.paperNav.mockResolvedValue({ nav: [] })
  mocks.api.paperStats.mockResolvedValue({
    rounds: 0, win_rate: 0, profit_loss_ratio: null, avg_holding_days: 0, max_drawdown: null, realized_pnl: 0,
  })
  mocks.api.paperAutoRules.mockResolvedValue({ rules: [] })
  mocks.api.paperAutoRuleCreate.mockResolvedValue({ rule: { id: 'r1' } })
  mocks.api.paperAutoRuleSetEnabled.mockResolvedValue({ rule: { id: 'r1' } })
  mocks.api.paperAutoRuleDelete.mockResolvedValue({ ok: true })
  mocks.api.paperSettings.mockResolvedValue({ ok: true })
  mocks.api.paperOrderCreate.mockResolvedValue({ order: { id: 'o1', status: 'pending', side: 'buy', symbol: '600519', qty: 100, order_type: 'market' } })
  mocks.api.paperOrderCancel.mockResolvedValue({ ok: true })
  mocks.api.paperFreeze.mockResolvedValue({ account: { status: 'frozen' } })
  mocks.api.paperArenaCreate.mockResolvedValue({ created: [{ account: 'arena_1' }] })
  mocks.api.instrumentSearch.mockResolvedValue({ results: [] })
  mocks.api.instrumentNames.mockResolvedValue({ names: {} })
  mocks.api.backtestCandidates.mockResolvedValue({ items: [] })
  mocks.api.screenerStrategies.mockResolvedValue({ presets: [], load_errors: [] })
  mocks.api.monitorRulesList.mockResolvedValue({ rules: [] })
}

let container: HTMLDivElement
let root: Root
let client: QueryClient

function mount(initialEntry = '/paper') {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: Infinity, staleTime: 0 } },
  })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Paper />
          <LocationProbe />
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

function findButton(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(b => b.textContent?.includes(text)) as HTMLButtonElement | undefined
}

const fakeLocal = {
  data: {} as Record<string, string>,
  getItem(k: string) { return Object.prototype.hasOwnProperty.call(this.data, k) ? this.data[k] : null },
  setItem(k: string, v: string) { this.data[k] = String(v) },
  removeItem(k: string) { delete this.data[k] },
  clear() { this.data = {} },
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  fakeLocal.clear()
  vi.stubGlobal('localStorage', fakeLocal)
  window.sessionStorage.clear()
  resetApiMocks()
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  client?.clear()
  fakeLocal.clear()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Paper 冒烟', () => {
  it('无对比账户时空态渲染，不抛错', async () => {
    mount()
    await flush()

    expect(container.textContent).toContain('模拟盘')
    expect(container.textContent).toContain('还没有对比账户')
    expect(container.textContent).toContain('批量创建账户')
    expect(mocks.api.paperCompare).toHaveBeenCalled()
  })

  it('有数据展示对比表；刷新回源；批量创建提交调用 api.paperArenaCreate', async () => {
    mocks.api.paperCompare.mockResolvedValue({
      accounts: [
        compareRow('acc_a', '账户A', 1.5),
        compareRow('acc_b', '账户B', 2.5),
      ],
    })
    mocks.api.screenerStrategies.mockResolvedValue({
      presets: [{ id: 's1', name: '策略一', source: 'builtin', timeframes: ['1d'] }],
      load_errors: [],
    })
    mount()
    await flush()

    expect(container.textContent).toContain('账户A')
    expect(container.textContent).toContain('账户B')
    expect(container.textContent).toContain('收益对比')

    const refresh = findButton('刷新')
    expect(refresh).toBeTruthy()
    const callsBeforeRefresh = mocks.api.paperCompare.mock.calls.length
    await act(async () => { refresh!.click() })
    await flush()
    expect(mocks.api.paperCompare.mock.calls.length).toBeGreaterThan(callsBeforeRefresh)

    const openCreate = findButton('批量创建账户')
    expect(openCreate).toBeTruthy()
    await act(async () => { openCreate!.click() })
    await flush()
    expect(container.textContent).toContain('批量创建对比账户')

    const addAll = findButton('全部策略一键加入')
    expect(addAll).toBeTruthy()
    expect(addAll!.disabled).toBe(false)
    await act(async () => { addAll!.click() })
    await flush()

    const submit = findButton('创建 1 个账户')
    expect(submit).toBeTruthy()
    expect(submit!.disabled).toBe(false)
    await act(async () => { submit!.click() })
    await flush()

    expect(mocks.api.paperArenaCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperArenaCreate).toHaveBeenCalledWith({
      initial_cash: 1_000_000,
      name_prefix: undefined,
      commission_pct: 0.00025,
      stamp_tax_pct: 0.001,
      slippage_bps: 5,
      sources: [{
        name: '策略一',
        match_kind: 'strategy',
        match_id: 's1',
        side: 'buy',
        size_mode: 'pct_equity',
        size_value: 10,
        order_type: 'next_open',
        cooldown_days: 5,
      }],
    })
  })

  it('展开账户行展示操作面板，并可切换到成交台账 tab', async () => {
    mocks.api.paperCompare.mockResolvedValue({ accounts: [compareRow('acc_a', '账户A', 1.5)] })
    mount()
    await flush()

    const row = [...container.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('账户A'))
    expect(row).toBeTruthy()
    await act(async () => { (row as HTMLElement).click() })
    await flush()

    expect(container.textContent).toContain('当前持仓')
    expect(container.textContent).toContain('暂无持仓')
    expect(container.textContent).toContain('下单')
    expect(container.textContent).toContain('暂无订单')

    const tradesTab = findButton('成交台账')
    expect(tradesTab).toBeTruthy()
    await act(async () => { tradesTab!.click() })
    await flush()
    expect(container.textContent).toContain('暂无成交')
    expect(findButton('导出 CSV')).toBeTruthy()
  })
})

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  act(() => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function inputByLabel(labelFragment: string): HTMLInputElement {
  const label = [...container.querySelectorAll('label')].find(l => l.textContent?.includes(labelFragment)) as HTMLLabelElement | undefined
  expect(label, `label ${labelFragment}`).toBeTruthy()
  return (label!.parentElement!.querySelector('input') ?? label!.parentElement!.parentElement!.querySelector('input')) as HTMLInputElement
}

async function expandAccA() {
  const row = [...container.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('账户A')) as HTMLElement
  await act(async () => { row.click() })
  await flush()
}

function seedGuardAccountData() {
  mocks.api.paperCompare.mockResolvedValue({ accounts: [compareRow('acc_a', '账户A', 1.5)] })
  mocks.api.paperOverview.mockResolvedValue({
    initialized: true,
    status: 'active',
    queue_limit_orders: false,
    total: 1_010_000,
    cash: 500_000,
    market_value: 510_000,
    total_pnl: 10_000,
    initial_cash: 1_000_000,
    fees: { commission_pct: 0.00025, stamp_tax_pct: 0.0005, slippage_bps: 5 },
    holdings: [{
      symbol: '600519.SH', asset_type: 'stock', qty: 200, avg_cost: 10, last_price: 10,
      market_value: 2000, pnl: 0, pnl_pct: 0, available_qty: 200,
    }],
  })
  mocks.api.paperOrders.mockResolvedValue({
    orders: [{
      id: 'o1', symbol: '600519.SH', asset_type: 'stock', side: 'buy', qty: 100,
      order_type: 'market', status: 'pending', postponed: 0, source: 'manual', created_at: '2026-01-03T01:00:00Z',
    }],
  })
  mocks.api.paperAutoRules.mockResolvedValue({
    rules: [{
      id: 'r1', name: '跟单突破', match_kind: 'strategy', match_id: 's1', side: 'buy',
      size_mode: 'fixed_amount', size_value: 10000, order_type: 'next_open', cooldown_days: 5,
      enabled: true, created_at: '2026-01-03',
    }],
  })
}

describe('Paper S4 模拟盘计划护栏（paper_plan_guard_v9_enabled）', () => {
  it('OFF（默认）：0 弹窗 0 阻断 0 额外 UI，下单/撤单/建规则/删规则 payload 与调用原样透传', async () => {
    seedGuardAccountData()
    mount('/paper')
    await flush()
    expect(container.querySelector('[data-testid="order-guard-fields"]')).toBeNull()
    expect(container.querySelector('[data-testid="paper-guard-audit-panel"]')).toBeNull()
    expect(container.querySelector('[data-testid="paper-guard-toggle"]')!.textContent).toContain('开启计划护栏')

    await expandAccA()
    expect(container.querySelector('[data-testid="order-guard-fields"]')).toBeNull()

    // OFF 撤单直接透传
    const cancelBtn = container.querySelector('button[title="撤单"]') as HTMLButtonElement
    await act(async () => { cancelBtn.click() })
    await flush()
    expect(mocks.api.paperOrderCancel).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCancel).toHaveBeenCalledWith('o1', 'acc_a')
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    // OFF 下单直接透传原 payload
    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    const submitOrder = findButton('买入 600519.SH')!
    expect(submitOrder.disabled).toBe(false)
    await act(async () => { submitOrder.click() })
    await flush()
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledWith(
      { symbol: '600519.SH', side: 'buy', qty: 100, order_type: 'market' },
      'acc_a',
    )
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    // OFF 删除规则直接透传
    const delBtn = container.querySelector('button[title="删除规则"]') as HTMLButtonElement
    await act(async () => { delBtn.click() })
    await flush()
    expect(mocks.api.paperAutoRuleDelete).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperAutoRuleDelete).toHaveBeenCalledWith('r1', 'acc_a')
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    // OFF 新建规则直接透传原 payload
    await act(async () => { findButton('新建规则')!.click() })
    await flush()
    setInputValue(inputByLabel('规则名称'), '原样规则')
    setInputValue(container.querySelector('input[placeholder="如: 前高突破 / sg_..."]') as HTMLInputElement, 's1')
    await act(async () => { findButton('创建规则')!.click() })
    await flush()
    expect(mocks.api.paperAutoRuleCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperAutoRuleCreate).toHaveBeenCalledWith({
      name: '原样规则',
      match_kind: 'strategy',
      match_id: 's1',
      side: 'buy',
      size_mode: 'fixed_amount',
      size_value: 10000,
      order_type: 'next_open',
      cooldown_days: 5,
      enabled: true,
    }, 'acc_a')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('URL ?paper_guard=1 临时预览不污染 localStorage，ON 态拦截非法草案并支持仅清本地草案', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1&foo=bar')
    await flush()
    expect(fakeLocal.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY)).not.toBe('1')
    expect(container.querySelector('[data-testid="paper-guard-audit-panel"]')).not.toBeNull()
    await expandAccA()

    // 非整手拦截
    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    const qtyEl = inputByLabel('数量 (股')
    setInputValue(qtyEl, '150')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="order-guard-errors"]')!.textContent).toContain('整数倍')
    expect(mocks.api.paperOrderCreate).not.toHaveBeenCalled()
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    // 负值/非有限拦截
    setInputValue(qtyEl, '-100')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="order-guard-errors"]')!.textContent).toContain('正数')
    setInputValue(qtyEl, '')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="order-guard-errors"]')!.textContent).toContain('不能为空')
    expect(mocks.api.paperOrderCreate).not.toHaveBeenCalled()

    // 清空本地草案：先确认弹窗说明边界，确认后仅清本地并提示，0 服务端写
    await act(async () => { (container.querySelector('[data-testid="order-clear-draft"]') as HTMLButtonElement).click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="guard-draft-boundary"]')!.textContent).toContain('不影响服务端已保存')
    expect(mocks.api.paperOrderCancel).not.toHaveBeenCalled()
    expect(mocks.api.paperAutoRuleDelete).not.toHaveBeenCalled()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('[data-testid="order-reset-notice"]')!.textContent).toContain('不影响服务端已保存')
    expect((container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement).value).toBe('')
  })

  it('ON 态护栏 2：正常下单/规则先弹费率成交确认，确认后原 payload 深度相等透传，取消不发送', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    setInputValue(inputByLabel('数量 (股'), '200')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    const dialog = container.querySelector('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.querySelector('[data-testid="guard-fee-assumptions"]')!.textContent).toContain('最低 5 元')
    expect(mocks.api.paperOrderCreate).not.toHaveBeenCalled()

    // 取消确认不发送
    await act(async () => { (container.querySelector('[data-testid="guard-cancel"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperOrderCreate).not.toHaveBeenCalled()

    // 再开并确认
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledWith(
      { symbol: '600519.SH', side: 'buy', qty: 200, order_type: 'market' },
      'acc_a',
    )
    // 正常定价不产生异常留痕
    expect(loadAuditTrail()).toHaveLength(0)

    // 自动规则 ON：空草案拦截，合法规则经确认后原 payload 透传
    await act(async () => { findButton('新建规则')!.click() })
    await flush()
    await act(async () => { findButton('创建规则')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="rule-guard-errors"]')).not.toBeNull()
    expect(mocks.api.paperAutoRuleCreate).not.toHaveBeenCalled()

    setInputValue(inputByLabel('规则名称'), '护栏规则A')
    setInputValue(container.querySelector('input[placeholder="如: 前高突破 / sg_..."]') as HTMLInputElement, 's1')
    setInputValue(inputByLabel('每笔金额'), '5000')
    setInputValue(inputByLabel('冷却天数'), '3')
    await act(async () => { findButton('创建规则')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="guard-fee-assumptions"]')).not.toBeNull()
    expect(mocks.api.paperAutoRuleCreate).not.toHaveBeenCalled()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperAutoRuleCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperAutoRuleCreate).toHaveBeenCalledWith({
      name: '护栏规则A',
      match_kind: 'strategy',
      match_id: 's1',
      side: 'buy',
      size_mode: 'fixed_amount',
      size_value: 5000,
      order_type: 'next_open',
      cooldown_days: 3,
      enabled: true,
    }, 'acc_a')
  })

  it('ON 态护栏 3：偏离超 ±10% 与异常报价必须勾选+填写依据才可提交，留痕可审计并可清空', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    // 持仓现价 10，委托核价 12 → +20% 偏离
    setInputValue(container.querySelector('input[aria-label="委托核价"]') as HTMLInputElement, '12')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()

    expect(container.querySelector('[data-testid="guard-price-warning"]')!.textContent).toContain('+20.00%')
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { (container.querySelector('[data-testid="guard-abnormal-ack"]') as HTMLInputElement).click() })
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(true)
    expect(mocks.api.paperOrderCreate).not.toHaveBeenCalled()

    setInputValue(container.querySelector('[data-testid="guard-basis-input"]') as HTMLTextAreaElement, '盘口深度不足人工核价')
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledWith(
      { symbol: '600519.SH', side: 'buy', qty: 100, order_type: 'market' },
      'acc_a',
    )
    expect(loadAuditTrail()).toHaveLength(1)
    expect(container.querySelector('[data-testid="paper-guard-audit-panel"]')!.textContent).toContain('盘口深度不足人工核价')

    // 报价为 0 异常：覆盖参考现价为 0 → 触发异常提示与依据快捷选择
    setInputValue(container.querySelector('input[aria-label="参考现价覆盖"]') as HTMLInputElement, '0')
    setInputValue(container.querySelector('input[aria-label="委托核价"]') as HTMLInputElement, '')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="guard-price-warning"]')!.textContent).toContain('报价异常')
    await act(async () => { (container.querySelector('[data-testid="guard-abnormal-ack"]') as HTMLInputElement).click() })
    await act(async () => { (Array.from(container.querySelectorAll('button')).find(b => b.textContent === '流动性不足采用限价保护') as HTMLButtonElement).click() })
    await flush()
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(loadAuditTrail()).toHaveLength(2)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(2)

    // 清空留痕：本地与 sessionStorage 同步清空
    await act(async () => { (container.querySelector('[data-testid="guard-audit-clear"]') as HTMLButtonElement).click() })
    await flush()
    expect(loadAuditTrail()).toHaveLength(0)
    expect(container.querySelector('[data-testid="guard-audit-list"]')!.textContent).toContain('暂无异常定价留痕记录')
  })

  it('ON 态护栏 4：撤单与删除规则二次确认，取消 0 调用原状态保留，确认后按原参数调用', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    const cancelBtn = container.querySelector('button[title="撤单"]') as HTMLButtonElement
    await act(async () => { cancelBtn.click() })
    await flush()
    expect(container.querySelector('[data-testid="guard-impact"]')!.textContent).toContain('撤销')
    expect(mocks.api.paperOrderCancel).not.toHaveBeenCalled()
    await act(async () => { (container.querySelector('[data-testid="guard-cancel"]') as HTMLButtonElement).click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(mocks.api.paperOrderCancel).not.toHaveBeenCalled()
    expect(container.querySelector('button[title="撤单"]')).not.toBeNull()

    await act(async () => { cancelBtn.click() })
    await flush()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperOrderCancel).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCancel).toHaveBeenCalledWith('o1', 'acc_a')

    const delBtn = container.querySelector('button[title="删除规则"]') as HTMLButtonElement
    await act(async () => { delBtn.click() })
    await flush()
    expect(container.querySelector('[data-testid="guard-impact"]')!.textContent).toContain('删除')
    expect(mocks.api.paperAutoRuleDelete).not.toHaveBeenCalled()
    await act(async () => { (container.querySelector('[data-testid="guard-cancel"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperAutoRuleDelete).not.toHaveBeenCalled()

    await act(async () => { delBtn.click() })
    await flush()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperAutoRuleDelete).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperAutoRuleDelete).toHaveBeenCalledWith('r1', 'acc_a')
  })

  it('显式按钮开启写 localStorage=1，一键关闭 replace 清 paper_guard 保留其它 query 且刷新不反弹', async () => {
    seedGuardAccountData()
    mount('/paper?foo=bar#keep')
    await flush()
    const toggle = container.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement
    await act(async () => { toggle.click() })
    await flush()
    expect(fakeLocal.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY)).toBe('1')
    expect(container.querySelector('[data-testid="paper-guard-audit-panel"]')).not.toBeNull()

    // 开启态切换 view（单账户再返回），再关闭护栏，验证状态仍在原 Paper 树内
    await act(async () => { toggle.click() })
    await flush()
    expect(fakeLocal.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY)).toBe('0')
    expect(container.querySelector('[data-testid="paper-guard-audit-panel"]')).toBeNull()
    const locText = container.querySelector('[data-testid="router-loc"]')!.textContent!
    expect(locText).toContain('foo=bar')
    expect(locText).not.toContain('paper_guard')
    expect(locText).toContain('#keep')

    // 模拟刷新重挂载：仍为 OFF
    act(() => root.unmount())
    client.clear()
    mount('/paper?foo=bar#keep')
    await flush()
    expect(container.querySelector('[data-testid="paper-guard-audit-panel"]')).toBeNull()
  })
})

describe('PR #326 R2 对抗测试（Grok R1 10 项闭环）', () => {
  it('P1-1 未持仓标的 000001.SZ 不填核价正常建仓不硬阻断，填核价无参考价仍严格异常', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    const symInput = container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement
    setInputValue(symInput, '000001.SZ')
    await act(async () => { findButton('买入 000001.SZ')!.click() })
    await flush()

    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="guard-fee-assumptions"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="guard-price-warning"]')).toBeNull()
    expect(container.querySelector('[data-testid="guard-info-notice"]')!.textContent).toContain('未获取到参考现价，按所选撮合价模拟成交')
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(false)

    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledWith(
      { symbol: '000001.SZ', side: 'buy', qty: 100, order_type: 'market' },
      'acc_a',
    )
    expect(loadAuditTrail()).toHaveLength(0)

    // 对照 b②：填写了委托核价但无参考价 → 仍严格异常硬阻断
    setInputValue(container.querySelector('input[aria-label="委托核价"]') as HTMLInputElement, '11')
    await act(async () => { findButton('买入 000001.SZ')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="guard-price-warning"]')).not.toBeNull()
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(true)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
  })

  it('P2-3 按金额临界不足一手不硬拦但弹窗提醒；0/-100 非法金额严格硬拦', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    await act(async () => { findButton('按金额')!.click() })
    await flush()
    const amountInput = inputByLabel('金额 (元')

    for (const bad of ['0', '-100']) {
      setInputValue(amountInput, bad)
      await act(async () => { findButton('买入 600519.SH')!.click() })
      await flush()
      expect(container.querySelector('[data-testid="order-guard-errors"]')).not.toBeNull()
      expect(container.querySelector('[role="dialog"]')).toBeNull()
    }

    // 参考价 10 → 一手需 1000 元，金额 500 为临界不足一手（后端按最近收盘价折算），非阻断提醒
    setInputValue(amountInput, '500')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="guard-draft-warnings"]')!.textContent).toContain('不足一手')
    expect((container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperOrderCreate).toHaveBeenCalledWith(
      { symbol: '600519.SH', side: 'buy', amount: 500, order_type: 'market' },
      'acc_a',
    )
  })

  it('P2-5 弹窗打开时关闭护栏清空 pendingGuard，再次开启旧弹窗不复活', async () => {
    seedGuardAccountData()
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()

    // 关闭护栏 → 弹窗立即消失；再开启 → 旧弹窗绝不复活
    await act(async () => { (container.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => { (container.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click() })
    await flush()
    expect(container.querySelector('[data-testid="order-guard-fields"]')).not.toBeNull()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('P3-2 冻结/解冻模拟账户：OFF 原直调，ON 二次确认取消 0 调用、确认原参数透传', async () => {
    seedGuardAccountData()
    mount('/paper')
    await flush()
    await expandAccA()

    await act(async () => { findButton('冻结账户')!.click() })
    await flush()
    expect(mocks.api.paperFreeze).toHaveBeenCalledTimes(1)
    expect(mocks.api.paperFreeze).toHaveBeenCalledWith(true, 'acc_a')
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    // 开启护栏测冻结确认与取消
    await act(async () => { (container.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement).click() })
    await flush()
    await act(async () => { findButton('冻结账户')!.click() })
    await flush()
    expect(container.querySelector('[data-testid="guard-impact"]')!.textContent).toContain('账户')
    expect(mocks.api.paperFreeze).toHaveBeenCalledTimes(1)
    await act(async () => { (container.querySelector('[data-testid="guard-cancel"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperFreeze).toHaveBeenCalledTimes(1)

    await act(async () => { findButton('冻结账户')!.click() })
    await flush()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperFreeze).toHaveBeenCalledTimes(2)
    expect(mocks.api.paperFreeze).toHaveBeenLastCalledWith(true, 'acc_a')

    // 解冻分支：账户状态 frozen
    act(() => root.unmount())
    client.clear()
    window.sessionStorage.clear()
    seedGuardAccountData()
    mocks.api.paperOverview.mockResolvedValue({
      initialized: true, status: 'frozen', queue_limit_orders: false,
      total: 1000000, cash: 1000000, market_value: 0, total_pnl: 0, initial_cash: 1000000,
      fees: { commission_pct: 0.00025, stamp_tax_pct: 0.0005, slippage_bps: 5 }, holdings: [],
    })
    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()
    await act(async () => { findButton('解冻账户')!.click() })
    await flush()
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()
    expect(mocks.api.paperFreeze).toHaveBeenLastCalledWith(false, 'acc_a')
  })

  it('P3-3 saveAuditTrail 返回 false 时显式轻提示且不阻断模拟提交', async () => {
    seedGuardAccountData()
    const origSetItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === 'tf-ui-v9-paper-plan-guard-audit-v1') throw new DOMException('quota', 'QuotaExceededError')
      return origSetItem.call(this, key, value)
    })

    mount('/paper?paper_guard=1')
    await flush()
    await expandAccA()

    setInputValue(container.querySelector('input[placeholder="600519.SH / 茅台 / MZ"]') as HTMLInputElement, '600519.SH')
    setInputValue(container.querySelector('input[aria-label="委托核价"]') as HTMLInputElement, '13')
    await act(async () => { findButton('买入 600519.SH')!.click() })
    await flush()
    await act(async () => { (container.querySelector('[data-testid="guard-abnormal-ack"]') as HTMLInputElement).click() })
    setInputValue(container.querySelector('[data-testid="guard-basis-input"]') as HTMLTextAreaElement, '存储异常仍须提交')
    await act(async () => { (container.querySelector('[data-testid="guard-confirm"]') as HTMLButtonElement).click() })
    await flush()

    expect(mocks.api.paperOrderCreate).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="paper-guard-audit-warning"]')!.textContent).toContain('浏览器存储不可用，本次异常定价留痕仅保留在当前页面会话中')
    expect(container.querySelector('[data-testid="guard-audit-list"]')!.textContent).toContain('存储异常仍须提交')
  })

  it('P3-4 OFF 态不渲染冗长状态条文案，仅保留极简单按钮切换入口', async () => {
    seedGuardAccountData()
    mount('/paper')
    await flush()
    expect(container.querySelector('[data-testid="paper-guard-status"]')).toBeNull()
    expect(container.textContent).not.toContain('计划护栏未开启（原模拟盘交互）')
    const toggle = container.querySelector('[data-testid="paper-guard-toggle"]') as HTMLButtonElement
    expect(toggle.textContent?.trim()).toBe('开启计划护栏')
  })
})

// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DecisionDrawerProvider, useDecisionDrawer } from './DecisionDrawerContext'
import { OverlayRootProvider } from '../OverlayRootProvider'
import type { DrawerDataLoader, DrawerLoadedData } from './drawerDataSource'
import type { DecisionDrawerOpenInput, RedlistState } from './contract'
import type { WatchPlan } from '@/lib/api/v9Flow'
import { defaultDrawerDataLoader } from './drawerDataSource'

const FIXED_NOW = new Date('2027-01-01T12:00:00+08:00')
const TODAY = '2027-01-01'

function makePlan(id: string, version: number, symbols = ['600000.SH']): WatchPlan {
  return {
    plan_id: id,
    plan_version: version,
    status: 'confirmed',
    effective_trade_date: TODAY,
    source_as_of: TODAY,
    source_strategy: null,
    source_snapshot_hash: null,
    share_asof_mode: 'display_compat',
    symbols: symbols.map(s => ({ symbol: s })),
  }
}

function makeReadyData(symbol: string): DrawerLoadedData {
  return {
    planServiceAvailable: true,
    planServiceMessage: null,
    plans: [makePlan('plan-A', 1, [symbol]), makePlan('plan-B', 2, [symbol])],
    marketRisk: {
      status: 'ok',
      cache_date: TODAY,
      items: [],
      dragonTigerStatus: 'ok',
      dragonTigerTradeDate: TODAY,
      dragonTigerItems: [],
    },
  }
}

const defaultMockLoader: DrawerDataLoader = async input => makeReadyData(input.symbol)

let host: HTMLDivElement
let root: Root
let openWithInput: (input: DecisionDrawerOpenInput, trigger?: HTMLElement | null) => void

function BackgroundList() {
  const drawer = useDecisionDrawer()
  const [filter, setFilter] = useState('全部')
  const [sort, setSort] = useState('默认')
  const [page, setPage] = useState(1)
  const mainRef = useRef<HTMLElement | null>(null)
  void mainRef

  openWithInput = (input, trigger) => {
    const el = trigger ?? document.querySelector<HTMLElement>(`[data-testid="open-btn-${input.symbol}"]`)
    drawer.openDrawer(input, el)
  }

  return (
    <main id="bg-main" ref={mainRef} style={{ height: '120px', overflowY: 'auto' }}>
      <input
        aria-label="筛选条件"
        data-testid="bg-filter"
        value={filter}
        onChange={e => setFilter(e.target.value)}
      />
      <button type="button" data-testid="bg-sort-btn" onClick={() => setSort(s => (s === '默认' ? '按得分降序' : '默认'))}>切换排序</button>
      <button type="button" data-testid="bg-page-btn" onClick={() => setPage(p => p + 1)}>下一页</button>
      <div data-testid="bg-state">{filter}|{sort}|{page}</div>
      {['600000.SH', '000001.SZ', '600519.SH', '300750.SZ'].map(sym => (
        <button
          key={sym}
          type="button"
          data-testid={`open-btn-${sym}`}
          onClick={e => drawer.openDrawer({ symbol: sym, asOf: TODAY, sourceSnapshotHash: `sig-${sym}`, barDataHash: null, decisionCutoff: null }, e.currentTarget)}
        >
          打开 {sym}
        </button>
      ))}
    </main>
  )
}

interface HarnessOpts {
  enabled?: boolean
  dataLoader?: DrawerDataLoader
  redlistState?: RedlistState | ((input: DecisionDrawerOpenInput) => RedlistState | undefined)
  themeMode?: 'dark' | 'light' | false
  themeEnabled?: boolean
}

function renderHarness(opts: HarnessOpts = {}) {
  const {
    enabled = true,
    dataLoader = defaultMockLoader,
    redlistState,
    themeMode = 'dark',
    themeEnabled = false,
  } = opts
  act(() => {
    root.render(
      <MemoryRouter initialEntries={['/stock-picker']} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
        <OverlayRootProvider theme={themeMode === 'light' ? 'light' : 'dark'} enabled={themeEnabled}>
          <DecisionDrawerProvider enabled={enabled} dataLoader={dataLoader} redlistState={redlistState} now={FIXED_NOW}>
            <BackgroundList />
          </DecisionDrawerProvider>
        </OverlayRootProvider>
      </MemoryRouter>,
    )
  })
}

function q<T extends HTMLElement = HTMLElement>(sel: string): T | null {
  return document.querySelector<T>(sel)
}

function requiredQ<T extends HTMLElement = HTMLElement>(sel: string): T {
  const el = q<T>(sel)
  expect(el, `expected element for ${sel}`).not.toBeNull()
  return el!
}

function drawerText(): string {
  return q('[data-testid="ux2-decision-drawer"]')?.textContent ?? ''
}

async function flush(times = 6) {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve()
  })
}

function pressEscape() {
  act(() => {
    const target = document.activeElement ?? document
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
}

function pressTab(shiftKey = false) {
  act(() => {
    const target = document.activeElement ?? document
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }))
  })
}

function setNativeInput(input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('#la-overlay-root, [data-la-drawer-scope]').forEach(el => el.remove())
  document.body.style.overflow = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('UX-2A §四 14 项硬阻断对抗反例（组件集成层）', () => {
  it('#1 快速切票 + 同票重复开关 + 第 1 请求晚返回：最终画面/头部/evidence_refs 100% 属最后一次打开', async () => {
    type Deferred = { input: DecisionDrawerOpenInput; signal: AbortSignal; resolve: (d: DrawerLoadedData) => void }
    const pending: Deferred[] = []
    const loader: DrawerDataLoader = (input, _env, signal) => new Promise<DrawerLoadedData>(resolve => {
      pending.push({ input, signal, resolve })
    })
    renderHarness({
      dataLoader: loader,
    })
    // 打开辅助：给 openDrawer 支持 evidenceRefs
    const openCustom = (input: DecisionDrawerOpenInput) => {
      act(() => openWithInput(input))
    }

    // 连续 10 票快切（使用同一 trigger 或动态 trigger）
    for (let i = 0; i < 10; i += 1) {
      const sym = `60000${i}.SH`
      openCustom({
        symbol: sym,
        asOf: TODAY,
        sourceSnapshotHash: `sig-${i}`,
        barDataHash: `bar-${i}`,
        evidenceRefs: [{ uid: `ev-${i}`, symbol: sym }],
      })
    }
    expect(pending.length).toBe(10)
    // 前 9 个 controller 全部已中止
    for (let i = 0; i < 9; i += 1) expect(pending[i].signal.aborted).toBe(true)
    expect(pending[9].signal.aborted).toBe(false)

    // 最后一次（新标的 B）先返回：携带 B 专属盘中异动、龙虎榜与观察计划
    await act(async () => {
      pending[9].resolve({
        ...makeReadyData('600009.SH'),
        plans: [makePlan('fresh-plan-B-unique', 9, ['600009.SH'])],
        marketRisk: {
          ...makeReadyData('600009.SH').marketRisk,
          items: [{ symbol: '600009.SH', name: 'B专属盘中异动记录', signals: ['volume_surge'] }],
          dragonTigerStatus: 'ok',
          dragonTigerTradeDate: TODAY,
          dragonTigerItems: [{ thscode: '600009.SH', ticker: '600009', name: 'B专属龙虎榜记录' } as never],
        },
      })
      await Promise.resolve()
    })
    // 第 1 个请求（旧标的 A）延迟到最后晚返回：携带 A 专属盘中异动、龙虎榜与观察计划
    await act(async () => {
      pending[0].resolve({
        ...makeReadyData('600000.SH'),
        plans: [makePlan('stale-plan-from-A-unique', 1, ['600000.SH'])],
        marketRisk: {
          ...makeReadyData('600000.SH').marketRisk,
          items: [{ symbol: '600000.SH', name: 'A专属旧盘中异动记录', signals: ['limit_up'] }],
          dragonTigerStatus: 'ok',
          dragonTigerTradeDate: TODAY,
          dragonTigerItems: [{ thscode: '600000.SH', ticker: '600000', name: 'A专属旧龙虎榜记录' } as never],
        },
      })
      await Promise.resolve()
    })

    // P3-7 强断言：实际异步加载的盘中异动、龙虎榜、观察计划全部保留 B 且 0 出现 A
    expect(requiredQ('[data-testid="market-intraday-list"]').textContent).toContain('B专属盘中异动记录')
    expect(requiredQ('[data-testid="dragon-tiger-list"]').textContent).toContain('B专属龙虎榜记录')
    const planSelectText = requiredQ('[data-testid="step1-plan-select"]').textContent ?? ''
    expect(planSelectText).toContain('fresh-plan-B-unique')
    expect(drawerText()).not.toContain('A专属旧盘中异动记录')
    expect(drawerText()).not.toContain('A专属旧龙虎榜记录')
    expect(drawerText()).not.toContain('stale-plan-from-A-unique')

    expect(requiredQ('[data-testid="drawer-common-header"]').textContent).toContain('600009.SH')
    expect(q('[data-testid="ux2-decision-drawer"]')?.textContent).not.toContain('600000.SH 个股决策抽屉')
    expect(requiredQ('[data-testid="risk-strip-row-facts"]').getAttribute('data-fact-ids')).toBe('ev-9')
    expect(requiredQ('[data-testid="drawer-fact-ids-detail"]').getAttribute('data-fact-ids')).toBe('ev-9')
    expect(requiredQ('[data-testid="header-source-snapshot-hash"]').textContent).toContain('sig-9')

    // 同票重复关闭再打开 + 延迟第 1 次请求晚返回
    act(() => openCustom({ symbol: '600009.SH', asOf: TODAY, sourceSnapshotHash: 'sig-reopen-1', evidenceRefs: [{ uid: 'reopen-old' }] }))
    act(() => openCustom({ symbol: '600009.SH', asOf: TODAY, sourceSnapshotHash: 'sig-reopen-2', evidenceRefs: [{ uid: 'reopen-final' }] }))
    const len = pending.length
    await act(async () => {
      pending[len - 1].resolve(makeReadyData('600009.SH'))
      pending[len - 2].resolve({ ...makeReadyData('600009.SH'), plans: [makePlan('late-old-plan', 1)] })
      await Promise.resolve()
    })
    expect(requiredQ('[data-testid="risk-strip-row-facts"]').getAttribute('data-fact-ids')).toBe('reopen-final')
    expect(requiredQ('[data-testid="header-source-snapshot-hash"]').textContent).toContain('sig-reopen-2')

    // 关闭后旧包晚到绝不复活抽屉
    act(() => { q<HTMLButtonElement>('[data-testid="drawer-close-btn"]')!.click() })
    expect(q('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(document.body.style.overflow).toBe('')
  })

  it('#2 头部/正文哈希一致不混用、严禁空串冒充 null、decision_cutoff 严格 null + 中文暂无', async () => {
    renderHarness()
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: 'src-hash-1', barDataHash: null }))
    await flush()
    expect(requiredQ('[data-testid="header-source-snapshot-hash"]').textContent).toContain('src-hash-1')
    expect(requiredQ('[data-testid="header-bar-data-hash"]').textContent).not.toContain('src-hash-1')
    expect(requiredQ('[data-testid="header-decision-cutoff"]').textContent).toContain('截止时点：暂无（未接事件副基座）')

    act(() => openWithInput({ symbol: '000001.SZ', asOf: TODAY, sourceSnapshotHash: null, barDataHash: 'bar-only-hash' }))
    await flush()
    expect(requiredQ('[data-testid="header-bar-data-hash"]').textContent).toContain('bar-only-hash')
    expect(requiredQ('[data-testid="header-source-snapshot-hash"]').textContent).not.toContain('bar-only-hash')
    expect(requiredQ('[data-testid="step2-dims-info"]').textContent).toContain('bar_data_hash=bar-only-hash')
    expect(requiredQ('[data-testid="step2-dims-info"]').textContent).toContain('source_snapshot_hash=null')
  })

  it('#3 历史日期与 strict_pit 三步纯只读：0 写请求、0 草稿激活、0 模拟盘入口、6 项元数据齐全', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      calls.push({ url: u, method: init?.method ?? 'GET' })
      if (u.includes('/api/v9-flow/health')) return jsonRes({ enabled: true, status: 'ok' })
      if (u.includes('/api/v9-flow/plans')) return jsonRes({ enabled: true, status: 'ok', plans: [makePlan('p-readonly', 3)] })
      if (u.includes('/api/abnormal/')) return jsonRes({ rows: [] })
      if (u.includes('/api/market-recap/dragon-tiger')) return jsonRes({ state: 'no_data' })
      throw new Error(`unexpected url ${u}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    // 使用真实默认 loader 证明全链路只有 GET
    const { defaultDrawerDataLoader } = await import('./drawerDataSource')
    renderHarness({ dataLoader: defaultDrawerDataLoader })

    for (const input of [
      { symbol: '600000.SH', asOf: '2026-12-31', shareAsofMode: 'display_compat' as const, sourceLabel: '历史选股快照' },
      { symbol: '600000.SH', asOf: TODAY, shareAsofMode: 'strict_pit' as const, sourceLabel: '严格时点回测' },
    ]) {
      act(() => openWithInput(input))
      await flush(10)
      const ro = requiredQ('[data-testid="steps-readonly-mode"]')
      expect(ro.getAttribute('data-readonly-mode')).toBe('true')
      for (const id of ['ro-meta-source', 'ro-meta-source-as-of', 'ro-meta-decision-cutoff', 'ro-meta-adjustment', 'ro-meta-share-asof-mode', 'ro-meta-readonly-reason']) {
        expect(q(`[data-testid="${id}"]`), id).not.toBeNull()
      }
      expect(ro.textContent).toContain(input.sourceLabel)
      expect(ro.textContent).toContain('source_as_of')
      expect(ro.textContent).toContain('adjustment')
      expect(ro.textContent).toContain('share_asof_mode')
      expect(q('[data-testid="step1-confirm-btn"]')).toBeNull()
      expect(q('[data-testid="step2-draft-input"]')).toBeNull()
      expect(q('[data-testid="step3-paper-check-btn"]')).toBeNull()
      expect(drawerText()).not.toContain('模拟盘核对')

      const btn = requiredQ<HTMLButtonElement>('[data-testid="view-plan-reference-btn"]')
      act(() => btn.click())
      expect(q('[data-testid="plan-reference-result"]')).not.toBeNull()
      pressEscape()
      expect(q('[data-testid="ux2-decision-drawer"]')).toBeNull()
    }
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      expect(c.method).toBe('GET')
      expect(c.url).not.toContain('/api/event-attribution')
      expect(c.url).not.toContain('/api/redlist')
    }
  })

  it('#4 注入 redlist_stale=true（on_redlist 与 not_on_redlist）均显示原因并阻断步 3', async () => {
    for (const st of ['on_redlist', 'not_on_redlist'] as const) {
      const redlist: RedlistState = {
        redlist_status: st,
        redlist_version: st === 'on_redlist' ? 'rl-2027-1' : null,
        redlist_stale: true,
        redlist_stale_reason: 'cross_day_expired',
        query_snapshot_id: 'qs-100',
        checked_at: '2026-12-31T15:00:00+08:00',
      }
      renderHarness({ redlistState: redlist })
      act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY }))
      await flush()
      expect(requiredQ('[data-testid="redlist-stale"]').textContent).toContain('true')
      expect(requiredQ('[data-testid="redlist-stale-reason"]').textContent).toContain('cross_day_expired')
      expect(requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').disabled).toBe(true)
      expect(requiredQ('[data-testid="step3-block-reasons"]').textContent).toContain('cross_day_expired')
      // 步 3 锁定不影响阅读与步 2 草稿
      expect(q('[data-testid="step2-draft-input"]')).not.toBeNull()
      pressEscape()
    }
  })

  it('#5 默认无源锁定 unavailable + version=null；not_on_redlist 缺快照自动降级；全匹配必经动词+对象确认弹窗', async () => {
    // 默认无源
    renderHarness()
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY }))
    await flush()
    expect(requiredQ('[data-testid="step3-section"]').getAttribute('data-redlist-status')).toBe('redlist_unavailable')
    expect(requiredQ('[data-testid="redlist-version"]').textContent).toContain('redlist_version=null')
    expect(requiredQ('[data-testid="redlist-stale"]').textContent).toContain('false')
    expect(requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').disabled).toBe(true)
    expect(q('[data-testid="step2-draft-input"]')).not.toBeNull()
    pressEscape()

    // not_on_redlist 缺查询快照自动降级
    renderHarness({ redlistState: { redlist_status: 'not_on_redlist', redlist_version: null, redlist_stale: false, redlist_stale_reason: null, query_snapshot_id: null, checked_at: TODAY } })
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY }))
    await flush()
    expect(requiredQ('[data-testid="step3-section"]').getAttribute('data-redlist-status')).toBe('redlist_unavailable')
    expect(requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').disabled).toBe(true)
    pressEscape()

    // 注入合法新鲜源 + 4 项核对匹配 → 可点开二次确认弹窗（动词+对象），确认后 0 下单 0 写请求
    const validFresh: RedlistState = {
      redlist_status: 'not_on_redlist',
      redlist_version: 'must-be-null',
      redlist_stale: false,
      redlist_stale_reason: null,
      query_snapshot_id: 'qs-valid-1',
      checked_at: '2027-01-01T10:00:00+08:00',
      symbol: '600000.SH',
      as_of: TODAY,
      source_snapshot_hash: 'sig-match',
      bar_data_hash: null,
    }
    renderHarness({ redlistState: validFresh })
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: 'sig-match', barDataHash: null }))
    await flush()
    const step3Btn = requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]')
    expect(step3Btn.disabled).toBe(false)
    act(() => step3Btn.click())
    const modal = requiredQ('[data-testid="step3-confirm-modal"]')
    expect(modal.getAttribute('role')).toBe('dialog')
    expect(modal.getAttribute('aria-modal')).toBe('true')
    expect(modal.textContent).toContain('动词+对象')
    expect(modal.textContent).toContain('确认核对')
    expect(modal.textContent).toContain('600000.SH')
    act(() => requiredQ<HTMLButtonElement>('[data-testid="step3-confirm-submit"]').click())
    expect(q('[data-testid="step3-confirm-modal"]')).toBeNull()
    expect(requiredQ('[data-testid="step3-ack-status"]').textContent).toContain('未执行任何下单或写请求')
  })

  it('#6 关闭重开或七维切变后步 2 草稿 100% 清零，晚到旧包绝不恢复草稿', async () => {
    type Deferred = { symbol: string; resolve: (d: DrawerLoadedData) => void }
    const deferreds: Deferred[] = []
    const loader: DrawerDataLoader = (input) => new Promise<DrawerLoadedData>(resolve => {
      deferreds.push({ symbol: input.symbol, resolve })
    })
    renderHarness({ dataLoader: loader })

    const openAndResolve = async (input: DecisionDrawerOpenInput) => {
      act(() => openWithInput(input))
      const idx = deferreds.length - 1
      await act(async () => {
        deferreds[idx].resolve(makeReadyData(input.symbol))
        await Promise.resolve()
      })
      return idx
    }

    const typeAndConfirm = () => {
      setNativeInput(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]'), '价格上穿 15 元提醒')
      expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('价格上穿 15 元提醒')
      act(() => requiredQ<HTMLButtonElement>('[data-testid="step2-confirm-draft-btn"]').click())
      expect(requiredQ('[data-testid="step2-draft-status"]').textContent).toContain('已暂存于内存')
    }

    await openAndResolve({ symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: 's0', barDataHash: 'b0' })
    typeAndConfirm()
    // 切 symbol
    await openAndResolve({ symbol: '000001.SZ', asOf: TODAY, sourceSnapshotHash: 's0', barDataHash: 'b0' })
    expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('')
    expect(requiredQ('[data-testid="step2-draft-status"]').textContent).toContain('草稿未激活')

    // 切 as_of 到历史日期：立即清空且只读态不保留草稿输入
    typeAndConfirm()
    act(() => openWithInput({ symbol: '000001.SZ', asOf: '2026-12-31', sourceSnapshotHash: 's0', barDataHash: 'b0' }))
    expect(q('[data-testid="step2-draft-input"]')).toBeNull()

    // 回到当日分别验证 source_snapshot_hash / bar_data_hash / plan_id|version 切变
    await openAndResolve({ symbol: '000001.SZ', asOf: TODAY, sourceSnapshotHash: 's1', barDataHash: 'b1' })
    typeAndConfirm()
    await openAndResolve({ symbol: '000001.SZ', asOf: TODAY, sourceSnapshotHash: 's2', barDataHash: 'b1' })
    expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('')

    typeAndConfirm()
    await openAndResolve({ symbol: '000001.SZ', asOf: TODAY, sourceSnapshotHash: 's2', barDataHash: 'b2' })
    expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('')

    // plan_id / plan_version 切变：先选 plan-A v1 输入，再切 plan-B v2
    act(() => {
      const sel = requiredQ<HTMLSelectElement>('[data-testid="step1-plan-select"]')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
      setter.call(sel, 'plan-A::1')
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
    typeAndConfirm()
    act(() => {
      const sel = requiredQ<HTMLSelectElement>('[data-testid="step1-plan-select"]')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
      setter.call(sel, 'plan-B::2')
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('')
    expect(requiredQ('[data-testid="step2-draft-status"]').textContent).toContain('草稿未激活')

    // 晚到旧包不得恢复已清空草稿：挂起一个旧请求后切新票清空草稿，再让旧包晚到
    typeAndConfirm()
    act(() => openWithInput({ symbol: '300750.SZ', asOf: TODAY, sourceSnapshotHash: 's-late', barDataHash: null }))
    // 此时草稿已因切票清空；挂起的旧包返回旧计划列表
    const lastIdx = deferreds.length - 1
    await act(async () => {
      deferreds[lastIdx].resolve({ ...makeReadyData('300750.SZ'), plans: [makePlan('late-plan', 99)] })
      await Promise.resolve()
    })
    expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('')
    expect(requiredQ('[data-testid="step2-draft-status"]').textContent).toContain('草稿未激活')

    // 关闭重开清零
    typeAndConfirm()
    pressEscape()
    act(() => openWithInput({ symbol: '300750.SZ', asOf: TODAY, sourceSnapshotHash: 's-late', barDataHash: null }))
    expect(requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]').value).toBe('')
  })

  it('#7 Escape 关闭后焦点精准归还原触发元素、背景 scrollTop 位移 === 0px、筛选/排序/页码保持', async () => {
    renderHarness()
    // 改变筛选/排序/页码
    setNativeInput(requiredQ<HTMLInputElement>('[data-testid="bg-filter"]'), '半导体')
    act(() => { requiredQ<HTMLButtonElement>('[data-testid="bg-sort-btn"]').click() })
    act(() => { requiredQ<HTMLButtonElement>('[data-testid="bg-page-btn"]').click() })
    expect(requiredQ('[data-testid="bg-state"]').textContent).toBe('半导体|按得分降序|2')

    const main = requiredQ('main#bg-main')
    main.scrollTop = 0
    const trigger = requiredQ<HTMLButtonElement>('[data-testid="open-btn-600000.SH"]')
    act(() => trigger.focus())
    act(() => trigger.click())
    await flush()
    expect(q('[data-testid="ux2-decision-drawer"]')).not.toBeNull()
    expect(document.activeElement).not.toBe(trigger) // 初始焦点进入抽屉

    pressEscape()
    expect(q('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(main.scrollTop).toBe(0)
    expect(requiredQ('[data-testid="bg-state"]').textContent).toBe('半导体|按得分降序|2')
  })

  it('#8 纯键盘 + ARIA（aria-modal/标签/role=status）完整走通三步且 Escape 分层关闭', async () => {
    const redlist: RedlistState = {
      redlist_status: 'not_on_redlist', redlist_version: null, redlist_stale: false, redlist_stale_reason: null,
      query_snapshot_id: 'qs-kb', checked_at: '2027-01-01T10:00:00+08:00',
      symbol: '600000.SH', as_of: TODAY, source_snapshot_hash: 'sig-600000.SH', bar_data_hash: null,
    }
    renderHarness({ redlistState: redlist })
    const trigger = requiredQ<HTMLButtonElement>('[data-testid="open-btn-600000.SH"]')
    act(() => trigger.click())
    await flush()

    const dialog = requiredQ('[data-testid="ux2-decision-drawer"]')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const labelledBy = dialog.getAttribute('aria-labelledby')!
    expect(document.getElementById(labelledBy)).not.toBeNull()
    expect(q('[data-testid="drawer-live-region"]')?.getAttribute('role')).toBe('status')

    // Tab / Shift+Tab 在抽屉内循环不逃逸到背景按钮
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    act(() => last.focus())
    pressTab(false)
    expect(document.activeElement).toBe(first)
    act(() => first.focus())
    pressTab(true)
    expect(document.activeElement).toBe(last)

    // 键盘聚焦步骤按钮并激活（浏览器 Enter/Space 在原生 button 上派发 click）
    const step1Btn = requiredQ<HTMLButtonElement>('[data-testid="step1-confirm-btn"]')
    act(() => { step1Btn.focus(); step1Btn.click() })
    expect(q('[data-testid="step1-confirmed-status"]')).not.toBeNull()

    const input = requiredQ<HTMLInputElement>('[data-testid="step2-draft-input"]')
    act(() => input.focus())
    setNativeInput(input, '观察量能放大')
    pressTab(false) // 从输入框 Tab 到确认草稿按钮
    expect(document.activeElement).toBe(requiredQ<HTMLButtonElement>('[data-testid="step2-confirm-draft-btn"]'))
    act(() => requiredQ<HTMLButtonElement>('[data-testid="step2-confirm-draft-btn"]').click())
    expect(requiredQ('[data-testid="step2-draft-status"]').textContent).toContain('已暂存于内存')

    const step3Btn = requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]')
    act(() => { step3Btn.focus(); step3Btn.click() })
    const modal = requiredQ('[data-testid="step3-confirm-modal"]')
    expect(modal.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(requiredQ('[data-testid="step3-confirm-cancel"]'))
    // modal 内 Tab 循环
    pressTab(false)
    expect(document.activeElement).toBe(requiredQ('[data-testid="step3-confirm-submit"]'))
    pressTab(false)
    expect(document.activeElement).toBe(requiredQ('[data-testid="step3-confirm-cancel"]'))

    // 第一次 Esc 只关确认弹窗，第二次 Esc 才关抽屉并归还焦点
    pressEscape()
    expect(q('[data-testid="step3-confirm-modal"]')).toBeNull()
    expect(q('[data-testid="ux2-decision-drawer"]')).not.toBeNull()
    pressEscape()
    expect(q('[data-testid="ux2-decision-drawer"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    expect(dialog.textContent?.toLowerCase()).not.toContain('unknown')
  })

  it('#10 主题 ON 时挂入 #la-overlay-root[data-la-theme] 同步深浅切换；主题 OFF 时 scoped fallback 无 :root 污染', () => {
    renderHarness({ themeEnabled: true, themeMode: 'dark' })
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY }))
    const scope = requiredQ('[data-la-drawer-scope]')
    expect(document.getElementById('la-overlay-root')?.contains(scope)).toBe(true)
    expect(scope.getAttribute('data-la-theme')).toBe('dark')
    expect(document.documentElement.hasAttribute('data-la-theme')).toBe(false)

    // 深浅实时切换：抽屉仍在 #la-overlay-root[data-la-theme="light"] 下且 0 串色
    renderHarness({ themeEnabled: true, themeMode: 'light' })
    expect(q('[data-testid="ux2-decision-drawer"]')).not.toBeNull()
    const scopeLight = requiredQ('[data-la-drawer-scope]')
    expect(document.getElementById('la-overlay-root')?.getAttribute('data-la-theme')).toBe('light')
    expect(document.getElementById('la-overlay-root')?.contains(scopeLight)).toBe(true)
    expect(scopeLight.getAttribute('data-la-theme')).toBe('light')
    pressEscape()
    expect(q('[data-la-drawer-scope]')).toBeNull()

    // 主题 OFF：无 #la-overlay-root，抽屉用 scoped fallback 且无 data-la-theme
    renderHarness({ themeEnabled: false })
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY }))
    const scopeOff = requiredQ('[data-la-drawer-scope]')
    expect(q('#la-overlay-root')).toBeNull()
    expect(scopeOff.hasAttribute('data-la-theme')).toBe(false)
  })

  it('#11 403 / 404 / 断网 / 空证据 / 缺哈希均不显示 verified 或乐观 fresh，A2 仅静态占位，全文 0 unknown', async () => {
    const { defaultDrawerDataLoader } = await import('./drawerDataSource')
    const scenarios: Array<'403' | '404' | 'offline'> = ['403', '404', 'offline']
    for (const mode of scenarios) {
      const fetchMock = vi.fn(async (_url: string | URL | Request) => {
        if (mode === 'offline') throw new TypeError('Failed to fetch')
        const status = mode === '403' ? 403 : 404
        return jsonRes({ detail: mode === '403' ? '无权限' : '未开启' }, status)
      })
      vi.stubGlobal('fetch', fetchMock)
      renderHarness({ dataLoader: defaultDrawerDataLoader })
      act(() => openWithInput({
        symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: null, barDataHash: null, evidenceRefs: [],
      }))
      await flush(12)
      expect(q('[data-testid="ux2-decision-drawer"] [data-freshness-status="fresh"]')).toBeNull()
      expect(drawerText()).not.toContain('verified')
      expect(drawerText().toLowerCase()).not.toContain('unknown')
      // A2 未点亮插槽只有占位
      const a2 = requiredQ('[data-testid="a2-reaction-slot"]')
      expect(a2.getAttribute('data-a2-lit')).toBe('false')
      expect(a2.querySelector('.la-state-placeholder')).not.toBeNull()
      expect(a2.textContent).toContain('未点亮')
      // 公告层诚实 unavailable 不补零
      expect(requiredQ('[data-testid="risk-announcement-section"]').textContent).toContain('暂未接入公告排雷源')
      if (mode === '403') {
        expect(q('[data-testid="risk-market-section"] [data-placeholder-kind="forbidden"]')).not.toBeNull()
      }
      expect(requiredQ('[data-testid="step1-disabled-reason"]').textContent).toContain('观察计划服务未开启')
      pressEscape()
      vi.unstubAllGlobals()
    }
  })

  it('#13 顶部与正文 fact_ids 严格同源派生；全链路对 event-attribution 与 redlist 0 请求', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      urls.push(u)
      if (u.includes('/api/v9-flow/health')) return jsonRes({ enabled: false, status: 'disabled' })
      if (u.includes('/api/abnormal/')) return jsonRes({ rows: [] })
      if (u.includes('/api/market-recap/dragon-tiger')) return jsonRes({ state: 'no_data' })
      return jsonRes({})
    })
    vi.stubGlobal('fetch', fetchMock)
    const { defaultDrawerDataLoader } = await import('./drawerDataSource')
    renderHarness({ dataLoader: defaultDrawerDataLoader })

    act(() => openWithInput({
      symbol: '600000.SH',
      asOf: TODAY,
      sourceSnapshotHash: 's-current',
      barDataHash: null,
      evidenceRefs: [
        { uid: 'u-b', symbol: '600000.SH' },
        { id: 'u-a', symbol: '600000.SH' },
        { uid: 'u-b', symbol: '600000.SH' },
        { uid: 'u-other', symbol: '000001.SZ' },
      ],
    }))
    await flush(10)
    expect(requiredQ('[data-testid="risk-strip-row-facts"]').getAttribute('data-fact-ids')).toBe('u-b,u-a')
    expect(requiredQ('[data-testid="drawer-fact-ids-detail"]').getAttribute('data-fact-ids')).toBe('u-b,u-a')
    expect(q('[data-fact-id="u-b"]')).not.toBeNull()

    // 元素缺稳定标识 → 顶部与正文同步 unavailable / []
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY, evidenceRefs: [{ uid: 'ok' }, { title: '缺id' }] }))
    await flush(10)
    expect(requiredQ('[data-testid="risk-strip-row-facts"]').getAttribute('data-fact-ids')).toBe('')
    expect(requiredQ('[data-testid="drawer-fact-ids-detail"]').getAttribute('data-fact-ids')).toBe('')
    expect(requiredQ('[data-testid="risk-strip-row-facts"]').getAttribute('data-evidence-status')).toBe('unavailable')
    expect(drawerText()).toContain('暂无关联催化证据')

    // 消费适配层：URL 前缀白名单断言
    expect(urls.length).toBeGreaterThan(0)
    for (const u of urls) {
      expect(u).not.toContain('/api/event-attribution')
      expect(u).not.toContain('/api/redlist')
    }
  })

  it('预检加固：同名 uid 异标的引用被严格过滤不重复渲染，且 Escape 尊重已 defaultPrevented 事件', async () => {
    renderHarness()
    act(() => openWithInput({
      symbol: '600000.SH',
      asOf: TODAY,
      sourceSnapshotHash: 's-cur',
      barDataHash: null,
      evidenceRefs: [
        { uid: 'dup-uid', symbol: '600000.SH', title: '本标的有效催化' },
        { uid: 'dup-uid', symbol: '000001.SZ', title: '异标的重名污染项' },
        { id: 'dup-uid', symbol: '600000.SH', title: '同标识重复项' },
        { uid: 'other-uid', symbol: '000001.SZ', title: '纯异标的证据' },
      ],
    }))
    await flush()
    expect(requiredQ('[data-testid="risk-strip-row-facts"]').getAttribute('data-fact-ids')).toBe('dup-uid')
    expect(requiredQ('[data-testid="drawer-fact-ids-detail"]').getAttribute('data-fact-ids')).toBe('dup-uid')
    const items = Array.from(requiredQ('[data-testid="drawer-evidence-list"]').querySelectorAll('li'))
    expect(items.length).toBe(1)
    expect(items[0].textContent).toContain('本标的有效催化')
    expect(items[0].textContent).not.toContain('异标的重名污染项')
    expect(items[0].textContent).not.toContain('同标识重复项')

    // 已被前置处理者 preventDefault 的 Escape 不应关闭抽屉
    act(() => {
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape') e.preventDefault()
      }, { capture: true, once: true })
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(q('[data-testid="ux2-decision-drawer"]')).not.toBeNull()

    pressEscape()
    expect(q('[data-testid="ux2-decision-drawer"]')).toBeNull()
  })

  it('#14 news_hub_v2 freshness_status UI 映射精确、延迟带副标且 freshness_status_raw 原样保留', async () => {
    renderHarness()
    for (const [raw, expected] of [
      ['live', 'fresh'],
      ['delayed', 'stale'],
      ['stale_cache', 'stale'],
      ['circuit_open', 'unavailable'],
      ['error', 'unavailable'],
      ['weird_unknown_future', 'unavailable'],
    ] as const) {
      act(() => openWithInput({
        symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: 'snap-live-1', barDataHash: 'bar-1', freshnessRaw: raw,
      }))
      await flush()
      expect(requiredQ('.la-pill[data-freshness-status]').getAttribute('data-freshness-status')).toBe(expected)
      expect(requiredQ('[data-testid="freshness-status-raw"]').getAttribute('data-freshness-raw')).toBe(raw)
      expect(requiredQ('[data-testid="freshness-status-raw"]').textContent).toContain(raw)
      if (raw === 'delayed') {
        expect(requiredQ('[data-testid="freshness-delay-subtitle"]').textContent).toBe('延迟')
      } else {
        expect(q('[data-testid="freshness-delay-subtitle"]')).toBeNull()
      }
    }
  })
})


describe('Grok R1 → R2 清零回归（P2-1 / P2-2 / P3-3 / P3-4 / P3-5 UI / P3-6）', () => {
  it('P2-1 龙虎榜字段匹配与展示：主源 thscode（不区分大小写去空）、备用源 ticker 回退、thscode 优先防误配', async () => {
    let stockItems: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes('/api/v9-flow/health')) return jsonRes({ enabled: false, status: 'disabled' })
      if (u.includes('/api/abnormal/intraday')) return jsonRes({ cache_date: TODAY, rows: [] })
      if (u.includes('/api/market-recap/dragon-tiger')) {
        return jsonRes({ state: 'ok', trade_date: TODAY, all: { stock_items: stockItems } })
      }
      return jsonRes({})
    })
    vi.stubGlobal('fetch', fetchMock)
    renderHarness({ dataLoader: defaultDrawerDataLoader })

    stockItems = [
      { thscode: ' 600519.sh ', name: '主源thscode命中茅台' },
      { thscode: '000001.SZ', ticker: '000001', name: '其他标的应隔离' },
    ]
    act(() => openWithInput({ symbol: '600519.SH', asOf: TODAY }))
    await flush(10)
    const dtBlock1 = requiredQ('[data-testid="dragon-tiger-sub-block"]')
    expect(dtBlock1.textContent).toContain('主源thscode命中茅台')
    expect(dtBlock1.textContent).toContain('600519.sh')
    expect(dtBlock1.textContent).not.toContain('其他标的应隔离')
    pressEscape()

    // 备用源仅 ticker + 有 thscode 冲突项（thscode 非空时不应回退 ticker 造成误配）
    stockItems = [
      { ticker: '600519', name: '备用源仅ticker茅台' },
      { thscode: '600520.SH', ticker: '600519', name: 'thscode不符不可回退ticker' },
    ]
    act(() => openWithInput({ symbol: '600519.SH', asOf: TODAY }))
    await flush(10)
    const dtBlock2 = requiredQ('[data-testid="dragon-tiger-sub-block"]')
    expect(dtBlock2.textContent).toContain('备用源仅ticker茅台')
    expect(dtBlock2.textContent).toContain('600519')
    expect(dtBlock2.textContent).not.toContain('thscode不符不可回退ticker')
  })

  it('P2-2 历史/strict_pit 日期隔离：跨日盘中异动隐藏 + 回退龙虎榜醒目日期标注（复现 Grok 原场景）', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes('/api/v9-flow/health')) return jsonRes({ enabled: false, status: 'disabled' })
      if (u.includes('/api/abnormal/intraday')) {
        return jsonRes({ cache_date: '2027-01-01', rows: [{ symbol: '600519.SH', name: '跨日盘中异动不应显示', signals: ['limit_up'] }] })
      }
      if (u.includes('/api/market-recap/dragon-tiger')) {
        return jsonRes({
          state: 'fallback_prev',
          trade_date: '2026-12-30',
          all: { stock_items: [{ thscode: '600519.SH', name: '回退龙虎榜茅台' }] },
        })
      }
      return jsonRes({})
    })
    vi.stubGlobal('fetch', fetchMock)
    renderHarness({ dataLoader: defaultDrawerDataLoader })

    act(() => openWithInput({ symbol: '600519.SH', asOf: '2026-12-01' }))
    await flush(10)
    expect(requiredQ('[data-testid="intraday-cache-date"]').textContent).toContain('盘中异动数据日期：2027-01-01')
    const notice = requiredQ('[data-testid="intraday-date-mismatch-notice"]')
    expect(notice.textContent).toContain('已隐藏非目标日期（2026-12-01）')
    expect(q('[data-testid="market-intraday-list"]')).toBeNull()
    expect(requiredQ('[data-testid="intraday-sub-block"]').textContent).not.toContain('跨日盘中异动不应显示')

    expect(requiredQ('[data-testid="dragon-tiger-trade-date"]').textContent).toContain('龙虎榜交易日期：2026-12-30')
    expect(requiredQ('[data-testid="dragon-tiger-fallback-banner"]').textContent).toContain('回退交易日：2026-12-30（非目标日期 2026-12-01）')
    expect(requiredQ('[data-testid="dragon-tiger-list"]').textContent).toContain('回退龙虎榜茅台')
  })

  it('P3-3 双源独立降级：盘中异动 403 时龙虎榜照常展示；反向龙虎榜 403 时盘中异动照常展示', async () => {
    let mode: 'intra403' | 'dt403' = 'intra403'
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes('/api/v9-flow/health')) return jsonRes({ enabled: false, status: 'disabled' })
      if (u.includes('/api/abnormal/intraday')) {
        if (mode === 'intra403') return jsonRes({ detail: '无权限' }, 403)
        return jsonRes({ cache_date: TODAY, rows: [{ symbol: '600519.SH', name: '正常盘中异动茅台', signals: ['new_high'] }] })
      }
      if (u.includes('/api/market-recap/dragon-tiger')) {
        if (mode === 'dt403') return jsonRes({ detail: '无权限' }, 403)
        return jsonRes({ state: 'ok', trade_date: TODAY, all: { stock_items: [{ thscode: '600519.SH', name: '正常龙虎榜茅台' }] } })
      }
      return jsonRes({})
    })
    vi.stubGlobal('fetch', fetchMock)
    renderHarness({ dataLoader: defaultDrawerDataLoader })

    act(() => openWithInput({ symbol: '600519.SH', asOf: TODAY }))
    await flush(10)
    expect(requiredQ('[data-testid="intraday-sub-block"] [data-placeholder-kind="forbidden"]')).not.toBeNull()
    expect(requiredQ('[data-testid="dragon-tiger-sub-block"]').textContent).toContain('正常龙虎榜茅台')
    pressEscape()

    mode = 'dt403'
    act(() => openWithInput({ symbol: '600519.SH', asOf: TODAY }))
    await flush(10)
    expect(requiredQ('[data-testid="dragon-tiger-sub-block"] [data-placeholder-kind="forbidden"]')).not.toBeNull()
    expect(requiredQ('[data-testid="intraday-sub-block"]').textContent).toContain('正常盘中异动茅台')
  })

  it('P3-4 二次确认开窗后红榜变 stale=true：自动关窗、提交钮禁用且已确认状态被清除', async () => {
    const valid: RedlistState = {
      redlist_status: 'not_on_redlist', redlist_version: null, redlist_stale: false, redlist_stale_reason: null,
      query_snapshot_id: 'qs-live', checked_at: '2027-01-01T10:00:00+08:00',
      symbol: '600000.SH', as_of: TODAY, source_snapshot_hash: 'sig-600000.SH', bar_data_hash: null,
    }
    let current: RedlistState = valid
    renderHarness({ redlistState: () => current })
    const trigger = requiredQ<HTMLButtonElement>('[data-testid="open-btn-600000.SH"]')
    act(() => trigger.click())
    await flush()

    // 先完成一次确认产生 ack，验证 stale 变化会把 ack 一并清除
    act(() => requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').click())
    act(() => requiredQ<HTMLButtonElement>('[data-testid="step3-confirm-submit"]').click())
    expect(q('[data-testid="step3-ack-status"]')).not.toBeNull()

    // 再次打开弹窗（stale=false 时重新打开）
    act(() => requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').click())
    expect(q('[data-testid="step3-confirm-modal"]')).not.toBeNull()

    // 注入红榜实时变为跨日 stale
    current = { ...valid, redlist_stale: true, redlist_stale_reason: 'cross_day_expired' }
    act(() => {
      renderHarness({ redlistState: () => current })
    })
    await flush()
    expect(q('[data-testid="step3-confirm-modal"]')).toBeNull()
    expect(requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').disabled).toBe(true)
    expect(q('[data-testid="step3-ack-status"]')).toBeNull()
    expect(drawerText()).not.toContain('已完成人工二次确认')
  })

  it('P3-6 步骤 1 计划过滤：交互仅含有效活跃计划，只读参考显式标出已归档/已替代/严格时点', async () => {
    const plans: WatchPlan[] = [
      { ...makePlan('p-archived', 1), status: 'archived' },
      { ...makePlan('p-superseded', 2), status: 'superseded' },
      { ...makePlan('p-strict', 1), share_asof_mode: 'strict_pit' },
      { ...makePlan('p-active-ok', 4), status: 'confirmed', share_asof_mode: 'display_compat', source_as_of: TODAY },
      { ...makePlan('p-asof-mismatch', 1), source_as_of: '2026-12-20' },
    ]
    const loader: DrawerDataLoader = async () => ({
      planServiceAvailable: true,
      planServiceMessage: null,
      plans,
      marketRisk: makeReadyData('600000.SH').marketRisk,
    })
    renderHarness({ dataLoader: loader })

    // 交互模式
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: 's1' }))
    await flush()
    const opts = Array.from(requiredQ<HTMLSelectElement>('[data-testid="step1-plan-select"]').querySelectorAll('option')).map(o => (o as HTMLOptionElement).value)
    expect(opts).toEqual(['', 'p-active-ok::4'])
    expect(requiredQ('[data-testid="filtered-plans-count"]').textContent).toContain('4 条')
    pressEscape()

    // 只读模式（历史日期）计划参考带中文状态标签
    act(() => openWithInput({ symbol: '600000.SH', asOf: '2026-12-01', sourceSnapshotHash: 's1' }))
    await flush()
    act(() => requiredQ<HTMLButtonElement>('[data-testid="view-plan-reference-btn"]').click())
    const refText = requiredQ('[data-testid="plan-reference-result"]').textContent ?? ''
    expect(refText).toContain('p-archived')
    expect(refText).toContain('已归档')
    expect(refText).toContain('p-superseded')
    expect(refText).toContain('已替代')
    expect(refText).toContain('p-strict')
    expect(refText).toContain('严格时点')
  })

  it('P3-5 UI 反例：ctx.bar_data_hash 为 null 时注入空串 bar_data_hash 仍阻断步 3', async () => {
    renderHarness({
      redlistState: {
        redlist_status: 'not_on_redlist',
        redlist_version: null,
        redlist_stale: false,
        redlist_stale_reason: null,
        query_snapshot_id: 'qs-raw',
        checked_at: '2027-01-01T10:00:00+08:00',
        symbol: '600000.SH',
        as_of: TODAY,
        source_snapshot_hash: 'sig-600000.SH',
        bar_data_hash: '',
      },
    })
    act(() => openWithInput({ symbol: '600000.SH', asOf: TODAY, sourceSnapshotHash: 'sig-600000.SH', barDataHash: null }))
    await flush()
    expect(requiredQ<HTMLButtonElement>('[data-testid="step3-paper-check-btn"]').disabled).toBe(true)
  })
})

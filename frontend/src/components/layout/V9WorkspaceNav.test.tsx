// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Layout } from '@/components/Layout'
import { ExtensionSlot } from '@/extensions/ExtensionSlot'
import { V9WorkspaceNav } from './V9WorkspaceNav'
import type { KVStoreLike } from '@/lib/uiV9Flags'
import {
  getS1VisibleNavTree,
  isValidS1NavTarget,
  S1_REGISTERED_ROUTE_PATHS,
  V9_DEFERRED_FEATURE_LABELS,
  V9_HIDDEN_SHELL_LABELS,
  V9_VALID_SETTINGS_TABS,
  V9_DSA_SECTIONS,
} from '@/lib/uiV9WorkspaceMap'
import { V9_NAV_LOCAL_STORAGE_KEY } from '@/lib/uiV9Flags'

vi.mock('@/lib/useQuoteStream', () => ({
  useQuoteStream: () => {},
  useQuoteStreamStatus: () => 'live',
  useQuoteStreamDataStatus: () => 'idle',
}))
vi.mock('@/components/Toast', () => ({ ToastContainer: () => null, toast: { success: () => {}, error: () => {} } }))
vi.mock('@/components/AlertToast', () => ({ AlertToastContainer: () => null }))
vi.mock('@/components/financials/AiAnalysisHost', () => ({ AiAnalysisHost: () => null }))
vi.mock('@/components/financials/AiReportBubble', () => ({ AiReportBubble: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisHost', () => ({ StockAnalysisHost: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisBubble', () => ({ StockAnalysisBubble: () => null }))

vi.mock('@/extensions/registry', () => ({ getFrontendExtensionNavigation: () => [] }))
vi.mock('@/extensions/ExtensionSlot', () => ({
  ExtensionSlot: (props: { name: string; context?: { collapsed: boolean; pathname: string } }) => (
    <div data-testid="ai-ext-slot" data-slot-name={props.name} data-pathname={props.context?.pathname ?? ''} />
  ),
}))

vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilityMatrix: () => ({ data: { capabilities: [] } }),
  useSettings: () => ({ data: { onboarding_completed: true, ai_configured: true, ai_model: 'test' } }),
  usePreferences: () => ({ data: { nav_order: mockPrefs.nav_order, nav_hidden: [], watchlist_groups_in_nav: false, realtime_quotes_enabled: false } }),
  useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, paused: false, mode: 'none' } }),
  useVersion: () => ({ data: { version: 'test' } }),
}))
vi.mock('@/lib/useSharedMutations', () => ({
  useToggleRealtimeQuotes: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/updateCheck', () => ({
  useUpdateCheck: () => ({ status: 'idle', hasUpdate: false, check: vi.fn(), info: null }),
}))
vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      dataSources: (async () => ({ sources: [] })) as never,
      analysisMenus: (async () => ({ items: [] })) as never,
      watchlistGroups: (async () => ({ groups: [] })) as never,
      watchlistList: (async () => ({ symbols: [] })) as never,
      watchlistEnriched: (async () => ({ rows: [] })) as never,
      pipelineJobs: (async () => ({ active_id: null })) as never,
      indexQuotes: (async () => ({ quotes: [] })) as never,
      alertsList: (async () => ({ total: 0, items: [] })) as never,
      quoteStatus: (async () => ({ running: false })) as never,
      miningRuns: (async () => ({ runs: [] })) as never,
    },
  }
})

const mockPrefs = { nav_order: [] as string[] }
let routerNavigate: NavigateFunction | null = null
let host: HTMLDivElement
let root: Root
let client: QueryClient
let desktopViewport = true

function NavigateBridge() {
  routerNavigate = useNavigate()
  return null
}

function stubMatchMedia() {
  const fn = (query: string) => ({
    matches: query.includes('min-width: 768px') ? desktopViewport : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
  vi.stubGlobal('matchMedia', fn)
  window.matchMedia = fn as unknown as typeof window.matchMedia
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  mockPrefs.nav_order = []
  routerNavigate = null
  desktopViewport = true
  stubMatchMedia()
  window.sessionStorage.clear()
  document.documentElement.classList.add('dark')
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
  window.sessionStorage.clear()
})

function LocationOutput() {
  const loc = useLocation()
  return <output id="loc">{JSON.stringify({ path: loc.pathname, search: loc.search, hash: loc.hash })}</output>
}

function DraftRoute() {
  return (
    <div>
      <input id="page-draft" defaultValue="" aria-label="业务草稿" />
      <button type="button" id="fill-draft" onClick={e => { (e.currentTarget.previousElementSibling as HTMLInputElement).value = 'KEEP_ME' }}>填草稿</button>
      <LocationOutput />
    </div>
  )
}

async function mountLayout(initialEntry: string, desktop = true) {
  desktopViewport = desktop
  stubMatchMedia()
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <NavigateBridge />
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route path="stock-picker" element={<DraftRoute />} />
              <Route path="watchlist" element={<DraftRoute />} />
              <Route path="fund-flow" element={<div>资金页面</div>} />
              <Route path="monitor" element={<div>监控页面</div>} />
              <Route path="settings" element={<DraftRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

describe('getS1VisibleNavTree 静态过滤与入口白名单', () => {
  it('三分组、10 个业务工作区、48 个去重子项入口；6 DEFER 与系统诊断(/dev)全渠道为 0', () => {
    const tree = getS1VisibleNavTree()
    expect(tree.groups.map(g => g.label)).toEqual(['行情工作台', '研究复盘', '工具与服务'])
    expect(tree.workspaces.length).toBe(10)
    expect(tree.allChildren.length).toBe(48)
    expect(new Set(tree.allChildren.map(c => c.key)).size).toBe(48)
    expect(S1_REGISTERED_ROUTE_PATHS.length).toBe(38)

    const deferredCount = tree.allChildren.filter(c =>
      V9_DEFERRED_FEATURE_LABELS.some(lbl => c.label.includes(lbl)) ||
      c.mergedFromLabels.some(lbl => V9_DEFERRED_FEATURE_LABELS.includes(lbl))).length
    expect(deferredCount).toBe(0)
    const devCount = tree.allChildren.filter(c =>
      c.label.includes(V9_HIDDEN_SHELL_LABELS[0]) || c.to.split('?')[0] === '/dev').length
    expect(devCount).toBe(0)

    // 「规则管理」去掉无效 new=1 死参数后指向 /monitor（Monitor.tsx 仅认 new=abnormal）
    const ruleItem = tree.allChildren.find(c => c.label === '规则管理')!
    expect(ruleItem.to).toBe('/monitor')
    expect(isValidS1NavTarget(ruleItem.to)).toBe(true)
    expect(tree.allChildren.some(c => c.to.includes('new=1'))).toBe(false)
    // 除盯盘风险「规则管理」与「触发记录」合法共用 /monitor 外，同工作区不并列相同 URL
    for (const w of tree.workspaces) {
      if (w.workspaceIndex === 2) {
        expect(w.children.filter(c => c.to === '/monitor').length).toBe(2)
        expect(new Set(w.children.map(c => c.to)).size).toBe(w.children.length - 1)
      } else {
        expect(new Set(w.children.map(c => c.to)).size).toBe(w.children.length)
      }
    }

    // 白名单参数校验
    for (const c of tree.allChildren) {
      expect(isValidS1NavTarget(c.to)).toBe(true)
      const [p, q] = c.to.split('?')
      expect(S1_REGISTERED_ROUTE_PATHS).toContain(p)
      if (p === '/settings') {
        const tab = new URLSearchParams(q).get('tab')
        if (tab !== null) { expect(V9_VALID_SETTINGS_TABS).toContain(tab); expect(tab).not.toBe('queries') }
      }
      if (p === '/dsa') {
        const params = new URLSearchParams(q)
        for (const key of params.keys()) expect(['section', 'code']).toContain(key)
        expect(V9_DSA_SECTIONS).toContain(params.get('section'))
        expect(params.get('date')).toBeNull()
      }
    }
    // 9 组同页合并入口（60 - 12 = 48）
    expect(tree.allChildren.filter(c => c.mergedFromLabels.length > 1).length).toBe(9)
  })

  it('V9WorkspaceNav 与功能地图弹层 DOM 中均无延期或系统诊断标签，全部 href 为已注册路由', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/watchlist']}>
          <V9WorkspaceNav onExitToClassic={() => {}} />
        </MemoryRouter>,
      )
    })
    const openTree = () => {
      expect(host.querySelectorAll('[data-v9-workspace]').length).toBe(10)
      expect(host.textContent).not.toContain('系统诊断')
      for (const lbl of V9_DEFERRED_FEATURE_LABELS) expect(host.textContent).not.toContain(lbl)
      for (const a of Array.from(host.querySelectorAll('a[href]'))) {
        expect(S1_REGISTERED_ROUTE_PATHS).toContain((a.getAttribute('href') ?? '').split('?')[0])
      }
    }
    openTree()
    const mapBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('功能地图'))!
    await act(async () => { mapBtn.click() })
    const dialog = host.querySelector('[role="dialog"][aria-label="功能地图"]')
    expect(dialog).not.toBeNull()
    expect(dialog!.textContent).not.toContain('系统诊断')
    for (const lbl of V9_DEFERRED_FEATURE_LABELS) expect(dialog!.textContent).not.toContain(lbl)
  })

  it('跨工作区复用目标（/dsa?section=etf、/fund-flow）对应入口均带 aria-current="page"', async () => {
    for (const [entry, href] of [['/dsa?section=etf', '/dsa?section=etf'], ['/fund-flow', '/fund-flow']] as const) {
      await act(async () => {
        root.render(
          <MemoryRouter key={entry} initialEntries={[entry]}>
            <V9WorkspaceNav onExitToClassic={() => {}} />
          </MemoryRouter>,
        )
      })
      const links = Array.from(host.querySelectorAll<HTMLAnchorElement>(`a[href="${href}"]`))
      expect(links.length).toBe(2)
      for (const a of links) expect(a.getAttribute('aria-current')).toBe('page')
    }
  })

  it('桌面 rail 收起态 10 个工作区简称互不重复且保留完整 title/aria-label', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/']}>
          <V9WorkspaceNav collapsed onExitToClassic={() => {}} />
        </MemoryRouter>,
      )
    })
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-v9-workspace] > button'))
    const labels = buttons.map(b => (b.textContent ?? '').trim())
    expect(buttons.length).toBe(10)
    expect(new Set(labels).size).toBe(10)
    expect(new Set(labels)).toEqual(new Set(['今日', 'ETF', '个股', '选股', '盯盘', '复盘', '量化', 'DSA', '模拟', '数据']))
    for (const b of buttons) {
      expect(b.getAttribute('title')).toBeTruthy()
      expect(b.getAttribute('aria-label')).toBeTruthy()
      expect((b.getAttribute('title') ?? '').length).toBeGreaterThan((b.textContent ?? '').trim().length)
      expect(b.className).toContain('justify-center')
    }
  })
})

describe('Layout 集成：经典/V9 双态、品牌、AI 插槽、Outlet 稳定与一键退出', () => {
  it('AC-12-01 默认 OFF 渲染原经典导航，无 V9 底栏，品牌与插槽保持原样', async () => {
    await mountLayout('/stock-picker', true)
    expect(host.querySelector('[data-testid="v9-workspace-nav"]')).toBeNull()
    expect(host.querySelector('[data-testid="v9-mobile-bottom-nav"]')).toBeNull()
    const main = host.querySelector('motion.main') ?? Array.from(host.querySelectorAll('main')).find(m => m.getAttribute('class')?.includes('scrollbar-gutter-stable'))!
    expect(main).toBeTruthy()
    expect(main.getAttribute('class')).toBe('h-full overflow-auto scrollbar-gutter-stable')
    // PR #324 品牌块保留
    expect(host.querySelector('aside')!.textContent).toContain('Little A Stock')
    // 经典菜单仍在（自选/选股等）
    expect(host.querySelector('aside')!.querySelectorAll('a[href="/stock-picker"]').length).toBeGreaterThan(0)
    // layout.navigation.extra 扩展插槽保留
    const slots = Array.from(document.querySelectorAll('[data-testid="ai-ext-slot"]'))
      .concat(Array.from(host.querySelectorAll('[data-testid="ai-ext-slot"]')))
    expect(ExtensionSlot).toBeDefined()
    expect(slots.length).toBeGreaterThan(0)
    expect(slots.some(s => s.getAttribute('data-slot-name') === 'layout.navigation.extra')).toBe(true)
  })

  it('V9 态保留 Little A Stock 品牌、layout.navigation.extra 插槽、<Outlet> 表单不 remount；切回经典保留路径/query/hash 与布局', async () => {
    // 原 nav_order 自定义顺序，验证 S1 零写 preferences/nav_order

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    await mountLayout('/stock-picker?foo=bar&ui_v9_nav=1#top', false)

    // URL 开启 V9 态，未写 localStorage 为 '1'
    expect(setItemSpy.mock.calls.some(c => c[0] === V9_NAV_LOCAL_STORAGE_KEY && c[1] === '1')).toBe(false)
    expect(host.querySelector('[data-testid="v9-workspace-nav"]')).not.toBeNull()
    expect(host.querySelector('aside')!.textContent).toContain('Little A Stock')
    expect(document.querySelectorAll('[data-testid="ai-ext-slot"]').length).toBeGreaterThan(0)

    const main = Array.from(host.querySelectorAll('main')).find(m => m.getAttribute('class')?.includes('scrollbar-gutter-stable'))!
    expect(main.getAttribute('class')).toContain('pb-[calc(4rem+env(safe-area-inset-bottom,0px))]')

    // 填写业务页输入框草稿
    const input = host.querySelector<HTMLInputElement>('#page-draft')!
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(input, 'FORM_DRAFT_ALIVE')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // 点击侧栏里的「切回经典导航」按钮
    const exitBtn = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '切回经典导航')!
    await act(async () => { exitBtn.click() })

    const loc = JSON.parse(host.querySelector('#loc')!.textContent!) as { path: string; search: string; hash: string }
    expect(loc.path).toBe('/stock-picker')
    expect(new URLSearchParams(loc.search).get('foo')).toBe('bar')
    expect(new URLSearchParams(loc.search).get('ui_v9_nav')).toBeNull()
    expect(loc.hash).toBe('#top')
    // 业务草稿保留，未被 remount 清空
    expect((host.querySelector('#page-draft') as HTMLInputElement).value).toBe('FORM_DRAFT_ALIVE')
    expect(host.querySelector('[data-testid="v9-workspace-nav"]')).toBeNull()
    expect(main.getAttribute('class')).toBe('h-full overflow-auto scrollbar-gutter-stable')
    expect(setItemSpy.mock.calls).toContainEqual([V9_NAV_LOCAL_STORAGE_KEY, '0'])
    // 原 nav_order 未被写过（localStorage 无对应键，后端 PUT 也未调用）
  })

  it('非空 nav_order 下开启/切回全过程 0 非 GET 写请求且经典 nav_order 顺序完整保留', async () => {
    const customOrder = ['/monitor', '/watchlist', '/stock-picker', '/fund-flow']
    mockPrefs.nav_order = customOrder
    const fetchSpy = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      new Response(JSON.stringify({ nav_order: customOrder }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchSpy)

    await mountLayout('/stock-picker', true)
    const classicOrderSubset = () =>
      Array.from(host.querySelectorAll<HTMLAnchorElement>('aside nav a[href]'))
        .map(a => (a.getAttribute('href') ?? '').split('?')[0])
        .filter(to => customOrder.includes(to))
    expect(classicOrderSubset()).toEqual(customOrder)

    for (let round = 0; round < 2; round += 1) {
      // 开启 V9（URL 临时预览）
      await act(async () => { routerNavigate!('/stock-picker?foo=bar&ui_v9_nav=1') })
      expect(host.querySelector('[data-testid="v9-workspace-nav"]')).not.toBeNull()

      // 切回经典
      const exitBtn = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '切回经典导航')!
      await act(async () => { exitBtn.click() })
      expect(host.querySelector('[data-testid="v9-workspace-nav"]')).toBeNull()
      expect(classicOrderSubset()).toEqual(customOrder)
    }

    const nonGetCalls = fetchSpy.mock.calls.filter(([, init]) =>
      String((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase() !== 'GET')
    expect(nonGetCalls.length).toBe(0)
  })
})

describe('S3a ETF 中心入口与开关集成', () => {
  it('OFF 默认 ETF 工作区严格 2 入口无 /etf；?etf_center=1 时露出 /etf 且保留原 2 入口，切换回经典独立', async () => {
    window.sessionStorage.clear()
    const store: KVStoreLike = { getItem: () => null, setItem: () => {} }
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/etf?etf_center=1']}>
          <V9WorkspaceNav onExitToClassic={() => {}} etfLocalStore={store} />
        </MemoryRouter>,
      )
    })
    // ON：ETF 工作区包含 /etf + 原 2 入口
    const etfLinks = Array.from(host.querySelectorAll<HTMLAnchorElement>('a[href="/etf"]'))
    expect(etfLinks.length).toBeGreaterThan(0)
    expect(etfLinks.some(a => a.textContent?.includes('ETF 中心（盘后日频）'))).toBe(true)
    expect(host.querySelectorAll('a[href="/fund-flow"]').length).toBeGreaterThan(0)
    expect(host.querySelectorAll('a[href="/dsa?section=etf"]').length).toBeGreaterThan(0)

    // 关闭 ETF 中心 → /etf 消失，回到严格 2 入口
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="etf-center-persist-toggle"]')!
    expect(toggle.textContent).toContain('关闭 ETF 中心')
    await act(async () => { toggle.click() })
    expect(host.querySelectorAll('a[href="/etf"]').length).toBe(0)
    window.sessionStorage.clear()
  })
})

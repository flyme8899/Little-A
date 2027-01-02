// @vitest-environment jsdom
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Layout } from './Layout'
import { clearRawStorageItems, getRawStorageItem, setRawStorageItem } from '@/lib/storage'

import { CORE_ROUTE_PATHS } from '@/lib/coreRoutes'
import { S1_REGISTERED_ROUTE_PATHS } from '@/lib/uiV9WorkspaceMap'
import { V9_NAV_LOCAL_STORAGE_KEY } from '@/lib/uiV9Flags'
import { buildUxSceneNavTree } from '@/lib/uxSceneNavTree'
import { UxMobileBottomNav, activeUxBottomSceneId } from './layout/UxMobileBottomNav'

const layoutState = vi.hoisted(() => ({ isDesktop: true, streamStatus: 'connected', streamDataStatus: 'fresh', realtimeEnabled: false }))
const outletLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

vi.mock('@/lib/useMediaQuery', () => ({ useIsDesktop: () => layoutState.isDesktop }))
vi.mock('@/lib/useQuoteStream', () => ({
  useQuoteStream: () => undefined,
  useQuoteStreamStatus: () => layoutState.streamStatus,
  useQuoteStreamDataStatus: () => layoutState.streamDataStatus,
}))
vi.mock('@/components/Toast', () => ({ ToastContainer: () => null, toast: vi.fn() }))
vi.mock('@/components/AlertToast', () => ({ AlertToastContainer: () => null }))
vi.mock('@/components/financials/AiAnalysisHost', () => ({ AiAnalysisHost: () => null }))
vi.mock('@/components/financials/AiReportBubble', () => ({ AiReportBubble: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisHost', () => ({ StockAnalysisHost: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisBubble', () => ({ StockAnalysisBubble: () => null }))
vi.mock('@/extensions/registry', () => ({ getFrontendExtensionNavigation: () => [] }))
vi.mock('@/extensions/ExtensionSlot', () => ({ ExtensionSlot: () => null }))

vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilityMatrix: () => ({ data: { capabilities: [] } }),
  useSettings: () => ({ data: { onboarding_completed: true, ai_configured: true, ai_model: 'test' } }),
  usePreferences: () => ({
    data: { nav_order: [], nav_hidden: [], watchlist_groups_in_nav: false, realtime_quotes_enabled: layoutState.realtimeEnabled, sse_refresh_pages: undefined },
  }),
  useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, paused: false, mode: 'none' } }),
  useVersion: () => ({ data: { version: 'test' } }),
}))
vi.mock('@/lib/useSharedMutations', () => ({
  useToggleRealtimeQuotes: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/updateCheck', () => ({
  useUpdateCheck: () => ({ status: 'idle', hasUpdate: false, check: vi.fn(), info: null }),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      dataSources: async () => ({ sources: [] }),
      analysisMenus: async () => ({ items: [] }),
      watchlistGroups: async () => ({ groups: [] }),
      watchlistList: async () => ({ symbols: [] }),
      watchlistEnriched: async () => ({ rows: [] }),
      pipelineJobs: async () => ({ active_id: null }),
      indexQuotes: async () => ({ rows: [] }),
      alertsList: async () => ({ total: 0, items: [] }),
      quoteStatus: async () => ({ running: false }),
    },
  }
})

let host: HTMLDivElement
let root: Root
let qc: QueryClient

function ProbePage({ label }: { label: string }) {
  useEffect(() => {
    outletLifecycle.mounts += 1
    return () => { outletLifecycle.unmounts += 1 }
  }, [])
  const loc = useLocation()
  return <div data-testid="probe-page" data-label={label}>{label}:{loc.pathname}{loc.search}</div>
}

function renderLayout(initialEntry = '/') {
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route index element={<ProbePage label="home" />} />
              <Route path="watchlist" element={<ProbePage label="watchlist" />} />
              <Route path="fund-flow" element={<ProbePage label="fund-flow" />} />
              <Route path="stock-analysis" element={<ProbePage label="stock-analysis" />} />
              <Route path="review" element={<ProbePage label="review" />} />
              <Route path="paper" element={<ProbePage label="paper" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  layoutState.isDesktop = true
  layoutState.streamStatus = 'connected'
  layoutState.streamDataStatus = 'fresh'
  layoutState.realtimeEnabled = false
  outletLifecycle.mounts = 0
  outletLifecycle.unmounts = 0
  clearRawStorageItems()
  window.sessionStorage.clear()
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearRawStorageItems()
  window.sessionStorage.clear()
})

describe('Layout × master UX 体验预览集成（33 路由/Outlet 零破坏红线）', () => {
  it('OFF 零挂载：0 UX-0 树/底栏/顶栏/面板，0 新增 keydown 监听，经典导航与 39/38 常量不变', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    renderLayout('/')
    const keydownAdds = addSpy.mock.calls.filter(c => c[0] === 'keydown').length
    expect(keydownAdds).toBe(0)

    expect(host.querySelector('[data-testid="ux-scene-nav"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux-mobile-bottom-nav"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux-preview-topbar"]')).toBeNull()
    expect(host.textContent).not.toContain('体验预览中')
    // 经典导航项原样保留
    expect(host.textContent).toContain('看板')
    expect(host.textContent).toContain('自选')
    expect(host.textContent).toContain('模拟盘')

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(host.querySelector('[data-testid="ux-command-palette"]')).toBeNull()

    expect(CORE_ROUTE_PATHS.size).toBe(39)
    expect(S1_REGISTERED_ROUTE_PATHS.length).toBe(38)
  })

  it('ux_preview=1 开启后呈现 5 场景导航、5 槽底栏与退出按钮，切换 ON→OFF 不重挂载 <Outlet /> 且不写 nav_order', () => {
    renderLayout('/stock-analysis?ux_preview=1')
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
    expect(host.querySelector('[data-testid="probe-page"]')!.getAttribute('data-label')).toBe('stock-analysis')

    expect(host.querySelector('[data-testid="ux-scene-nav"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux-preview-topbar"]')).not.toBeNull()
    const scenes = Array.from(host.querySelectorAll('[data-scene-id] button[aria-label$="工作区"]')).map(b => b.textContent)
    expect(scenes).toEqual(['今日', '看盘', '发现', '复盘', '执行'])
    const slots = Array.from(host.querySelectorAll('[data-testid="ux-mobile-bottom-nav"] [data-slot]')).map(el => el.textContent)
    expect(slots).toEqual(['今日', '看盘', '发现', '复盘', '执行'])

    // 默认未显式关闭时，ETF 中心与资讯工作台入口出现在 5 场景树中
    const hrefs = Array.from(host.querySelectorAll('[data-testid="ux-scene-nav"] a')).map(a => a.getAttribute('href'))
    expect(hrefs).toContain('/etf')
    expect(hrefs).toContain('/news-hub-v2')

    // Ctrl+K 打开命令面板，再 Escape 关闭
    // UX-4 规则 1：?ux_preview=1 同时派生 UX-1B 主题 ON，命令面板经 Portal 渲染到 #la-overlay-root（document 范围断言）
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(document.querySelector('[data-testid="ux-command-palette"]')).not.toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(document.querySelector('[data-testid="ux-command-palette"]')).toBeNull()

    // 一键切回经典
    const exitBtn = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '体验预览中，切回经典') as HTMLButtonElement
    act(() => exitBtn.click())
    expect(host.querySelector('[data-testid="ux-scene-nav"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux-preview-topbar"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux-mobile-bottom-nav"]')).toBeNull()
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
    expect(getRawStorageItem('nav_order')).toBeNull()
    expect(window.location.search).toBe('')

    // 关闭后再按 Ctrl+K 不打开任何命令面板（监听已清理）
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(host.querySelector('[data-testid="ux-command-palette"]')).toBeNull()
  })

  it('子开关显式关闭优先：etf_center localStorage="0" 时即使 master ON 也不出现 /etf', () => {
    setRawStorageItem('tf-ui-v9-etf-center', '0')
    renderLayout('/?ux_preview=1')
    const hrefs = Array.from(host.querySelectorAll('[data-testid="ux-scene-nav"] a')).map(a => a.getAttribute('href'))
    expect(hrefs).not.toContain('/etf')
    expect(hrefs).toContain('/news-hub-v2')
  })

  it('移动端：侧栏抽屉与 5 槽底栏互斥；Ctrl+K 先关抽屉再开面板，Escape 只关面板', () => {
    layoutState.isDesktop = false
    renderLayout('/?ux_preview=1')
    const bottomNav = () => host.querySelector('[data-testid="ux-mobile-bottom-nav"]') as HTMLElement
    expect(bottomNav()).not.toBeNull()
    expect(bottomNav().getAttribute('aria-hidden')).toBeNull()

    const burger = host.querySelector('button[title="打开菜单"]') as HTMLButtonElement
    expect(burger.className.split(' ')).toContain('z-40')
    act(() => burger.click())
    expect(bottomNav().getAttribute('aria-hidden')).toBe('true')
    expect(bottomNav().className).toContain('pointer-events-none')

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(document.querySelector('[data-testid="ux-command-palette"]')).not.toBeNull()
    expect(bottomNav().getAttribute('aria-hidden')).toBeNull()

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(document.querySelector('[data-testid="ux-command-palette"]')).toBeNull()
  })

  it('P3-1：移动端 5 槽底栏复用 isV9ItemTargetActive，精确区分 /dsa?section=screening 与 /dsa?section=dashboard', () => {
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    expect(activeUxBottomSceneId(tree, '/dsa', '?section=screening')).toBe('discover')
    expect(activeUxBottomSceneId(tree, '/dsa', '?section=dashboard')).toBe('review')

    const renderAt = (entry: string) => {
      act(() => root.unmount())
      root = createRoot(host)
      act(() => {
        root.render(
          <MemoryRouter initialEntries={[entry]}>
            <UxMobileBottomNav tree={tree} />
          </MemoryRouter>,
        )
      })
      return Array.from(host.querySelectorAll('[data-testid="ux-mobile-bottom-nav"] [data-active="true"]')).map(el => el.getAttribute('data-slot'))
    }
    expect(renderAt('/dsa?section=screening')).toEqual(['discover'])
    expect(renderAt('/dsa?section=dashboard')).toEqual(['review'])
  })

  it('P3-2：master ON 但显式关闭 s1Nav 时不渲染 UX 底栏且 main 与两条横幅均不残留 4rem 底边距', () => {
    layoutState.isDesktop = false
    layoutState.streamStatus = 'reconnecting'
    layoutState.realtimeEnabled = true
    const mainEl = () => host.querySelector('main') as HTMLElement
    const reconnectBanner = () => Array.from(host.querySelectorAll('[role="status"]')).find(el => el.textContent?.includes('与服务连接已断开')) as HTMLElement
    const pbToken = 'pb-[calc(4rem+env(safe-area-inset-bottom,0px))]'
    const bottomToken = 'bottom-[calc(4rem+env(safe-area-inset-bottom,0px))]'

    renderLayout('/?ux_preview=1')
    expect(host.querySelector('[data-testid="ux-preview-topbar"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux-mobile-bottom-nav"]')).not.toBeNull()
    expect(mainEl().className).toContain(pbToken)
    expect(reconnectBanner().className).toContain(bottomToken)

    act(() => root.unmount())
    clearRawStorageItems()
    window.sessionStorage.clear()
    root = createRoot(host)

    // 用户显式关闭 s1Nav：V9 自身开关亦关、UX 底栏不渲染，master 顶栏仍开
    setRawStorageItem(V9_NAV_LOCAL_STORAGE_KEY, '0')
    renderLayout('/?ux_preview=1')
    expect(host.querySelector('[data-testid="ux-preview-topbar"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="ux-mobile-bottom-nav"]')).toBeNull()
    expect(mainEl().className).not.toContain(pbToken)
    expect(reconnectBanner().className).not.toContain(bottomToken)
    expect(reconnectBanner().className).toContain('bottom-4')

    // 切 recovering 横幅分支同样验证第 1214 行判断
    layoutState.streamStatus = 'connected'
    layoutState.streamDataStatus = 'recovering'
    renderLayout('/?ux_preview=1')
    const recoveringBanner = Array.from(host.querySelectorAll('[role="status"]')).find(el => el.textContent?.includes('连接已恢复')) as HTMLElement
    expect(recoveringBanner).toBeTruthy()
    expect(recoveringBanner.className).not.toContain(bottomToken)
    expect(recoveringBanner.className).toContain('bottom-4')
  })

  it('UX5-1：移动端抽屉内搜索按钮先关抽屉再开命令面板；体验控制台一键回滚经典归零', () => {
    layoutState.isDesktop = false
    renderLayout('/?ux_preview=1')
    const bottomNav = () => host.querySelector('[data-testid="ux-mobile-bottom-nav"]') as HTMLElement

    const burger = host.querySelector('button[title="打开菜单"]') as HTMLButtonElement
    act(() => burger.click())
    expect(bottomNav().getAttribute('aria-hidden')).toBe('true')

    const searchBtn = host.querySelector('[data-testid="ux5-nav-search"]') as HTMLButtonElement
    expect(searchBtn).not.toBeNull()
    act(() => searchBtn.click())
    expect(document.querySelector('[data-testid="ux-command-palette"]')).not.toBeNull()
    expect(bottomNav().getAttribute('aria-hidden')).toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })

    // 打开移动抽屉，通过顶栏「体验控制台」触发一键回滚经典版
    act(() => burger.click())
    const ctrlBtn = Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '体验控制台') as HTMLButtonElement
    expect(ctrlBtn).toBeTruthy()
    act(() => ctrlBtn.click())
    const rollback = document.querySelector('[data-testid="ux4-preview-rollback"]') as HTMLButtonElement
    expect(rollback).not.toBeNull()
    act(() => rollback.click())

    expect(host.querySelector('[data-testid="ux-scene-nav"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux-preview-topbar"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux5-quote-bar"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux5-footer-tools"]')).toBeNull()
    expect(host.querySelector('[data-testid="ux-mobile-bottom-nav"]')).toBeNull()
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('UX5-1：移动 5 槽高亮覆盖 secondary / contextual / 动态 analysis / DSA 分区全谱系', () => {
    const tree = buildUxSceneNavTree({
      etfCenter: true,
      newsHubV2: true,
      analysisMenus: [{ id: 'alpha_1', label: '自定义阿尔法' }],
    })
    const cases: Array<[string, string, string]> = [
      ['/financials', '', 'market'],
      ['/backtest', '?tab=strategy', 'review'],
      ['/signals', '', 'review'],
      ['/backtest', '?tab=robustness', 'review'],
      ['/regime', '', 'today'],
      ['/hot-events', '', 'today'],
      ['/analysis/alpha_1', '', 'discover'],
      ['/dsa', '?section=etf', 'execute'],
      ['/dsa', '?section=screening', 'discover'],
      ['/dsa', '?section=backtest', 'review'],
      ['/dsa', '?section=invalid', 'review'],
    ]
    for (const [path, search, expected] of cases) {
      expect(activeUxBottomSceneId(tree, path, search)).toBe(expected)
    }

    // 底栏组件实渲染高亮（contextual / secondary 代表）
    for (const [entry, expected] of [['/regime', 'today'], ['/financials', 'market'], ['/signals', 'review']] as const) {
      act(() => root.unmount())
      root = createRoot(host)
      act(() => {
        root.render(
          <MemoryRouter initialEntries={[entry]}>
            <UxMobileBottomNav tree={tree} />
          </MemoryRouter>,
        )
      })
      const active = Array.from(host.querySelectorAll('[data-testid="ux-mobile-bottom-nav"] [data-active="true"]')).map(el => el.getAttribute('data-slot'))
      expect(active).toEqual([expected])
    }
  })
})

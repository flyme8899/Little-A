// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildUxCommandAllowlist, buildUxSceneNavTree } from '@/lib/uxSceneNavTree'
import { QK } from '@/lib/queryKeys'
import { UxSceneNavTree, type UxSceneNavTreeProps } from './UxSceneNavTree'
import { activeUxBottomSceneId } from './UxMobileBottomNav'

let host: HTMLDivElement
let root: Root

function renderTree(entry = '/', extra?: Partial<UxSceneNavTreeProps>, flags?: { etfCenter?: boolean; newsHubV2?: boolean }) {
  const tree = buildUxSceneNavTree({
    etfCenter: flags?.etfCenter ?? true,
    newsHubV2: flags?.newsHubV2 ?? true,
    analysisMenus: [
      { id: 'my_lab', label: '我的自定义页' },
      { id: '../evil', label: '非法目录页' },
      { id: 'bad slug', label: '非法空格页' },
      { id: 'ok-2', label: '隐藏配置页', visible: false },
    ],
  })
  act(() => {
    root.render(
      <MemoryRouter key={entry} initialEntries={[entry]}>
        <UxSceneNavTree tree={tree} {...extra} />
      </MemoryRouter>,
    )
  })
  return tree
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('UxSceneNavTree（PR-UX5-1 核心重塑）', () => {
  it('场景顺序锁死 today→market→discover→review→execute，默认 16 primary + 2 feature_gated，DSA 唯一单入口且无灰圆点/切回经典按钮', () => {
    const onExitToClassic = vi.fn()
    renderTree('/', { onExitToClassic })
    const nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
    const sceneIds = Array.from(nav.querySelectorAll('[data-scene-id]')).map(el => el.getAttribute('data-scene-id'))
    expect(sceneIds).toEqual(['today', 'market', 'discover', 'review', 'execute'])

    const primaryLinks = nav.querySelectorAll('a[data-ux-tier="primary"]')
    expect(primaryLinks.length).toBe(16)
    expect(nav.querySelector('a[data-ux-item-to="/etf"]')).not.toBeNull()
    expect(nav.querySelector('a[data-ux-item-to="/news-hub-v2"]')).not.toBeNull()

    // contextual 平时收归命令面板，不在默认态露
    expect(nav.querySelector('a[data-ux-item-to="/regime"]')).toBeNull()
    expect(nav.querySelector('a[data-ux-item-to="/hot-events"]')).toBeNull()

    // 4 项 secondary 收在对应组底「··· 更多 (n)」
    const moreMarket = nav.querySelector('[data-ux-more-for="market"]') as HTMLButtonElement
    const moreReview = nav.querySelector('[data-ux-more-for="review"]') as HTMLButtonElement
    expect(moreMarket.textContent).toBe('··· 更多 (1)')
    expect(moreMarket.getAttribute('aria-expanded')).toBe('false')
    expect(moreReview.textContent).toBe('··· 更多 (3)')
    expect(nav.querySelector('a[data-ux-item-to="/financials"]')).toBeNull()

    // 所有链接均渲染 16×16 currentColor BrandIcon SVG，无灰圆点节点
    const links = Array.from(nav.querySelectorAll('a'))
    expect(links.length).toBeGreaterThanOrEqual(20)
    for (const a of links) {
      const svg = a.querySelector('svg.ux5-item-icon') as SVGSVGElement
      expect(svg).not.toBeNull()
      expect(svg.getAttribute('width')).toBe('16')
      expect(svg.getAttribute('height')).toBe('16')
      expect(svg.getAttribute('stroke')).toBe('currentColor')
      expect(a.className).not.toContain('border-l')
    }
    expect(nav.textContent).not.toContain('切回经典')
    expect(nav.querySelectorAll('button[aria-label*="切回"]')).toHaveLength(0)

    // DSA 单入口：侧栏中指向 /dsa 的链接只有 1 个，15 个 section 不外铺
    const dsaLinks = Array.from(nav.querySelectorAll('a')).filter(a => (a.getAttribute('href') ?? '').startsWith('/dsa'))
    expect(dsaLinks).toHaveLength(1)
    expect(dsaLinks[0]!.textContent).toContain('DSA 决策助手')
  })

  it('「··· 更多」点击展开 secondary 并触发 onNavigate；OFF 的 feature_gated 物理不可达', () => {
    const onNavigate = vi.fn()
    renderTree('/', { onNavigate }, { etfCenter: false, newsHubV2: false })
    const nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
    expect(nav.querySelector('a[data-ux-item-to="/etf"]')).toBeNull()
    expect(nav.querySelector('a[data-ux-item-to="/news-hub-v2"]')).toBeNull()

    const moreReview = nav.querySelector('[data-ux-more-for="review"]') as HTMLButtonElement
    act(() => moreReview.click())
    expect(moreReview.getAttribute('aria-expanded')).toBe('true')
    const backtestLink = nav.querySelector('a[data-ux-item-to="/backtest?tab=strategy"]') as HTMLAnchorElement
    expect(backtestLink).not.toBeNull()
    expect(nav.querySelectorAll('a[data-ux-tier="secondary"]').length).toBe(3)
    act(() => (nav.querySelector('[data-ux-more-for="market"]') as HTMLButtonElement).click())
    expect(nav.querySelectorAll('a[data-ux-tier="secondary"]').length).toBe(4)
    act(() => backtestLink.click())
    expect(onNavigate).toHaveBeenCalledTimes(1)
  })

  it('当前页为 secondary/contextual/合法动态深链时自动显现并 aria-current="page"；非法 slug 静默拒收', () => {
    renderTree('/backtest?tab=robustness')
    let nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
    expect(nav.querySelector('a[data-ux-item-to="/backtest?tab=robustness"][aria-current="page"]')).not.toBeNull()
    expect(nav.querySelector('a[data-ux-item-to="/backtest?tab=strategy"][aria-current="page"]')).toBeNull()

    renderTree('/regime')
    nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
    expect(nav.querySelector('a[data-ux-item-to="/regime"][aria-current="page"]')).not.toBeNull()
    expect(nav.querySelector('a[data-ux-item-to="/hot-events"]')).toBeNull()

    renderTree('/hot-events')
    nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
    expect(nav.querySelector('a[data-ux-item-to="/hot-events"][aria-current="page"]')).not.toBeNull()

    const tree = renderTree('/analysis/my_lab')
    nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
    expect(nav.querySelector('a[data-ux-item-to="/analysis/my_lab"][aria-current="page"]')).not.toBeNull()
    expect(nav.querySelector('a[data-ux-item-to="/analysis/ok-2"]')).toBeNull()
    expect(nav.querySelector('a[href*="../"]')).toBeNull()
    expect(nav.querySelector('a[href*="bad%20"]')).toBeNull()

    const allowlist = buildUxCommandAllowlist(tree)
    expect(allowlist.some(c => c.to === '/analysis/my_lab')).toBe(true)
    expect(allowlist.some(c => c.to.includes('evil') || c.to.includes('%20') || c.to.includes('ok-2'))).toBe(false)
  })

  it('访问任意 /dsa 或 /dsa?section=* 时唯一 DSA 入口高亮；monitorBadge 与 dsaAccessory 经 props 挂载', () => {
    const Accessory = () => <span data-testid="dsa-green-dot" className="bg-bear">●</span>
    for (const entry of ['/dsa', '/dsa?section=etf', '/dsa?section=invalid']) {
      renderTree(entry, {
        monitorBadge: active => <span data-testid="monitor-badge">{active ? 'A' : 'N'}</span>,
        dsaAccessory: Accessory,
      })
      const nav = host.querySelector('[data-testid="ux-scene-nav"]') as HTMLElement
      const dsa = nav.querySelector('[data-testid="ux5-dsa-entry"]') as HTMLAnchorElement
      expect(dsa.getAttribute('aria-current')).toBe('page')
      expect(dsa.getAttribute('href')).toBe('/dsa?section=dashboard')
      expect(dsa.querySelector('[data-testid="dsa-green-dot"]')).not.toBeNull()
    }

    renderTree('/monitor', {
      monitorBadge: active => <span data-testid="monitor-badge">{active ? 'A' : 'N'}</span>,
    })
    const monitorLink = host.querySelector('a[data-ux-item-to="/monitor"]') as HTMLAnchorElement
    expect(monitorLink.querySelector('[data-testid="monitor-badge"]')?.textContent).toBe('A')
  })
})

describe('PR-UX5-1 R2 行为收口', () => {
  it('P3-4 + P3-1：当前命中场景/更多进入自动展开、同路由手动折叠不被写死，切路由后新命中项再自动展开', () => {
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    const Harness = () => (
      <MemoryRouter initialEntries={['/financials']}>
        <div>
          <Link to="/financials?tab=x" data-testid="nav-same-path-new-search">同 path 新 query</Link>
          <Link to="/backtest" data-testid="nav-bare-backtest">无参回测</Link>
          <UxSceneNavTree tree={tree} />
        </div>
      </MemoryRouter>
    )
    act(() => { root.render(<Harness />) })

    const groupBtn = (id: string) => host.querySelector(`[data-scene-id="${id}"] button[aria-label$="工作区"]`) as HTMLButtonElement
    const moreBtn = (id: string) => host.querySelector(`[data-ux-more-for="${id}"]`) as HTMLButtonElement | null
    const linkByTo = (to: string) => host.querySelector(`a[data-ux-item-to="${to}"]`) as HTMLAnchorElement | null

    // 进入 secondary 深链：market 组与「更多」自动展开并高亮
    expect(groupBtn('market').getAttribute('aria-expanded')).toBe('true')
    expect(moreBtn('market')?.getAttribute('aria-expanded')).toBe('true')
    expect(linkByTo('/financials')?.getAttribute('aria-current')).toBe('page')

    // 手动折叠「更多」：真实切换 false 并收起，强制重渲染后仍保持折叠
    act(() => { moreBtn('market')!.click() })
    expect(moreBtn('market')?.getAttribute('aria-expanded')).toBe('false')
    expect(linkByTo('/financials')).toBeNull()
    act(() => { root.render(<Harness />) })
    expect(moreBtn('market')?.getAttribute('aria-expanded')).toBe('false')

    // 再点展开，再点整个 market 组折叠：同样不被 sceneActive 锁死
    act(() => { moreBtn('market')!.click() })
    expect(moreBtn('market')?.getAttribute('aria-expanded')).toBe('true')
    act(() => { groupBtn('market').click() })
    expect(groupBtn('market').getAttribute('aria-expanded')).toBe('false')
    expect(linkByTo('/financials')).toBeNull()

    // 同 path 仅 query 变化（locationKey 变化）也视为新路由：自动恢复展开
    act(() => { (host.querySelector('[data-testid="nav-same-path-new-search"]') as HTMLElement).click() })
    expect(groupBtn('market').getAttribute('aria-expanded')).toBe('true')
    expect(moreBtn('market')?.getAttribute('aria-expanded')).toBe('true')
    expect(linkByTo('/financials')?.getAttribute('aria-current')).toBe('page')

    // 客户端导航到无参 /backtest：market 更多恢复默认收起，review 更多因默认 strategy 命中自动展开
    act(() => { (host.querySelector('[data-testid="nav-bare-backtest"]') as HTMLElement).click() })
    expect(moreBtn('market')?.getAttribute('aria-expanded')).toBe('false')
    expect(groupBtn('review').getAttribute('aria-expanded')).toBe('true')
    expect(moreBtn('review')?.getAttribute('aria-expanded')).toBe('true')
    expect(linkByTo('/backtest?tab=strategy')?.getAttribute('aria-current')).toBe('page')
    expect(linkByTo('/backtest?tab=robustness')?.getAttribute('aria-current')).not.toBe('page')

    // 显式 robustness tab：仅稳健性验证高亮
    // 通过直接渲染带初始路由的组件验证无参归一与移动 5 槽高亮
    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/factors']}>
          <UxSceneNavTree tree={tree} />
        </MemoryRouter>,
      )
    })
    expect(linkByTo('/factors?tab=inspect')?.getAttribute('aria-current')).toBe('page')
    expect(activeUxBottomSceneId(tree, '/backtest', '')).toBe('review')
    expect(activeUxBottomSceneId(tree, '/factors', '')).toBe('review')
    expect(activeUxBottomSceneId(tree, '/backtest', '?tab=robustness')).toBe('review')
    expect(activeUxBottomSceneId(tree, '/financials', '')).toBe('market')
  })

  it('P3-1：/backtest?tab=robustness 精确只高亮稳健性验证，不串高亮策略回测', () => {
    renderTree('/backtest?tab=robustness', { dsaAccessory: undefined }, { etfCenter: false, newsHubV2: false })
    const strategyLink = host.querySelector('a[data-ux-item-to="/backtest?tab=strategy"]') as HTMLElement
    const robustLink = host.querySelector('a[data-ux-item-to="/backtest?tab=robustness"]') as HTMLElement
    expect(strategyLink.getAttribute('aria-current')).toBeNull()
    expect(robustLink.getAttribute('aria-current')).toBe('page')
  })

  it('P2-2：未注入轮询 accessory 时默认渲染只读缓存状态点，随 QueryClient 缓存同步且不发请求', () => {
    const fetchSpy = vi.fn((..._args: unknown[]) => Promise.resolve(new Response('{}')))
    vi.stubGlobal('fetch', fetchSpy)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/']}>
            <UxSceneNavTree tree={tree} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    const dot = () => host.querySelector('[data-testid="ux5-dsa-cache-dot"]') as HTMLElement
    expect(dot()).not.toBeNull()
    expect(dot().getAttribute('data-dsa-status')).toBe('unknown')

    act(() => { qc.setQueryData(QK.dsaStatus, { reachable: true, detail: 'ok' }) })
    expect(dot().getAttribute('data-dsa-status')).toBe('reachable')
    expect(dot().querySelector('.bg-bear')).not.toBeNull()

    act(() => { qc.setQueryData(QK.dsaStatus, { reachable: false, detail: 'down' }) })
    expect(dot().getAttribute('data-dsa-status')).toBe('unreachable')
    expect(dot().querySelector('.bg-warning')).not.toBeNull()

    const dsaStatusFetches = fetchSpy.mock.calls.filter(c => String(c[0]).includes('/api/dsa/status'))
    expect(dsaStatusFetches).toHaveLength(0)
    act(() => { root.unmount() })
    root = createRoot(host)
  })

  it('R3 P3 回归①：路由 A 手动折叠组 → 切 B（不点折叠）→ 回 A，组自动重新展开而非旧态复活', () => {
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/watchlist']}>
          <Link to="/stock-picker" data-testid="goto-b-group">去 B</Link>
          <Link to="/watchlist" data-testid="goto-a-group">回 A</Link>
          <UxSceneNavTree tree={tree} />
        </MemoryRouter>,
      )
    })
    const groupBtn = () => host.querySelector('[data-scene-id="market"] button[aria-label$="工作区"]') as HTMLButtonElement
    expect(groupBtn().getAttribute('aria-expanded')).toBe('true')
    act(() => { groupBtn().click() })
    expect(groupBtn().getAttribute('aria-expanded')).toBe('false')

    act(() => { (host.querySelector('[data-testid="goto-b-group"]') as HTMLElement).click() })
    expect(host.querySelector('[data-scene-id="discover"]')).not.toBeNull()
    act(() => { (host.querySelector('[data-testid="goto-a-group"]') as HTMLElement).click() })

    expect(groupBtn().getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('a[data-ux-item-to="/watchlist"]')?.getAttribute('aria-current')).toBe('page')
  })

  it('R3 P3 回归②：路由 A 手动折叠「更多」→ 切 B（不点折叠）→ 回 A，「更多」自动重新展开且当前项可见高亮', () => {
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/backtest?tab=strategy']}>
          <Link to="/watchlist" data-testid="goto-b-more">去 B</Link>
          <Link to="/backtest?tab=strategy" data-testid="goto-a-more">回 A</Link>
          <UxSceneNavTree tree={tree} />
        </MemoryRouter>,
      )
    })
    const moreBtn = () => host.querySelector('[data-ux-more-for="review"]') as HTMLButtonElement
    expect(moreBtn().getAttribute('aria-expanded')).toBe('true')
    act(() => { moreBtn().click() })
    expect(moreBtn().getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('a[data-ux-item-to="/backtest?tab=strategy"]')).toBeNull()

    act(() => { (host.querySelector('[data-testid="goto-b-more"]') as HTMLElement).click() })
    act(() => { (host.querySelector('[data-testid="goto-a-more"]') as HTMLElement).click() })

    expect(moreBtn().getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('a[data-ux-item-to="/backtest?tab=strategy"]')?.getAttribute('aria-current')).toBe('page')
  })

  let DsaWorkspaceComponent: React.ComponentType | null = null

  beforeAll(async () => {
    const { initializeFrontendExtensions } = await import('@/extensions/bootstrap')
    const { getFrontendExtensionRoutes, finalizeFrontendExtensions } = await import('@/extensions/registry')
    const { CORE_ROUTE_PATHS } = await import('@/lib/coreRoutes')
    await initializeFrontendExtensions()
    finalizeFrontendExtensions(new Set(CORE_ROUTE_PATHS))
    DsaWorkspaceComponent = (getFrontendExtensionRoutes().find(r => r.path === '/dsa') as { component: React.ComponentType }).component
  }, 60_000)

  it('顺补行为测试：DSA 工作区收到非法 ?section=invalid 时回退渲染 dashboard 分区', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }))
    vi.stubGlobal('EventSource', class { close() {} addEventListener() {} removeEventListener() {} onmessage: null = null })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ detail: 'offline-test' }), { status: 503, headers: { 'Content-Type': 'application/json' } }))))
    expect(DsaWorkspaceComponent).not.toBeNull()
    const Workspace = DsaWorkspaceComponent!

    const renderSection = (entry: string) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      act(() => {
        root.render(
          <QueryClientProvider client={qc}>
            <MemoryRouter initialEntries={[entry]}>
              <Routes>
                <Route path="dsa" element={<Workspace />} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        )
      })
      return Array.from(host.querySelectorAll('button[data-dsa-section][aria-current="page"]')).map(b => b.getAttribute('data-dsa-section'))
    }

    expect(renderSection('/dsa?section=invalid')).toEqual(['dashboard'])
    expect(host.querySelector('button[data-dsa-section="dashboard"]')).not.toBeNull()

    act(() => { root.unmount() })
    root = createRoot(host)
    expect(renderSection('/dsa?section=etf')).toEqual(['etf'])
    act(() => { root.unmount() })
    root = createRoot(host)
  }, 15_000)
})

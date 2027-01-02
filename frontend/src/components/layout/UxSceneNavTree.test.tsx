// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildUxCommandAllowlist, buildUxSceneNavTree } from '@/lib/uxSceneNavTree'
import { UxSceneNavTree, type UxSceneNavTreeProps } from './UxSceneNavTree'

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

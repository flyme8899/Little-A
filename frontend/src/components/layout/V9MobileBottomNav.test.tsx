// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { V9MobileBottomNav, activeMobileBottomSlot } from './V9MobileBottomNav'
import { V9_DEFERRED_FEATURE_LABELS, S1_REGISTERED_ROUTE_PATHS } from '@/lib/uiV9WorkspaceMap'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function LocationProbe() {
  const loc = useLocation()
  return <output id="loc">{loc.pathname + loc.search}</output>
}

async function mountAt(entry: string, onExit = vi.fn(), onBeforeOpenMore?: () => void) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <V9MobileBottomNav onExitToClassic={onExit} onBeforeOpenMore={onBeforeOpenMore} />
        <LocationProbe />
      </MemoryRouter>,
    )
  })
  return onExit
}

function bottomNav() {
  return host.querySelector<HTMLElement>('[data-testid="v9-mobile-bottom-nav"]')!
}

describe('V9MobileBottomNav 33② 五槽定名/落点/激活与过滤', () => {
  it('5 槽固定顺序为 看板/资金/选股/盯盘/更多，前 4 槽直达精确目标且 min-h >= 36px', async () => {
    await mountAt('/')
    const nav = bottomNav()
    const slots = Array.from(nav.querySelectorAll('[data-slot]'))
    expect(slots.map(s => s.textContent?.trim())).toEqual(['看板', '资金', '选股', '盯盘', '更多'])
    const hrefs = slots.slice(0, 4).map(s => s.getAttribute('href'))
    expect(hrefs).toEqual(['/', '/fund-flow', '/stock-picker', '/monitor'])
    for (const s of slots) expect(s.getAttribute('class')).toContain('min-h-[48px]')
    expect(nav.getAttribute('class')).toContain('fixed')
    expect(nav.getAttribute('class')).toContain('pb-[env(safe-area-inset-bottom,0px)]')
    expect(nav.getAttribute('class')).toContain('md:hidden')
  })

  it('激活规则：仅精确 pathname 点亮前 4 槽，其余路径一律点亮「更多」', () => {
    expect(activeMobileBottomSlot('/')).toBe('board')
    expect(activeMobileBottomSlot('/fund-flow')).toBe('fund')
    expect(activeMobileBottomSlot('/stock-picker')).toBe('pick')
    expect(activeMobileBottomSlot('/monitor')).toBe('watch')
    for (const p of ['/dsa', '/screener', '/paper', '/settings', '/fund-flow/child']) {
      expect(activeMobileBottomSlot(p)).toBe('more')
    }
  })

  it('点击「资金」导航到 /fund-flow 并激活资金槽；「更多」抽屉仅含已接入路由、0 DEFER/0 系统诊断，支持一键回经典', async () => {
    const onExit = await mountAt('/dsa?section=etf')
    expect(bottomNav().querySelector('[data-slot="more"]')!.getAttribute('data-active')).toBe('true')

    const fundLink = bottomNav().querySelector<HTMLAnchorElement>('[data-slot="fund"]')!
    await act(async () => { fundLink.click() })
    expect(host.querySelector('#loc')!.textContent).toBe('/fund-flow')
    expect(bottomNav().querySelector('[data-slot="fund"]')!.getAttribute('data-active')).toBe('true')

    // 打开更多抽屉
    const moreBtn = bottomNav().querySelector<HTMLButtonElement>('[data-slot="more"]')!
    await act(async () => { moreBtn.click() })
    const dialog = host.querySelector('[role="dialog"][aria-label="更多工作区"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).not.toContain('系统诊断')
    for (const lbl of V9_DEFERRED_FEATURE_LABELS) expect(dialog.textContent).not.toContain(lbl)
    const links = Array.from(dialog.querySelectorAll('a[href]'))
    expect(links.length).toBe(48)
    for (const a of links) {
      expect(S1_REGISTERED_ROUTE_PATHS).toContain(a.getAttribute('href')!.split('?')[0])
    }

    // 抽屉内点击已接入入口跳转并自动关闭抽屉
    const target = links.find(a => a.textContent === '自选管理') ?? links[0]
    await act(async () => { (target as HTMLElement).click() })
    const expectedHref = target.getAttribute('href')!
    expect(host.querySelector('#loc')!.textContent).toBe(expectedHref)
    expect(host.querySelector('[role="dialog"]')).toBeNull()

    // 重新打开抽屉点击切回经典
    await act(async () => { moreBtn.click() })
    const exitInDrawer = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('切回经典导航'))!
    await act(async () => { exitInDrawer.click() })
    expect(onExit).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('点击「更多」打开抽屉前先触发 onBeforeOpenMore 关闭侧栏回调（互斥）', async () => {
    const onBeforeOpenMore = vi.fn()
    await mountAt('/', vi.fn(), onBeforeOpenMore)
    const moreBtn = bottomNav().querySelector<HTMLButtonElement>('[data-slot="more"]')!

    await act(async () => { moreBtn.click() })
    expect(onBeforeOpenMore).toHaveBeenCalledTimes(1)
    expect(moreBtn.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('#v9-more-drawer')).not.toBeNull()

    // 关闭「更多」不重复触发；再次打开再次先触发互斥回调
    await act(async () => { moreBtn.click() })
    expect(onBeforeOpenMore).toHaveBeenCalledTimes(1)
    expect(host.querySelector('#v9-more-drawer')).toBeNull()
    await act(async () => { moreBtn.click() })
    expect(onBeforeOpenMore).toHaveBeenCalledTimes(2)
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { createPortal } from 'react-dom'
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest'
import { OverlayRootProvider, useOverlayRoot } from './OverlayRootProvider'

function PortalProbe({ children }: { children: React.ReactNode }) {
  const root = useOverlayRoot()
  return root?.overlayContainer
    ? createPortal(children, root.overlayContainer)
    : <span data-testid="portal-pill">未挂载</span>
}

let host: HTMLDivElement | null = null
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true) })
afterEach(() => {
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
  host?.remove()
  host = null
})

describe('OverlayRootProvider Portal 主题同步防串主题', () => {
  it('ON 时 Portal 挂入 #la-overlay-root 且深浅切换实时同步；卸载后 0 残留', () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const render = (theme: 'dark' | 'light') => {
      act(() => {
        root.render(
          <OverlayRootProvider theme={theme} enabled={true}>
            <span data-la-shell="true" data-la-theme={theme}>主容器</span>
            <PortalProbe><span data-testid="portal-pill">浮层</span></PortalProbe>
          </OverlayRootProvider>,
        )
      })
    }
    render('dark')
    const overlay = document.getElementById('la-overlay-root')
    expect(overlay?.getAttribute('data-la-theme')).toBe('dark')
    expect(overlay?.querySelector('[data-testid="portal-pill"]')).not.toBeNull()
    expect(document.documentElement.hasAttribute('data-la-theme')).toBe(false)

    render('light')
    expect(overlay?.getAttribute('data-la-theme')).toBe('light')
    expect(host.querySelector('[data-la-shell="true"]')?.getAttribute('data-la-theme')).toBe('light')

    act(() => root.unmount())
    expect(document.getElementById('la-overlay-root')).toBeNull()
  })
})

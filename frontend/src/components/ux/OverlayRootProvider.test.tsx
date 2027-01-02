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

  it('宿主创建首帧即带 data-la-theme，深浅切换复用同一 DOM 节点，OFF↔ON 无残留且不改根节点', () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const insertAttrs: Array<string | null> = []
    const originalAppend = document.body.appendChild.bind(document.body)
    const appendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation(node => {
      if (node instanceof HTMLElement && node.id === 'la-overlay-root') {
        insertAttrs.push(node.getAttribute('data-la-theme'))
      }
      return originalAppend(node)
    })

    function FirstFrameProbe({ children }: { children: React.ReactNode }) {
      const ctx = useOverlayRoot()
      return ctx?.overlayContainer ? createPortal(children, ctx.overlayContainer) : <span>off</span>
    }

    const renderTree = (theme: 'dark' | 'light', enabled: boolean) => {
      act(() => {
        root.render(
          <OverlayRootProvider theme={theme} enabled={enabled}>
            <div data-la-shell="true" data-la-theme={enabled ? theme : undefined} data-testid="shell">壳</div>
            <FirstFrameProbe><button type="button" data-testid="overlay-btn">弹层按钮</button></FirstFrameProbe>
          </OverlayRootProvider>,
        )
      })
    }

    try {
      renderTree('dark', true)
      expect(insertAttrs).toEqual(['dark'])
    } finally {
      appendSpy.mockRestore()
    }
    const overlay = document.getElementById('la-overlay-root')
    expect(overlay).not.toBeNull()
    expect(overlay?.getAttribute('data-la-theme')).toBe('dark')
    expect(overlay?.querySelector('[data-testid="overlay-btn"]')).not.toBeNull()

    renderTree('light', true)
    expect(document.getElementById('la-overlay-root')).toBe(overlay)
    expect(overlay?.getAttribute('data-la-theme')).toBe('light')
    expect(host.querySelector('[data-testid="shell"]')?.getAttribute('data-la-theme')).toBe('light')

    renderTree('light', false)
    expect(document.getElementById('la-overlay-root')).toBeNull()
    expect(document.querySelectorAll('[data-la-theme]').length).toBe(0)

    renderTree('dark', true)
    expect(document.getElementById('la-overlay-root')?.getAttribute('data-la-theme')).toBe('dark')
    expect(document.documentElement.hasAttribute('data-la-theme')).toBe(false)

    act(() => root.unmount())
    expect(document.getElementById('la-overlay-root')).toBeNull()
    expect(document.querySelectorAll('[data-la-theme]').length).toBe(0)
  })
})

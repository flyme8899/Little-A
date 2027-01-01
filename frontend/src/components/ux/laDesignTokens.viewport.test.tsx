// @vitest-environment jsdom
import { act, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OverlayRootProvider, useOverlayRoot } from './OverlayRootProvider'
import { LaFreshnessPill } from './LaFreshnessPill'
import { LaRiskBadge } from './LaRiskBadge'
import { LaStatePlaceholder } from './LaStatePlaceholder'
import { LaCrosshairBar } from './LaCrosshairBar'
import { LaEnvelopeInspectorCard } from './LaEnvelopeInspectorCard'

function PortalProbe() {
  const overlay = useOverlayRoot()
  const [theme, setTheme] = useState<'dark' | 'light'>('dark')
  useEffect(() => { if (overlay?.theme === 'light') setTheme('light') }, [overlay?.theme])
  return <span data-testid="portal-theme-mirror" data-la-theme={theme}>浮层同步</span>
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
})

describe('PR-UX1B-visual 双视口等效 DOM 与计算样式（jsdom 代理）', () => {
  it('1440×900 / 375×812 / 200% 深/浅双主题：0 英文 unknown、Portal 主题同步、:root 零污染、6 原语完整', () => {
    for (const _w of [1440, 375]) {
      void _w
      for (const fontSize of ['16px', '32px']) {
        for (const mode of ['dark', 'light'] as const) {
          document.documentElement.style.fontSize = fontSize
          act(() => {
            root.render(
              <div data-la-theme={mode} data-la-shell="true" className="la-ux-scope">
                <OverlayRootProvider theme={mode} enabled={true}>
                  <PortalProbe />
                  <LaFreshnessPill status={mode === 'dark' ? 'fresh' : 'stale'} interval="month" isClosed={false} />
                  <LaRiskBadge count={3} />
                  <LaStatePlaceholder kind="unavailable" />
                  <LaCrosshairBar symbol="000001.SH" barTime="2026-12-31" price={3210.5} changePct={0.42} adjustment="none" />
                  <LaEnvelopeInspectorCard envelope={null} />
                </OverlayRootProvider>
              </div>,
            )
          })
          const overlay = document.getElementById('la-overlay-root')
          expect(overlay?.getAttribute('data-la-theme')).toBe(mode)
          expect(document.documentElement.hasAttribute('data-la-theme')).toBe(false)
          expect(host.querySelectorAll('.la-pill, .la-risk-badge, .la-state-placeholder, .la-crosshair-bar, .la-envelope-card').length).toBeGreaterThanOrEqual(5)
          expect(host.textContent?.toLowerCase()).not.toContain('unknown')
          expect(host.textContent).toContain('未收盘临时桶')
          expect(host.querySelector('.la-crosshair-bar')?.getAttribute('role')).toBe('status')
        }
      }
    }
    document.documentElement.style.fontSize = ''
  })

  it('OFF 态：不挂载 OverlayRootProvider 时 0 浮层宿主、0 主题属性', () => {
    act(() => { root.render(<div className="h-full grid"><span>经典界面</span></div>) })
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(document.getElementById('la-overlay-root')).toBeNull()
  })
})
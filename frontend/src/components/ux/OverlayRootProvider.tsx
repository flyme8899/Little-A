import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { LaThemeMode } from '@/lib/ux1bThemeFlag'

export const LA_OVERLAY_ROOT_ID = 'la-overlay-root'

export interface OverlayRootContextValue {
  readonly theme: LaThemeMode
  readonly overlayContainer: HTMLElement | null
}

const OverlayRootContext = createContext<OverlayRootContextValue | null>(null)

/** 供浮层组件读取当前主题作用域宿主；OFF 态返回 null（不创建任何 DOM）。 */
export function useOverlayRoot(): OverlayRootContextValue | null {
  return useContext(OverlayRootContext)
}

export interface OverlayRootProviderProps {
  readonly theme: LaThemeMode
  readonly children: ReactNode
}

/**
 * Wave UX-1B 浮层主题同步宿主（仅 ON 时挂载）。
 * OFF 时不挂载本 Provider，0 额外 DOM、0 主题属性写入。
 */
export function OverlayRootProvider({ theme, children }: OverlayRootProviderProps) {
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const containerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const host = document.createElement('div')
    host.id = LA_OVERLAY_ROOT_ID
    document.body.appendChild(host)
    containerRef.current = host
    setContainer(host)
    return () => {
      if (host.parentNode === document.body) {
        host.removeAttribute('data-la-theme')
        host.remove()
      }
      containerRef.current = null
      setContainer(null)
    }
  }, [])

  useEffect(() => {
    const host = containerRef.current
    if (!host) return
    host.setAttribute('data-la-theme', theme)
    document.querySelectorAll<HTMLElement>('[data-la-theme][data-la-shell="true"]').forEach(el => {
      if (el.getAttribute('data-la-theme') !== theme) el.setAttribute('data-la-theme', theme)
    })
    const syncFromHost = () => {
      const current = host.getAttribute('data-la-theme')
      if (current === 'dark' || current === 'light') {
        document.querySelectorAll<HTMLElement>('[data-la-theme][data-la-shell="true"]').forEach(el => {
          if (el.getAttribute('data-la-theme') !== current) el.setAttribute('data-la-theme', current)
        })
      }
    }
    host.addEventListener('la-theme-change', syncFromHost)
    return () => host.removeEventListener('la-theme-change', syncFromHost)
  }, [theme, container])

  return (
    <OverlayRootContext.Provider value={{ theme, overlayContainer: container }}>
      {children}
      {container && createPortal(
        <span className="la-sr-only" data-testid="la-overlay-theme-sync" data-la-theme={theme} />,
        container,
      )}
    </OverlayRootContext.Provider>
  )
}

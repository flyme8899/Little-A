import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { LaThemeMode } from '@/lib/ux1bThemeFlag'
import '@/styles/laThemeBridge.css'

export const LA_OVERLAY_ROOT_ID = 'la-overlay-root'

export interface OverlayRootContextValue {
  readonly theme: LaThemeMode
  readonly overlayContainer: HTMLElement | null
}

export const OverlayRootContext = createContext<OverlayRootContextValue | null>(null)

/** 供浮层组件读取当前主题作用域宿主；OFF 态返回 null（不创建任何 DOM）。 */
export function useOverlayRoot(): OverlayRootContextValue | null {
  return useContext(OverlayRootContext)
}

export interface OverlayRootProviderProps {
  readonly theme: LaThemeMode
  readonly enabled: boolean
  readonly children?: ReactNode
}

/**
 * Wave UX-1B 浮层主题同步宿主。
 *
 * ON 时在 body 末端挂载唯一 `#la-overlay-root[data-la-theme]`，
 * 并与主容器 `[data-la-theme]` 实时双向同步；OFF 时 0 额外 DOM、0 主题属性写入。
 */
export function OverlayRootProvider({ theme, enabled, children }: OverlayRootProviderProps) {
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const containerRef = useRef<HTMLElement | null>(null)
  const themeRef = useRef<LaThemeMode>(theme)
  themeRef.current = theme

  useEffect(() => {
    if (!enabled) return
    const host = document.createElement('div')
    host.id = LA_OVERLAY_ROOT_ID
    // 创建即写入主题属性，杜绝宿主入 DOM 后首帧无 [data-la-theme] 的无作用域窗口
    host.setAttribute('data-la-theme', themeRef.current)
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
  }, [enabled])

  useEffect(() => {
    const host = containerRef.current
    if (!enabled || !host) return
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
  }, [enabled, theme, container])

  return (
    <OverlayRootContext.Provider value={enabled ? { theme, overlayContainer: container } : null}>
      {children}
    </OverlayRootContext.Provider>
  )
}

/**
 * Wave UX-1B 主题子开关与深浅模式薄适配层（PR-UX4-1 收敛至 ux4PreviewStore 单一 Store）。
 *
 * - 默认 OFF；`?ux_preview=1` 作为预览种子派生 UX-1B ON，用户显式 OFF 严格优先；
 * - 保留全部对外导出签名；深浅模式与开关状态统一由 ux4PreviewStore 持有与派生。
 */
import { useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from './uiV9Flags'
import {
  readUx4ThemeKeyUrlParam,
  readUx4ThemeUrlParam,
  resolveUx4ThemeMode,
  resolveUx4ThemeUrlOverride,
  resolveUx4SubSwitchFromSearch,
  stripUx4ThemeParams,
  useUx4PreviewStore,
  useUx4StoreSelector,
  type Ux4PreviewSnapshot,
  type Ux4ThemeMode,
} from './ux4PreviewStore'

export const UX1B_THEME_LOCAL_STORAGE_KEY = 'tf-ux-1b-theme'
export const UX1B_THEME_MODE_LOCAL_STORAGE_KEY = 'tf-ux-1b-theme-mode'
export const UX1B_THEME_URL_PARAM = 'ux_theme'
export const UX1B_THEME_DEFAULT_ENABLED = false as const
export const UX1B_THEME_DEFAULT_MODE = 'dark' as const

export type LaThemeMode = Ux4ThemeMode

export function readUxThemeUrlParam(search: string): boolean | null {
  return readUx4ThemeUrlParam(search)
}

export function readUx1bThemeKeyUrlParam(search: string): boolean | null {
  return readUx4ThemeKeyUrlParam(search)
}

export function resolveUx1bExplicitSetting(
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean | null {
  const fromUrl = resolveUx4ThemeUrlOverride(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPref === '1') return true
  if (sessionPref === '0') return false
  if (localPref === '1') return true
  if (localPref === '0') return false
  return null
}

/** 显式 OFF 永久优先；无显式覆盖时由 master 预览种子派生（UX-4 规则 1）。 */
export function resolveUx1bThemeEnabled(
  masterEnabled: boolean,
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean {
  return resolveUx4SubSwitchFromSearch('ux1bTheme', search, localPref, sessionPref, masterEnabled)
}

export function resolveUx1bThemeMode(raw: string | null): LaThemeMode {
  return resolveUx4ThemeMode(raw)
}

export interface Ux1bThemeFlagState {
  readonly enabled: boolean
  readonly mode: LaThemeMode
  readonly enableTheme: () => void
  readonly disableTheme: () => void
  readonly setMode: (mode: LaThemeMode) => void
}

export function useUx1bThemeFlag(localStore: KVStoreLike | null): Ux1bThemeFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const store = useUx4PreviewStore(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const selectEnabled = useCallback((s: Ux4PreviewSnapshot) => s.ux1bTheme, [])
  const selectMode = useCallback((s: Ux4PreviewSnapshot) => s.themeMode, [])
  const enabled = useUx4StoreSelector(store, selectEnabled)
  const mode = useUx4StoreSelector(store, selectMode)

  const writeEnabled = useCallback((next: boolean) => {
    store.setSwitchEnabled('ux1bTheme', next)
    const loc = locationRef.current
    if (resolveUx4ThemeUrlOverride(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUx4ThemeParams(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [store, navigate])

  const enableTheme = useCallback(() => writeEnabled(true), [writeEnabled])
  const disableTheme = useCallback(() => writeEnabled(false), [writeEnabled])
  const setMode = useCallback((nextMode: LaThemeMode) => store.setThemeMode(nextMode), [store])

  return useMemo(
    () => ({ enabled, mode, enableTheme, disableTheme, setMode }),
    [enabled, mode, enableTheme, disableTheme, setMode],
  )
}

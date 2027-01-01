/**
 * Wave UX-1B 独立主题子开关 `tf-ux-1b-theme` 与深浅模式偏好。
 *
 * 默认严格 false；`?ux_preview=1` 仅提供预览资格，用户显式关闭永久优先。
 * 与 `tf-ui-v9-chart-workspace` 物理零耦合：不读取、不写入、不派生该键。
 */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  UX_MASTER_LOCAL_STORAGE_KEY,
  UX_MASTER_SESSION_PREVIEW_KEY,
  readUxMasterUrlParam,
} from './uxMasterPreviewFlag'
import {
  getRawStorageItem,
  trySetRawStorageItem,
} from './storage'
import type { KVStoreLike } from './uiV9Flags'

export const UX1B_THEME_LOCAL_STORAGE_KEY = 'tf-ux-1b-theme'
export const UX1B_THEME_MODE_LOCAL_STORAGE_KEY = 'tf-ux-1b-theme-mode'
export const UX1B_THEME_URL_PARAM = 'ux_theme'
export const UX1B_THEME_DEFAULT_ENABLED = false as const
export const UX1B_THEME_DEFAULT_MODE = 'dark' as const

export type LaThemeMode = 'dark' | 'light'

/** 严格读取单个合法 `ux_theme=1|0`；重复或非合法值返回 null（安全回落）。 */
export function readUxThemeUrlParam(search: string): boolean | null {
  const values = new URLSearchParams(search).getAll(UX1B_THEME_URL_PARAM)
  if (values.length !== 1) return null
  if (values[0] === '1') return true
  if (values[0] === '0') return false
  return null
}

/** 严格读取单个合法 `tf-ux-1b-theme=1|0` 查询覆盖；重复或非合法值返回 null。 */
export function readUx1bThemeKeyUrlParam(search: string): boolean | null {
  const values = new URLSearchParams(search).getAll(UX1B_THEME_LOCAL_STORAGE_KEY)
  if (values.length !== 1) return null
  if (values[0] === '1') return true
  if (values[0] === '0') return false
  return null
}

export function resolveUx1bExplicitSetting(
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean | null {
  const fromKeyUrl = readUx1bThemeKeyUrlParam(search)
  if (fromKeyUrl !== null) return fromKeyUrl
  const fromUrl = readUxThemeUrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPref === '1') return true
  if (sessionPref === '0') return false
  if (localPref === '1') return true
  if (localPref === '0') return false
  return null
}

/**
 * 有效开关纯函数：显式关闭永久优先；`?ux_preview=1` 仅提供预览资格，
 * 未显式开启 `tf-ux-1b-theme`（`?ux_theme=1` / `?tf-ux-1b-theme=1` / 存储 '1'）时默认严格 false。
 */
export function resolveUx1bThemeEnabled(
  masterEnabled: boolean,
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean {
  void masterEnabled
  const explicit = resolveUx1bExplicitSetting(search, localPref, sessionPref)
  if (explicit === false) return false
  if (explicit === true) return true
  return false
}

export function resolveUx1bThemeMode(raw: string | null): LaThemeMode {
  return raw === 'light' ? 'light' : UX1B_THEME_DEFAULT_MODE
}

function getStoreItem(store: KVStoreLike | null, key: string): string | null {
  try {
    return store ? store.getItem(key) : getRawStorageItem(key)
  } catch {
    return null
  }
}

function getSessionItem(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function setSessionItem(key: string, value: string): boolean {
  try {
    window.sessionStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function removeSessionItem(key: string): boolean {
  try {
    window.sessionStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

interface Ux1bThemeStoreState {
  version: number
  subscribers: Set<() => void>
  storageListener: ((e: StorageEvent) => void) | null
}

const ux1bThemeStoreMap = new WeakMap<KVStoreLike, Ux1bThemeStoreState>()
let nullStoreState: Ux1bThemeStoreState | null = null

function createState(): Ux1bThemeStoreState {
  return { version: 0, subscribers: new Set(), storageListener: null }
}

function getState(store: KVStoreLike | null): Ux1bThemeStoreState {
  if (!store) {
    if (!nullStoreState) nullStoreState = createState()
    return nullStoreState
  }
  let state = ux1bThemeStoreMap.get(store)
  if (!state) {
    state = createState()
    ux1bThemeStoreMap.set(store, state)
  }
  return state
}

function bump(state: Ux1bThemeStoreState): void {
  state.version += 1
  state.subscribers.forEach(cb => cb())
}

function subscribeState(state: Ux1bThemeStoreState, onChange: () => void): () => void {
  state.subscribers.add(onChange)
  if (!state.storageListener && typeof window !== 'undefined') {
    const onStorage = (e: StorageEvent) => {
      // 只监听本模块相关键与 master 键；绝不触碰其它子开关存储
      if (
        e.key === null
        || e.key === UX1B_THEME_LOCAL_STORAGE_KEY
        || e.key === UX1B_THEME_MODE_LOCAL_STORAGE_KEY
        || e.key === UX_MASTER_LOCAL_STORAGE_KEY
        || e.key === UX_MASTER_SESSION_PREVIEW_KEY
      ) {
        bump(state)
      }
    }
    state.storageListener = onStorage
    window.addEventListener('storage', onStorage)
  }
  return () => {
    state.subscribers.delete(onChange)
    if (state.subscribers.size === 0) {
      if (state.storageListener) {
        if (typeof window !== 'undefined') window.removeEventListener('storage', state.storageListener)
        state.storageListener = null
      }
      if (state === nullStoreState) nullStoreState = null
    }
  }
}

export interface Ux1bThemeFlagState {
  readonly enabled: boolean
  readonly mode: LaThemeMode
  readonly enableTheme: () => void
  readonly disableTheme: () => void
  readonly setMode: (mode: LaThemeMode) => void
}

function stripThemeParams(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(UX1B_THEME_URL_PARAM)
  next.delete(UX1B_THEME_LOCAL_STORAGE_KEY)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

export function useUx1bThemeFlag(localStore: KVStoreLike | null): Ux1bThemeFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const state = getState(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const getSnapshot = useMemo(() => {
    let cached: {
      version: number
      search: string
      localPref: string | null
      sessionPref: string | null
      modeRaw: string | null
      modeSessionRaw: string | null
      masterUrl: boolean | null
      masterEnabled: boolean
      snap: { enabled: boolean; mode: LaThemeMode }
    } | null = null
    return (): { enabled: boolean; mode: LaThemeMode } => {
      const search = locationRef.current.search
      const localPref = getStoreItem(localStore, UX1B_THEME_LOCAL_STORAGE_KEY)
      const sessionPref = getSessionItem(UX1B_THEME_LOCAL_STORAGE_KEY)
      const modeRaw = getStoreItem(localStore, UX1B_THEME_MODE_LOCAL_STORAGE_KEY)
      const modeSessionRaw = getSessionItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)
      const masterUrl = readUxMasterUrlParam(search)
      const masterEnabled = masterUrl !== null
        ? masterUrl
        : getSessionItem(UX_MASTER_SESSION_PREVIEW_KEY) === '1'
          ? true
          : getSessionItem(UX_MASTER_SESSION_PREVIEW_KEY) === '0'
            ? false
            : getStoreItem(localStore, UX_MASTER_LOCAL_STORAGE_KEY) === '1'
      const enabled = resolveUx1bThemeEnabled(masterEnabled, search, localPref, sessionPref)
      const mode = enabled ? resolveUx1bThemeMode(modeRaw ?? modeSessionRaw) : UX1B_THEME_DEFAULT_MODE
      if (
        cached
        && cached.version === state.version
        && cached.search === search
        && cached.localPref === localPref
        && cached.sessionPref === sessionPref
        && cached.modeRaw === modeRaw
        && cached.modeSessionRaw === modeSessionRaw
        && cached.masterUrl === masterUrl
        && cached.masterEnabled === masterEnabled
      ) {
        return cached.snap
      }
      const snap = { enabled, mode }
      cached = { version: state.version, search, localPref, sessionPref, modeRaw, modeSessionRaw, masterUrl, masterEnabled, snap }
      return snap
    }
  }, [localStore, state])

  const subscribe = useCallback((onStoreChange: () => void) => subscribeState(state, onStoreChange), [state])
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const writeEnabled = useCallback((next: boolean) => {
    let localOk: boolean
    try {
      if (localStore) {
        localStore.setItem(UX1B_THEME_LOCAL_STORAGE_KEY, next ? '1' : '0')
        localOk = true
      } else {
        localOk = trySetRawStorageItem(UX1B_THEME_LOCAL_STORAGE_KEY, next ? '1' : '0')
      }
    } catch {
      localOk = false
    }
    if (localOk) removeSessionItem(UX1B_THEME_LOCAL_STORAGE_KEY)
    else setSessionItem(UX1B_THEME_LOCAL_STORAGE_KEY, next ? '1' : '0')
    bump(state)
    const loc = locationRef.current
    if (readUxThemeUrlParam(loc.search) !== null || readUx1bThemeKeyUrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripThemeParams(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, state, navigate])

  const enableTheme = useCallback(() => writeEnabled(true), [writeEnabled])
  const disableTheme = useCallback(() => writeEnabled(false), [writeEnabled])
  const setMode = useCallback((mode: LaThemeMode) => {
    if (!snap.enabled) return
    let localOk: boolean
    try {
      if (localStore) {
        localStore.setItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY, mode)
        localOk = true
      } else {
        localOk = trySetRawStorageItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY, mode)
      }
    } catch {
      localOk = false
    }
    if (localOk) removeSessionItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)
    else setSessionItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY, mode)
    bump(state)
  }, [localStore, snap.enabled, state])

  return { enabled: snap.enabled, mode: snap.mode, enableTheme, disableTheme, setMode }
}

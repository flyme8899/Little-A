/**
 * Wave UX-2 个股决策抽屉独立子开关 `tf-ux-2-decision-drawer`（默认严格 false）。
 *
 * 铁律：
 * - 0 耦合 `tf-ux-1b-theme` / `tf-ui-v9-chart-workspace` / `tf-ux-preview`：不读取、不写入、不派生；
 * - URL `?ux_drawer=1|0`（或 `tf-ux-2-decision-drawer=1|0`）最高优先；存储读取优先级 session ?? local；
 * - 显式关闭永久优先于 `?ux_preview=1`；sessionStorage 读写失败回退内存会话态与 localStorage；
 * - 默认 OFF 时 0 存储写入、0 DOM、0 请求。
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { getRawStorageItem, trySetRawStorageItem } from './storage'
import type { KVStoreLike } from './uiV9Flags'

export const UX_DECISION_DRAWER_LOCAL_STORAGE_KEY = 'tf-ux-2-decision-drawer'
export const UX_DECISION_DRAWER_URL_PARAM = 'ux_drawer'
export const UX_DECISION_DRAWER_DEFAULT_ENABLED = false as const

function singleFlagParam(search: string, name: string): boolean | null {
  const values = new URLSearchParams(search).getAll(name)
  if (values.length !== 1) return null
  if (values[0] === '1') return true
  if (values[0] === '0') return false
  return null
}

export function readUxDrawerUrlParam(search: string): boolean | null {
  return singleFlagParam(search, UX_DECISION_DRAWER_URL_PARAM)
}

export function readUxDecisionDrawerKeyUrlParam(search: string): boolean | null {
  return singleFlagParam(search, UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)
}

/** URL 显式参数 > session ?? local > 默认 false；显式 false 永远不被预览资格覆盖。 */
export function resolveUxDecisionDrawerUrlOverride(search: string): boolean | null {
  const fromKeyUrl = readUxDecisionDrawerKeyUrlParam(search)
  const fromUrl = readUxDrawerUrlParam(search)
  // 显式关闭永久优先：两个 URL 参数任一显式为 0 即为 false。
  if (fromKeyUrl === false || fromUrl === false) return false
  if (fromKeyUrl === true || fromUrl === true) return true
  return null
}

export function resolveUxDecisionDrawerEnabled(
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean {
  const fromUrl = resolveUxDecisionDrawerUrlOverride(search)
  if (fromUrl !== null) return fromUrl
  const sessionVal = sessionPref === '1' ? true : sessionPref === '0' ? false : null
  if (sessionVal !== null) return sessionVal
  if (localPref === '1') return true
  if (localPref === '0') return false
  return UX_DECISION_DRAWER_DEFAULT_ENABLED
}

function stripUxDecisionDrawerParams(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(UX_DECISION_DRAWER_URL_PARAM)
  next.delete(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

interface UxDrawerStoreState {
  version: number
  subscribers: Set<() => void>
  storageListener: ((e: StorageEvent) => void) | null
  /** sessionStorage 写失败或读取失败时的本会话内存回退（'1' | '0' | null） */
  sessionFallback: string | null
}

function createState(): UxDrawerStoreState {
  return { version: 0, subscribers: new Set(), storageListener: null, sessionFallback: null }
}

const storeMap = new WeakMap<KVStoreLike, UxDrawerStoreState>()
let nullStoreState: UxDrawerStoreState | null = null

function getState(store: KVStoreLike | null): UxDrawerStoreState {
  if (!store) {
    if (!nullStoreState) nullStoreState = createState()
    return nullStoreState
  }
  let state = storeMap.get(store)
  if (!state) {
    state = createState()
    storeMap.set(store, state)
  }
  return state
}

function bump(state: UxDrawerStoreState): void {
  state.version += 1
  state.subscribers.forEach(cb => cb())
}

function readSessionRaw(): { value: string | null; readable: boolean } {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return { value: null, readable: false }
    return { value: window.sessionStorage.getItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY), readable: true }
  } catch {
    return { value: null, readable: false }
  }
}

function writeSessionRaw(value: string): boolean {
  try {
    window.sessionStorage.setItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY, value)
    return true
  } catch {
    return false
  }
}

function removeSessionRaw(): boolean {
  try {
    window.sessionStorage.removeItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

function getLocalItem(store: KVStoreLike | null): string | null {
  try {
    return store ? store.getItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY) : getRawStorageItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)
  } catch {
    return null
  }
}

function setLocalItem(store: KVStoreLike | null, value: string): boolean {
  try {
    if (store) {
      store.setItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY, value)
      return true
    }
    return trySetRawStorageItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY, value)
  } catch {
    return false
  }
}

function subscribeState(state: UxDrawerStoreState, onChange: () => void): () => void {
  state.subscribers.add(onChange)
  if (!state.storageListener && typeof window !== 'undefined') {
    state.storageListener = (e: StorageEvent) => {
      if (e.key === null || e.key === UX_DECISION_DRAWER_LOCAL_STORAGE_KEY) {
        state.sessionFallback = null
        bump(state)
      }
    }
    window.addEventListener('storage', state.storageListener)
  }
  return () => {
    state.subscribers.delete(onChange)
    if (state.subscribers.size === 0) {
      if (state.storageListener && typeof window !== 'undefined') {
        window.removeEventListener('storage', state.storageListener)
        state.storageListener = null
      }
      if (state === nullStoreState) nullStoreState = null
    }
  }
}

export interface UxDecisionDrawerFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly setEnabled: (next: boolean) => void
  readonly enableDrawer: () => void
  readonly disableDrawer: () => void
}

export function useUxDecisionDrawerFlag(localStore: KVStoreLike | null): UxDecisionDrawerFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const state = getState(localStore)
  const searchRef = useRef(location.search)
  searchRef.current = location.search
  const locationRef = useRef(location)
  locationRef.current = location

  const getSnapshot = useMemo(() => {
    let cached: {
      version: number
      search: string
      localPref: string | null
      sessionRaw: string | null
      sessionReadable: boolean
      fallback: string | null
      snap: { enabled: boolean }
    } | null = null
    return (): { enabled: boolean } => {
      const search = searchRef.current
      const localPref = getLocalItem(localStore)
      const session = readSessionRaw()
      const effectiveSession = session.value !== null ? session.value : state.sessionFallback
      if (
        cached
        && cached.version === state.version
        && cached.search === search
        && cached.localPref === localPref
        && cached.sessionRaw === session.value
        && cached.sessionReadable === session.readable
        && cached.fallback === effectiveSession
      ) {
        return cached.snap
      }
      const snap = {
        enabled: resolveUxDecisionDrawerEnabled(search, localPref, effectiveSession),
      }
      cached = {
        version: state.version,
        search,
        localPref,
        sessionRaw: session.value,
        sessionReadable: session.readable,
        fallback: effectiveSession,
        snap,
      }
      return snap
    }
  }, [localStore, state])

  const subscribe = useCallback((onChange: () => void) => subscribeState(state, onChange), [state])
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    const urlVal = resolveUxDecisionDrawerUrlOverride(location.search)
    if (urlVal === null) return
    const ok = writeSessionRaw(urlVal ? '1' : '0')
    state.sessionFallback = ok ? null : (urlVal ? '1' : '0')
    bump(state)
  }, [location.search, state])

  const setEnabled = useCallback((next: boolean) => {
    const raw = next ? '1' : '0'
    const localOk = setLocalItem(localStore, raw)
    if (localOk) {
      // 写 local 成功即清 session 残留，确保同源其它标签页收到 storage 事件后不被旧 session 遮蔽。
      if (!removeSessionRaw()) writeSessionRaw(raw)
      state.sessionFallback = null
    } else {
      const sessionOk = writeSessionRaw(raw)
      state.sessionFallback = sessionOk ? null : raw
    }
    bump(state)
    const loc = locationRef.current
    if (readUxDrawerUrlParam(loc.search) !== null || readUxDecisionDrawerKeyUrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUxDecisionDrawerParams(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, state, navigate])

  const enableDrawer = useCallback(() => setEnabled(true), [setEnabled])
  const disableDrawer = useCallback(() => setEnabled(false), [setEnabled])

  return {
    enabled: snap.enabled,
    isUrlPreview: readUxDrawerUrlParam(location.search) !== null || readUxDecisionDrawerKeyUrlParam(location.search) !== null,
    setEnabled,
    enableDrawer,
    disableDrawer,
  }
}

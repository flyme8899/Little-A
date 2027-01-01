/**
 * Wave UX-3 今日驾驶舱与盘后复盘卡片独立子开关 `tf-ux-3-cockpit-briefing`（默认严格 false）。
 *
 * 铁律：
 * - 0 耦合 `tf-ux-1b-theme` / `tf-ux-2-decision-drawer` / `ux_preview`：不读取、不写入、不派生；
 * - URL `?ux_cockpit=1|0` 或 `?tf-ux-3-cockpit-briefing=1|0`：任意位置显式 `'0'` 永久优先压过 `'1'`；
 * - 默认 OFF 与 URL 覆盖均 0 存储写入（不写 sessionStorage 预览、不写 localStorage）；
 * - `setEnabled` 显式切换：localStorage 写成功立即清 sessionStorage 残留以激活跨标签 `storage` 同步，
 *   写失败安全回落 sessionStorage / 内存态不崩。
 */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from './uiV9Flags'

export const UX3_COCKPIT_LOCAL_STORAGE_KEY = 'tf-ux-3-cockpit-briefing'
export const UX3_COCKPIT_URL_PARAM = 'ux_cockpit'
export const UX3_COCKPIT_DEFAULT_ENABLED = false as const

const URL_PARAM_NAMES = [UX3_COCKPIT_URL_PARAM, UX3_COCKPIT_LOCAL_STORAGE_KEY] as const

/** URL 覆盖：两参数全部取值中任一 `'0'` 即 false；无 `'0'` 但有 `'1'` 则 true；其余 null。 */
export function resolveUx3CockpitUrlOverride(search: string): boolean | null {
  const params = new URLSearchParams(search)
  const allValues: string[] = []
  for (const name of URL_PARAM_NAMES) {
    for (const v of params.getAll(name)) allValues.push(v)
  }
  if (allValues.includes('0')) return false
  if (allValues.includes('1')) return true
  return null
}

/** URL 显式覆盖 > session ?? local > 默认 false；`ux_preview` 等其它开关绝不参与。 */
export function resolveUx3CockpitEnabled(
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean {
  const fromUrl = resolveUx3CockpitUrlOverride(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPref === '1') return true
  if (sessionPref === '0') return false
  if (localPref === '1') return true
  if (localPref === '0') return false
  return UX3_COCKPIT_DEFAULT_ENABLED
}

function stripUx3Params(search: string): string {
  const next = new URLSearchParams(search)
  for (const name of URL_PARAM_NAMES) next.delete(name)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

interface Ux3FlagStoreState {
  version: number
  subscribers: Set<() => void>
  storageListener: ((e: StorageEvent) => void) | null
  sessionFallback: string | null
}

function createState(): Ux3FlagStoreState {
  return { version: 0, subscribers: new Set(), storageListener: null, sessionFallback: null }
}

const storeMap = new WeakMap<KVStoreLike, Ux3FlagStoreState>()
let nullStoreState: Ux3FlagStoreState | null = null

function getState(store: KVStoreLike | null): Ux3FlagStoreState {
  if (!store) {
    if (!nullStoreState) nullStoreState = createState()
    return nullStoreState
  }
  let s = storeMap.get(store)
  if (!s) {
    s = createState()
    storeMap.set(store, s)
  }
  return s
}

function bump(state: Ux3FlagStoreState): void {
  state.version += 1
  state.subscribers.forEach(cb => cb())
}

function readLocalItem(store: KVStoreLike | null): string | null {
  if (!store) return null
  try {
    return store.getItem(UX3_COCKPIT_LOCAL_STORAGE_KEY)
  } catch {
    return null
  }
}

function readSessionRaw(): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null
    return window.sessionStorage.getItem(UX3_COCKPIT_LOCAL_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeSessionRaw(value: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return false
    window.sessionStorage.setItem(UX3_COCKPIT_LOCAL_STORAGE_KEY, value)
    return true
  } catch {
    return false
  }
}

function removeSessionRaw(): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return true
    window.sessionStorage.removeItem(UX3_COCKPIT_LOCAL_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

function subscribeState(state: Ux3FlagStoreState, onChange: () => void): () => void {
  state.subscribers.add(onChange)
  if (state.subscribers.size === 1 && typeof window !== 'undefined') {
    state.storageListener = (e: StorageEvent) => {
      if (e.key === UX3_COCKPIT_LOCAL_STORAGE_KEY || e.key === null) {
        // 跨标签 localStorage 变化后清本标签 session 残留，避免旧 session 遮蔽新 local 值。
        removeSessionRaw()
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

export interface Ux3CockpitFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly setEnabled: (next: boolean) => void
}

export function useUx3CockpitFlag(localStore: KVStoreLike | null): Ux3CockpitFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const state = getState(localStore)
  const searchRef = useRef(location.search)
  searchRef.current = location.search
  const locationRef = useRef(location)
  locationRef.current = location

  const getSnapshot = useMemo(() => {
    let cached: { version: number; search: string; localPref: string | null; effectiveSession: string | null; value: boolean } | null = null
    return (): boolean => {
      const search = searchRef.current
      const localPref = readLocalItem(localStore)
      const sessionRaw = readSessionRaw()
      const effectiveSession = sessionRaw !== null ? sessionRaw : state.sessionFallback
      if (
        cached
        && cached.version === state.version
        && cached.search === search
        && cached.localPref === localPref
        && cached.effectiveSession === effectiveSession
      ) {
        return cached.value
      }
      const value = resolveUx3CockpitEnabled(search, localPref, effectiveSession)
      cached = { version: state.version, search, localPref, effectiveSession, value }
      return value
    }
  }, [localStore, state])

  const enabled = useSyncExternalStore(
    useCallback((onChange: () => void) => subscribeState(state, onChange), [state]),
    getSnapshot,
    getSnapshot,
  )

  const setEnabled = useCallback((next: boolean) => {
    const raw = next ? '1' : '0'
    let localOk = false
    if (localStore) {
      try {
        localStore.setItem(UX3_COCKPIT_LOCAL_STORAGE_KEY, raw)
        localOk = true
      } catch {
        localOk = false
      }
    }
    if (localOk) {
      if (!removeSessionRaw()) writeSessionRaw(raw)
      state.sessionFallback = null
    } else if (writeSessionRaw(raw)) {
      state.sessionFallback = null
    } else {
      state.sessionFallback = raw
    }
    bump(state)
    const loc = locationRef.current
    if (resolveUx3CockpitUrlOverride(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUx3Params(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, state, navigate])

  return { enabled, isUrlPreview: resolveUx3CockpitUrlOverride(location.search) !== null, setEnabled }
}

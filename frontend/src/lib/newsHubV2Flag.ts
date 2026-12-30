import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from './uiV9Flags'

export const NEWS_HUB_V2_LOCAL_STORAGE_KEY = 'tf-ui-v9-news-hub-v2'
export const NEWS_HUB_V2_SESSION_PREVIEW_KEY = 'tf-ui-v9-news-hub-v2-tab-preview'
export const NEWS_HUB_V2_URL_PARAM = 'news_hub_v2'

export function readNewsHubV2UrlParam(search: string): boolean | null {
  const raw = new URLSearchParams(search).get(NEWS_HUB_V2_URL_PARAM)
  if (raw === null) return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'on') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'off') return false
  return null
}

export function resolveNewsHubV2Enabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readNewsHubV2UrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

function readSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

function removeSessionPreview(): void {
  try {
    window.sessionStorage.removeItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY)
  } catch {
    // 会话存储不可用时静默降级
  }
}

export function stripNewsHubV2Params(search: string, pathname = '/news-hub-v2', keepTab = false): string {
  const next = new URLSearchParams(search)
  next.delete(NEWS_HUB_V2_URL_PARAM)
  if (pathname === '/news-hub-v2' && !keepTab) next.delete('tab')
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

export function safeResolveNewsHubV2Enabled(search: string, localStore: KVStoreLike | null): boolean {
  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(NEWS_HUB_V2_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  return resolveNewsHubV2Enabled(search, localPref, readSessionPreview())
}

interface NewsHubV2StoreState {
  version: number
  memoryFallback: boolean | null
  readFailed: boolean
  writeFailed: boolean
  storageUnavailable: boolean
  subscribers: Set<() => void>
  storageListener: ((e: StorageEvent) => void) | null
}

const storeMap = new WeakMap<KVStoreLike, NewsHubV2StoreState>()
let nullStoreState: NewsHubV2StoreState | null = null

function createStoreState(): NewsHubV2StoreState {
  return {
    version: 0,
    memoryFallback: null,
    readFailed: false,
    writeFailed: false,
    storageUnavailable: false,
    subscribers: new Set(),
    storageListener: null,
  }
}

function getStoreState(store: KVStoreLike | null): NewsHubV2StoreState {
  if (!store) {
    if (!nullStoreState) nullStoreState = createStoreState()
    return nullStoreState
  }
  let st = storeMap.get(store)
  if (!st) {
    st = createStoreState()
    storeMap.set(store, st)
  }
  return st
}

function bumpStoreVersion(st: NewsHubV2StoreState): void {
  st.version += 1
  st.subscribers.forEach(cb => cb())
}

function readLocalPrefForState(store: KVStoreLike | null, st: NewsHubV2StoreState): string | null {
  if (!store) return null
  const prevUnavailable = st.storageUnavailable
  try {
    const val = store.getItem(NEWS_HUB_V2_LOCAL_STORAGE_KEY)
    if (st.readFailed) st.readFailed = false
    if (st.subscribers.size === 0) st.writeFailed = false
    const nextUnavailable = st.readFailed || st.writeFailed
    st.storageUnavailable = nextUnavailable
    if (prevUnavailable && !nextUnavailable) {
      queueMicrotask(() => bumpStoreVersion(st))
    }
    return val
  } catch {
    st.readFailed = true
    st.storageUnavailable = true
    if (!prevUnavailable) {
      queueMicrotask(() => bumpStoreVersion(st))
    }
    return null
  }
}

function makeSnapshotGetter(store: KVStoreLike | null, st: NewsHubV2StoreState, getSearch: () => string) {
  let cached: {
    version: number
    search: string
    sessionPreview: string | null
    snap: { enabled: boolean; localStorageUnavailable: boolean }
  } | null = null
  return () => {
    const search = getSearch()
    const localPref = readLocalPrefForState(store, st)
    const sessionPreview = readSessionPreview()
    if (
      cached
      && cached.version === st.version
      && cached.search === search
      && cached.sessionPreview === sessionPreview
      && cached.snap.localStorageUnavailable === st.storageUnavailable
    ) {
      return cached.snap
    }
    let enabled = resolveNewsHubV2Enabled(search, localPref, sessionPreview)
    if (readNewsHubV2UrlParam(search) === null && st.memoryFallback !== null) {
      enabled = st.memoryFallback
    }
    const snap = { enabled, localStorageUnavailable: st.storageUnavailable }
    cached = { version: st.version, search, sessionPreview, snap }
    return snap
  }
}

export function useNewsHubV2Flag(localStore: KVStoreLike | null): {
  enabled: boolean
  isUrlPreview: boolean
  localStorageUnavailable: boolean
  enableNewsHubV2: () => void
  disableNewsHubV2: () => void
} {
  const location = useLocation()
  const navigate = useNavigate()
  const st = getStoreState(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const getSnapshot = useMemo(
    () => makeSnapshotGetter(localStore, st, () => locationRef.current.search),
    [localStore, st],
  )

  const subscribe = useCallback((onStoreChange: () => void) => {
    st.subscribers.add(onStoreChange)
    if (st.subscribers.size === 1 && typeof window !== 'undefined') {
      const onStorage = (e: StorageEvent) => {
        if (e.key === null || e.key === NEWS_HUB_V2_LOCAL_STORAGE_KEY) {
          st.memoryFallback = null
          removeSessionPreview()
          bumpStoreVersion(st)
        }
      }
      st.storageListener = onStorage
      window.addEventListener('storage', onStorage)
    }
    return () => {
      st.subscribers.delete(onStoreChange)
      if (st.subscribers.size === 0) {
        if (st.storageListener) {
          window.removeEventListener('storage', st.storageListener)
          st.storageListener = null
        }
        st.memoryFallback = null
        st.readFailed = false
        st.writeFailed = false
        st.storageUnavailable = false
        if (st === nullStoreState) nullStoreState = null
      }
    }
  }, [st])

  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    const urlVal = readNewsHubV2UrlParam(location.search)
    if (urlVal !== null) {
      st.memoryFallback = writeSessionPreview(urlVal ? '1' : '0') ? null : urlVal
    }
  }, [location.search, st])

  const enableNewsHubV2 = useCallback(() => {
    let localOk = localStore !== null
    try {
      localStore?.setItem(NEWS_HUB_V2_LOCAL_STORAGE_KEY, '1')
    } catch {
      localOk = false
    }
    if (localOk) removeSessionPreview()
    const sessionOk = localOk ? true : writeSessionPreview('1')
    st.writeFailed = !localOk
    if (localOk) st.readFailed = false
    st.storageUnavailable = st.readFailed || st.writeFailed
    st.memoryFallback = sessionOk ? null : true
    bumpStoreVersion(st)
    const loc = locationRef.current
    if (readNewsHubV2UrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripNewsHubV2Params(loc.search, loc.pathname, true), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, st, navigate])

  const disableNewsHubV2 = useCallback(() => {
    let localOk = localStore !== null
    try {
      localStore?.setItem(NEWS_HUB_V2_LOCAL_STORAGE_KEY, '0')
    } catch {
      localOk = false
    }
    if (localOk) removeSessionPreview()
    const sessionOk = localOk ? true : writeSessionPreview('0')
    st.writeFailed = !localOk
    if (localOk) st.readFailed = false
    st.storageUnavailable = st.readFailed || st.writeFailed
    st.memoryFallback = sessionOk ? null : false
    bumpStoreVersion(st)
    const loc = locationRef.current
    navigate(
      { pathname: loc.pathname, search: stripNewsHubV2Params(loc.search, loc.pathname, false), hash: loc.hash },
      { replace: true },
    )
  }, [localStore, st, navigate])

  return {
    enabled: snap.enabled,
    isUrlPreview: readNewsHubV2UrlParam(location.search) !== null,
    localStorageUnavailable: snap.localStorageUnavailable,
    enableNewsHubV2,
    disableNewsHubV2,
  }
}

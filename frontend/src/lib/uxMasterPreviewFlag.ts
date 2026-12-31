import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  ETF_CENTER_LOCAL_STORAGE_KEY,
  ETF_CENTER_SESSION_PREVIEW_KEY,
  PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY,
  PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY,
  V9_NAV_LOCAL_STORAGE_KEY,
  V9_NAV_SESSION_PREVIEW_KEY,
  readEtfCenterUrlParam,
  readPaperGuardUrlParam,
  readV9UrlParam,
  type KVStoreLike,
} from './uiV9Flags'
import {
  EVIDENCE_CARD_LOCAL_STORAGE_KEY,
  EVIDENCE_CARD_SESSION_PREVIEW_KEY,
  readEvidenceCardUrlParam,
} from './evidenceCardFlag'
import {
  NEWS_HUB_V2_LOCAL_STORAGE_KEY,
  NEWS_HUB_V2_SESSION_PREVIEW_KEY,
  readNewsHubV2UrlParam,
} from './newsHubV2Flag'
import {
  V9_FLOW_LOCAL_STORAGE_KEY,
  V9_FLOW_SESSION_PREVIEW_KEY,
  readV9FlowUrlParam,
} from './v9FlowFlag'

/**
 * Wave UX-0 独立 master UX 体验预览总控开关（默认严格 false）。
 *
 * - 优先级：合法 URL `?ux_preview=1|0` > sessionStorage 预览 > localStorage 持久化 > false。
 * - localStorage 仅通过注入的 KVStoreLike 读写（遵守 ESLint 集中存储规则）；sessionStorage 仅放本标签页预览。
 * - 只读派生串联 6 大已合入能力：绝不写入子开关自身存储，用户针对子开关的显式关闭优先于 master 派生开启。
 * - 与 `tf-ui-v9-chart-workspace`（图表工作区）完全独立：本模块不读取、不写入、不派生该开关。
 */
export const UX_MASTER_LOCAL_STORAGE_KEY = 'tf-ux-master-preview'
export const UX_MASTER_SESSION_PREVIEW_KEY = 'tf-ux-master-preview-tab-preview'
export const UX_MASTER_URL_PARAM = 'ux_preview'
export const UX_MASTER_DEFAULT_ENABLED = false as const

/** 严格读取单个合法 `ux_preview` 值：重复参数或非 `'1'/'0'` 一律返回 null（安全回落）。 */
export function readUxMasterUrlParam(search: string): boolean | null {
  const values = new URLSearchParams(search).getAll(UX_MASTER_URL_PARAM)
  if (values.length !== 1) return null
  if (values[0] === '1') return true
  if (values[0] === '0') return false
  return null
}

/** 纯函数优先级：合法 URL > sessionStorage 预览 > localStorage > 默认 false。 */
export function resolveUxMasterEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readUxMasterUrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

export function safeResolveUxMasterEnabled(search: string, localStore: KVStoreLike | null): boolean {
  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(UX_MASTER_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let sessionPreview: string | null = null
  try {
    sessionPreview = window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)
  } catch {
    sessionPreview = null
  }
  return resolveUxMasterEnabled(search, localPref, sessionPreview)
}

/** 仅剥离 ux_preview 参数，保留 pathname 之外其它 query 与 hash。 */
export function stripUxMasterParam(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(UX_MASTER_URL_PARAM)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

function readMasterSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeMasterSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(UX_MASTER_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

function removeMasterSessionPreview(): boolean {
  try {
    window.sessionStorage.removeItem(UX_MASTER_SESSION_PREVIEW_KEY)
    return true
  } catch {
    return false
  }
}

interface UxMasterStoreState {
  version: number
  memoryFallback: boolean | null
  readFailed: boolean
  writeFailed: boolean
  storageUnavailable: boolean
  sessionPreviewSuppressed: boolean
  subscribers: Set<() => void>
  storageListener: ((e: StorageEvent) => void) | null
}

const uxMasterStoreMap = new WeakMap<KVStoreLike, UxMasterStoreState>()
let nullUxMasterStoreState: UxMasterStoreState | null = null

function createUxMasterStoreState(): UxMasterStoreState {
  return {
    version: 0,
    memoryFallback: null,
    readFailed: false,
    writeFailed: false,
    storageUnavailable: false,
    sessionPreviewSuppressed: false,
    subscribers: new Set(),
    storageListener: null,
  }
}

function getUxMasterStoreState(store: KVStoreLike | null): UxMasterStoreState {
  if (!store) {
    if (!nullUxMasterStoreState) nullUxMasterStoreState = createUxMasterStoreState()
    return nullUxMasterStoreState
  }
  let state = uxMasterStoreMap.get(store)
  if (!state) {
    state = createUxMasterStoreState()
    uxMasterStoreMap.set(store, state)
  }
  return state
}

function bumpUxMasterStoreVersion(state: UxMasterStoreState): void {
  state.version += 1
  state.subscribers.forEach(callback => callback())
}

function readMasterLocalPrefForState(store: KVStoreLike | null, state: UxMasterStoreState): string | null {
  if (!store) return null
  const prevUnavailable = state.storageUnavailable
  try {
    const value = store.getItem(UX_MASTER_LOCAL_STORAGE_KEY)
    if (state.readFailed) state.readFailed = false
    if (state.subscribers.size === 0) state.writeFailed = false
    const nextUnavailable = state.readFailed || state.writeFailed
    state.storageUnavailable = nextUnavailable
    if (prevUnavailable && !nextUnavailable) queueMicrotask(() => bumpUxMasterStoreVersion(state))
    return value
  } catch {
    state.readFailed = true
    state.storageUnavailable = true
    if (!prevUnavailable) queueMicrotask(() => bumpUxMasterStoreVersion(state))
    return null
  }
}

interface UxMasterSnapshot {
  enabled: boolean
  localStorageUnavailable: boolean
}

function makeUxMasterSnapshotGetter(
  store: KVStoreLike | null,
  state: UxMasterStoreState,
  getSearch: () => string,
) {
  let cached: {
    version: number
    search: string
    localPref: string | null
    sessionPreview: string | null
    memoryFallback: boolean | null
    unavailable: boolean
    snap: UxMasterSnapshot
  } | null = null
  return (): UxMasterSnapshot => {
    const search = getSearch()
    const localPref = readMasterLocalPrefForState(store, state)
    const sessionPreview = state.sessionPreviewSuppressed ? null : readMasterSessionPreview()
    let enabled = resolveUxMasterEnabled(search, localPref, sessionPreview)
    const memoryFallback = state.memoryFallback
    if (readUxMasterUrlParam(search) === null && memoryFallback !== null) {
      enabled = memoryFallback
    }
    const unavailable = state.storageUnavailable
    if (
      cached
      && cached.version === state.version
      && cached.search === search
      && cached.localPref === localPref
      && cached.sessionPreview === sessionPreview
      && cached.memoryFallback === memoryFallback
      && cached.unavailable === unavailable
    ) {
      return cached.snap
    }
    const snap: UxMasterSnapshot = { enabled, localStorageUnavailable: unavailable }
    cached = { version: state.version, search, localPref, sessionPreview, memoryFallback, unavailable, snap }
    return snap
  }
}

export interface UxMasterPreviewFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly localStorageUnavailable: boolean
  readonly enableUxPreview: () => void
  readonly disableUxPreview: () => void
}

export function useUxMasterPreviewFlag(localStore: KVStoreLike | null): UxMasterPreviewFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const state = getUxMasterStoreState(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const getSnapshot = useMemo(
    () => makeUxMasterSnapshotGetter(localStore, state, () => locationRef.current.search),
    [localStore, state],
  )

  const subscribe = useCallback((onStoreChange: () => void) => {
    state.subscribers.add(onStoreChange)
    if (state.subscribers.size === 1 && typeof window !== 'undefined') {
      const onStorage = (e: StorageEvent) => {
        if (e.key === null || e.key === UX_MASTER_LOCAL_STORAGE_KEY) {
          state.memoryFallback = null
          state.sessionPreviewSuppressed = !removeMasterSessionPreview()
          bumpUxMasterStoreVersion(state)
        }
      }
      state.storageListener = onStorage
      window.addEventListener('storage', onStorage)
    }
    return () => {
      state.subscribers.delete(onStoreChange)
      if (state.subscribers.size === 0) {
        if (state.storageListener) {
          window.removeEventListener('storage', state.storageListener)
          state.storageListener = null
        }
        if (state === nullUxMasterStoreState) {
          state.memoryFallback = null
          state.readFailed = false
          state.writeFailed = false
          state.storageUnavailable = false
          state.sessionPreviewSuppressed = false
          nullUxMasterStoreState = null
        }
      }
    }
  }, [state])

  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    const urlVal = readUxMasterUrlParam(location.search)
    if (urlVal !== null) {
      const written = writeMasterSessionPreview(urlVal ? '1' : '0')
      if (written) state.sessionPreviewSuppressed = false
      state.memoryFallback = written ? null : urlVal
      bumpUxMasterStoreVersion(state)
    }
  }, [location.search, state])

  const setEnabled = useCallback((next: boolean) => {
    let localOk = localStore !== null
    try {
      localStore?.setItem(UX_MASTER_LOCAL_STORAGE_KEY, next ? '1' : '0')
    } catch {
      localOk = false
    }
    let sessionOk: boolean
    if (localOk) {
      state.sessionPreviewSuppressed = !removeMasterSessionPreview()
      sessionOk = true
    } else {
      sessionOk = writeMasterSessionPreview(next ? '1' : '0')
      if (sessionOk) state.sessionPreviewSuppressed = false
    }
    state.writeFailed = !localOk
    if (localOk) state.readFailed = false
    state.storageUnavailable = state.readFailed || state.writeFailed
    state.memoryFallback = sessionOk ? null : next
    bumpUxMasterStoreVersion(state)
    const loc = locationRef.current
    if (readUxMasterUrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUxMasterParam(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, state, navigate])

  const enableUxPreview = useCallback(() => setEnabled(true), [setEnabled])
  const disableUxPreview = useCallback(() => setEnabled(false), [setEnabled])

  return {
    enabled: snap.enabled,
    isUrlPreview: readUxMasterUrlParam(location.search) !== null,
    localStorageUnavailable: snap.localStorageUnavailable,
    enableUxPreview,
    disableUxPreview,
  }
}

// ===== 6 大已合入能力的只读派生串联（零覆写子开关存储） =====

export type UxSubCapabilityKey = 's1Nav' | 'evidenceCard' | 'etfCenter' | 'paperGuard' | 'newsHubV2' | 'v9Flow'

interface SubCapabilityDescriptor {
  readonly localKey: string
  readonly sessionKey: string
  readonly readUrl: (search: string) => boolean | null
}

export const UX_SUB_CAPABILITY_DESCRIPTORS: Readonly<Record<UxSubCapabilityKey, SubCapabilityDescriptor>> = {
  s1Nav: { localKey: V9_NAV_LOCAL_STORAGE_KEY, sessionKey: V9_NAV_SESSION_PREVIEW_KEY, readUrl: readV9UrlParam },
  evidenceCard: {
    localKey: EVIDENCE_CARD_LOCAL_STORAGE_KEY,
    sessionKey: EVIDENCE_CARD_SESSION_PREVIEW_KEY,
    readUrl: readEvidenceCardUrlParam,
  },
  etfCenter: {
    localKey: ETF_CENTER_LOCAL_STORAGE_KEY,
    sessionKey: ETF_CENTER_SESSION_PREVIEW_KEY,
    readUrl: readEtfCenterUrlParam,
  },
  paperGuard: {
    localKey: PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY,
    sessionKey: PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY,
    readUrl: readPaperGuardUrlParam,
  },
  newsHubV2: {
    localKey: NEWS_HUB_V2_LOCAL_STORAGE_KEY,
    sessionKey: NEWS_HUB_V2_SESSION_PREVIEW_KEY,
    readUrl: readNewsHubV2UrlParam,
  },
  v9Flow: { localKey: V9_FLOW_LOCAL_STORAGE_KEY, sessionKey: V9_FLOW_SESSION_PREVIEW_KEY, readUrl: readV9FlowUrlParam },
}

/**
 * 读取用户对某子开关的显式设置（URL > sessionStorage > localStorage 最高优先级有效值）：
 * 返回 `true`（显式开）、`false`（显式关）或 `null`（从未显式设置）。存储异常安全降级为继续向下读取。
 */
export function readExplicitSubFlagSetting(
  key: UxSubCapabilityKey,
  search: string,
  localStore: KVStoreLike | null,
): boolean | null {
  const desc = UX_SUB_CAPABILITY_DESCRIPTORS[key]
  try {
    const fromUrl = desc.readUrl(search)
    if (fromUrl !== null) return fromUrl
  } catch { /* 非法查询串忽略 */ }
  let sessionPref: string | null = null
  try {
    sessionPref = window.sessionStorage.getItem(desc.sessionKey)
  } catch {
    sessionPref = null
  }
  if (sessionPref === '1') return true
  if (sessionPref === '0') return false
  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(desc.localKey) : null
  } catch {
    localPref = null
  }
  if (localPref === '1') return true
  if (localPref === '0') return false
  return null
}

/**
 * 只读派生真值表：
 * - master OFF：完全沿用子开关既有解析结果 ownEnabled；
 * - master ON：用户对该子开关显式设置为 false 时仍为 false（显式关闭优先），其余一律派生开启 true。
 */
export function resolveUxDerivedSubFlagEnabled(
  masterEnabled: boolean,
  ownEnabled: boolean,
  explicitSubFlagSetting: boolean | null,
): boolean {
  if (!masterEnabled) return ownEnabled
  if (explicitSubFlagSetting === false) return false
  // 显式为 true 或未设置时均由 master 派生开启（ownEnabled 为 true 时同样开启）
  return true
}

function subscribeDerivedFlags(state: UxMasterStoreState, onChange: () => void): () => void {
  state.subscribers.add(onChange)
  const onWindowStorage = () => onChange()
  if (typeof window !== 'undefined') window.addEventListener('storage', onWindowStorage)
  return () => {
    state.subscribers.delete(onChange)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onWindowStorage)
  }
}

/** 非破坏性派生 hook：不调用子开关写入函数，只根据 master 与显式设置实时计算有效开关值。 */
export function useUxDerivedSubFlagEnabled(
  key: UxSubCapabilityKey,
  ownEnabled: boolean,
  localStore: KVStoreLike | null,
): boolean {
  const location = useLocation()
  const state = getUxMasterStoreState(localStore)
  const storeRef = useRef(localStore)
  storeRef.current = localStore
  const searchRef = useRef(location.search)
  searchRef.current = location.search
  const keyRef = useRef(key)
  keyRef.current = key

  const getMasterSnapshot = useMemo(
    () => makeUxMasterSnapshotGetter(localStore, state, () => searchRef.current),
    [localStore, state],
  )

  const getSnapshot = useCallback(
    () => {
      const masterSnap = getMasterSnapshot().enabled
      const explicit = readExplicitSubFlagSetting(keyRef.current, searchRef.current, storeRef.current)
      return resolveUxDerivedSubFlagEnabled(masterSnap, ownEnabled, explicit)
    },
    [getMasterSnapshot, ownEnabled],
  )

  const subscribe = useCallback(
    (onChange: () => void) => subscribeDerivedFlags(state, onChange),
    [state],
  )

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Wave UX-0 独立 master UX 体验预览总控开关薄适配层（PR-UX4-1 收敛至 ux4PreviewStore 单一 Store）。
 *
 * - 保留全部对外导出签名；master 开关状态与订阅统一委托 `ux4PreviewStore`；
 * - 6 大 V9 子能力（s1Nav / evidenceCard / etfCenter / paperGuard / newsHubV2 / v9Flow）保持既有
 *   只读派生串联语义：绝不写入子开关自身存储，用户对子开关显式关闭优先于 master 派生。
 */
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
import {
  UX4_MASTER_LOCAL_STORAGE_KEY,
  UX4_MASTER_SESSION_PREVIEW_KEY,
  UX4_MASTER_URL_PARAM,
  getUx4PreviewStore,
  readUx4MasterUrlParam,
  resolveUx4MasterEnabled,
  stripUx4MasterParam,
  useUx4PreviewStore,
  useUx4StoreSelector,
} from './ux4PreviewStore'

export const UX_MASTER_LOCAL_STORAGE_KEY = UX4_MASTER_LOCAL_STORAGE_KEY
export const UX_MASTER_SESSION_PREVIEW_KEY = UX4_MASTER_SESSION_PREVIEW_KEY
export const UX_MASTER_URL_PARAM = UX4_MASTER_URL_PARAM
export const UX_MASTER_DEFAULT_ENABLED = false as const

export function readUxMasterUrlParam(search: string): boolean | null {
  return readUx4MasterUrlParam(search)
}

export function resolveUxMasterEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  return resolveUx4MasterEnabled(search, localPref, sessionPreview)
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
  return resolveUx4MasterEnabled(search, localPref, sessionPreview)
}

export function stripUxMasterParam(search: string): string {
  return stripUx4MasterParam(search)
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
  const store = useUx4PreviewStore(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const selectEnabled = useCallback((s: { master: boolean }) => s.master, [])
  const selectUnavailable = useCallback((s: { localStorageUnavailable: boolean }) => s.localStorageUnavailable, [])
  const enabled = useUx4StoreSelector(store, selectEnabled)
  const localStorageUnavailable = useUx4StoreSelector(store, selectUnavailable)

  const setEnabled = useCallback((next: boolean) => {
    store.setSwitchEnabled('master', next)
    const loc = locationRef.current
    if (readUxMasterUrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUxMasterParam(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [store, navigate])

  const enableUxPreview = useCallback(() => setEnabled(true), [setEnabled])
  const disableUxPreview = useCallback(() => setEnabled(false), [setEnabled])

  return useMemo(
    () => ({
      enabled,
      isUrlPreview: readUxMasterUrlParam(location.search) !== null,
      localStorageUnavailable,
      enableUxPreview,
      disableUxPreview,
    }),
    [enabled, location.search, localStorageUnavailable, enableUxPreview, disableUxPreview],
  )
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

export function resolveUxDerivedSubFlagEnabled(
  masterEnabled: boolean,
  ownEnabled: boolean,
  explicitSubFlagSetting: boolean | null,
): boolean {
  if (!masterEnabled) return ownEnabled
  if (explicitSubFlagSetting === false) return false
  return true
}

export function useUxDerivedSubFlagEnabled(
  key: UxSubCapabilityKey,
  ownEnabled: boolean,
  localStore: KVStoreLike | null,
): boolean {
  const location = useLocation()
  const store = useMemo(() => getUx4PreviewStore(localStore), [localStore])
  const searchRef = useRef(location.search)
  searchRef.current = location.search
  const keyRef = useRef(key)
  keyRef.current = key
  const storeRef = useRef(localStore)
  storeRef.current = localStore
  store.setSearch(location.search)
  useEffect(() => {
    store.syncUrlSeed(location.search)
  }, [store, location.search])

  const getSnapshot = useMemo(() => {
    let last: boolean | undefined
    let hasLast = false
    return (): boolean => {
      const masterEnabled = store.getSnapshot().master
      const explicit = readExplicitSubFlagSetting(keyRef.current, searchRef.current, storeRef.current)
      const next = resolveUxDerivedSubFlagEnabled(masterEnabled, ownEnabled, explicit)
      if (hasLast && last === next) return next
      hasLast = true
      last = next
      return next
    }
  }, [store, ownEnabled])

  const subscribe = useCallback((onChange: () => void) => store.subscribe(onChange), [store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

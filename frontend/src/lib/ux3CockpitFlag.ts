/**
 * Wave UX-3 今日驾驶舱与盘后复盘卡片开关薄适配层（PR-UX4-1 收敛至 ux4PreviewStore 单一 Store）。
 *
 * - 保留全部对外常量、纯函数与 `useUx3CockpitFlag(localStore)` 导出签名；
 * - `?ux_preview=1` 作为预览种子在无显式覆盖时派生 ON；显式 URL 0 / 用户显式 OFF 永久优先。
 */
import { useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from './uiV9Flags'
import {
  resolveUx4CockpitUrlOverride,
  resolveUx4SubSwitchFromSearch,
  stripUx4CockpitParams,
  useUx4PreviewStore,
  useUx4StoreSelector,
  type Ux4PreviewSnapshot,
} from './ux4PreviewStore'

export const UX3_COCKPIT_LOCAL_STORAGE_KEY = 'tf-ux-3-cockpit-briefing'
export const UX3_COCKPIT_URL_PARAM = 'ux_cockpit'
export const UX3_COCKPIT_DEFAULT_ENABLED = false as const

export function resolveUx3CockpitUrlOverride(search: string): boolean | null {
  return resolveUx4CockpitUrlOverride(search)
}

export function resolveUx3CockpitEnabled(
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean {
  return resolveUx4SubSwitchFromSearch('ux3Cockpit', search, localPref, sessionPref)
}

export interface Ux3CockpitFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly setEnabled: (next: boolean) => void
}

export function useUx3CockpitFlag(localStore: KVStoreLike | null): Ux3CockpitFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const store = useUx4PreviewStore(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const selectEnabled = useCallback((s: Ux4PreviewSnapshot) => s.ux3Cockpit, [])
  const enabled = useUx4StoreSelector(store, selectEnabled)

  const setEnabled = useCallback((next: boolean) => {
    store.setSwitchEnabled('ux3Cockpit', next)
    const loc = locationRef.current
    if (resolveUx3CockpitUrlOverride(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUx4CockpitParams(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [store, navigate])

  return useMemo(
    () => ({ enabled, isUrlPreview: resolveUx3CockpitUrlOverride(location.search) !== null, setEnabled }),
    [enabled, location.search, setEnabled],
  )
}

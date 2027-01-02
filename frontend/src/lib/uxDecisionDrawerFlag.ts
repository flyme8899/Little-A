/**
 * Wave UX-2 个股决策抽屉开关薄适配层（PR-UX4-1 收敛至 ux4PreviewStore 单一 Store）。
 *
 * - 保留全部对外常量、纯函数与 `useUxDecisionDrawerFlag(localStore)` 导出签名；
 * - `?ux_preview=1` 作为预览种子在无显式覆盖时派生 ON；显式 URL 0 / 用户显式 OFF 永久优先。
 */
import { useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from './uiV9Flags'
import {
  readUx4DrawerKeyUrlParam,
  readUx4DrawerUrlParam,
  resolveUx4DrawerUrlOverride,
  resolveUx4SubSwitchFromSearch,
  stripUx4DrawerParams,
  useUx4PreviewStore,
  useUx4StoreSelector,
  type Ux4PreviewSnapshot,
} from './ux4PreviewStore'

export const UX_DECISION_DRAWER_LOCAL_STORAGE_KEY = 'tf-ux-2-decision-drawer'
export const UX_DECISION_DRAWER_URL_PARAM = 'ux_drawer'
export const UX_DECISION_DRAWER_DEFAULT_ENABLED = false as const

export function readUxDrawerUrlParam(search: string): boolean | null {
  return readUx4DrawerUrlParam(search)
}

export function readUxDecisionDrawerKeyUrlParam(search: string): boolean | null {
  return readUx4DrawerKeyUrlParam(search)
}

export function resolveUxDecisionDrawerUrlOverride(search: string): boolean | null {
  return resolveUx4DrawerUrlOverride(search)
}

export function resolveUxDecisionDrawerEnabled(
  search: string,
  localPref: string | null,
  sessionPref: string | null,
): boolean {
  return resolveUx4SubSwitchFromSearch('ux2DecisionDrawer', search, localPref, sessionPref)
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
  const store = useUx4PreviewStore(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const selectEnabled = useCallback((s: Ux4PreviewSnapshot) => s.ux2DecisionDrawer, [])
  const enabled = useUx4StoreSelector(store, selectEnabled)

  const setEnabled = useCallback((next: boolean) => {
    store.setSwitchEnabled('ux2DecisionDrawer', next)
    const loc = locationRef.current
    if (readUxDrawerUrlParam(loc.search) !== null || readUxDecisionDrawerKeyUrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUx4DrawerParams(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [store, navigate])

  const enableDrawer = useCallback(() => setEnabled(true), [setEnabled])
  const disableDrawer = useCallback(() => setEnabled(false), [setEnabled])

  return useMemo(
    () => ({
      enabled,
      isUrlPreview: readUxDrawerUrlParam(location.search) !== null || readUxDecisionDrawerKeyUrlParam(location.search) !== null,
      setEnabled,
      enableDrawer,
      disableDrawer,
    }),
    [enabled, location.search, setEnabled, enableDrawer, disableDrawer],
  )
}

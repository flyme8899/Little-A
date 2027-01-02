/**
 * UX-1C 图表工作区开关薄适配层（PR-UX4-1 收敛至 ux4PreviewStore 单一 Store）。
 *
 * - `?ux_preview=1` 作为预览种子在无显式覆盖时派生 ON；显式 `chart_workspace=0` / local `0` 严格优先；
 * - 显式 enable/disable 写 localStorage（经注入 KVStoreLike）并同步版本化显式覆盖，剥离 UX-1C URL 参数；
 * - 保留 `Ux1cChartWorkspaceFlagState` 与 `useUx1cChartWorkspaceFlag(localStore)` 签名兼容。
 */
import { useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from '@/lib/chartV9Flag'
import { readUx1cWorkspaceUrlParam, stripUx1cWorkspaceParams } from '@/lib/ux1cChartWorkspace'
import { useUx4PreviewStore, useUx4StoreSelector, type Ux4PreviewSnapshot } from './ux4PreviewStore'

export interface Ux1cChartWorkspaceFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly enableWorkspace: () => void
  readonly disableWorkspace: () => void
}

export function useUx1cChartWorkspaceFlag(localStore: KVStoreLike | null): Ux1cChartWorkspaceFlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const store = useUx4PreviewStore(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const selectEnabled = useCallback((s: Ux4PreviewSnapshot) => s.ux1cChartWorkspace, [])
  const enabled = useUx4StoreSelector(store, selectEnabled)

  const applyAndStrip = useCallback((next: boolean) => {
    store.setSwitchEnabled('ux1cChartWorkspace', next)
    const loc = locationRef.current
    if (readUx1cWorkspaceUrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripUx1cWorkspaceParams(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [store, navigate])

  const enableWorkspace = useCallback(() => applyAndStrip(true), [applyAndStrip])
  const disableWorkspace = useCallback(() => applyAndStrip(false), [applyAndStrip])

  return useMemo(
    () => ({
      enabled,
      isUrlPreview: readUx1cWorkspaceUrlParam(location.search) !== null,
      enableWorkspace,
      disableWorkspace,
    }),
    [enabled, location.search, enableWorkspace, disableWorkspace],
  )
}

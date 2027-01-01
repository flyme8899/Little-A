/**
 * Wave UX-1C 图表工作区开关（复用既有独立开关 `tf-ui-v9-chart-workspace`，默认严格 OFF）。
 *
 * 设计（不改动 `chartV9Flag.ts` 既有行为与测试）：
 * - 持久化 / sessionStorage 预览 / 跨标签 storage 同步完全复用 `useChartV9Flag` 的状态机；
 * - URL 层在既有 `chart_ws=1|0` 之上额外支持显式 `?chart_workspace=1|0` 与
 *   `?tf-ui-v9-chart-workspace=1|0`；任意参数显式 `0` 永久优先（压过 `1`、session、local）；
 * - `?ux_preview=1` 与 `tf-ux-1b-theme` 与本开关完全独立：本模块绝不读取、不写入、不派生它们
 *   （`ux_preview` 串联的 6 大能力不含图表工作区）；
 * - OFF 态物理四零：本开关不挂载任何组件、不发任何请求、不写任何存储（读写仅在显式
 *   enable/disable 调用时发生），经典页面零回归。
 */
import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  CHART_V9_LOCAL_STORAGE_KEY,
  CHART_V9_SESSION_PREVIEW_KEY,
  useChartV9Flag,
  type KVStoreLike,
} from '@/lib/chartV9Flag'
import {
  readUx1cWorkspaceUrlParam,
  resolveUx1cChartWorkspaceEnabled,
  stripUx1cWorkspaceParams,
} from '@/lib/ux1cChartWorkspace'

function readLocalPrefSafe(localStore: KVStoreLike | null): string | null {
  try {
    return localStore ? localStore.getItem(CHART_V9_LOCAL_STORAGE_KEY) : null
  } catch {
    return null
  }
}

function readSessionPreviewSafe(): string | null {
  try {
    return window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

export interface Ux1cChartWorkspaceFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly enableWorkspace: () => void
  readonly disableWorkspace: () => void
}

/** UX-1C 图表工作区开关 hook：持久化复用 chartV9Flag 状态机，URL 解析扩展两个显式参数。 */
export function useUx1cChartWorkspaceFlag(localStore: KVStoreLike | null): Ux1cChartWorkspaceFlagState {
  const base = useChartV9Flag(localStore)
  const location = useLocation()
  const navigate = useNavigate()

  // 每次渲染直接解析（不缓存）：base（useSyncExternalStore + storage 事件）触发重渲染时，
  // 跨标签写入的 localStorage 新值立即生效，不因 useMemo 依赖不变而读到旧值
  const enabled = resolveUx1cChartWorkspaceEnabled(
    location.search,
    readLocalPrefSafe(localStore),
    readSessionPreviewSafe(),
  )

  // URL 带显式 UX-1C 参数时，enable/disable 后与 base 的 chart_ws 剥离一致地剥离 UX-1C 参数
  const setLocation = useCallback((next: boolean) => {
    if (readUx1cWorkspaceUrlParam(location.search) !== null) {
      navigate(
        { pathname: location.pathname, search: stripUx1cWorkspaceParams(location.search), hash: location.hash },
        { replace: true },
      )
    }
    void next
  }, [location.pathname, location.search, location.hash, navigate])

  // 显式 enable/disable 与 base 状态机对齐（写 local 成功清 session 预览，写失败回落 session）
  const enableWorkspace = useCallback(() => {
    base.enableChartV9()
    setLocation(true)
  }, [base, setLocation])

  const disableWorkspace = useCallback(() => {
    base.disableChartV9()
    setLocation(false)
  }, [base, setLocation])

  return {
    enabled,
    isUrlPreview: readUx1cWorkspaceUrlParam(location.search) !== null,
    enableWorkspace,
    disableWorkspace,
  }
}

/**
 * Wave UX-1C 图表工作区开关（复用既有独立开关 `tf-ui-v9-chart-workspace`，默认严格 OFF）。
 *
 * 设计（不改动 `chartV9Flag.ts` 既有行为与测试）：
 * - enabled 完全复用 `useChartV9Flag` 的 base.enabled（含 memoryFallback /
 *   sessionPreviewSuppressed / 跨标签 storage 同步 / 存储异常降级全套状态机）；
 * - URL 层仅做显式覆盖：chart_workspace / tf-ui-v9-chart-workspace / chart_ws 三参数
 *   任一显式 `0` → false（永久优先）；全部无 `0` 且任一合法 `1` → true；否则原样返回
 *   base.enabled（0 改 chartV9Flag.ts）；
 * - `?ux_preview=1` 与 `tf-ux-1b-theme` 与本开关完全独立：本模块绝不读取、不写入、不派生它们
 *   （`ux_preview` 串联的 6 大能力不含图表工作区）；
 * - OFF 态物理四零：本开关不挂载任何组件、不发任何请求、不写任何存储（读写仅在显式
 *   enable/disable 调用时发生），经典页面零回归。
 */
import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useChartV9Flag, type KVStoreLike } from '@/lib/chartV9Flag'
import { readUx1cWorkspaceUrlParam, stripUx1cWorkspaceParams } from '@/lib/ux1cChartWorkspace'

export interface Ux1cChartWorkspaceFlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly enableWorkspace: () => void
  readonly disableWorkspace: () => void
}

/**
 * UX-1C 图表工作区开关 hook：enabled = URL 显式覆盖 ?? base.enabled。
 * base（useSyncExternalStore + storage 事件）触发重渲染时跨标签新值立即生效。
 */
export function useUx1cChartWorkspaceFlag(localStore: KVStoreLike | null): Ux1cChartWorkspaceFlagState {
  const base = useChartV9Flag(localStore)
  const location = useLocation()
  const navigate = useNavigate()

  const urlOverride = readUx1cWorkspaceUrlParam(location.search)
  const enabled = urlOverride !== null ? urlOverride : base.enabled

  // URL 带显式 UX-1C 参数时，enable/disable 后与 base 的 chart_ws 剥离一致地剥离
  // 全部 UX-1C 参数与 chart_ws（避免旧 location.search 把刚剥掉的参数写回 URL）
  const setLocation = useCallback(() => {
    if (readUx1cWorkspaceUrlParam(location.search) !== null) {
      navigate(
        { pathname: location.pathname, search: stripUx1cWorkspaceParams(location.search), hash: location.hash },
        { replace: true },
      )
    }
  }, [location.pathname, location.search, location.hash, navigate])

  // 显式 enable/disable 与 base 状态机对齐（写 local 成功清 session 预览，写失败回落 session）
  const enableWorkspace = useCallback(() => {
    base.enableChartV9()
    setLocation()
  }, [base, setLocation])

  const disableWorkspace = useCallback(() => {
    base.disableChartV9()
    setLocation()
  }, [base, setLocation])

  return {
    enabled,
    isUrlPreview: readUx1cWorkspaceUrlParam(location.search) !== null,
    enableWorkspace,
    disableWorkspace,
  }
}

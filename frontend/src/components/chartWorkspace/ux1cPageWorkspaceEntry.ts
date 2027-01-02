/**
 * PR-UX4-4 页面顶层入口门（StockAnalysis / Indices 共用，纯前端只读）。
 *
 * 吸收交接反例：两页原先把入口写死为 `readUx1cWorkspaceUrlParam(search) !== null`，
 * 导致只带 `?ux_preview=1` 或本地/会话已有有效预览记录时进不去工作区。
 *
 * 入口判定（任一命中即进入 WorkspaceGate，由 `useUx1cChartWorkspaceFlag` 按单一 Store 优先级裁决
 * `用户显式子开关 OFF > 用户显式 ON > master 预览种子 > 经典默认 OFF`）：
 * 1. URL 含 `chart_workspace` / `tf-ui-v9-chart-workspace` / `chart_ws`（含显式 `0`：进门后由开关严格回退经典）；
 * 2. URL 含 `ux_preview`（master 预览种子参数）；
 * 3. localStorage / sessionStorage 已有有效预览 / 工作区开启记录：
 *    - 版本化记录 `la-ux4-preview-prefs`（schema/version 合法且 master=true 或 overrides.ux1cChartWorkspace=true）；
 *    - master 显式键 `tf-ux-master-preview` = '1'（local）或 `tf-ux-master-preview-tab-preview` = '1'（session 切页保态）。
 *
 * 默认 OFF 物理零读取红线：本模块**绝不读取** `tf-ui-v9-chart-workspace` /
 * `tf-ui-v9-chart-workspace-tab-preview`（`chartV9EntriesOffContract` 锁定的 chart 开关键），
 * 因此无任何预览 / 图表入口的默认 OFF 页面 0 chart 键读取、0 存储写入、0 新挂载、0 额外请求。
 */
import { useMemo } from 'react'
import { getRawStorageItem } from '@/lib/storage'
import { readUx1cWorkspaceUrlParam, type Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'
import {
  UX4_MASTER_LOCAL_STORAGE_KEY,
  UX4_MASTER_SESSION_PREVIEW_KEY,
  UX4_MASTER_URL_PARAM,
  UX4_PREVIEW_PREFS_STORAGE_KEY,
  parseUx4VersionedPrefs,
} from '@/lib/ux4PreviewStore'

/** 工作区周期写入的独立 URL 参数（chart_state_v1 的 `interval` 严格枚举 day|1m，禁写入 week/month）。 */
export const UX1C_WORKSPACE_INTERVAL_URL_PARAM = 'chart_interval'

const UX1C_WORKSPACE_INTERVALS: readonly Ux1cWorkspaceInterval[] = [
  '1m', '5m', '15m', '60m', 'day', 'week', 'month',
]

function safeSessionGet(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSearch(search: string): string {
  if (!search) return ''
  return search.startsWith('?') ? search : `?${search}`
}

/**
 * 纯函数入口判定（可注入本地读取器以便单测；默认走 @/lib/storage 集中封装）。
 * 只读 0 写入：不触碰 chart 开关键、不写任何存储。
 */
export function resolveUx1cPageWorkspaceEntry(
  search: string,
  readLocalItem: (key: string) => string | null = getRawStorageItem,
  readSessionItem: (key: string) => string | null = safeSessionGet,
): boolean {
  // 1) UX-1C 图表工作区 URL 显式参数（1 或 0 都进 WorkspaceGate；=0 由开关严格回退经典）
  if (readUx1cWorkspaceUrlParam(search) !== null) return true

  // 2) UX-4 统一预览种子参数（?ux_preview=1 / 0）
  try {
    if (new URLSearchParams(safeSearch(search)).has(UX4_MASTER_URL_PARAM)) return true
  } catch {
    // 非法 search 安全忽略
  }

  // 3) 版本化预览记录（合法 schema/version 且 master 或 UX-1C 子开关为 ON）
  try {
    const prefs = parseUx4VersionedPrefs(readLocalItem(UX4_PREVIEW_PREFS_STORAGE_KEY))
    if (prefs && (prefs.master === true || prefs.overrides.ux1cChartWorkspace === true)) return true
  } catch {
    // 脏值安全降级
  }

  // 4) master 显式键（local 显式开启 / session 跨页保态）
  try {
    if (readLocalItem(UX4_MASTER_LOCAL_STORAGE_KEY) === '1') return true
  } catch {
    // 存储不可用安全降级
  }
  try {
    if (readSessionItem(UX4_MASTER_SESSION_PREVIEW_KEY) === '1') return true
  } catch {
    // 存储不可用安全降级
  }
  return false
}

/** React 接入：按 location.search 缓存入口判定（同一 search 只探测一次，0 重复存储读）。 */
export function useUx1cPageWorkspaceEntry(search: string): boolean {
  return useMemo(() => resolveUx1cPageWorkspaceEntry(search), [search])
}

/** 读取工作区周期 URL 参数（严格 7 周期枚举，非法值忽略回落 day）。 */
export function readUx1cWorkspaceIntervalFromSearch(search: string): Ux1cWorkspaceInterval | null {
  try {
    const raw = new URLSearchParams(safeSearch(search)).get(UX1C_WORKSPACE_INTERVAL_URL_PARAM)
    if (raw && (UX1C_WORKSPACE_INTERVALS as readonly string[]).includes(raw)) {
      return raw as Ux1cWorkspaceInterval
    }
  } catch {
    // ignore
  }
  return null
}

export interface Ux1cPageWorkspaceUrlContext {
  readonly symbol?: string | null
  readonly asOf?: string | null
  readonly shareAsofMode?: 'display_compat' | 'strict_pit' | null
  readonly adjustment?: 'none' | 'forward'
  readonly interval?: Ux1cWorkspaceInterval
}

/**
 * 单事务 URL 收敛：基于当前 search 拷贝后仅更新工作区自有收敛参数，
 * 完整保留既有收敛参数（chart_workspace / tf-ui-v9-chart-workspace / chart_ws / chart_state /
 * interval / source_snapshot_hash / latest_bar_time / ux_preview / ux_* 等一律不丢）。
 * - `interval`（chart_state_v1 严格枚举 day|1m）绝不被改写；工作区七周期写入独立 `chart_interval`。
 */
export function buildUx1cPageWorkspaceSearch(
  currentSearch: string,
  ctx: Ux1cPageWorkspaceUrlContext,
): string {
  const params = new URLSearchParams(safeSearch(currentSearch))
  if (ctx.symbol) params.set('symbol', ctx.symbol)
  if (ctx.asOf) params.set('as_of', ctx.asOf)
  else params.delete('as_of')
  if (ctx.shareAsofMode === 'display_compat' || ctx.shareAsofMode === 'strict_pit') {
    params.set('share_asof_mode', ctx.shareAsofMode)
  } else {
    params.delete('share_asof_mode')
  }
  if (ctx.adjustment) {
    if (ctx.adjustment !== 'none' || params.has('adjustment')) params.set('adjustment', ctx.adjustment)
  }
  if (ctx.interval && ctx.interval !== 'day') {
    params.set(UX1C_WORKSPACE_INTERVAL_URL_PARAM, ctx.interval)
  } else {
    params.delete(UX1C_WORKSPACE_INTERVAL_URL_PARAM)
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

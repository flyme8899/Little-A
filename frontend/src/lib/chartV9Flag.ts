import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

/**
 * V9 第 6 组独立开关：图表工作区 `tf-ui-v9-chart-workspace`（默认严格 OFF）。
 *
 * 说明（与既有开关同约定，不改动任何既有开关文件）：
 * - 主仓 ESLint 规定 localStorage 只能在 `src/lib/storage.ts` 与存量豁免文件直接读写，
 *   故通过 `KVStoreLike` 依赖注入访问本地显式偏好（调用方注入真实 localStorage 适配器，
 *   测试注入内存存储；没注入时视为无本地偏好），不绕过任何 lint 规则。
 * - sessionStorage 仅存放本标签页临时预览（`?chart_ws=1|0`）。
 * - 严格优先级：合法 URL `chart_ws=1|0` > sessionStorage 预览 > localStorage 偏好 > `false`。
 * - 合法 URL 仅接受精确 `'1'` / `'0'`；其余非法值（true/yes/2/空串/乱码等）忽略并回落。
 * - URL 仅允许 `chart_ws=1|0` 开关，绝不向 window.location 写入或分享 chart_state 四元组。
 * - 使用 `useSyncExternalStore` + `storage` 事件做跨标签同步；任何存储异常
 *   （SecurityError / QuotaExceededError / 隐私模式）均安全降级不抛错。
 * - 显式写 localStorage 成功时清除本标签过期的 sessionStorage 预览态，确保跨标签以
 *   localStorage 为真源。
 */
export interface KVStoreLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const CHART_V9_LOCAL_STORAGE_KEY = 'tf-ui-v9-chart-workspace'
export const CHART_V9_SESSION_PREVIEW_KEY = 'tf-ui-v9-chart-workspace-tab-preview'
export const CHART_V9_URL_PARAM = 'chart_ws'

/** 默认值严格 OFF（无任何 URL / session / localStorage 信号时）。 */
export const CHART_V9_DEFAULT_ENABLED = false as const

/**
 * 读取 URL 开关参数：仅精确 `'1'` / `'0'` 合法；非法值、空串、重复参数均返回 null
 * （由调用方回落到下一优先级）。不接受 'true' / 'yes' / '2' 等模糊值。
 */
export function readChartV9UrlParam(search: string): boolean | null {
  const params = new URLSearchParams(search)
  const values = params.getAll(CHART_V9_URL_PARAM)
  if (values.length !== 1) return null
  if (values[0] === '1') return true
  if (values[0] === '0') return false
  return null
}

/**
 * 纯函数优先级：
 * 合法 URL 参数 > 本标签 sessionStorage 预览 > 本地显式偏好 > 默认 false。
 * 任何非法值都不参与生效，直接落到下一优先级。
 */
export function resolveChartV9Enabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readChartV9UrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

/** 存储不可用时安全回默认关闭（false）；localStore 与 sessionStorage 分开 try/catch，互不连坐。 */
export function safeResolveChartV9Enabled(
  search: string,
  localStore: KVStoreLike | null,
): boolean {
  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(CHART_V9_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let sessionPreview: string | null = null
  try {
    sessionPreview = window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)
  } catch {
    sessionPreview = null
  }
  return resolveChartV9Enabled(search, localPref, sessionPreview)
}

function readChartSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeChartSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(CHART_V9_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

function removeChartSessionPreview(): boolean {
  try {
    window.sessionStorage.removeItem(CHART_V9_SESSION_PREVIEW_KEY)
    return true
  } catch {
    // sessionStorage 不可用时静默降级，返回 false 供调用方屏蔽残留预览
    return false
  }
}

/** 仅剥离 chart_ws 开关参数，保留 pathname 之外的其它 query 与 hash；绝不写入 chart_state。 */
export function stripChartV9Param(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(CHART_V9_URL_PARAM)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

// ===== 模块级按 KVStoreLike 实例隔离的外部订阅状态 =====

interface ChartV9StoreState {
  version: number
  memoryFallback: boolean | null
  readFailed: boolean
  writeFailed: boolean
  storageUnavailable: boolean
  /** 本地偏好写入成功后若旧 session 预览未能删除，则在内存中屏蔽该残留预览，避免反向覆盖本地写入 */
  sessionPreviewSuppressed: boolean
  subscribers: Set<() => void>
  storageListener: ((e: StorageEvent) => void) | null
}

const chartV9StoreMap = new WeakMap<KVStoreLike, ChartV9StoreState>()
// 兼容传入 null（无 localStore 时按单例隔离，不串测试/实例）
let nullChartV9StoreState: ChartV9StoreState | null = null

function createChartV9StoreState(): ChartV9StoreState {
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

function getChartV9StoreState(store: KVStoreLike | null): ChartV9StoreState {
  if (!store) {
    if (!nullChartV9StoreState) nullChartV9StoreState = createChartV9StoreState()
    return nullChartV9StoreState
  }
  let state = chartV9StoreMap.get(store)
  if (!state) {
    state = createChartV9StoreState()
    chartV9StoreMap.set(store, state)
  }
  return state
}

function bumpChartV9StoreVersion(state: ChartV9StoreState): void {
  state.version += 1
  state.subscribers.forEach(callback => callback())
}

function readChartLocalPrefForState(
  store: KVStoreLike | null,
  state: ChartV9StoreState,
): string | null {
  if (!store) return null
  const prevUnavailable = state.storageUnavailable
  try {
    const value = store.getItem(CHART_V9_LOCAL_STORAGE_KEY)
    // 瞬时读错恢复：读取成功即复位 readFailed；无活跃订阅者时也复位历史 writeFailed
    if (state.readFailed) state.readFailed = false
    if (state.subscribers.size === 0) state.writeFailed = false
    const nextUnavailable = state.readFailed || state.writeFailed
    state.storageUnavailable = nextUnavailable
    if (prevUnavailable && !nextUnavailable) {
      queueMicrotask(() => bumpChartV9StoreVersion(state))
    }
    return value
  } catch {
    state.readFailed = true
    state.storageUnavailable = true
    if (!prevUnavailable) {
      queueMicrotask(() => bumpChartV9StoreVersion(state))
    }
    return null
  }
}

interface ChartV9Snapshot {
  enabled: boolean
  localStorageUnavailable: boolean
}

function makeChartV9SnapshotGetter(
  store: KVStoreLike | null,
  state: ChartV9StoreState,
  getSearch: () => string,
) {
  // 缓存上次返回对象，避免 useSyncExternalStore 在值未变时无限循环；
  // 比较完整解析状态（version/search/localPref/sessionPreview/memoryFallback/unavailable）
  let cached: {
    version: number
    search: string
    localPref: string | null
    sessionPreview: string | null
    memoryFallback: boolean | null
    unavailable: boolean
    snap: ChartV9Snapshot
  } | null = null
  return (): ChartV9Snapshot => {
    const search = getSearch()
    const localPref = readChartLocalPrefForState(store, state)
    const sessionPreview = state.sessionPreviewSuppressed ? null : readChartSessionPreview()
    let enabled = resolveChartV9Enabled(search, localPref, sessionPreview)
    const memoryFallback = state.memoryFallback
    if (readChartV9UrlParam(search) === null && memoryFallback !== null) {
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
    const snap: ChartV9Snapshot = { enabled, localStorageUnavailable: unavailable }
    cached = { version: state.version, search, localPref, sessionPreview, memoryFallback, unavailable, snap }
    return snap
  }
}

export interface ChartV9FlagState {
  readonly enabled: boolean
  readonly isUrlPreview: boolean
  readonly localStorageUnavailable: boolean
  readonly enableChartV9: () => void
  readonly disableChartV9: () => void
}

/**
 * 图表工作区开关 hook（默认 OFF）：
 * - URL 参数仅写入本标签页 sessionStorage，绝不因访问分享链接写 localStorage；
 * - 显式开启/关闭成功写 localStorage 时清除过期 sessionStorage 预览态；
 * - 若 URL 带 chart_ws，操作后 replace 剥离 chart_ws（保留 pathname、其余 query 与 hash）；
 * - 存储抛异常时回退为内存态/关闭态，不崩不抛。
 */
export function useChartV9Flag(localStore: KVStoreLike | null): ChartV9FlagState {
  const location = useLocation()
  const navigate = useNavigate()
  const state = getChartV9StoreState(localStore)
  const locationRef = useRef(location)
  locationRef.current = location

  const getSnapshot = useMemo(
    () => makeChartV9SnapshotGetter(localStore, state, () => locationRef.current.search),
    [localStore, state],
  )

  const subscribe = useCallback((onStoreChange: () => void) => {
    state.subscribers.add(onStoreChange)
    if (state.subscribers.size === 1 && typeof window !== 'undefined') {
      const onStorage = (e: StorageEvent) => {
        if (e.key === null || e.key === CHART_V9_LOCAL_STORAGE_KEY) {
          state.memoryFallback = null
          // 跨标签同步时清掉本标签历史 session 预览，避免遮挡 localStorage 新值；
          // 若删除失败则内存屏蔽残留预览，让新的 localStorage 偏好立即生效
          state.sessionPreviewSuppressed = !removeChartSessionPreview()
          bumpChartV9StoreVersion(state)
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
        // localStore=null 且写失败留下的 memoryFallback 不跨挂载残留
        if (state === nullChartV9StoreState) {
          state.memoryFallback = null
          state.readFailed = false
          state.writeFailed = false
          state.storageUnavailable = false
          state.sessionPreviewSuppressed = false
          nullChartV9StoreState = null
        }
      }
    }
  }, [state])

  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  // URL 参数到达时写入本标签 sessionStorage 预览（不写 localStorage）
  useEffect(() => {
    const urlVal = readChartV9UrlParam(location.search)
    if (urlVal !== null) {
      const written = writeChartSessionPreview(urlVal ? '1' : '0')
      if (written) state.sessionPreviewSuppressed = false
      state.memoryFallback = written ? null : urlVal
    }
  }, [location.search, state])

  const enableChartV9 = useCallback(() => {
    let localOk = localStore !== null
    try {
      localStore?.setItem(CHART_V9_LOCAL_STORAGE_KEY, '1')
    } catch {
      localOk = false
    }
    // 显式写 localStorage 成功时清掉 session 预览，让 localStorage 成为跨标签真源；
    // 仅在写失败或无 localStore 时写 sessionStorage 兜底。
    let sessionOk: boolean
    if (localOk) {
      // 删除失败时在内存中屏蔽残留 session 预览，确保本地写入立即生效不被旧预览覆盖
      state.sessionPreviewSuppressed = !removeChartSessionPreview()
      sessionOk = true
    } else {
      sessionOk = writeChartSessionPreview('1')
      if (sessionOk) state.sessionPreviewSuppressed = false
    }
    state.writeFailed = !localOk
    if (localOk) state.readFailed = false
    state.storageUnavailable = state.readFailed || state.writeFailed
    state.memoryFallback = sessionOk ? null : true
    bumpChartV9StoreVersion(state)
    const loc = locationRef.current
    if (readChartV9UrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripChartV9Param(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, state, navigate])

  const disableChartV9 = useCallback(() => {
    let localOk = localStore !== null
    try {
      localStore?.setItem(CHART_V9_LOCAL_STORAGE_KEY, '0')
    } catch {
      localOk = false
    }
    let sessionOk: boolean
    if (localOk) {
      state.sessionPreviewSuppressed = !removeChartSessionPreview()
      sessionOk = true
    } else {
      sessionOk = writeChartSessionPreview('0')
      if (sessionOk) state.sessionPreviewSuppressed = false
    }
    state.writeFailed = !localOk
    if (localOk) state.readFailed = false
    state.storageUnavailable = state.readFailed || state.writeFailed
    state.memoryFallback = sessionOk ? null : false
    bumpChartV9StoreVersion(state)
    const loc = locationRef.current
    if (readChartV9UrlParam(loc.search) !== null) {
      navigate(
        { pathname: loc.pathname, search: stripChartV9Param(loc.search), hash: loc.hash },
        { replace: true },
      )
    }
  }, [localStore, state, navigate])

  return {
    enabled: snap.enabled,
    isUrlPreview: readChartV9UrlParam(location.search) !== null,
    localStorageUnavailable: snap.localStorageUnavailable,
    enableChartV9,
    disableChartV9,
  }
}

/** 语义别名：与 `tf-ui-v9-chart-workspace` 开关名对齐。 */
export const useChartWorkspaceV9Flag = useChartV9Flag

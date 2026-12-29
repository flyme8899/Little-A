import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

/**
 * 说明：主仓 ESLint 规定 localStorage 只能在 `src/lib/storage.ts` 与存量豁免文件直接读写，
 * 故本文件通过 `KVStoreLike` 依赖注入访问本地显式偏好（由 `Layout.tsx` 注入真实 localStorage 适配器，
 * 测试注入内存存储），不绕过任何 lint 规则；sessionStorage 仅存放本标签页临时预览。
 */
export interface KVStoreLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const V9_NAV_LOCAL_STORAGE_KEY = 'tf-ui-v9-workspace-nav'
export const V9_NAV_SESSION_PREVIEW_KEY = 'tf-ui-v9-nav-tab-preview'
export const UI_V9_NAV_URL_PARAM = 'ui_v9_nav'

/**
 * S1 历史冻结常量快照（仅为 100% 兼容 S1 既有单测断言而原样保留，值不变）：
 * 不代表当前 S4 实时运行态。S4 实际运行态由 `usePaperPlanGuardV9Flag`（即下方 `usePaperPlanGuardFlag`
 * 的同源别名状态机）独立控制；`evidence_card_enabled` 与 `etf_center_v9_enabled` 仍锁定关闭。
 */
export const S2_S4_FLAGS_LOCKED_OFF = {
  evidence_card_enabled: false,
  etf_center_v9_enabled: false,
  paper_plan_guard_v9_enabled: false,
} as const

export function readV9UrlParam(search: string): boolean | null {
  const raw = new URLSearchParams(search).get(UI_V9_NAV_URL_PARAM)
  if (raw === '1') return true
  if (raw === '0') return false
  return null
}

/** 纯函数优先级：合法 URL 参数（本标签页临时预览） > 本标签页 sessionStorage 预览 > 本地显式偏好 > 默认 false。 */
export function resolveUiV9NavEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readV9UrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

/** 存储不可用时安全回经典（false）。 */
export function safeResolveUiV9NavEnabled(search: string, localStore: KVStoreLike | null): boolean {
  try {
    return resolveUiV9NavEnabled(
      search,
      localStore ? localStore.getItem(V9_NAV_LOCAL_STORAGE_KEY) : null,
      window.sessionStorage.getItem(V9_NAV_SESSION_PREVIEW_KEY),
    )
  } catch {
    return false
  }
}

function readSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(V9_NAV_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(V9_NAV_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

function stripV9Param(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(UI_V9_NAV_URL_PARAM)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

/**
 * Layout 使用的壳层开关 hook（由 Layout 注入真实 localStorage 的 KVStoreLike）：
 * - URL 参数仅写入本标签页 sessionStorage，绝不因访问分享链接写 localStorage；
 * - 显式点击「切回经典导航」用 replace 去掉 ui_v9_nav（保留 pathname、其余 query、hash 和业务表单状态），
 *   并显式写 localStore='0' 确保刷新不反弹；
 * - 存储抛异常时回退为内存态/经典态。
 */
export function useUiV9WorkspaceNavFlag(localStore: KVStoreLike | null): {
  enabled: boolean
  enableV9: () => void
  exitToClassic: () => void
} {
  const location = useLocation()
  const navigate = useNavigate()
  const [, forceRender] = useState(0)
  const memRef = useRef<boolean | null>(null)

  useEffect(() => {
    const urlVal = readV9UrlParam(location.search)
    if (urlVal !== null) {
      memRef.current = writeSessionPreview(urlVal ? '1' : '0') ? null : urlVal
    }
  }, [location.search])

  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(V9_NAV_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let enabled = resolveUiV9NavEnabled(location.search, localPref, readSessionPreview())
  if (readV9UrlParam(location.search) === null && memRef.current !== null) {
    enabled = memRef.current
  }

  const exitToClassic = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(V9_NAV_LOCAL_STORAGE_KEY, '0')
    } catch {
      localOk = false
    }
    const persisted = localOk && writeSessionPreview('0')
    memRef.current = persisted ? null : false
    forceRender(n => n + 1)
    navigate(
      { pathname: location.pathname, search: stripV9Param(location.search), hash: location.hash },
      { replace: true },
    )
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  const enableV9 = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(V9_NAV_LOCAL_STORAGE_KEY, '1')
    } catch {
      localOk = false
    }
    const persisted = localOk && writeSessionPreview('1')
    memRef.current = persisted ? null : true
    forceRender(n => n + 1)
    if (readV9UrlParam(location.search) !== null) {
      navigate(
        { pathname: location.pathname, search: stripV9Param(location.search), hash: location.hash },
        { replace: true },
      )
    }
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  return { enabled, enableV9, exitToClassic }
}

// ===== S4: paper_plan_guard_v9_enabled 完整开关状态机（默认严格 OFF） =====
// 仅新增独立导出，不改 ui_v9_workspace_nav 与 S2/S3 预留常量。
export const PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY = 'tf-ui-v9-paper-plan-guard'
export const PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY = 'tf-ui-v9-paper-plan-guard-tab-preview'
export const PAPER_PLAN_GUARD_URL_PARAM = 'paper_guard'

export function readPaperGuardUrlParam(search: string): boolean | null {
  const raw = new URLSearchParams(search).get(PAPER_PLAN_GUARD_URL_PARAM)
  if (raw === '1') return true
  if (raw === '0') return false
  return null
}

/** 纯函数优先级：合法 URL 参数（本标签页临时预览） > 本标签页 sessionStorage 预览 > 本地显式偏好 > 默认 false。 */
export function resolvePaperPlanGuardEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readPaperGuardUrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

function readGuardSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeGuardSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

function stripPaperGuardParam(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(PAPER_PLAN_GUARD_URL_PARAM)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

/** 存储不可用时安全回 OFF（false）。 */
export function safeResolvePaperPlanGuardEnabled(search: string, localStore: KVStoreLike | null): boolean {
  try {
    return resolvePaperPlanGuardEnabled(
      search,
      localStore ? localStore.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY) : null,
      window.sessionStorage.getItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY),
    )
  } catch {
    return false
  }
}

/**
 * 模拟盘计划护栏开关 hook（localStore 由调用方注入，测试注入内存存储）：
 * - URL `?paper_guard=1|0` 仅写本标签页 sessionStorage，绝不污染 localStorage；
 * - 一键关闭用 replace 仅移除 paper_guard（保留路径、其余 query、hash 与页面表单状态），
 *   并写 localStore='0' 与 sessionStorage='0'，刷新不反弹；
 * - 存储抛 SecurityError 时安全降级且不白屏。
 */
export function usePaperPlanGuardFlag(localStore: KVStoreLike | null): {
  enabled: boolean
  enableGuard: () => void
  disableGuard: () => void
} {
  const location = useLocation()
  const navigate = useNavigate()
  const [, forceRender] = useState(0)
  const memRef = useRef<boolean | null>(null)

  useEffect(() => {
    const urlVal = readPaperGuardUrlParam(location.search)
    if (urlVal !== null) {
      memRef.current = writeGuardSessionPreview(urlVal ? '1' : '0') ? null : urlVal
    }
  }, [location.search])

  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let enabled = resolvePaperPlanGuardEnabled(location.search, localPref, readGuardSessionPreview())
  if (readPaperGuardUrlParam(location.search) === null && memRef.current !== null) {
    enabled = memRef.current
  }

  const disableGuard = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY, '0')
    } catch {
      localOk = false
    }
    // 先无条件写 sessionStorage 再做持久合并，避免 localOk=false 短路跳过 session 写入导致刷新反弹
    const sessionOk = writeGuardSessionPreview('0')
    const persisted = localOk && sessionOk
    memRef.current = persisted ? null : false
    forceRender(n => n + 1)
    navigate(
      { pathname: location.pathname, search: stripPaperGuardParam(location.search), hash: location.hash },
      { replace: true },
    )
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  const enableGuard = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY, '1')
    } catch {
      localOk = false
    }
    const sessionOk = writeGuardSessionPreview('1')
    const persisted = localOk && sessionOk
    memRef.current = persisted ? null : true
    forceRender(n => n + 1)
    if (readPaperGuardUrlParam(location.search) !== null) {
      navigate(
        { pathname: location.pathname, search: stripPaperGuardParam(location.search), hash: location.hash },
        { replace: true },
      )
    }
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  return { enabled, enableGuard, disableGuard }
}

/** 别名：与 `usePaperPlanGuardFlag` 同源，供 P3-1 命名语义直接引用。 */
export const usePaperPlanGuardV9Flag = usePaperPlanGuardFlag

// ===== S3a: etf_center_v9_enabled 完整开关状态机（默认严格 OFF） =====
// 仅追加独立导出，不改动 ui_v9_workspace_nav / paper_plan_guard 既有逻辑与常量。
export const ETF_CENTER_LOCAL_STORAGE_KEY = 'tf-ui-v9-etf-center'
export const ETF_CENTER_SESSION_PREVIEW_KEY = 'tf-ui-v9-etf-center-tab-preview'
export const ETF_CENTER_URL_PARAM = 'etf_center'

export function readEtfCenterUrlParam(search: string): boolean | null {
  const raw = new URLSearchParams(search).get(ETF_CENTER_URL_PARAM)
  if (raw === '1') return true
  if (raw === '0') return false
  return null
}

/** 纯函数优先级：URL 参数 > 本标签页 sessionStorage 预览 > localStorage 显式偏好 > 默认 false。 */
export function resolveEtfCenterEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readEtfCenterUrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

function readEtfSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(ETF_CENTER_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeEtfSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(ETF_CENTER_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

function stripEtfCenterParams(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(ETF_CENTER_URL_PARAM)
  // 关闭 ETF 中心时清本页专属 tab 参数，保留其它无关参数与 hash（由 navigate 传 hash）
  next.delete('tab')
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

/** 存储抛 SecurityError 时安全回 false 不白屏。 */
export function safeResolveEtfCenterEnabled(search: string, localStore: KVStoreLike | null): boolean {
  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(ETF_CENTER_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  return resolveEtfCenterEnabled(search, localPref, readEtfSessionPreview())
}

export function useEtfCenterFlag(localStore: KVStoreLike | null): {
  enabled: boolean
  isUrlPreview: boolean
  localStorageUnavailable: boolean
  enableEtfCenter: () => void
  disableEtfCenter: () => void
} {
  const location = useLocation()
  const navigate = useNavigate()
  const [, forceRender] = useState(0)
  const memRef = useRef<boolean | null>(null)
  const storageUnavailableRef = useRef(false)

  useEffect(() => {
    const urlVal = readEtfCenterUrlParam(location.search)
    if (urlVal !== null) {
      memRef.current = writeEtfSessionPreview(urlVal ? '1' : '0') ? null : urlVal
    }
  }, [location.search])

  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(ETF_CENTER_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let enabled = resolveEtfCenterEnabled(location.search, localPref, readEtfSessionPreview())
  if (readEtfCenterUrlParam(location.search) === null && memRef.current !== null) {
    enabled = memRef.current
  }

  const enableEtfCenter = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(ETF_CENTER_LOCAL_STORAGE_KEY, '1')
    } catch {
      localOk = false
    }
    const sessionOk = writeEtfSessionPreview('1')
    storageUnavailableRef.current = !localOk
    const persisted = localOk && sessionOk
    memRef.current = persisted ? null : true
    forceRender(n => n + 1)
    if (readEtfCenterUrlParam(location.search) !== null) {
      navigate(
        { pathname: location.pathname, search: stripEtfCenterParams(location.search), hash: location.hash },
        { replace: true },
      )
    }
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  const disableEtfCenter = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(ETF_CENTER_LOCAL_STORAGE_KEY, '0')
    } catch {
      localOk = false
    }
    const sessionOk = writeEtfSessionPreview('0')
    storageUnavailableRef.current = !localOk
    const persisted = localOk && sessionOk
    memRef.current = persisted ? null : false
    forceRender(n => n + 1)
    navigate(
      { pathname: location.pathname, search: stripEtfCenterParams(location.search), hash: location.hash },
      { replace: true },
    )
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  return {
    enabled,
    isUrlPreview: readEtfCenterUrlParam(location.search) !== null,
    localStorageUnavailable: storageUnavailableRef.current,
    enableEtfCenter,
    disableEtfCenter,
  }
}

/** 供壳层子组件（如移动端底栏「更多」抽屉）共享 localStore 的上下文，由 Layout 注入 uiV9LocalStore。 */
export const UiV9LocalStoreContext = createContext<KVStoreLike | null>(null)

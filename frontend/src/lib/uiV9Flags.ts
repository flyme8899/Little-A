import { useCallback, useEffect, useRef, useState } from 'react'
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

/** S2–S4 预留独立开关：S1 阶段业务代码 0 消费，恒锁定为关闭。 */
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

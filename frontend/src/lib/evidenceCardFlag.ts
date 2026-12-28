import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

/**
 * 只读「信号证据卡」独立开关（默认 OFF，与 uiV9Flags.ts 的 V9 壳层开关互不依赖）。
 *
 * 说明：主仓 ESLint 规定 localStorage 只能在 `src/lib/storage.ts` 与存量豁免文件直接读写，
 * 故本文件通过 `KVStoreLike` 依赖注入访问本地显式偏好（调用方注入真实 localStorage 适配器，
 * 测试注入内存存储；没注入时视为无本地偏好），不绕过任何 lint 规则；
 * sessionStorage 仅存放本标签页临时预览（`?evidence_card=1|0`）。
 */
export interface KVStoreLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const EVIDENCE_CARD_LOCAL_STORAGE_KEY = 'tf-ui-v9-evidence-card'
export const EVIDENCE_CARD_SESSION_PREVIEW_KEY = 'tf-ui-v9-evidence-card-tab-preview'
export const EVIDENCE_CARD_URL_PARAM = 'evidence_card'

export function readEvidenceCardUrlParam(search: string): boolean | null {
  const raw = new URLSearchParams(search).get(EVIDENCE_CARD_URL_PARAM)
  if (raw === '1') return true
  if (raw === '0') return false
  return null
}

/** 纯函数优先级：合法 URL 参数（本标签页临时预览） > 本标签页 sessionStorage 预览 > 本地显式偏好 > 默认 false。 */
export function resolveEvidenceCardEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readEvidenceCardUrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

/** 存储不可用时安全回默认关闭（false）。 */
export function safeResolveEvidenceCardEnabled(
  search: string,
  localStore: KVStoreLike | null,
): boolean {
  // localStore 与 sessionStorage 分开 try/catch: localStore 抛 SecurityError 时
  // 不得连坐吞掉合法的 ?evidence_card=1 或本标签页 sessionStorage 预览态。
  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(EVIDENCE_CARD_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let sessionPreview: string | null = null
  try {
    sessionPreview = window.sessionStorage.getItem(EVIDENCE_CARD_SESSION_PREVIEW_KEY)
  } catch {
    sessionPreview = null
  }
  return resolveEvidenceCardEnabled(search, localPref, sessionPreview)
}

function readSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(EVIDENCE_CARD_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeSessionPreview(value: string): boolean {
  try {
    window.sessionStorage.setItem(EVIDENCE_CARD_SESSION_PREVIEW_KEY, value)
    return true
  } catch {
    return false
  }
}

export function stripEvidenceCardParam(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(EVIDENCE_CARD_URL_PARAM)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

/**
 * 证据卡开关 hook（默认 OFF）：
 * - URL 参数仅写入本标签页 sessionStorage，绝不因访问分享链接写 localStorage；
 * - 显式「回退」用 replace 去掉 evidence_card（保留 pathname、其余 query 与 hash），
 *   并写 localStore='0' 确保刷新不反弹；
 * - 存储抛异常时回退为内存态/关闭态。
 */
export function useEvidenceCardFlag(localStore: KVStoreLike | null): {
  enabled: boolean
  enableEvidenceCard: () => void
  disableEvidenceCard: () => void
} {
  const location = useLocation()
  const navigate = useNavigate()
  const [, forceRender] = useState(0)
  const memRef = useRef<boolean | null>(null)

  useEffect(() => {
    const urlVal = readEvidenceCardUrlParam(location.search)
    if (urlVal !== null) {
      memRef.current = writeSessionPreview(urlVal ? '1' : '0') ? null : urlVal
    }
  }, [location.search])

  let localPref: string | null = null
  try {
    localPref = localStore ? localStore.getItem(EVIDENCE_CARD_LOCAL_STORAGE_KEY) : null
  } catch {
    localPref = null
  }
  let enabled = resolveEvidenceCardEnabled(location.search, localPref, readSessionPreview())
  if (readEvidenceCardUrlParam(location.search) === null && memRef.current !== null) {
    enabled = memRef.current
  }

  const disableEvidenceCard = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(EVIDENCE_CARD_LOCAL_STORAGE_KEY, '0')
    } catch {
      localOk = false
    }
    // sessionStorage 无条件先写: localStorage 抛 SecurityError 短路不得连带跳过本标签页
    // 预览态写入, 否则带 ?evidence_card=1 的分享链接关闭后会刷新反弹。
    const sessionOk = writeSessionPreview('0')
    const persisted = localOk && sessionOk
    memRef.current = persisted ? null : false
    forceRender(n => n + 1)
    if (readEvidenceCardUrlParam(location.search) !== null) {
      navigate(
        {
          pathname: location.pathname,
          search: stripEvidenceCardParam(location.search),
          hash: location.hash,
        },
        { replace: true },
      )
    }
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  const enableEvidenceCard = useCallback(() => {
    let localOk = true
    try {
      localStore?.setItem(EVIDENCE_CARD_LOCAL_STORAGE_KEY, '1')
    } catch {
      localOk = false
    }
    const sessionOk = writeSessionPreview('1')
    const persisted = localOk && sessionOk
    memRef.current = persisted ? null : true
    forceRender(n => n + 1)
    if (readEvidenceCardUrlParam(location.search) !== null) {
      navigate(
        {
          pathname: location.pathname,
          search: stripEvidenceCardParam(location.search),
          hash: location.hash,
        },
        { replace: true },
      )
    }
  }, [localStore, location.pathname, location.search, location.hash, navigate])

  return { enabled, enableEvidenceCard, disableEvidenceCard }
}

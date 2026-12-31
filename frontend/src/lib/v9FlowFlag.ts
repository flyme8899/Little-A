import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { useLocation } from 'react-router-dom'
import type { KVStoreLike } from '@/lib/uiV9Flags'

/**
 * V9 I-1 主流程串联前端开关（默认严格 OFF）。
 * - `?v9_flow=1|0` 只写本标签页 sessionStorage，绝不写 localStorage、绝不改地址栏。
 * - 显式 enable/disable 写注入的 KVStoreLike（localStorage 适配器），支持跨标签 storage 事件同步；
 *   同标签页内多个 hook 实例通过模块级订阅器实时同步。
 * - ESLint 规范：本文件不直接访问 localStorage，统一走 KVStoreLike 注入。
 */
export type V9FlowKVStoreLike = KVStoreLike

export const V9_FLOW_LOCAL_STORAGE_KEY = 'tf-ui-v9-watch-plan-flow'
export const V9_FLOW_SESSION_PREVIEW_KEY = 'tf-ui-v9-watch-plan-flow-tab-preview'
export const V9_FLOW_URL_PARAM = 'v9_flow'

export function readV9FlowUrlParam(search: string): boolean | null {
  const raw = new URLSearchParams(search).get(V9_FLOW_URL_PARAM)
  if (raw === '1') return true
  if (raw === '0') return false
  return null
}

export function resolveV9FlowEnabled(search: string, localPref: string | null, sessionPreview: string | null): boolean {
  const urlVal = readV9FlowUrlParam(search)
  if (urlVal !== null) return urlVal
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

function readSessionPreview(): string | null {
  try {
    return window.sessionStorage.getItem(V9_FLOW_SESSION_PREVIEW_KEY)
  } catch {
    return null
  }
}

function writeSessionPreview(value: '1' | '0'): void {
  try {
    window.sessionStorage.setItem(V9_FLOW_SESSION_PREVIEW_KEY, value)
  } catch { /* sessionStorage 不可用时仅内存态 */ }
}

function removeSessionPreview(): void {
  try {
    window.sessionStorage.removeItem(V9_FLOW_SESSION_PREVIEW_KEY)
  } catch { /* ignore */ }
}

const listeners = new Set<() => void>()
let storageListenerAttached = false

function emitChange() {
  listeners.forEach(fn => fn())
}

function onWindowStorage(e: StorageEvent) {
  if (e.key === null || e.key === V9_FLOW_LOCAL_STORAGE_KEY) {
    try { window.sessionStorage.removeItem(V9_FLOW_SESSION_PREVIEW_KEY) } catch { /* ignore */ }
    emitChange()
  }
}

function subscribe(onStoreChange: () => void) {
  listeners.add(onStoreChange)
  if (listeners.size === 1 && typeof window !== 'undefined' && !storageListenerAttached) {
    window.addEventListener('storage', onWindowStorage)
    storageListenerAttached = true
  }
  return () => {
    listeners.delete(onStoreChange)
    if (listeners.size === 0 && storageListenerAttached) {
      window.removeEventListener('storage', onWindowStorage)
      storageListenerAttached = false
    }
  }
}

/** 显式开关（供面板按钮/测试调用）：写 KVStoreLike，本标签页与跨标签同步。 */
export function setV9FlowEnabled(localStore: V9FlowKVStoreLike | null, enabled: boolean): void {
  let localOk = localStore !== null
  try {
    localStore?.setItem(V9_FLOW_LOCAL_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    localOk = false
  }
  // P3-1：localStorage 写成功即清除本标签 session 预览（不回写同值遮蔽跨标签 storage 新值）；仅写失败回退 session 预览
  if (localOk) removeSessionPreview()
  else writeSessionPreview(enabled ? '1' : '0')
  emitChange()
}

export function useV9FlowFlag(localStore: V9FlowKVStoreLike | null): { enabled: boolean } {
  const location = useLocation()
  const searchRef = useRef(location.search)
  searchRef.current = location.search
  const storeRef = useRef(localStore)
  storeRef.current = localStore

  const getSnapshot = useCallback(() => {
    const search = searchRef.current
    let localPref: string | null = null
    try {
      localPref = storeRef.current ? storeRef.current.getItem(V9_FLOW_LOCAL_STORAGE_KEY) : null
    } catch {
      localPref = null
    }
    return resolveV9FlowEnabled(search, localPref, readSessionPreview())
  }, [])

  const enabled = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    const urlVal = readV9FlowUrlParam(location.search)
    if (urlVal !== null) {
      writeSessionPreview(urlVal ? '1' : '0')
      emitChange()
    }
  }, [location.search])

  return { enabled }
}

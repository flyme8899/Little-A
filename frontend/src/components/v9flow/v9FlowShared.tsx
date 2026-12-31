import { useEffect, useRef } from 'react'
import { ApiError } from '@/lib/api'
import {
  toClientEvidenceRef,
  type ClientEvidenceRef,
  type V9LinkStatus,
  type V9ResolutionStatus,
} from '@/lib/api/v9Flow'

export const RESOLUTION_STATUSES: V9ResolutionStatus[] = [
  'RESOLVED',
  'EXPIRED_PRUNED',
  'RULE_VERSION_MISMATCH',
  'NOT_FOUND_UNKNOWN',
  'STORAGE_READ_ERROR',
  'UNAVAILABLE',
]

export const RESOLUTION_STATUS_LABEL: Record<V9ResolutionStatus, string> = {
  RESOLVED: 'RESOLVED（精确核验命中）',
  EXPIRED_PRUNED: 'EXPIRED_PRUNED（7天/5000条留存已裁剪）',
  RULE_VERSION_MISMATCH: 'RULE_VERSION_MISMATCH（规则版本不一致）',
  NOT_FOUND_UNKNOWN: 'NOT_FOUND_UNKNOWN（未找到/未知）',
  STORAGE_READ_ERROR: 'STORAGE_READ_ERROR（存储读取错误）',
  UNAVAILABLE: 'UNAVAILABLE（缺字段或规则存储不可用）',
}

export function ResolutionStatusBadge({ status }: { status: V9ResolutionStatus }) {
  const cls = status === 'RESOLVED'
    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
    : status === 'EXPIRED_PRUNED' || status === 'RULE_VERSION_MISMATCH'
      ? 'border-amber-400/30 bg-amber-400/10 text-amber-300'
      : 'border-red-500/30 bg-red-500/10 text-red-300'
  return (
    <span data-testid="v9-resolution-status" data-status={status} className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${cls}`}>
      {RESOLUTION_STATUS_LABEL[status] ?? status}
    </span>
  )
}

export function LinkStatusBadge({ status, reason }: { status: V9LinkStatus; reason?: string }) {
  const cls = status === 'VERIFIED_LINK'
    ? 'border-accent/40 bg-accent/10 text-accent'
    : 'border-orange-400/40 bg-orange-400/10 text-orange-300'
  return (
    <span data-testid="v9-link-status" data-link-status={status} className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${cls}`}>
      {status}{reason ? ` · ${reason}` : ''}
    </span>
  )
}

export function V9FlowDisabledNotice() {
  return (
    <div data-testid="v9-flow-disabled" className="rounded-btn border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
      <div className="font-medium">后端观察计划接口未启用</div>
      <div className="mt-0.5 text-[11px] text-secondary">后端 v9_watch_plan_enabled=false，主流程面板已优雅降级，未写入任何数据。</div>
    </div>
  )
}

export function formatV9FlowError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 409) return `409 冲突（已存在/版本冲突，未覆盖）：${err.message}`
    if (err.status === 422) return `422 校验未通过（非法参数/非交易日/交易日历未知）：${err.message}`
    if (err.status === 503 || err.message.includes('REVIEW_REPORT_STORAGE_READ_FAILED')) {
      return `503 复盘报告存储读取失败（REVIEW_REPORT_STORAGE_READ_FAILED）：${err.message}`
    }
    if (err.status === 404) return `404 资源不存在：${err.message}`
    return `HTTP ${err.status}：${err.message}`
  }
  if ((err as Error)?.name === 'AbortError') return '请求已取消'
  return (err as Error)?.message || String(err)
}

export function todayLocalIsoDate(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 组件卸载时统一取消未完成的显式操作请求（所有请求均带 AbortSignal）。 */
export function useUnmountAbortSignal(): () => AbortSignal {
  const controllersRef = useRef<Set<AbortController>>(new Set())
  useEffect(() => () => {
    controllersRef.current.forEach(c => c.abort())
    controllersRef.current.clear()
  }, [])
  return () => {
    const ctl = new AbortController()
    controllersRef.current.add(ctl)
    ctl.signal.addEventListener('abort', () => controllersRef.current.delete(ctl), { once: true })
    return ctl.signal
  }
}

export const V9_FLOW_REFS_DRAFT_SESSION_KEY = 'v9-flow-review-refs-draft-v1'

/** 盯盘页 → 复盘页本标签页内交接的已人工选择引用（只存白名单字段，不落 localStorage）。 */
export function readV9FlowRefsDraft(): ClientEvidenceRef[] {
  try {
    const raw = window.sessionStorage.getItem(V9_FLOW_REFS_DRAFT_SESSION_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(x => x && typeof x === 'object' && typeof x.event_time === 'number')
      .map(x => toClientEvidenceRef(x))
  } catch {
    return []
  }
}

export function writeV9FlowRefsDraft(refs: Parameters<typeof toClientEvidenceRef>[0][]): boolean {
  try {
    window.sessionStorage.setItem(V9_FLOW_REFS_DRAFT_SESSION_KEY, JSON.stringify(refs.map(toClientEvidenceRef)))
    return true
  } catch {
    return false
  }
}

export const v9PanelInputCls = 'rounded border border-border bg-surface px-2 py-1 text-xs text-foreground focus:border-accent focus:outline-none'
export const v9PanelBtnCls = 'inline-flex items-center gap-1 rounded border border-border bg-elevated px-2.5 py-1 text-xs text-foreground transition-colors hover:border-accent/40 disabled:cursor-not-allowed disabled:opacity-50'
export const v9PanelPrimaryBtnCls = 'inline-flex items-center gap-1 rounded bg-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50'

/**
 * V9-S2 新版通用只读证据抽屉 + 全局 Host（纯前端只读，0 写请求 / 0 Agent 调查 / 0 手机触达）。
 *
 * 数据唯一来自 `api.monitorEvidenceCard`（透传 React Query `signal: AbortSignal`）；
 * 开关唯一复用 `evidenceCardFlag.ts` 的 `useEvidenceCardFlag`（默认 OFF）。
 * OFF 态 Host 不挂载抽屉、不发任何请求、不弹提示；ON→OFF 清空状态并取消在途请求，
 * 再切回 ON 不复活旧抽屉（除非 URL 仍带合法 `evidence_rule` 深链）。
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { api } from '@/lib/api'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import { cn } from '@/lib/cn'
import {
  EVIDENCE_DRAWER_PARAM_KEYS,
  isValidEvidenceTs,
  parseEvidenceDrawerParams,
  stripEvidenceDrawerParams,
} from '@/lib/evidenceLinks'
import {
  useEvidenceCardFlag,
  type KVStoreLike,
} from '@/lib/evidenceCardFlag'
import { useUxDerivedSubFlagEnabled } from '@/lib/uxMasterPreviewFlag'
import {
  evidenceCardBlockLabel,
  evidenceCardMissingLabel,
  evidenceCardStatusLabel,
  evidenceObservationModeLabel,
  validationStatusLabel,
} from '@/lib/monitorLabels'

/**
 * 供 Layout 与 Monitor 共享同一 localStore（KVStoreLike）实例的上下文：
 * Layout 在 Provider 注入，Monitor 用 useContext 读取，保证 localStorage 显式偏好口径一致；
 * 独立渲染（测试或脱离 Layout）时默认 null。
 */
export const EvidenceFlagStoreContext = createContext<KVStoreLike | null>(null)

const STATUS_STYLE: Record<string, string> = {
  PASS: 'border-emerald-500/20 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  WARN: 'border-warning/20 bg-warning/10 text-warning',
  BLOCK: 'border-danger/20 bg-danger/10 text-danger',
  INDETERMINATE: 'border-border bg-elevated text-muted',
}

const SIX_FIELDS: Array<{ key: keyof EvidenceCardV1; label: string }> = [
  { key: 'sample_purpose', label: '样本用途' },
  { key: 'pool', label: '样本池' },
  { key: 'time_window', label: '时间窗' },
  { key: 'executable_at', label: '可执行时点' },
  { key: 'cost_assumption', label: '成本假设' },
  { key: 'benchmark_comparison', label: '基准对比' },
]

function evidenceText(value: unknown): string {
  if (value === null || value === undefined) return '未知'
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || trimmed.toLowerCase() === 'unknown') return '未知'
    // 防御性清洗自由文本中内嵌的英文 unknown 字面（不区分大小写，词边界）
    return value.replace(/\bunknown\b/gi, '未知')
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.length ? value.map(evidenceText).join('、') : '未知'
  try {
    return evidenceText(JSON.stringify(value))
  } catch {
    return '未知'
  }
}

function formatTs(value: unknown): string {
  if (!isValidEvidenceTs(value)) return '未知'
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '未知' : d.toLocaleString('zh-CN', { hour12: false })
}

function isAbortError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError'
}

export interface EvidenceCardDrawerProps {
  card?: EvidenceCardV1
  isLoading?: boolean
  error?: unknown
  onClose: () => void
  onRetry?: () => void
  onGoMonitor?: () => void
  pathname?: string
  search?: string
}

export function EvidenceCardDrawer({
  card,
  isLoading = false,
  error,
  onClose,
  onRetry,
  onGoMonitor,
  pathname = '/',
  search = '',
}: EvidenceCardDrawerProps) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [copyMsg, setCopyMsg] = useState<string | null>(null)
  const titleId = 'evidence-drawer-title'

  useEffect(() => {
    setCopyMsg(null)
  }, [pathname, search])

  // P2-4 仅在抽屉挂载/卸载时执行一次：焦点进入、背景滚动锁、Escape 冒泡处理、关闭归还焦点
  useEffect(() => {
    const prevActive = document.activeElement as HTMLElement | null
    closeRef.current?.focus()

    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const drawerEl = panelRef.current
      if (!drawerEl) return
      const allDialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'))
      const topDialog = allDialogs[allDialogs.length - 1]
      // 若顶层存在更高层或非本抽屉的 dialog，不拦截 Escape（由上层弹窗自行处理）
      if (topDialog && topDialog !== drawerEl && topDialog !== drawerEl.closest('[role="dialog"]')) return
      e.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      if (prevActive && prevActive.isConnected && typeof prevActive.focus === 'function') {
        prevActive.focus()
      }
    }
  }, [])

  const handleCopyLink = async () => {
    const url = `${window.location.origin}${pathname}${search}`
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(url)
      const hasCardOn = new URLSearchParams(search).get('evidence_card') === '1'
      setCopyMsg(hasCardOn ? '深链已复制' : '深链已复制（需开启证据卡开关查看）')
    } catch {
      try {
        // 剪贴板不可用降级：选中/展示 URL 供手动复制，绝不抛错
        setCopyMsg('自动复制不可用，请从地址栏手动复制链接')
      } catch {
        setCopyMsg('深链位于当前浏览器地址栏，可手动复制')
      }
    }
  }

  const showRetry = !!error && !isAbortError(error) && ((error as { status?: number })?.status !== 404)
  const blocks = card?.blocks_and_missing?.blocks ?? []
  const missing = card?.blocks_and_missing?.missing ?? []

  return (
    <div
      className="fixed inset-0 z-[85] flex justify-end bg-black/40 transition-opacity motion-reduce:transition-none"
      data-testid="evidence-drawer-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="evidence-card-drawer"
        className="flex h-full w-full max-w-lg min-w-0 flex-col border-l border-border bg-surface text-foreground shadow-xl transition-transform motion-reduce:transition-none"
        onClick={e => e.stopPropagation()}
      >
        {/* ① 顶栏 */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
          <h2 id={titleId} className="text-sm font-semibold text-foreground">只读证据卡</h2>
          <span className="rounded border border-border bg-elevated px-1.5 py-0.5 text-[10px] text-muted">仅只读·不触发推送</span>
          {card && (
            <span className={cn('rounded border px-1.5 py-0.5 text-[10px] font-medium', STATUS_STYLE[card.status] ?? STATUS_STYLE.INDETERMINATE)}>
              {evidenceCardStatusLabel(card.status)}
            </span>
          )}
          <button
            ref={closeRef}
            type="button"
            aria-label="关闭只读证据抽屉"
            onClick={onClose}
            className="ml-auto flex min-h-[44px] min-w-[44px] items-center justify-center rounded-btn text-muted hover:bg-elevated hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4">
          {isLoading ? (
            <div data-testid="evidence-drawer-loading" className="min-h-[360px] space-y-3" aria-busy="true">
              <div className="h-5 w-40 animate-pulse rounded bg-elevated motion-reduce:animate-none" />
              <div className="h-24 animate-pulse rounded bg-elevated motion-reduce:animate-none" />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {[0, 1, 2, 3, 4, 5].map(i => <div key={i} className="h-16 animate-pulse rounded bg-elevated motion-reduce:animate-none" />)}
              </div>
              <span className="block text-xs text-muted">正在读取只读证据卡…</span>
            </div>
          ) : error ? (
            <div data-testid="evidence-drawer-error" className="rounded border border-border bg-elevated/40 p-4 text-xs">
              <p className="text-sm font-medium text-foreground">
                {(error as { status?: number })?.status === 404
                  ? '未找到该规则或事件的只读证据记录'
                  : isAbortError(error)
                    ? ''
                    : '证据卡加载失败（网络或服务异常）'}
              </p>
              {!isAbortError(error) && (error as { status?: number })?.status !== 404 && (
                <p className="mt-1 break-words text-muted">{evidenceText((error as Error)?.message)}</p>
              )}
              {showRetry && onRetry && (
                <button
                  type="button"
                  data-testid="evidence-drawer-retry"
                  onClick={onRetry}
                  className="mt-3 min-h-[44px] rounded-btn border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  重试
                </button>
              )}
            </div>
          ) : card ? (
            <div className="space-y-4">
              {/* ② 元信息条 */}
              <div data-testid="evidence-meta" className="border-b border-border pb-3 text-xs">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  <span className="text-muted">规则 ID：<span className="font-mono tabular-nums text-foreground">{evidenceText(card.rule_id)}</span></span>
                  <span className="text-muted">规则版本：<span className="font-mono tabular-nums text-foreground">{evidenceText(card.rule_version)}</span></span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="rounded border border-border bg-elevated px-1.5 py-0.5 text-secondary">{evidenceObservationModeLabel(card.observation_mode)}</span>
                  <span className="rounded border border-border bg-elevated px-1.5 py-0.5 text-secondary">验证：{validationStatusLabel(card.validation_status)}</span>
                  <span className="text-muted">触发轮次：<span className="font-mono tabular-nums text-foreground">{typeof card.episode === 'number' && Number.isFinite(card.episode) ? card.episode : '未知'}</span></span>
                </div>
                <div className="mt-1.5 break-words font-mono text-[10px] text-muted tabular-nums">
                  关联轮次标识：{evidenceText(card.episode_id)}
                </div>
              </div>

              {/* ③ 阻断与缺失警示区 */}
              {(blocks.length > 0 || missing.length > 0) && (
                <div data-testid="evidence-blocks-missing" className="space-y-1.5 border-l-2 border-warning pl-3 text-xs">
                  {blocks.map(code => (
                    <div key={`b-${code}`} className="break-words text-danger">阻断：{evidenceCardBlockLabel(code)}</div>
                  ))}
                  {missing.map(field => (
                    <div key={`m-${field}`} className="break-words text-warning">缺失：{evidenceCardMissingLabel(field)}</div>
                  ))}
                </div>
              )}

              {/* ④ 六维核心证据网格 */}
              <section aria-label="六维核心证据">
                <div className="mb-2 text-xs font-medium text-foreground">核心证据维度</div>
                <dl className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
                  {SIX_FIELDS.map(({ key, label }) => (
                    <div key={String(key)} className="min-w-0 border-b border-border/60 pb-2">
                      <dt className="text-[11px] text-muted">{label}</dt>
                      <dd className="mt-0.5 break-words text-xs leading-relaxed text-foreground">{evidenceText(card[key])}</dd>
                    </div>
                  ))}
                </dl>
              </section>

              {/* 底部时间与版本信息 */}
              <div data-testid="evidence-footer-meta" className="space-y-1 border-t border-border pt-3 text-[11px] text-muted">
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span>事件时间：<span className="font-mono tabular-nums text-foreground">{formatTs(card.event_ts)}</span></span>
                  <span>行情截至：<span className="font-mono tabular-nums text-foreground">{formatTs(card.market_asof_ts)}</span></span>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span>证据有效期至：<span className="font-mono tabular-nums text-foreground">{formatTs(card.expires_at)}</span></span>
                  <span>契约版本：<span className="font-mono tabular-nums text-foreground">{evidenceText(card.schema_version)}</span></span>
                </div>
                {card.stale && <div className="text-warning">提示：行情数据陈旧，证据仅供复盘参考</div>}
              </div>
            </div>
          ) : null}
        </div>

        {/* 底部只读操作栏 */}
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5">
          <button
            type="button"
            data-testid="evidence-copy-link"
            onClick={() => { void handleCopyLink() }}
            className="min-h-[44px] rounded-btn border border-border bg-elevated px-3 py-1.5 text-xs text-foreground hover:bg-elevated/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            复制深链
          </button>
          {pathname !== '/monitor' && (
            <a
              href={`/monitor${stripEvidenceDrawerParams(search) || ''}`}
              data-testid="evidence-goto-monitor"
              onClick={e => { if (onGoMonitor) { e.preventDefault(); onGoMonitor() } }}
              className="min-h-[44px] rounded-btn border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              查看关联监控页
            </a>
          )}
          {copyMsg && <span data-testid="evidence-copy-feedback" role="status" className="min-w-0 break-words text-[11px] text-muted">{copyMsg}</span>}
        </div>
      </div>
    </div>
  )
}

/**
 * 全局 Host：在 Layout 全局 Host 区域挂载（内部复用 `useEvidenceCardFlag`，OFF 时返回 null 0 渲染 0 请求）。
 * 抽屉本体由上方同名 `EvidenceCardDrawer` 组件承担。
 */
export function EvidenceCardDrawerHost({ localStore }: { localStore?: KVStoreLike | null } = {}) {
  // 优先读 Layout 注入的 EvidenceFlagStoreContext（与 Monitor.tsx 共用同一 localStore），props 可覆盖（测试用）
  const ctxStore = useContext(EvidenceFlagStoreContext)
  const effectiveStore = localStore !== undefined ? localStore : ctxStore
  const flag = useEvidenceCardFlag(effectiveStore)
  const effectiveEnabled = useUxDerivedSubFlagEnabled('evidenceCard', flag.enabled, effectiveStore)
  const location = useLocation()
  const navigate = useNavigate()
  const qc = useQueryClient()

  // P2-1 严格只在 ON→OFF 跃迁时取消在途请求并剥离深链参数；
  // 初始默认 OFF 冷进入（如 ?evidence_rule=mr_1）绝不篡改地址栏 URL。
  const prevEnabledRef = useRef(effectiveEnabled)
  useEffect(() => {
    const wasEnabled = prevEnabledRef.current
    prevEnabledRef.current = effectiveEnabled
    if (!wasEnabled || effectiveEnabled) return
    void qc.cancelQueries({ queryKey: ['evidence-drawer'] })
    if (new URLSearchParams(location.search).has('evidence_rule') || EVIDENCE_DRAWER_PARAM_KEYS.some(k => new URLSearchParams(location.search).has(k))) {
      navigate(
        { pathname: location.pathname, search: stripEvidenceDrawerParams(location.search), hash: location.hash },
        { replace: true },
      )
    }
  }, [effectiveEnabled, location.pathname, location.search, location.hash, navigate, qc])

  const target = effectiveEnabled ? parseEvidenceDrawerParams(location.search) : null

  const handleClose = useCallback(() => {
    void qc.cancelQueries({ queryKey: ['evidence-drawer'] })
    navigate(
      { pathname: location.pathname, search: stripEvidenceDrawerParams(location.search), hash: location.hash },
      { replace: true },
    )
  }, [location.pathname, location.search, location.hash, navigate, qc])

  if (!effectiveEnabled || !target) return null
  return (
    <ActiveEvidenceDrawerQuery
      target={target}
      onClose={handleClose}
      pathname={location.pathname}
      search={location.search}
    />
  )
}

function ActiveEvidenceDrawerQuery({
  target,
  onClose,
  pathname,
  search,
}: {
  target: NonNullable<ReturnType<typeof parseEvidenceDrawerParams>>
  onClose: () => void
  pathname: string
  search: string
}) {
  const navigate = useNavigate()
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ['evidence-drawer', target],
    retry: false,
    staleTime: 30_000,
    queryFn: ({ signal }) => api.monitorEvidenceCard({
      ruleId: target.ruleId,
      eventUid: target.eventUid,
      eventTs: target.eventTs,
      symbol: target.symbol,
      source: target.source,
      type: target.type,
      signal,
    }),
  })

  if (error && isAbortError(error)) return null

  return (
    <EvidenceCardDrawer
      card={data}
      isLoading={isLoading}
      error={error instanceof ApiError || error ? error : undefined}
      onClose={onClose}
      onRetry={() => { void refetch() }}
      pathname={pathname}
      onGoMonitor={() => navigate({ pathname: '/monitor', search: stripEvidenceDrawerParams(search), hash: '' }, { replace: true })}
      search={search}
    />
  )
}



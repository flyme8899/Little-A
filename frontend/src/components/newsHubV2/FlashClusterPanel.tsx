import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  newsHubV2Api,
  type ClusterItem,
  type ClustersResponse,
  type FlashItem,
  type FlashResponse,
  type NewsHubV2BaseResponse,
} from '@/lib/api/newsHubV2'
import {
  classifyPanelDegradedState,
  cleanUnknownText,
  formatApiErrorZh,
  formatTimestamp,
  getClusterStableKey,
  getDegradedStateCopy,
  getFlashStableKey,
  resolveBrowseUpdate,
  safeHttpUrl,
} from '@/lib/newsHubV2Utils'
import { FreshnessMetaFooter } from './FreshnessMetaFooter'
import { useDecisionDrawer } from '@/components/ux/decisionDrawer/DecisionDrawerContext'
import { buildNewsDrawerInput } from '@/components/ux/decisionDrawer/entryAdapters'

export interface FlashClusterPanelProps {
  active?: boolean
  onOpenHealth?: () => void
  onBackendDisabled?: () => void
  nextRetryAt?: string | null
  healthAgeSeconds?: number | null
}

type ViewPayload =
  | { mode: 'cluster'; items: ClusterItem[] }
  | { mode: 'stream'; items: FlashItem[] }

type MetaState = (NewsHubV2BaseResponse & { source_to_cluster?: Record<string, string> }) | null

function pickPrimaryTitle(c: ClusterItem): string {
  const records = c.member_records ?? []
  const primary = records.find(r => r.record_key === c.primary_record_key)
  if (primary?.normalized_title) return cleanUnknownText(primary.normalized_title)
  if (records[0]?.normalized_title) return cleanUnknownText(records[0].normalized_title)
  const firstMember = c.members?.[0]
  if (typeof firstMember === 'string' && firstMember.trim()) return cleanUnknownText(firstMember)
  if (firstMember && typeof firstMember === 'object') {
    const rec = firstMember as { title?: unknown; normalized_title?: unknown }
    const t = rec.normalized_title ?? rec.title
    if (t) return cleanUnknownText(t)
  }
  return '未命名事件簇'
}

export function FlashClusterPanel(props: FlashClusterPanelProps = {}) {
  const onOpenHealth = props.onOpenHealth
  const [viewMode, setViewMode] = useState<'cluster' | 'stream'>('cluster')
  const [pageSize, setPageSize] = useState<50 | 100 | 200>(50)
  const [view, setView] = useState<ViewPayload | null>(null)
  const [pending, setPending] = useState<ViewPayload | null>(null)
  const [bufferCount, setBufferCount] = useState(0)
  const [meta, setMeta] = useState<MetaState>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [httpStatus, setHttpStatus] = useState<number | null>(null)
  const [clusterUpstreamLoading, setClusterUpstreamLoading] = useState(false)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const { enabled: decisionDrawerEnabled, openDrawer: openDecisionDrawer } = useDecisionDrawer()

  const ctrlRef = useRef<AbortController | null>(null)
  const clusterUpstreamInFlightRef = useRef(false)
  const loadSeqRef = useRef(0)
  const viewRef = useRef<ViewPayload | null>(null)
  const expandedKeysRef = useRef<Set<string>>(expandedKeys)

  const commitView = (next: ViewPayload | null) => {
    viewRef.current = next
    setView(next)
  }

  const clearExpanded = () => {
    const next = new Set<string>()
    expandedKeysRef.current = next
    setExpandedKeys(next)
  }

  const toggleExpanded = (key: string) => {
    const next = new Set(expandedKeysRef.current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    expandedKeysRef.current = next
    setExpandedKeys(next)
  }

  const load = useCallback((manual: boolean) => {
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    const seq = ++loadSeqRef.current
    setLoading(true)

    const applyResult = <T,>(metaRes: MetaState, nextItems: T[], currentItems: T[], payload: ViewPayload, keyFn: (item: T) => string) => {
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      setMeta(metaRes)
      setError(null)
      setHttpStatus(null)
      setLoading(false)
      const frozen = expandedKeysRef.current.size > 0
      const res = resolveBrowseUpdate(currentItems, nextItems, frozen, keyFn)
      if (res.pending && res.newCount > 0) {
        setPending(payload)
        setBufferCount(res.newCount)
      } else {
        if (!frozen || viewRef.current === null) commitView(payload)
        setPending(null)
        setBufferCount(0)
      }
    }

    const handleError = (err: unknown) => {
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      setError(formatApiErrorZh(err))
      const st = (err as { status?: unknown } | null)?.status
      setHttpStatus(typeof st === 'number' && st > 0 ? st : null)
      setLoading(false)
    }

    if (viewMode === 'cluster') {
      newsHubV2Api.clusters({ limit: pageSize, signal: ctrl.signal })
        .then((res: ClustersResponse) => {
          const items = res.clusters ?? []
          const current: ClusterItem[] = viewRef.current?.mode === 'cluster' ? viewRef.current.items : []
          applyResult(res, items, current, { mode: 'cluster', items }, getClusterStableKey)
        })
        .catch(handleError)
    } else {
      newsHubV2Api.flash({ limit: pageSize, refresh: manual, signal: ctrl.signal })
        .then((res: FlashResponse) => {
          const items = res.items ?? []
          const current: FlashItem[] = viewRef.current?.mode === 'stream' ? viewRef.current.items : []
          applyResult(res, items, current, { mode: 'stream', items }, getFlashStableKey)
        })
        .catch(handleError)
    }
  }, [viewMode, pageSize])

  useEffect(() => {
    clearExpanded()
    setPending(null)
    setBufferCount(0)
    load(false)
  }, [load])

  useEffect(() => () => {
    ctrlRef.current?.abort()
    ctrlRef.current = null
    loadSeqRef.current += 1
  }, [])

  const handleClusterNoCacheRefresh = async () => {
    if (clusterUpstreamInFlightRef.current) return
    clusterUpstreamInFlightRef.current = true
    setClusterUpstreamLoading(true)
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    setHttpStatus(null)

    try {
      const flashRes = await newsHubV2Api.flash({ limit: pageSize, refresh: true, signal: ctrl.signal })
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      if (flashRes.enabled === false || flashRes.status === 'disabled') {
        setMeta(flashRes)
        setLoading(false)
        return
      }

      const res = await newsHubV2Api.clusters({ limit: pageSize, signal: ctrl.signal })
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      const nextItems = res.clusters ?? []
      const current: ClusterItem[] = viewRef.current?.mode === 'cluster' ? viewRef.current.items : []
      setMeta(res)
      setHttpStatus(null)
      setLoading(false)
      if (typeof flashRes.refresh_error === 'string' && flashRes.refresh_error.trim() !== '') {
        setError('上游快讯刷新返回异常标记，已降级展示最新本地缓存快照。')
      }
      const frozen = expandedKeysRef.current.size > 0
      const payload: ViewPayload = { mode: 'cluster', items: nextItems }
      const update = resolveBrowseUpdate(current, nextItems, frozen, getClusterStableKey)
      if (update.pending && update.newCount > 0) {
        setPending(payload)
        setBufferCount(update.newCount)
      } else {
        if (!frozen || viewRef.current === null) commitView(payload)
        setPending(null)
        setBufferCount(0)
      }
    } catch (err) {
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      setError(formatApiErrorZh(err))
      const st = (err as { status?: unknown } | null)?.status
      setHttpStatus(typeof st === 'number' && st > 0 ? st : null)
      setLoading(false)
    } finally {
      clusterUpstreamInFlightRef.current = false
      setClusterUpstreamLoading(false)
    }
  }

  const commitPending = () => {
    if (pending && pending.mode === viewMode) {
      commitView(pending)
    }
    setPending(null)
    setBufferCount(0)
  }

  const disabledCopy = getDegradedStateCopy('STATE_BACKEND_DISABLED')
  const isBackendDisabled = Boolean(meta && (meta.enabled === false || meta.status === 'disabled'))
  const degradedCode = classifyPanelDegradedState(meta)
  const degradedCopy = degradedCode ? getDegradedStateCopy(degradedCode, {
    nextRetryAt: props.nextRetryAt ?? null,
    ageSeconds: props.healthAgeSeconds ?? null,
  }) : null
  const items = view && view.mode === viewMode ? view.items : []
  const sourceToCluster = (meta as ClustersResponse | null)?.source_to_cluster ?? {}

  const renderNewsDecisionButton = (raw: Record<string, unknown>, keyPrefix: string) => {
    if (!decisionDrawerEnabled) return null
    const input = buildNewsDrawerInput(
      { ...raw, freshness_status: raw.freshness_status ?? meta?.freshness_status ?? null },
      '金十资讯工作台 v2',
    )
    if (!input) return null
    const symbol = input.symbol
    return (
      <button
        type="button"
        data-testid={`ux2-news-drawer-${keyPrefix}`}
        data-news-symbol={symbol}
        aria-label={`打开 ${symbol} 决策抽屉`}
        disabled={loading}
        title={loading ? '资讯数据加载中，请稍候' : '打开个股决策抽屉'}
        onClick={e => openDecisionDrawer(input, e.currentTarget)}
        className="rounded-btn border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs text-accent disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
      >
        决策
      </button>
    )
  }

  return (
    <section data-layer="fact" aria-label="盘面快讯与事件簇" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-btn border border-border bg-elevated/40 p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-2 text-sm font-semibold text-foreground">盘面快讯与事件簇</h2>
          <button
            type="button"
            aria-pressed={viewMode === 'cluster'}
            onClick={() => setViewMode('cluster')}
            className={`rounded-btn border px-2.5 py-1 text-xs focus-visible:ring-2 focus-visible:ring-accent ${
              viewMode === 'cluster' ? 'border-accent bg-accent/10 text-accent' : 'border-border bg-base text-secondary'
            }`}
          >
            事件簇视图
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'stream'}
            onClick={() => setViewMode('stream')}
            className={`rounded-btn border px-2.5 py-1 text-xs focus-visible:ring-2 focus-visible:ring-accent ${
              viewMode === 'stream' ? 'border-accent bg-accent/10 text-accent' : 'border-border bg-base text-secondary'
            }`}
          >
            原始快讯流
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-secondary">
          <div className="flex items-center gap-1.5">
            <label htmlFor="flash-page-size">每页条数</label>
            <select
              id="flash-page-size"
              value={pageSize}
              onChange={e => setPageSize(Number(e.target.value) as 50 | 100 | 200)}
              className="rounded-btn border border-border bg-base px-2 py-1 text-base sm:text-sm tabular-nums focus-visible:ring-2 focus-visible:ring-accent"
            >
              <option value={50}>50</option>
              <option value={100}>100</option>
              <option value={200}>200</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => load(true)}
            disabled={loading}
            className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1 text-xs text-accent disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
          >
            刷新快讯
          </button>
        </div>
      </div>

      <div role="status" aria-live="polite" className="min-h-[24px] text-xs text-muted">
        {bufferCount > 0 ? (
          <button
            type="button"
            onClick={commitPending}
            className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            有 {bufferCount} 条新快讯 · 点击载入
          </button>
        ) : loading ? (
          <span>正在读取本地快照…</span>
        ) : null}
      </div>

      {isBackendDisabled ? (
        <div className="rounded-btn border border-border bg-elevated/40 p-4 text-sm">
          <h3 className="font-semibold text-foreground">{disabledCopy.title}</h3>
          <p className="mt-1 text-secondary">{disabledCopy.description}</p>
          <Link
            to="/hot-events"
            className="mt-3 inline-block rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            返回热门事件
          </Link>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="rounded-btn border border-rose-300 bg-rose-50/40 p-3 text-sm text-rose-700">
          <p>{error}{httpStatus !== null ? `（HTTP ${httpStatus}）` : ''}</p>
          <button
            type="button"
            onClick={() => load(false)}
            className="mt-2 rounded-btn border border-border bg-base px-3 py-1 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-accent"
          >
            重试请求
          </button>
        </div>
      ) : null}

      {!isBackendDisabled && degradedCopy && degradedCode !== 'STATE_BACKEND_DISABLED' ? (
        <div className="rounded-btn border border-amber-300/60 bg-amber-50/30 p-3 text-sm">
          <h3 className="font-medium text-foreground">{degradedCopy.title}</h3>
          <p className="mt-1 text-xs text-secondary">{degradedCopy.description}</p>
          {degradedCode === 'STATE_CIRCUIT_OPEN' && onOpenHealth ? (
            <button
              type="button"
              onClick={onOpenHealth}
              className="mt-2 rounded-btn border border-border bg-base px-3 py-1 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
            >
              {degradedCopy.actionLabel}
            </button>
          ) : degradedCode === 'STATE_NO_CACHE' ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={loading || clusterUpstreamLoading}
                onClick={() => {
                  if (viewMode === 'cluster') void handleClusterNoCacheRefresh()
                  else load(true)
                }}
                className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1 text-xs text-accent disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
              >
                {degradedCopy.actionLabel}
              </button>
              <span className="text-xs text-muted">显式受控拉取将计入当日调用额度</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {!isBackendDisabled && !loading && items.length === 0 && !error && !degradedCopy && view !== null ? (
        <p className="text-xs text-muted">当前页条数为 0 条本地记录，可调整每页条数或显式刷新。</p>
      ) : null}

      {!isBackendDisabled && viewMode === 'cluster' ? (
        <div className="space-y-3">
          {(items as ClusterItem[]).map((c, idx) => {
            const key = getClusterStableKey(c)
            const isOpen = expandedKeys.has(key)
            const records = c.member_records ?? []
            const count = records.length || c.member_count || c.members?.length || 0
            return (
              <article key={key || idx} className="rounded-btn border border-border bg-base p-3">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <h3 className="min-w-0 break-words text-sm font-semibold text-foreground">{pickPrimaryTitle(c)}</h3>
                  <div className="flex shrink-0 flex-wrap gap-1.5 text-xs text-secondary">
                    {c.event_type ? (
                      <span className="rounded bg-elevated px-1.5 py-0.5">{cleanUnknownText(c.event_type)}</span>
                    ) : null}
                    <span className="rounded bg-elevated px-1.5 py-0.5 tabular-nums">
                      来源 {c.sources?.length || count} 源
                    </span>
                    {renderNewsDecisionButton({ ...c, content: pickPrimaryTitle(c) } as unknown as Record<string, unknown>, `cluster-${key || idx}`)}
                  </div>
                </div>
                <p className="mt-1 text-xs text-muted tabular-nums">
                  时间跨度 {formatTimestamp(c.first_pub_time)} 至 {formatTimestamp(c.last_pub_time)} · 簇号 {cleanUnknownText(c.cluster_id)}
                </p>
                <div className="mt-2">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={`cluster-body-${idx}`}
                    onClick={() => toggleExpanded(key)}
                    className="rounded-btn border border-border px-2.5 py-1 text-xs text-accent hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {isOpen ? '收起成员来源' : `展开全部 ${count} 条成员来源`}
                  </button>
                </div>
                {isOpen ? (
                  <div id={`cluster-body-${idx}`} className="mt-3 space-y-2 border-t border-border pt-2">
                    <p className="text-xs text-muted tabular-nums">
                      溯源映射表共 {Object.keys(sourceToCluster).length} 条映射 · 全部 {count} 条成员来源并列展示（含次源，不按置信度隐藏）
                    </p>
                    {records.map((rec, rIdx) => {
                      const linkUrl = safeHttpUrl(rec.normalized_url || rec.url)
                      const mapped = sourceToCluster[rec.record_key] ?? rec.record_key
                      return (
                        <div key={`${rec.record_key}-${rIdx}`} className="rounded border border-border/70 bg-elevated/30 p-2 text-xs">
                          <p className="text-sm text-foreground">{cleanUnknownText(rec.normalized_title)}</p>
                          <p className="mt-1 text-muted">
                            来源 {cleanUnknownText(rec.source)} · 发布时间 <span className="tabular-nums">{formatTimestamp(rec.pub_time)}</span>
                          </p>
                          <p className="mt-1 break-all text-muted tabular-nums">
                            记录键 {rec.record_key} · 所属簇 {rec.cluster_id || c.cluster_id} · 映射簇 {mapped}
                          </p>
                          {linkUrl ? (
                            <a
                              href={linkUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="mt-1 inline-block text-accent hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              原文外链
                            </a>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                ) : null}
                <FreshnessMetaFooter
                  compact
                  source={c.source}
                  pubTime={c.pub_time || c.last_pub_time}
                  fetchedAtCst={c.fetched_at_cst}
                  lastSuccessAt={c.last_success_at}
                  freshnessStatus={c.freshness_status}
                />
              </article>
            )
          })}
        </div>
      ) : null}

      {!isBackendDisabled && viewMode === 'stream' ? (
        <div className="space-y-2">
          {(items as FlashItem[]).map((item, idx) => {
            const key = getFlashStableKey(item)
            const isOpen = expandedKeys.has(key)
            const linkUrl = safeHttpUrl(item.url || item.raw_url)
            return (
              <article key={`${key}-${idx}`} className="rounded-btn border border-border bg-base p-3">
                <p className="text-sm text-foreground">{cleanUnknownText(item.content)}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleExpanded(key)}
                    className="rounded border border-border px-2 py-0.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {isOpen ? '收起详情' : '展开详情'}
                  </button>
                  {linkUrl ? (
                    <a
                      href={linkUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-accent hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      原文外链
                    </a>
                  ) : null}
                  {renderNewsDecisionButton(item as unknown as Record<string, unknown>, `flash-${key || idx}-${idx}`)}
                </div>
                {isOpen ? (
                  <p className="mt-1 break-all text-xs text-muted">
                    来源 {cleanUnknownText(item.source)} · 记录标识 {item.source_id ?? '未知'} · 发布时间 {formatTimestamp(item.pub_time)}
                  </p>
                ) : null}
                <FreshnessMetaFooter
                  compact
                  source={item.source}
                  pubTime={item.pub_time}
                  fetchedAtCst={item.fetched_at_cst}
                  lastSuccessAt={item.last_success_at}
                  freshnessStatus={item.freshness_status}
                />
              </article>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}

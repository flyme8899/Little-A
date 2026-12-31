import { useCallback, useContext, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { newsHubV2Api, type HealthResponse, type QuotesResponse } from '@/lib/api/newsHubV2'
import { useNewsHubV2Flag } from '@/lib/newsHubV2Flag'
import { useUxDerivedSubFlagEnabled } from '@/lib/uxMasterPreviewFlag'
import { UiV9LocalStoreContext, type KVStoreLike } from '@/lib/uiV9Flags'
import {
  cleanUnknownText,
  evaluateFreshness,
  formatApiErrorZh,
  getDegradedStateCopy,
  resolveGlobalQuotaUsed,
} from '@/lib/newsHubV2Utils'
import { FreshnessMetaFooter } from '@/components/newsHubV2/FreshnessMetaFooter'
import { MacroAndCalendarStrip } from '@/components/newsHubV2/MacroAndCalendarStrip'
import { FlashClusterPanel } from '@/components/newsHubV2/FlashClusterPanel'
import { CalendarReplayPanel } from '@/components/newsHubV2/CalendarReplayPanel'
import { EvidenceHubPanel } from '@/components/newsHubV2/EvidenceHubPanel'
import { OpinionSearchPanel } from '@/components/newsHubV2/OpinionSearchPanel'
import { HealthQuotaDrawer } from '@/components/newsHubV2/HealthQuotaDrawer'

export type NewsHubV2Tab = 'flash' | 'calendar' | 'evidence' | 'opinion'

type FlagValue = ReturnType<typeof useNewsHubV2Flag>

const TABS: ReadonlyArray<{ key: NewsHubV2Tab; label: string }> = [
  { key: 'flash', label: '盘面快讯与事件簇' },
  { key: 'calendar', label: '结构化财经日历' },
  { key: 'evidence', label: '确定性证据库' },
  { key: 'opinion', label: '深度检索与观点参考' },
]

export function NewsHubV2Page({ localStore }: { localStore?: KVStoreLike | null } = {}) {
  const ctxStore = useContext(UiV9LocalStoreContext)
  const flagStore = localStore !== undefined ? localStore : ctxStore
  const flagBase = useNewsHubV2Flag(flagStore)
  const newsDerivedEnabled = useUxDerivedSubFlagEnabled('newsHubV2', flagBase.enabled, flagStore)
  const flag: FlagValue = { ...flagBase, enabled: newsDerivedEnabled }

  if (!flag.enabled) return <Navigate to="/hot-events" replace />
  return <NewsHubV2Workspace flag={flag} />
}

function NewsHubV2Workspace({ flag }: { flag: FlagValue }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const rawTab = searchParams.get('tab')
  const activeTab: NewsHubV2Tab = rawTab === 'calendar' || rawTab === 'evidence' || rawTab === 'opinion'
    ? rawTab
    : 'flash'

  const [healthData, setHealthData] = useState<HealthResponse | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)
  const [healthError, setHealthError] = useState<string | null>(null)
  const [healthOpen, setHealthOpen] = useState(false)
  const [quotesData, setQuotesData] = useState<QuotesResponse | null>(null)
  const [quotesLoading, setQuotesLoading] = useState(false)
  const [quotesError, setQuotesError] = useState<string | null>(null)
  const [calendarHistorical, setCalendarHistorical] = useState(false)
  const [calendarRefreshNonce, setCalendarRefreshNonce] = useState(0)

  const healthInFlightRef = useRef<Promise<HealthResponse> | null>(null)
  const mountedRef = useRef(true)
  const quotesCtrlRef = useRef<AbortController | null>(null)
  const quotesManualInFlightRef = useRef(false)
  const lastQuotesManualAtRef = useRef(0)
  const tabRefs = useRef<Record<NewsHubV2Tab, HTMLButtonElement | null>>({
    flash: null,
    calendar: null,
    evidence: null,
    opinion: null,
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      quotesCtrlRef.current?.abort()
      quotesCtrlRef.current = null
      quotesManualInFlightRef.current = false
    }
  }, [])

  const loadHealth = useCallback((): Promise<HealthResponse> => {
    if (healthInFlightRef.current) return healthInFlightRef.current
    if (mountedRef.current) setHealthLoading(true)
    const p = newsHubV2Api.health()
      .then(h => {
        if (mountedRef.current) {
          setHealthData(h)
          setHealthError(null)
        }
        return h
      })
      .catch(e => {
        if (mountedRef.current) setHealthError(formatApiErrorZh(e))
        throw e
      })
      .finally(() => {
        healthInFlightRef.current = null
        if (mountedRef.current) setHealthLoading(false)
      })
    healthInFlightRef.current = p
    p.catch(() => {})
    return p
  }, [])

  const fetchQuotes = useCallback((refresh: boolean) => {
    if (refresh) {
      if (quotesManualInFlightRef.current) return
      if (Date.now() - lastQuotesManualAtRef.current < 60_000) return
      quotesManualInFlightRef.current = true
      lastQuotesManualAtRef.current = Date.now()
    }
    if (quotesCtrlRef.current && !quotesCtrlRef.current.signal.aborted) {
      if (refresh || !quotesManualInFlightRef.current) quotesCtrlRef.current.abort()
      else return
    }
    const ctrl = new AbortController()
    quotesCtrlRef.current = ctrl
    setQuotesLoading(true)
    newsHubV2Api.quotes({ refresh, signal: ctrl.signal })
      .then(res => {
        if (ctrl.signal.aborted || !mountedRef.current) return
        setQuotesData(res)
        setQuotesError(null)
      })
      .catch(err => {
        if (ctrl.signal.aborted || !mountedRef.current) return
        setQuotesError(formatApiErrorZh(err))
      })
      .finally(() => {
        if (quotesCtrlRef.current === ctrl) {
          quotesManualInFlightRef.current = false
          if (mountedRef.current) setQuotesLoading(false)
        }
      })
  }, [])

  useEffect(() => {
    void loadHealth()
  }, [loadHealth])

  const backendDisabled = Boolean(healthData && (healthData.enabled === false || healthData.status === 'disabled'))
  const backendReady = healthData !== null && !backendDisabled

  useEffect(() => {
    if (!backendReady) return
    fetchQuotes(false)
  }, [backendReady, fetchQuotes])

  const activateTab = (key: NewsHubV2Tab) => {
    const next = new URLSearchParams(searchParams)
    if (key === 'flash') next.delete('tab')
    else next.set('tab', key)
    setSearchParams(next, { replace: false })
  }

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, key: NewsHubV2Tab) => {
    const order = TABS.map(t => t.key)
    const idx = order.indexOf(key)
    let nextKey: NewsHubV2Tab | null = null
    if (e.key === 'ArrowRight') nextKey = order[(idx + 1) % order.length]
    else if (e.key === 'ArrowLeft') nextKey = order[(idx - 1 + order.length) % order.length]
    else if (e.key === 'Home') nextKey = order[0]
    else if (e.key === 'End') nextKey = order[order.length - 1]
    if (nextKey !== null) {
      e.preventDefault()
      activateTab(nextKey)
      tabRefs.current[nextKey]?.focus()
    }
  }

  const openHealthDrawer = () => {
    setHealthOpen(true)
    void loadHealth()
  }

  const disabledCopy = getDegradedStateCopy('STATE_BACKEND_DISABLED')
  const healthFresh = evaluateFreshness({
    freshness_status: healthData?.freshness_status,
    fetched_at_cst: healthData?.fetched_at_cst,
    last_success_at: healthData?.last_success_at,
    pub_time: healthData?.pub_time,
    refresh_error: healthData?.refresh_error,
  })
  const quotaUsed = resolveGlobalQuotaUsed(healthData?.quota?.used_today)
  const quotaLimit = healthData?.quota?.daily_limit
  const limitText = quotaLimit !== undefined && Number.isFinite(quotaLimit) ? String(quotaLimit) : '未知'
  const quotaText = `${quotaUsed} / ${limitText}`
  const nextRetryAt = healthData?.circuit?.next_retry_at ?? healthData?.next_retry_at ?? null
  const healthAgeSeconds = healthData
    ? evaluateFreshness({
      freshness_status: healthData.freshness_status === 'circuit_open' ? null : healthData.freshness_status,
      fetched_at_cst: healthData.fetched_at_cst,
      last_success_at: healthData.last_success_at,
      pub_time: healthData.pub_time,
    }).ageSeconds
    : null
  const healthBadgeText = healthFresh.level === 'unknown'
    ? `○ 未知 · 额度 ${quotaText}`
    : `${healthFresh.icon} ${healthFresh.label} · 额度 ${quotaText}`

  return (
    <main
      className="min-h-screen scroll-pt-16 bg-base px-3 py-4 text-foreground sm:px-5"
      style={{ scrollPaddingBlockStart: '64px' }}
    >
      <div className="mx-auto max-w-7xl space-y-4">
        <header className="rounded-btn border border-border bg-elevated/40 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold text-foreground">资讯工作台</h1>
              <span className="shrink-0 rounded bg-accent/10 px-2 py-0.5 text-xs text-accent">只读 · 不推送</span>
              {flag.isUrlPreview ? <span className="shrink-0 rounded bg-elevated px-2 py-0.5 text-xs text-secondary">URL 预览态</span> : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={openHealthDrawer}
                aria-label="打开状态与配额抽屉"
                className="rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
              >
                {healthBadgeText}
              </button>
              {activeTab === 'calendar' && backendReady ? (
                <button
                  type="button"
                  disabled={calendarHistorical}
                  title={calendarHistorical ? '历史回放态已锁定，禁止实时刷新' : undefined}
                  onClick={() => setCalendarRefreshNonce(n => n + 1)}
                  className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs text-accent disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
                >
                  刷新当前页
                </button>
              ) : null}
            </div>
          </div>

          {flag.isUrlPreview ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-btn border border-accent/30 bg-accent/5 p-2 text-xs text-secondary">
              <span>当前为链接临时预览开启，不会自动写入本设备长期偏好。</span>
              <button
                type="button"
                onClick={() => flag.enableNewsHubV2()}
                className="rounded-btn border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
              >
                保持开启（本设备）
              </button>
              <button
                type="button"
                onClick={() => flag.disableNewsHubV2()}
                className="rounded-btn border border-border bg-base px-2.5 py-1 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
              >
                关闭预览
              </button>
            </div>
          ) : null}

          {flag.localStorageUnavailable ? (
            <p className="mt-2 text-xs text-amber-700">当前仅本标签页生效（本地存储不可用）</p>
          ) : null}

          <FreshnessMetaFooter
            compact
            source={healthData?.source}
            pubTime={healthData?.pub_time}
            fetchedAtCst={healthData?.fetched_at_cst}
            lastSuccessAt={healthData?.last_success_at}
            freshnessStatus={healthData?.freshness_status}
            refreshError={healthData?.refresh_error}
          />
        </header>

        {backendDisabled ? (
          <section aria-label="后端开关未启用" className="rounded-btn border border-border bg-elevated/40 p-5 text-sm">
            <h2 className="text-base font-semibold text-foreground">{disabledCopy.title}</h2>
            <p className="mt-2 text-secondary">{disabledCopy.description}</p>
            <p className="mt-2 text-xs text-muted">
              当前健康状态：{cleanUnknownText(healthData?.freshness_label || healthFresh.label)}；后端开关恢复前本页不会挂载各栏目面板，也不会自动重试。
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Link
                to="/hot-events"
                className="inline-block rounded-btn border border-accent/40 bg-accent/10 px-4 py-2 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
              >
                返回热门事件
              </Link>
              <button
                type="button"
                onClick={openHealthDrawer}
                className="rounded-btn border border-border bg-base px-3 py-2 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
              >
                查看状态与配额
              </button>
            </div>
          </section>
        ) : !backendReady ? (
          healthError ? (
            <div role="alert" className="rounded-btn border border-rose-300 bg-rose-50/40 p-4 text-sm text-rose-700">
              <p>工作台状态检查未完成：{cleanUnknownText(healthError)}</p>
              <button
                type="button"
                disabled={healthLoading}
                onClick={() => { void loadHealth().catch(() => {}) }}
                className="mt-3 rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-foreground disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
              >
                重试检查状态
              </button>
            </div>
          ) : (
            <div role="status" className="rounded-btn border border-border bg-elevated/40 p-5 text-sm text-secondary">
              正在检查工作台后端状态…
            </div>
          )
        ) : (
          <>
            <MacroAndCalendarStrip
              quotes={quotesData}
              quotesLoading={quotesLoading}
              quotesError={quotesError}
              onRefreshQuotes={() => fetchQuotes(true)}
              onOpenHealth={openHealthDrawer}
              health={healthData}
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div role="tablist" aria-label="资讯工作台栏目" className="flex flex-wrap gap-1 rounded-btn border border-border bg-elevated/40 p-1">
                {TABS.map(t => {
                  const selected = activeTab === t.key
                  return (
                    <button
                      key={t.key}
                      ref={el => { tabRefs.current[t.key] = el }}
                      type="button"
                      role="tab"
                      id={`nh2-tab-${t.key}`}
                      aria-selected={selected}
                      aria-controls={`nh2-panel-${t.key}`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => activateTab(t.key)}
                      onKeyDown={e => handleTabKeyDown(e, t.key)}
                      className={`rounded-btn px-3 py-2 text-xs sm:text-sm focus-visible:ring-2 focus-visible:ring-accent ${
                        selected ? 'bg-accent text-white font-medium' : 'text-secondary hover:bg-elevated'
                      }`}
                    >
                      {t.label}
                    </button>
                  )
                })}
              </div>
              <span className="shrink-0 rounded border border-border bg-base px-2 py-1 text-xs text-secondary">
                {activeTab === 'opinion' ? '观点层' : '事实层'}
              </span>
            </div>

            <div
              role="tabpanel"
              id={`nh2-panel-${activeTab}`}
              aria-labelledby={`nh2-tab-${activeTab}`}
              tabIndex={0}
              className="min-w-0 focus-visible:ring-2 focus-visible:ring-accent"
            >
              {activeTab === 'flash' ? (
                <FlashClusterPanel
                  onOpenHealth={openHealthDrawer}
                  nextRetryAt={nextRetryAt}
                  healthAgeSeconds={healthAgeSeconds}
                />
              ) : activeTab === 'calendar' ? (
                <CalendarReplayPanel
                  onOpenHealth={openHealthDrawer}
                  onHistoricalChange={setCalendarHistorical}
                  refreshNonce={calendarRefreshNonce}
                  nextRetryAt={nextRetryAt}
                  healthAgeSeconds={healthAgeSeconds}
                />
              ) : activeTab === 'evidence' ? (
                <EvidenceHubPanel />
              ) : (
                <OpinionSearchPanel />
              )}
            </div>
          </>
        )}

        <HealthQuotaDrawer
          open={healthOpen}
          onClose={() => setHealthOpen(false)}
          health={healthData}
          loading={healthLoading}
          error={healthError}
          onRefresh={() => { void loadHealth() }}
        />
      </div>
    </main>
  )
}

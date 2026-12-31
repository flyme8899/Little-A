import { useCallback, useEffect, useRef, useState } from 'react'
import {
  newsHubV2Api,
  type CalendarEntry,
  type CalendarResponse,
  type HealthResponse,
  type KlineResponse,
  type QuotesResponse,
} from '@/lib/api/newsHubV2'
import {
  QUOTE_FALLBACK_NAMES,
  QUOTE_GROUPS,
  cleanUnknownText,
  evaluateFreshness,
  formatApiErrorZh,
  formatTimestamp,
  getDegradedStateCopy,
  resolveGlobalQuotaUsed,
} from '@/lib/newsHubV2Utils'
import { FreshnessMetaFooter } from './FreshnessMetaFooter'

const MANUAL_KLINE_COOLDOWN_MS = 60_000

export interface MacroAndCalendarStripProps {
  quotes: QuotesResponse | null
  quotesLoading?: boolean
  quotesError?: string | null
  onRefreshQuotes: () => void
  onOpenHealth?: () => void
  health?: HealthResponse | null
}

function pubTimeSortValue(e: CalendarEntry): string {
  return e.pub_time ?? ''
}

function changeTone(upsPercent: string | number | null | undefined): { arrow: string; word: string; cls: string } {
  const s = upsPercent === null || upsPercent === undefined ? '' : String(upsPercent)
  const n = Number(s.replace('%', ''))
  if (s.trim() === '' || Number.isNaN(n) || n === 0) return { arrow: '—', word: '平', cls: 'text-muted' }
  return n > 0
    ? { arrow: '▲', word: '涨', cls: 'text-rose-600' }
    : { arrow: '▼', word: '跌', cls: 'text-emerald-600' }
}

export function MacroAndCalendarStrip({
  quotes,
  quotesLoading = false,
  quotesError = null,
  onRefreshQuotes,
  onOpenHealth,
  health = null,
}: MacroAndCalendarStripProps) {
  const [mobileOpen, setMobileOpen] = useState(false)
  const [calendarData, setCalendarData] = useState<CalendarResponse | null>(null)
  const [calendarError, setCalendarError] = useState<string | null>(null)

  const [activeCode, setActiveCode] = useState<string | null>(null)
  const [klineData, setKlineData] = useState<KlineResponse | null>(null)
  const [klineLoading, setKlineLoading] = useState(false)
  const [klineError, setKlineError] = useState<string | null>(null)
  const [cooldownNote, setCooldownNote] = useState<string | null>(null)

  const reqSeqRef = useRef(0)
  const activeCtrlRef = useRef<AbortController | null>(null)
  const cacheRef = useRef<Map<string, KlineResponse>>(new Map())
  const lastManualRefreshRef = useRef<Record<string, number>>({})
  const inFlightRefreshRef = useRef(false)
  const manualQuoteLockRef = useRef({ inFlight: false, lastAt: 0 })

  useEffect(() => {
    if (!quotesLoading) manualQuoteLockRef.current.inFlight = false
  }, [quotesLoading])

  useEffect(() => {
    const ctrl = new AbortController()
    let cancelled = false
    newsHubV2Api.calendar({ refresh: false, signal: ctrl.signal })
      .then(res => {
        if (cancelled || ctrl.signal.aborted) return
        setCalendarData(res)
        setCalendarError(null)
      })
      .catch(err => {
        if (cancelled || ctrl.signal.aborted) return
        setCalendarError(formatApiErrorZh(err))
      })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [])

  useEffect(() => () => {
    activeCtrlRef.current?.abort()
    activeCtrlRef.current = null
    reqSeqRef.current += 1
  }, [])

  const requestKline = useCallback((code: string, refresh: boolean) => {
    activeCtrlRef.current?.abort()
    const ctrl = new AbortController()
    activeCtrlRef.current = ctrl
    const seq = ++reqSeqRef.current
    setKlineLoading(true)
    setKlineError(null)
    newsHubV2Api.kline({ code, count: 100, refresh, signal: ctrl.signal })
      .then(res => {
        if (ctrl.signal.aborted || seq !== reqSeqRef.current) return
        setKlineData(res)
        setKlineError(null)
        if (res.bars && res.bars.length > 0) cacheRef.current.set(code, res)
        setKlineLoading(false)
      })
      .catch(err => {
        if (ctrl.signal.aborted || seq !== reqSeqRef.current) return
        setKlineError(formatApiErrorZh(err))
        setKlineLoading(false)
      })
      .finally(() => {
        if (seq === reqSeqRef.current) inFlightRefreshRef.current = false
      })
  }, [])

  const closeMicroChart = () => {
    activeCtrlRef.current?.abort()
    activeCtrlRef.current = null
    reqSeqRef.current += 1
    inFlightRefreshRef.current = false
    setActiveCode(null)
    setKlineData(null)
    setKlineLoading(false)
    setKlineError(null)
    setCooldownNote(null)
  }

  const handleSelectCode = (code: string) => {
    if (activeCode === code) return
    setActiveCode(code)
    setKlineError(null)
    setCooldownNote(null)
    inFlightRefreshRef.current = false
    const cached = cacheRef.current.get(code)
    setKlineData(cached ?? null)
    requestKline(code, false)
  }

  const handleManualQuoteRefresh = () => {
    const now = Date.now()
    if (quotesLoading || manualQuoteLockRef.current.inFlight || now - manualQuoteLockRef.current.lastAt < MANUAL_KLINE_COOLDOWN_MS) {
      return
    }
    manualQuoteLockRef.current.inFlight = true
    manualQuoteLockRef.current.lastAt = now
    onRefreshQuotes()
  }

  const handleManualRefreshKline = () => {
    if (!activeCode) return
    const now = Date.now()
    if (inFlightRefreshRef.current || now - (lastManualRefreshRef.current[activeCode] ?? 0) < MANUAL_KLINE_COOLDOWN_MS) {
      setCooldownNote('微图处于冷却窗口内，已拦截重复联网刷新')
      return
    }
    lastManualRefreshRef.current[activeCode] = now
    inFlightRefreshRef.current = true
    setCooldownNote(null)
    requestKline(activeCode, true)
  }

  const highStarEntries = (calendarData?.entries ?? [])
    .filter(e => Number(e.star) >= 3)
    .slice()
    .sort((a, b) => pubTimeSortValue(a).localeCompare(pubTimeSortValue(b)))
  const highStarCount = highStarEntries.length
  const nextPending = highStarEntries.find(e => !(e.actual && e.actual.trim() !== '')) ?? null
  const publishedDesc = highStarEntries.filter(e => Boolean(e.actual && e.actual.trim() !== ''))
  const lastPublished = publishedDesc.length > 0 ? publishedDesc[publishedDesc.length - 1] : null

  const itemByCode = new Map((quotes?.items ?? []).map(item => [item.code, item]))
  const missingCodes = quotes?.missing_codes ?? []
  const quota = health?.quota
  const quotaDailyLimit = quota && Number.isFinite(quota.daily_limit) ? quota.daily_limit : null
  const remainingQuota = quotaDailyLimit !== null ? Math.max(0, quotaDailyLimit - resolveGlobalQuotaUsed(quota?.used_today)) : null
  const refreshErrorCodes = quotes?.refresh_errors ? Object.keys(quotes.refresh_errors) : []

  const shownKline = activeCode && klineData && klineData.code === activeCode ? klineData : null
  const klineEmpty = Boolean(
    shownKline && (
      shownKline.status_marker === 'UNFETCHED'
      || shownKline.status_marker === 'OUT_OF_24H_WINDOW_OR_EMPTY'
      || shownKline.status === 'no_cache'
      || !shownKline.bars
      || shownKline.bars.length === 0
    ),
  )
  const klineCopy = getDegradedStateCopy('STATE_KLINE_EMPTY_24H')
  const klineRefreshError = Boolean(
    shownKline && typeof shownKline.refresh_error === 'string' && shownKline.refresh_error.trim() !== '',
  )
  const sortedBars = shownKline && shownKline.bars
    ? shownKline.bars.slice().sort((a, b) => a.time - b.time)
    : []
  const closeValues = sortedBars.map(b => Number(b.close)).filter(v => Number.isFinite(v))
  const minClose = closeValues.length ? Math.min(...closeValues) : null
  const maxClose = closeValues.length ? Math.max(...closeValues) : null
  const points = closeValues.length > 0
    ? closeValues.map((v, i) => {
      const x = closeValues.length === 1 ? 120 : (i / (closeValues.length - 1)) * 236 + 2
      const y = minClose !== null && maxClose !== null && maxClose !== minClose
        ? 58 - ((v - minClose) / (maxClose - minClose)) * 52
        : 32
      return `${x.toFixed(1)},${y.toFixed(1)}`
    }).join(' ')
    : ''

  const renderPulseCard = (title: string, entry: CalendarEntry | null) => (
    <div className="rounded-btn border border-border bg-base p-2 min-w-0">
      <div className="text-xs text-muted">{title}</div>
      {entry ? (
        <div className="mt-1 min-w-0">
          <div className="truncate text-sm font-medium text-foreground" title={cleanUnknownText(entry.title)}>
            {cleanUnknownText(entry.title)}
          </div>
          <div className="mt-1 text-xs text-muted tabular-nums">
            {formatTimestamp(entry.pub_time)} · {entry.star} 星
          </div>
          <dl className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 text-xs text-secondary tabular-nums">
            <div className="flex justify-between gap-1"><dt>实际</dt><dd>{entry.actual?.trim() ? cleanUnknownText(entry.actual) : '待公布'}</dd></div>
            <div className="flex justify-between gap-1"><dt>预期</dt><dd>{entry.consensus?.trim() ? cleanUnknownText(entry.consensus) : '—'}</dd></div>
            <div className="flex justify-between gap-1"><dt>前值</dt><dd>{entry.previous?.trim() ? cleanUnknownText(entry.previous) : '—'}</dd></div>
            <div className="flex justify-between gap-1"><dt>修订</dt><dd>{entry.revised?.trim() ? cleanUnknownText(entry.revised) : '—'}</dd></div>
          </dl>
        </div>
      ) : (
        <div className="mt-1 text-xs text-muted">本地暂无已识别的高星记录</div>
      )}
    </div>
  )

  return (
    <section aria-label="宏观风向与高星日历" className="mb-4 rounded-btn border border-border bg-elevated/40 p-3">
      <button
        type="button"
        aria-expanded={mobileOpen}
        aria-controls="macro-strip-body"
        onClick={() => {
          setMobileOpen(prev => {
            if (prev) closeMicroChart()
            return !prev
          })
        }}
        className="flex min-h-[44px] w-full items-center justify-between rounded-btn border border-border bg-base px-3 text-sm font-medium text-foreground focus-visible:ring-2 focus-visible:ring-accent lg:hidden"
      >
        <span>{`宏观风向（13 品种）· 今日高星 ${highStarCount} 项 · ${mobileOpen ? '收起' : '展开'}`}</span>
      </button>

      <div id="macro-strip-body" className={mobileOpen ? 'block' : 'hidden lg:block'}>
        <div className="mt-3 grid gap-4 lg:grid-cols-[minmax(0,1.85fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">宏观风向（锁定 13 主池）</h2>
              <span className="text-xs text-muted">点击品种查看近 24 小时 1 分钟线微图</span>
            </div>
            {quotesLoading && !quotes ? (
              <p role="status" className="mb-2 text-xs text-muted">正在读取宏观行情缓存…</p>
            ) : null}
            {quotesError ? <p role="alert" className="mb-2 text-xs text-rose-600">{quotesError}</p> : null}
            {refreshErrorCodes.length > 0 ? (
              <p role="status" className="mb-2 rounded border border-amber-300/60 bg-amber-50/30 px-2 py-1.5 text-xs text-amber-700">
                部分宏观品种刷新未完成（展示本地缓存快照）：{refreshErrorCodes.map(code => cleanUnknownText(code)).join('、')}
              </p>
            ) : null}
            <div className="space-y-3">
              {QUOTE_GROUPS.map(group => (
                <div key={group.label}>
                  <h3 className="mb-1 text-xs font-medium text-muted">{group.label}</h3>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                    {group.codes.map(code => {
                      const item = itemByCode.get(code)
                      const label = quotes?.quote_names?.[code] || item?.name || QUOTE_FALLBACK_NAMES[code] || code
                      const tone = changeTone(item?.ups_percent)
                      const fresh = evaluateFreshness({
                        freshness_status: item?.freshness_status,
                        fetched_at_cst: item?.fetched_at_cst,
                        last_success_at: item?.last_success_at,
                        pub_time: item?.pub_time,
                      })
                      return (
                        <button
                          key={code}
                          type="button"
                          aria-label={`${label}（${code}），点击查看微图`}
                          aria-pressed={activeCode === code}
                          onClick={() => handleSelectCode(code)}
                          className={`flex min-w-0 flex-col gap-1 rounded-btn border p-2 text-left focus-visible:ring-2 focus-visible:ring-accent ${
                            activeCode === code ? 'border-accent bg-accent/10' : 'border-border bg-base hover:bg-elevated/60'
                          }`}
                        >
                          <span className="min-w-0 truncate text-xs text-secondary">{label}（{code}）</span>
                          <span className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
                            <span className="text-sm font-semibold text-foreground">
                              {item && item.close !== null && item.close !== undefined ? String(item.close) : '未拉取'}
                            </span>
                            <span className={`text-xs ${tone.cls}`}>
                              {tone.arrow} {item?.ups_percent !== null && item?.ups_percent !== undefined ? String(item.ups_percent) : '—'}（{tone.word}）
                            </span>
                          </span>
                          <span className="text-xs text-muted">
                            {item ? `${fresh.icon} ${fresh.label}` : '○ 未拉取'} · 抓取 {formatTimestamp(item?.fetched_at_cst)}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
              <div className="min-w-0 space-y-1">
                <p>A 股宽基沿用本地行情；宏观品种仅作中性跨市场对照，不构成买卖建议。</p>
                {missingCodes.length > 0 ? (
                  <p className="tabular-nums">部分品种尚无本地快照：{missingCodes.join('、')}</p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={handleManualQuoteRefresh}
                disabled={quotesLoading}
                className="shrink-0 rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-foreground hover:bg-elevated disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
              >
                刷新宏观行情（计入额度）
              </button>
            </div>
          </div>

          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">今日高星日历脉搏</h2>
              <span className="text-xs text-muted tabular-nums">≥3 星共 {highStarCount} 项</span>
            </div>
            {calendarError ? <p role="alert" className="text-xs text-rose-600">{calendarError}</p> : null}
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
              {renderPulseCard('下一项待公布', nextPending)}
              {renderPulseCard('最近已公布', lastPublished)}
            </div>
            <p className="text-xs text-muted">时间口径：{calendarData?.pub_time_tz_note || '推定 CST'}；金十来源口径，不构成买卖建议。</p>
            {onOpenHealth ? (
              <button
                type="button"
                onClick={onOpenHealth}
                className="text-xs text-accent hover:underline focus-visible:ring-2 focus-visible:ring-accent"
              >
                查看配额与状态详情
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {activeCode ? (
        <section
          data-testid="micro-chart-panel"
          aria-label={`${activeCode} 微图`}
          className="mt-3 rounded-btn border border-border bg-base p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              {QUOTE_FALLBACK_NAMES[activeCode] ?? activeCode}（{activeCode}）1 分钟微图
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleManualRefreshKline}
                aria-label="刷新微图（计入额度）"
                className="rounded-btn border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
              >
                刷新微图（计入额度）
              </button>
              <button
                type="button"
                onClick={closeMicroChart}
                className="rounded-btn border border-border px-2.5 py-1 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
              >
                关闭微图
              </button>
            </div>
          </div>
          <p className="mt-1 text-xs text-muted">
            最小缓存 TTL 120s{remainingQuota !== null ? ` · 剩余额度 ${remainingQuota}` : ''}
            {cooldownNote ? ` · ${cooldownNote}` : ''}
          </p>

          {klineRefreshError ? (
            <p role="status" className="mt-2 rounded border border-amber-300/60 bg-amber-50/30 px-2 py-1.5 text-xs text-amber-700">
              微图刷新异常（已降级展示本地缓存）：数据源返回错误标记，详情请查看状态与配额
            </p>
          ) : null}

          {klineLoading && !shownKline ? (
            <p role="status" className="mt-2 text-xs text-muted">正在读取微图缓存…</p>
          ) : null}

          {klineError ? (
            <div role="alert" className="mt-2 rounded-btn border border-rose-300 bg-rose-50/50 p-2 text-xs text-rose-700">
              <p>{klineError}</p>
              <p className="mt-1">本地缓存读取失败，不会自动重试；可稍后手动刷新。</p>
            </div>
          ) : null}

          {!klineError && klineEmpty ? (
            <div className="mt-2 rounded-btn border border-border bg-elevated/40 p-3 text-xs text-secondary">
              <p className="font-medium text-foreground">{klineCopy.title}</p>
              <p className="mt-1">{klineCopy.description}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleManualRefreshKline}
                  className="rounded-btn border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
                >
                  刷新微图（计入额度）
                </button>
                <button
                  type="button"
                  onClick={closeMicroChart}
                  className="rounded-btn border border-border px-2.5 py-1 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-accent"
                >
                  关闭微图
                </button>
              </div>
            </div>
          ) : null}

          {!klineError && !klineEmpty && shownKline && closeValues.length > 0 ? (
            <div className="mt-2 min-w-0">
              <svg
                role="img"
                aria-label={`${activeCode} 近 24 小时 1 分钟收盘价微图`}
                viewBox="0 0 240 64"
                className="h-16 w-full rounded border border-border bg-elevated/30"
              >
                <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" className="text-accent" />
              </svg>
              <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-secondary tabular-nums">
                <div className="flex gap-1"><dt>最新收盘</dt><dd>{closeValues[closeValues.length - 1]}</dd></div>
                <div className="flex gap-1"><dt>区间最低</dt><dd>{minClose}</dd></div>
                <div className="flex gap-1"><dt>区间最高</dt><dd>{maxClose}</dd></div>
              </dl>
              <p className="mt-1 text-xs text-muted">
                金十 get_kline 仅覆盖近 24 小时，已按时间升序重排，严禁用于回测
                {shownKline.window_note ? `（${cleanUnknownText(shownKline.window_note)}）` : ''}
              </p>
              <FreshnessMetaFooter
                compact
                source={shownKline.source}
                pubTime={shownKline.pub_time}
                fetchedAtCst={shownKline.fetched_at_cst}
                lastSuccessAt={shownKline.last_success_at}
                freshnessStatus={shownKline.freshness_status}
                refreshError={shownKline.refresh_error ?? null}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </section>
  )
}

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { newsHubV2Api, type CalendarEntry, type CalendarResponse } from '@/lib/api/newsHubV2'
import {
  classifyPanelDegradedState,
  cleanUnknownText,
  evaluateFreshness,
  filterCalendarEntries,
  formatApiErrorZh,
  formatTextOrUnknown,
  formatTimestamp,
  getDegradedStateCopy,
  guardHistoricalEntry,
  summarizeHolidays,
} from '@/lib/newsHubV2Utils'
import { FreshnessMetaFooter } from './FreshnessMetaFooter'

export interface CalendarReplayPanelProps {
  onOpenHealth?: () => void
  onHistoricalChange?: (isHistorical: boolean) => void
  refreshNonce?: number
}

interface ReplayParams {
  asOfCst?: string
  revisionId?: number
}

export function CalendarReplayPanel({ onOpenHealth, onHistoricalChange, refreshNonce }: CalendarReplayPanelProps) {
  const [data, setData] = useState<CalendarResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [httpStatus, setHttpStatus] = useState<number | null>(null)
  const [minStar, setMinStar] = useState(3)
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'published' | 'revised'>('all')
  const [keyword, setKeyword] = useState('')
  const [asOfInput, setAsOfInput] = useState('')
  const [revInput, setRevInput] = useState('')
  const [replayParams, setReplayParams] = useState<ReplayParams>({})

  const ctrlRef = useRef<AbortController | null>(null)
  const seqRef = useRef(0)
  const replayParamsRef = useRef(replayParams)
  replayParamsRef.current = replayParams
  const isHistoricalRef = useRef(false)

  const fetchCalendar = useCallback((manual: boolean, params: ReplayParams) => {
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    const seq = ++seqRef.current
    const refresh = (isHistoricalRef.current || params.asOfCst || params.revisionId) ? false : manual
    setLoading(true)

    newsHubV2Api.calendar({
      asOfCst: params.asOfCst,
      revisionId: params.revisionId,
      refresh,
      signal: ctrl.signal,
    })
      .then(res => {
        if (ctrl.signal.aborted || seq !== seqRef.current) return
        setData(res)
        setError(null)
        setHttpStatus(null)
        setLoading(false)
      })
      .catch(err => {
        if (ctrl.signal.aborted || seq !== seqRef.current) return
        setError(formatApiErrorZh(err))
        const st = (err as { status?: unknown } | null)?.status
        setHttpStatus(typeof st === 'number' && st > 0 ? st : null)
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    fetchCalendar(false, replayParams)
  }, [replayParams, fetchCalendar])

  useEffect(() => () => {
    ctrlRef.current?.abort()
    ctrlRef.current = null
    seqRef.current += 1
  }, [])

  const lastNonceRef = useRef(refreshNonce)
  useEffect(() => {
    if (refreshNonce === undefined || refreshNonce === lastNonceRef.current) return
    lastNonceRef.current = refreshNonce
    fetchCalendar(true, replayParamsRef.current)
  }, [refreshNonce, fetchCalendar])

  const isHistorical = Boolean(data?.is_historical) || Boolean(replayParams.asOfCst || replayParams.revisionId)
  isHistoricalRef.current = isHistorical

  useEffect(() => {
    onHistoricalChange?.(isHistorical)
  }, [isHistorical, onHistoricalChange])

  const handleSubmitReplay = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    ctrlRef.current?.abort()
    const asOf = asOfInput.trim()
    const revNum = revInput.trim() !== '' ? Number(revInput.trim()) : undefined
    const next: ReplayParams = {}
    if (asOf) next.asOfCst = asOf
    if (revNum !== undefined && Number.isInteger(revNum) && revNum > 0) next.revisionId = revNum
    setReplayParams(next)
  }

  const handleBackToLive = () => {
    ctrlRef.current?.abort()
    setAsOfInput('')
    setRevInput('')
    setReplayParams({})
  }

  const handleUpstreamRefresh = () => {
    if (isHistoricalRef.current) {
      fetchCalendar(false, replayParamsRef.current)
      return
    }
    fetchCalendar(true, replayParamsRef.current)
  }

  const fresh = data
    ? evaluateFreshness({
      freshness_status: data.freshness_status,
      fetched_at_cst: data.fetched_at_cst,
      last_success_at: data.last_success_at,
      pub_time: data.pub_time,
      refresh_error: data.refresh_error,
    })
    : null
  const degradedCode = classifyPanelDegradedState(data)
  const degradedCopy = degradedCode ? getDegradedStateCopy(degradedCode) : null
  const holidays = summarizeHolidays(data?.exchange_holidays)
  const filteredEntries = filterCalendarEntries(data?.entries ?? [], { minStar, status: statusFilter, keyword })
  const cutoffIso = isHistorical ? (data?.as_of_cst ?? replayParams.asOfCst ?? null) : null
  const revFilterRaw = isHistorical ? data?.revision_id_filter : null
  const revFilterNum = revFilterRaw !== null && revFilterRaw !== undefined && revFilterRaw !== '' && Number.isFinite(Number(revFilterRaw))
    ? Number(revFilterRaw)
    : null

  const renderValue = (val: string | null | undefined, pendingText: string) =>
    val && val.trim() !== '' ? cleanUnknownText(val) : pendingText

  const renderRow = (raw: CalendarEntry) => {
    const guarded = guardHistoricalEntry(raw, cutoffIso, revFilterNum)
    const actualHidden = raw.actual != null && String(raw.actual).trim() !== '' && (guarded.actual == null || String(guarded.actual).trim() === '')
    const revisedHidden = raw.revised != null && String(raw.revised).trim() !== '' && (guarded.revised == null || String(guarded.revised).trim() === '')
    const star = Number(raw.star) || 0
    return (
      <tr key={raw.entry_key || `${raw.title}-${raw.pub_time}-${raw.revision_id}`} className="border-t border-border/60">
        <td className="px-2 py-2 whitespace-nowrap text-xs text-secondary">
          <div>{formatTimestamp(raw.pub_time)}</div>
          <div className="text-muted">（{data?.pub_time_tz_note || '推定 CST'}）</div>
          {raw.exchange_closed ? <span className="text-amber-700">休市</span> : null}
        </td>
        <td className="px-2 py-2 whitespace-nowrap text-xs text-secondary">{cleanUnknownText(raw.country || raw.region || '未标注')}</td>
        <td className="px-2 py-2 whitespace-nowrap text-xs text-amber-600 tabular-nums">
          <span aria-label={`${star} 星`}>{star} 星 {'★'.repeat(Math.max(0, star))}</span>
        </td>
        <td className="min-w-[12rem] px-2 py-2 text-sm text-foreground">{cleanUnknownText(raw.title)}</td>
        <td className="px-2 py-2 whitespace-nowrap text-xs tabular-nums text-foreground">
          {actualHidden ? '截点后已隐藏' : renderValue(guarded.actual, '待公布')}
        </td>
        <td className="px-2 py-2 whitespace-nowrap text-xs tabular-nums text-secondary">{renderValue(raw.consensus, '—')}</td>
        <td className="px-2 py-2 whitespace-nowrap text-xs tabular-nums text-secondary">{renderValue(raw.previous, '—')}</td>
        <td className="px-2 py-2 whitespace-nowrap text-xs tabular-nums text-secondary">
          {revisedHidden ? '截点后已隐藏' : renderValue(guarded.revised, '—')}
        </td>
        <td className="min-w-[10rem] px-2 py-2 text-xs text-secondary">{cleanUnknownText(raw.affect_txt)}</td>
        <td className="px-2 py-2 whitespace-nowrap text-xs tabular-nums text-muted">#{raw.revision_id ?? '—'}</td>
      </tr>
    )
  }

  return (
    <section data-layer="fact" aria-label="结构化财经日历" className="space-y-3">
      <div className="rounded-btn border border-border bg-elevated/40 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">结构化财经日历与历史回放</h2>
          {fresh ? <span className="text-xs text-secondary shrink-0">{fresh.text}</span> : null}
        </div>

        {isHistorical ? (
          <div role="region" aria-label="历史回放锁定" className="mt-3 rounded-btn border border-accent/40 bg-accent/5 p-3 text-xs text-secondary">
            <p className="font-semibold text-foreground">历史回放已锁定（历史回放锁定）· 已强制 refresh=false，禁用联网刷新，截点后修订不可见</p>
            <dl className="mt-2 grid gap-x-4 gap-y-1 tabular-nums sm:grid-cols-2">
              <div className="flex gap-1 min-w-0"><dt className="shrink-0">as_of_cst：</dt><dd className="min-w-0 break-all">{data?.as_of_cst ?? replayParams.asOfCst ?? '未知'}</dd></div>
              <div className="flex gap-1 min-w-0"><dt className="shrink-0">revision_id：</dt><dd>{data?.revision_id_filter ?? '全部有效版本'}</dd></div>
              <div className="flex gap-1 min-w-0"><dt className="shrink-0">快照标识：</dt><dd className="min-w-0 break-all">{formatTextOrUnknown(data?.snapshot_identity)}</dd></div>
              <div className="flex gap-1 min-w-0"><dt className="shrink-0">快照标签：</dt><dd className="min-w-0 break-all">{formatTextOrUnknown(data?.snapshot_label)}</dd></div>
            </dl>
          </div>
        ) : null}

        <form onSubmit={handleSubmitReplay} className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="min-w-0">
            <label htmlFor="calendar-as-of" className="block text-xs text-secondary">历史时刻（带时区 ISO）</label>
            <input
              id="calendar-as-of"
              type="text"
              placeholder="如 2026-12-30T14:00:00+08:00"
              value={asOfInput}
              onChange={e => setAsOfInput(e.target.value)}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2 py-1.5 text-base sm:text-sm text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="calendar-revision" className="block text-xs text-secondary">版本号（可选）</label>
            <input
              id="calendar-revision"
              type="number"
              min={1}
              value={revInput}
              onChange={e => setRevInput(e.target.value)}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2 py-1.5 text-base sm:text-sm tabular-nums text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            />
          </div>
          <div className="flex flex-wrap items-end gap-2 sm:col-span-2">
            <button
              type="submit"
              className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
            >
              按此版本回放
            </button>
            <button
              type="button"
              onClick={handleBackToLive}
              className="rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
            >
              返回实时最新
            </button>
            <button
              type="button"
              onClick={handleUpstreamRefresh}
              disabled={isHistorical || loading}
              title={isHistorical ? '历史回放态已锁定，禁用联网刷新' : undefined}
              className="rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-secondary hover:bg-elevated disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
            >
              联网刷新日历（计入额度）
            </button>
          </div>
        </form>

        <div className="mt-3 grid gap-3 border-t border-border pt-3 sm:grid-cols-3">
          <div>
            <label htmlFor="calendar-min-star" className="block text-xs text-secondary">最低星级</label>
            <select
              id="calendar-min-star"
              value={minStar}
              onChange={e => setMinStar(Number(e.target.value))}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2 py-1.5 text-sm tabular-nums text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            >
              {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="calendar-status" className="block text-xs text-secondary">公布状态</label>
            <select
              id="calendar-status"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as 'all' | 'pending' | 'published' | 'revised')}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2 py-1.5 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            >
              <option value="all">全部</option>
              <option value="pending">待公布</option>
              <option value="published">已公布</option>
              <option value="revised">有修订</option>
            </select>
          </div>
          <div>
            <label htmlFor="calendar-keyword" className="block text-xs text-secondary">国家/地区或事件关键词</label>
            <input
              id="calendar-keyword"
              type="text"
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2 py-1.5 text-base sm:text-sm text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            />
          </div>
        </div>
        <p className="mt-2 text-xs text-muted">筛选仅作用于已加载到本地的日历条目，不会发起额外请求。</p>
      </div>

      {loading ? <p role="status" className="text-xs text-muted">正在读取日历快照…</p> : null}

      {error ? (
        <div role="alert" className="rounded-btn border border-rose-300 bg-rose-50/40 p-3 text-sm text-rose-700">
          <p>{error}{httpStatus !== null ? `（HTTP ${httpStatus}）` : ''}</p>
          <button
            type="button"
            onClick={handleUpstreamRefresh}
            className="mt-2 rounded-btn border border-border bg-base px-3 py-1 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-accent"
          >
            重试请求
          </button>
        </div>
      ) : null}

      {degradedCopy && degradedCode !== 'STATE_BACKEND_DISABLED' ? (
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
          ) : null}
        </div>
      ) : null}

      {data ? (
        <div className="rounded-btn border border-border bg-base p-3">
          <FreshnessMetaFooter
            compact
            source={data.source}
            pubTime={data.pub_time}
            fetchedAtCst={data.fetched_at_cst}
            lastSuccessAt={data.last_success_at}
            freshnessStatus={data.freshness_status}
            pubTimeTzNote={data.pub_time_tz_note}
            refreshError={data.refresh_error}
          />
        </div>
      ) : null}

      <section aria-label="交易所休市提示" className="rounded-btn border border-border bg-elevated/30 p-2.5 text-xs text-secondary">
        {holidays.length > 0 ? (
          <ul className="space-y-1">
            {holidays.map(h => <li key={h.date} className="tabular-nums">{cleanUnknownText(h.label)}</li>)}
          </ul>
        ) : (
          <p>{data ? '本周无已叠加交易所休市记录' : '正在汇总交易所休市记录…'}</p>
        )}
      </section>

      {data ? (
        <div className="overflow-x-auto rounded-btn border border-border bg-base">
          <table className="w-full text-sm tabular-nums">
            <thead>
              <tr className="bg-elevated/50 text-left text-xs text-muted">
                <th className="px-2 py-2 font-medium">时间</th>
                <th className="px-2 py-2 font-medium">国家/地区</th>
                <th className="px-2 py-2 font-medium">星级</th>
                <th className="px-2 py-2 font-medium">事件</th>
                <th className="px-2 py-2 font-medium">实际</th>
                <th className="px-2 py-2 font-medium">预期</th>
                <th className="px-2 py-2 font-medium">前值</th>
                <th className="px-2 py-2 font-medium">修订</th>
                <th className="px-2 py-2 font-medium">影响口径</th>
                <th className="px-2 py-2 font-medium">版本</th>
              </tr>
            </thead>
            <tbody>
              {filteredEntries.map(e => renderRow(e))}
            </tbody>
          </table>
          <p className="border-t border-border px-3 py-2 text-xs text-muted">
            {cleanUnknownText(data.affect_txt_disclaimer || '金十来源口径，不构成买卖建议')}
          </p>
        </div>
      ) : null}
    </section>
  )
}

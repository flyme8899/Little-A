import { cleanUnknownText, evaluateFreshness, formatTimestamp } from '@/lib/newsHubV2Utils'

export interface FreshnessMetaFooterProps {
  source?: string | null
  pubTime?: string | null
  fetchedAtCst?: string | null
  lastSuccessAt?: string | null
  freshnessStatus?: string | null
  pubTimeTzNote?: string | null
  refreshError?: string | null
  compact?: boolean
}

export function FreshnessMetaFooter({
  source,
  pubTime,
  fetchedAtCst,
  lastSuccessAt,
  freshnessStatus,
  pubTimeTzNote,
  refreshError,
  compact = false,
}: FreshnessMetaFooterProps) {
  const fresh = evaluateFreshness({
    freshness_status: freshnessStatus,
    fetched_at_cst: fetchedAtCst,
    last_success_at: lastSuccessAt,
    pub_time: pubTime,
    refresh_error: refreshError,
  })

  const levelColor = fresh.level === 'live'
    ? 'text-emerald-600'
    : fresh.level === 'delayed' || fresh.level === 'stale_cache'
      ? 'text-amber-600'
      : fresh.level === 'error' || fresh.level === 'circuit_open'
        ? 'text-rose-600'
        : 'text-muted'

  return (
    <dl className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted tabular-nums ${compact ? '' : 'mt-2'}`}>
      <div className="flex gap-1 min-w-0">
        <dt>来源</dt>
        <dd className="min-w-0 text-secondary">{cleanUnknownText(source)}</dd>
      </div>
      <div className="flex gap-1 min-w-0">
        <dt>原始发布</dt>
        <dd className="min-w-0 text-secondary">
          {formatTimestamp(pubTime)}{pubTimeTzNote ? `（${pubTimeTzNote}）` : ''}
        </dd>
      </div>
      <div className="flex gap-1 min-w-0">
        <dt>本地抓取</dt>
        <dd className="min-w-0 text-secondary">{formatTimestamp(fetchedAtCst)}</dd>
      </div>
      <div className="flex gap-1 min-w-0">
        <dt>源最近成功</dt>
        <dd className="min-w-0 text-secondary">{formatTimestamp(lastSuccessAt)}</dd>
      </div>
      <div className="flex gap-1 min-w-0">
        <dt>新鲜度</dt>
        <dd className="min-w-0 text-secondary">
          <span className={`shrink-0 ${levelColor}`}>{fresh.icon} {fresh.label}</span>
          {fresh.level === 'stale_cache' && fresh.ageText ? (
            <span className="text-muted">（{fresh.ageText}）</span>
          ) : null}
        </dd>
      </div>
    </dl>
  )
}

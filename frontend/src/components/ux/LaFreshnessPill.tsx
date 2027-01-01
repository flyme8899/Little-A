import type { FreshnessStatus } from '@/utils/marketStateEnvelope'

export interface LaFreshnessPillProps {
  readonly status: FreshnessStatus
  /** 周/月 K 线周期；is_closed === false 时展示「未收盘临时桶」虚线角标。 */
  readonly interval?: 'day' | 'week' | 'month' | '1m' | '5m' | '15m' | '60m' | null
  readonly isClosed?: boolean | null
  readonly className?: string
}

const STATUS_META: Readonly<Record<FreshnessStatus, { readonly label: string; readonly icon: JSX.Element }>> = {
  fresh: {
    label: '新鲜',
    icon: (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="4" fill="currentColor" />
      </svg>
    ),
  },
  stale: {
    label: '已过期',
    icon: (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    ),
  },
  reconnecting: {
    label: '重连中',
    icon: (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <path d="M2.5 8a5.5 5.5 0 0 1 9.4-3.9M13.5 8a5.5 5.5 0 0 1-9.4 3.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M11.5 2.5v2.2H9.3M4.5 13.5v-2.2h2.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  unavailable: {
    label: '不可用',
    icon: (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M4.2 11.8 11.8 4.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    ),
  },
  backfill: {
    label: '补拉中',
    icon: (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <path d="M13 8a5 5 0 1 1-1.5-3.5M11.5 2.5v2.3H9.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
}

/** B-08 严格五态新鲜度胶囊：正交颜色 + 专属边框形状 + currentColor SVG + 中文短词四重线索。 */
export function LaFreshnessPill({ status, interval, isClosed, className }: LaFreshnessPillProps) {
  const meta = STATUS_META[status] ?? STATUS_META.unavailable
  const showTemporaryBucket = (interval === 'week' || interval === 'month') && isClosed === false
  return (
    <span className={['la-pill', `la-pill--${status}`, className].filter(Boolean).join(' ')} data-freshness-status={status}>
      {meta.icon}
      <span>{meta.label}</span>
      {showTemporaryBucket && (
        <span className="la-pill la-pill--temporary-bucket" data-testid="la-temporary-bucket">
          未收盘临时桶
        </span>
      )}
    </span>
  )
}

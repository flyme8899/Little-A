export interface LaRiskBadgeProps {
  readonly label?: string
  readonly count?: number | null
  readonly className?: string
}

/** 高危排雷切角硬框 + 盾牌雷区图标 + 中文短词；与行情涨跌红绿完全正交（洋红）。 */
export function LaRiskBadge({ label = '高危雷', count = null, className }: LaRiskBadgeProps) {
  return (
    <span className={['la-risk-badge', className].filter(Boolean).join(' ')} data-testid="la-risk-badge">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <path d="M8 1.5 13.5 3.5v4.2c0 3-2.2 5.2-5.5 6.8-3.3-1.6-5.5-3.8-5.5-6.8V3.5L8 1.5Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        <path d="M8 5v3.2M8 10.4v.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <span>{label}</span>
      {count != null && <span className="la-num">{count}</span>}
    </span>
  )
}

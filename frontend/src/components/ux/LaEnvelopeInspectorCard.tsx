import type { MarketStateEnvelope } from '@/lib/marketStateEnvelope'
import { LaFreshnessPill } from './LaFreshnessPill'

export interface LaEnvelopeInspectorCardProps {
  readonly envelope: MarketStateEnvelope | null
  readonly title?: string
}

const EMPTY_TEXT = '不可用'

/** 只读 MarketStateEnvelope 血缘检查器卡原语：仅展示已核验字段，缺哈希严格显示不可用。 */
export function LaEnvelopeInspectorCard({ envelope, title = '当前血缘上下文' }: LaEnvelopeInspectorCardProps) {
  const rows: readonly { readonly key: string; readonly value: string }[] = [
    { key: '标的', value: envelope?.symbol ?? EMPTY_TEXT },
    { key: 'source_as_of', value: envelope?.as_of ?? EMPTY_TEXT },
    { key: 'decision_cutoff', value: envelope?.decision_cutoff ?? EMPTY_TEXT },
    {
      key: 'adjustment',
      value: envelope?.adjustment === 'none'
        ? '不复权'
        : envelope?.adjustment === 'forward'
          ? '前复权'
          : EMPTY_TEXT,
    },
    {
      key: 'share_asof_mode',
      value: envelope?.share_asof_mode === 'display_compat'
        ? '展示兼容'
        : envelope?.share_asof_mode === 'strict_pit'
          ? '严格时点'
          : EMPTY_TEXT,
    },
    { key: 'source_snapshot_hash', value: envelope?.source_snapshot_hash ?? EMPTY_TEXT },
  ]
  return (
    <section className="la-envelope-card" data-testid="la-envelope-inspector-card" aria-label={title}>
      <div className="la-envelope-card__row">
        <strong>{title}</strong>
        <LaFreshnessPill status={envelope?.freshness_status ?? 'unavailable'} interval={envelope?.interval ?? null} />
      </div>
      {rows.map(row => (
        <div key={row.key} className="la-envelope-card__row">
          <span className="la-envelope-card__key">{row.key}</span>
          <span className="la-envelope-card__value la-num" title={row.value}>{row.value}</span>
        </div>
      ))}
    </section>
  )
}

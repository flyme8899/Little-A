import { cn } from '@/lib/cn'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import {
  evidenceCardBlockLabel,
  evidenceCardMissingLabel,
  evidenceCardStatusLabel,
  evidenceObservationModeLabel,
  validationStatusLabel,
} from '@/lib/monitorLabels'

/**
 * 只读「信号证据卡」展示（V9-S2 通用抽屉的最小先行版）。
 *
 * 纪律: 纯展示, 只读后端冻结契约 `evidence_card_v1`; 缺失字段显示「未知」,
 * 不补零、不推断、不发任何请求 (请求由挂载方 flag ON 时才发起)。
 * 开关 OFF 时本组件根本不挂载 (见 pages/Monitor.tsx 的 evidenceCardEnabled)。
 */

const STATUS_STYLE: Record<string, string> = {
  PASS: 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20 dark:text-emerald-400',
  WARN: 'bg-warning/10 text-warning border-warning/20',
  BLOCK: 'bg-danger/10 text-danger border-danger/20',
  INDETERMINATE: 'bg-elevated text-muted border-border',
}

const EVIDENCE_FIELDS: Array<{ key: keyof EvidenceCardV1; label: string }> = [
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
    const text = value.trim()
    if (!text) return '未知'
    // 后端契约的缺失标记是字面量 'unknown': 面向用户一律显示中文「未知」。
    if (text.toLowerCase() === 'unknown') return '未知'
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.length ? value.map(evidenceText).join('、') : '未知'
  try {
    return JSON.stringify(value)
  } catch {
    return '未知'
  }
}

function formatTs(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未知'
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}

export function SignalEvidenceCard({
  card,
  className,
}: {
  card: EvidenceCardV1
  className?: string
}) {
  const blocks = card.blocks_and_missing?.blocks ?? []
  const missing = card.blocks_and_missing?.missing ?? []
  const status = String(card.status || '')
  const episodeText = card.episode === 'unknown' || typeof card.episode !== 'number'
    ? '未知'
    : `#${card.episode}`

  return (
    <div
      data-testid="signal-evidence-card"
      data-status={status}
      className={cn(
        'mt-2 rounded-lg border border-border bg-elevated/40 p-2.5 text-xs',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-foreground">信号证据卡</span>
        <span
          className={cn(
            'rounded border px-1.5 py-0.5 text-[10px] font-medium',
            STATUS_STYLE[status] ?? 'bg-elevated text-muted border-border',
          )}
        >
          {evidenceCardStatusLabel(card.status)}
        </span>
        <span className="rounded border border-border bg-elevated px-1.5 py-0.5 text-[10px] text-muted">
          {evidenceObservationModeLabel(card.observation_mode)}
        </span>
        <span className="text-[10px] text-muted">规则 {evidenceText(card.rule_id)}</span>
        <span className="font-mono text-[10px] text-muted">{evidenceText(card.rule_version)}</span>
        <span className="ml-auto rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
          只读
        </span>
      </div>

      {(blocks.length > 0 || missing.length > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {blocks.map(code => (
            <span
              key={`block-${code}`}
              className="rounded border border-danger/20 bg-danger/10 px-1.5 py-0.5 text-[10px] text-danger"
            >
              阻断·{evidenceCardBlockLabel(code)}
            </span>
          ))}
          {missing.map(field => (
            <span
              key={`missing-${field}`}
              className="rounded border border-warning/20 bg-warning/10 px-1.5 py-0.5 text-[10px] text-warning"
            >
              缺·{evidenceCardMissingLabel(field)}
            </span>
          ))}
        </div>
      )}

      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-3">
        {EVIDENCE_FIELDS.map(({ key, label }) => (
          <div key={String(key)} className="min-w-0">
            <dt className="text-[10px] text-muted">{label}</dt>
            <dd className="truncate text-[11px] text-foreground" title={evidenceText(card[key])}>
              {evidenceText(card[key])}
            </dd>
          </div>
        ))}
      </dl>

      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted">
        <span>行情时点 {formatTs(card.market_asof_ts)}</span>
        <span>到期 {formatTs(card.expires_at)}</span>
        <span>验证 {validationStatusLabel(card.validation_status)}</span>
        <span>episode {episodeText}</span>
        {card.stale && <span className="text-warning">行情陈旧</span>}
      </div>
    </div>
  )
}

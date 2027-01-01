import { Flame, Info, Layers, ShieldAlert } from 'lucide-react'
import { REDLIST_STATUS_LABELS, type RedlistStatus } from '@/components/ux/decisionDrawer/contract'
import { UX3_SAME_SOURCE_FAIL_TEXT } from '@/lib/localBriefing'
import './ux3Cockpit.css'

export type Ux3BadgeTone = 'risk' | 'warn' | 'info' | 'neutral'
export type Ux3BadgeKind = 'redlist' | 'theme' | 'overheat' | 'info'

export interface RedlistSourceBadgeProps {
  /** 四色正交（洋红风险 / 琥珀过热警示 / 青色信息 / 中性灰），与涨跌红绿正交。 */
  readonly tone?: Ux3BadgeTone
  readonly kind?: Ux3BadgeKind
  readonly label: string
  /** 红榜事实状态（仅在已获取真实红榜快照时传入；可展示事实但绝不伪装可操作）。 */
  readonly redlistStatus?: RedlistStatus | null
  /** 强同源核验是否已通过（缺哈希或未通过时必须 false；默认 false fail-safe）。 */
  readonly sameSourceVerified?: boolean
  readonly className?: string
}

const COMMAND_WORD_RE = /买入|卖出|加仓|减仓|清仓|建仓|抄底|追高|立即|点击|执行|下单|委托/

/** 图标 + 短词多线索统一正交角标（纯展示，0 操作指令词，0 操作指令语义）。 */
export function RedlistSourceBadge({
  tone = 'neutral',
  kind = 'info',
  label,
  redlistStatus = null,
  sameSourceVerified = false,
  className,
}: RedlistSourceBadgeProps) {
  const Icon = kind === 'redlist' ? ShieldAlert : kind === 'theme' ? Layers : kind === 'overheat' ? Flame : Info
  const safeLabel = COMMAND_WORD_RE.test(label) ? '状态标签' : label
  const isRedlistKind = kind === 'redlist'
  const verified = isRedlistKind ? sameSourceVerified : true

  return (
    <span
      className={`ux3-badge ux3-badge-${tone}${verified ? '' : ' ux3-badge-unverified'}${className ? ` ${className}` : ''}`}
      data-testid="ux3-source-badge"
      data-badge-kind={kind}
      data-badge-tone={tone}
      data-same-source-verified={verified ? 'true' : 'false'}
      aria-label={verified ? safeLabel : `${safeLabel}，${UX3_SAME_SOURCE_FAIL_TEXT}`}
    >
      <Icon size={13} strokeWidth={2} aria-hidden="true" focusable="false" />
      <span>{safeLabel}</span>
      {isRedlistKind && redlistStatus && (
        <span className="ux3-muted" data-testid="ux3-badge-redlist-fact">
          （{REDLIST_STATUS_LABELS[redlistStatus]}）
        </span>
      )}
      {isRedlistKind && !verified && (
        <span className="ux3-same-source-warn" data-testid="ux3-same-source-warning">
          · {UX3_SAME_SOURCE_FAIL_TEXT}
        </span>
      )}
    </span>
  )
}

/**
 * S4 模拟盘与观察计划护栏确认弹窗（仅模拟盘保护，与实盘物理隔离）。
 * - submit-order / auto-rule：费率与成交假设确认（护栏 2）+ 异常定价依据确认（护栏 3）
 * - cancel-order / delete-rule：破坏性操作二次确认（护栏 4），取消即原状保留
 * - clear-draft：本地草案清理边界说明（护栏 1），仅清本地表单
 * 纯展示/受控组件：不直接发任何网络请求、不读写 localStorage。
 */
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ShieldCheck, X } from 'lucide-react'
import { Modal } from '@/components/Modal'
import { cn } from '@/lib/cn'
import {
  DRAFT_BOUNDARY_MODEL,
  RESET_DRAFT_IMPACT,
  buildFeeFillAssumptions,
  type PaperFeeParams,
  type PaperPlanAuditEntry,
  type PriceAnomalyResult,
} from '@/lib/paperPlanGuard'

export type PlanGuardModalKind = 'submit-order' | 'auto-rule' | 'cancel-order' | 'delete-rule' | 'clear-draft' | 'freeze-account'

export interface PlanGuardModalProps {
  kind: PlanGuardModalKind
  title: string
  subjectLabel: string
  detailLines?: string[]
  impactText?: string
  fees?: PaperFeeParams | null
  side?: 'buy' | 'sell'
  orderType?: 'market' | 'next_open' | 'close'
  priceCheck?: PriceAnomalyResult | null
  /** 非阻断预估提醒（P2-3 金额折算等） */
  warnings?: string[]
  confirmLabel?: string
  auditEntries?: PaperPlanAuditEntry[]
  onConfirm: (basisNote: string) => void
  onCancel: () => void
  onClearAudit?: () => void
}

const BASIS_PRESETS = ['按参考中间价人工核价', '模拟历史收盘/复盘价位测试', '流动性不足采用限价保护'] as const

const CONFIRM_LABEL: Record<PlanGuardModalKind, string> = {
  'submit-order': '确认提交模拟委托',
  'auto-rule': '确认创建计划规则',
  'cancel-order': '确认撤销订单',
  'delete-rule': '确认删除规则',
  'clear-draft': '仅清空本地草案',
  'freeze-account': '确认执行',
}

export function PlanGuardModal({
  kind,
  title,
  subjectLabel,
  detailLines = [],
  impactText,
  fees,
  side = 'buy',
  orderType = 'market',
  priceCheck,
  warnings = [],
  confirmLabel,
  auditEntries = [],
  onConfirm,
  onCancel,
  onClearAudit,
}: PlanGuardModalProps) {
  const [ackAbnormal, setAckAbnormal] = useState(false)
  const [basisNote, setBasisNote] = useState('')
  // P2-1 同步提交锁：同帧双击在 setState 重渲染前即拦截第二次点击
  const submittingRef = useRef(false)
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    submittingRef.current = false
    setConfirming(false)
  }, [kind, title, subjectLabel])

  const isSubmitLike = kind === 'submit-order' || kind === 'auto-rule'
  const abnormal = !!priceCheck?.abnormal
  const confirmDisabled = (abnormal && (!ackAbnormal || basisNote.trim().length === 0)) || confirming
  const assumptions = isSubmitLike ? buildFeeFillAssumptions({ fees, side, orderType }) : null

  const handleConfirm = () => {
    if (confirmDisabled || submittingRef.current) return
    submittingRef.current = true
    setConfirming(true)
    onConfirm(basisNote.trim())
  }

  return (
    <Modal onClose={onCancel} ariaLabel={title} panelClassName="max-h-[88vh] w-[92vw] max-w-xl overflow-y-auto bg-surface border border-border rounded-card shadow-xl">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ShieldCheck className="h-4 w-4 text-accent" />
          <span>{title}</span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label="关闭护栏弹窗"
          className="rounded p-1 text-muted hover:bg-elevated hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-3 px-5 py-4 text-xs">
        <div className="rounded-btn border border-border bg-base/60 px-3 py-2">
          <div className="text-[10px] text-muted">操作对象</div>
          <div className="mt-0.5 text-sm font-medium text-foreground">{subjectLabel}</div>
          {detailLines.length > 0 && (
            <ul className="mt-1.5 space-y-0.5 text-[11px] text-secondary">
              {detailLines.map((line, i) => <li key={i}>{line}</li>)}
            </ul>
          )}
        </div>

        {assumptions && (
          <div data-testid="guard-fee-assumptions" className="rounded-btn border border-accent/25 bg-accent/[0.04] p-3">
            <div className="font-medium text-accent">费率与成交假设确认（护栏 2）</div>
            <ul className="mt-1.5 space-y-1 text-[11px] leading-relaxed text-secondary">
              {assumptions.lines.map(line => <li key={line}>· {line}</li>)}
            </ul>
          </div>
        )}

        {abnormal && priceCheck && (
          <div data-testid="guard-price-warning" className="rounded-btn border border-danger/40 bg-danger/[0.07] p-3">
            <div className="flex items-center gap-1.5 font-medium text-danger">
              <AlertTriangle className="h-3.5 w-3.5" />
              异常定价风险警示（护栏 3）— 确认后须留痕可审计
            </div>
            <ul className="mt-1.5 space-y-0.5 text-[11px] text-danger">
              {priceCheck.reasons.map(r => <li key={r}>· {r}</li>)}
            </ul>
            {priceCheck.deviationPct != null && (
              <div className="mt-1 font-mono text-[11px] text-danger">
                偏离幅度：{priceCheck.deviationPct > 0 ? '+' : ''}{priceCheck.deviationPct.toFixed(2)}%
              </div>
            )}
            <label className="mt-2.5 flex items-start gap-2 text-[11px] text-foreground cursor-pointer">
              <input
                type="checkbox"
                data-testid="guard-abnormal-ack"
                checked={ackAbnormal}
                onChange={e => setAckAbnormal(e.target.checked)}
                className="mt-0.5"
              />
              <span>我已核对上述异常定价风险，确认仅在模拟盘按当前委托条件继续提交</span>
            </label>
            <label className="mt-2 block text-[11px] text-secondary">定价依据说明（必填，写入本地会话审计留痕）</label>
            <textarea
              data-testid="guard-basis-input"
              aria-label="定价依据说明"
              value={basisNote}
              onChange={e => setBasisNote(e.target.value)}
              rows={2}
              placeholder="请填写或选择下方定价依据…"
              className="mt-1 w-full rounded-btn border border-border bg-base px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-accent/50"
            />
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {BASIS_PRESETS.map(p => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setBasisNote(p)}
                  className="rounded border border-border px-2 py-0.5 text-[10px] text-muted hover:border-accent/40 hover:text-accent"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}

        {isSubmitLike && !abnormal && priceCheck?.notices && priceCheck.notices.length > 0 && (
          <div data-testid="guard-info-notice" className="rounded-btn border border-accent/30 bg-accent/[0.05] px-3 py-2 text-[11px] leading-relaxed text-accent">
            {priceCheck.notices.map(n => <div key={n}>提示：{n}</div>)}
          </div>
        )}

        {isSubmitLike && warnings.length > 0 && (
          <div data-testid="guard-draft-warnings" className="rounded-btn border border-warning/35 bg-warning/[0.06] px-3 py-2 text-[11px] leading-relaxed text-warning">
            <div className="font-medium">预估提醒（不阻断提交，后端按实际行情口径复核）：</div>
            {warnings.map(w => <div key={w}>· {w}</div>)}
          </div>
        )}

        {impactText && (
          <div data-testid="guard-impact" className="rounded-btn border border-warning/35 bg-warning/[0.06] px-3 py-2 text-[11px] leading-relaxed text-foreground">
            {impactText}
          </div>
        )}

        {kind === 'clear-draft' && (
          <div data-testid="guard-draft-boundary" className="rounded-btn border border-border bg-base/50 p-3 text-[11px] leading-relaxed text-secondary">
            <div className="font-medium text-foreground">{DRAFT_BOUNDARY_MODEL.localDraft.label} vs {DRAFT_BOUNDARY_MODEL.serverPlan.label}</div>
            <div className="mt-1">· 本地输入草案：{DRAFT_BOUNDARY_MODEL.localDraft.description}</div>
            <div>· 服务端已保存计划：{DRAFT_BOUNDARY_MODEL.serverPlan.description}</div>
            <div className="mt-1.5 text-accent">{RESET_DRAFT_IMPACT.notice}</div>
          </div>
        )}

        {isSubmitLike && !abnormal && (
          <p className="text-[11px] text-muted">提示：本次仅模拟盘虚拟资金撮合，不涉及真实资金；确认后将按原参数提交模拟盘接口。</p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="guard-cancel"
            onClick={onCancel}
            className="rounded-btn border border-border px-3.5 py-1.5 text-xs text-secondary hover:bg-elevated hover:text-foreground"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="guard-confirm"
            disabled={confirmDisabled}
            onClick={handleConfirm}
            className={cn(
              'rounded-btn px-3.5 py-1.5 text-xs font-medium text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-40',
              abnormal || kind === 'cancel-order' || kind === 'delete-rule' ? 'bg-danger hover:bg-danger/90' : 'bg-accent hover:bg-accent/90',
            )}
          >
            {confirmLabel ?? CONFIRM_LABEL[kind]}
          </button>
        </div>
      </div>

      {onClearAudit && (
        <div className="border-t border-border px-5 py-3">
          <PlanGuardAuditList entries={auditEntries} onClear={onClearAudit} clearTestId="guard-clear-audit" compact />
        </div>
      )}
    </Modal>
  )
}

export function PlanGuardAuditList({
  entries,
  onClear,
  clearTestId = 'guard-audit-clear',
  compact = false,
}: {
  entries: PaperPlanAuditEntry[]
  onClear: () => void
  clearTestId?: string
  compact?: boolean
}) {
  return (
    <div data-testid="guard-audit-list" className="text-[11px]">
      <div className="flex items-center justify-between">
        <span className="font-medium text-secondary">异常定价留痕（本标签页会话内可审计，共 {entries.length} 条）</span>
        <button
          type="button"
          data-testid={clearTestId}
          disabled={entries.length === 0}
          onClick={onClear}
          className="rounded border border-border px-2 py-0.5 text-[10px] text-muted hover:border-danger/40 hover:text-danger disabled:opacity-40"
        >
          清空留痕
        </button>
      </div>
      {entries.length === 0 ? (
        <div className="mt-1.5 text-muted">暂无异常定价留痕记录</div>
      ) : (
        <ul className={cn('mt-1.5 space-y-1 overflow-y-auto pr-1 font-mono text-[10px] text-muted', compact ? 'max-h-28' : 'max-h-40')}>
          {entries.slice(0, compact ? 5 : 20).map(e => <li key={e.id} className="leading-relaxed">{e.summary}</li>)}
        </ul>
      )}
    </div>
  )
}

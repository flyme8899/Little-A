import { useEffect, useMemo, useRef, useState } from 'react'
import {
  computeDraftSevenDimsKey,
  evaluateRedlistGate,
  isReadOnlyDrawerMode,
  REDLIST_STATUS_LABELS,
  type DraftSevenDims,
  type RedlistState,
} from './contract'
import type { ActiveDrawerSession, LoadedDrawerState } from './DecisionDrawerContext'
import type { WatchPlan } from '@/lib/api/v9Flow'
import type { MarketStateEnvelope } from '@/lib/marketStateEnvelope'

/** 交互模式可选计划：排除归档/替代等非活跃态、strict_pit 以及与当前 as_of / adjustment 冲突的计划。 */
function isPlanSelectableForContext(p: WatchPlan, envelope: MarketStateEnvelope): boolean {
  if (p.status === 'archived' || p.status === 'superseded') return false
  if (p.status !== 'draft' && p.status !== 'confirmed' && p.status !== 'active') return false
  if (p.share_asof_mode === 'strict_pit') return false
  if (p.share_asof_mode !== null && p.share_asof_mode !== envelope.share_asof_mode) return false
  if (p.source_as_of !== null && envelope.as_of !== null && p.source_as_of !== envelope.as_of) return false
  const frozenAdj = p.frozen_context ? (p.frozen_context as Record<string, unknown>).adjustment : undefined
  const rawAdj = frozenAdj ?? (p as unknown as { adjustment?: unknown }).adjustment
  if (typeof rawAdj === 'string' && rawAdj.trim().length > 0 && rawAdj !== envelope.adjustment) return false
  return true
}

function planStatusLabels(p: WatchPlan): string[] {
  const tags: string[] = []
  if (p.status === 'archived') tags.push('已归档')
  else if (p.status === 'superseded') tags.push('已替代')
  else tags.push('非归档参考')
  if (p.share_asof_mode === 'strict_pit') tags.push('严格时点')
  return tags
}

interface DecisionStepsFlowProps {
  readonly session: ActiveDrawerSession
  readonly loaded: LoadedDrawerState
  readonly redlistOverride: RedlistState | undefined
  readonly now?: Date
  readonly confirmOpen: boolean
  readonly setConfirmOpen: (open: boolean) => void
  readonly onLiveMessage: (msg: string) => void
}

function StepTwoDraftPanel({
  dims,
  dimsKey,
}: {
  readonly dims: DraftSevenDims
  readonly dimsKey: string
}) {
  // 仅内存态 state：key=dimsKey 由父级绑定七维任一变化即重建，组件从不接收异步晚到包。
  const [draftText, setDraftText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  return (
    <div data-draft-dims-key={dimsKey} data-testid="step2-draft-panel">
      <div className="la-drawer-field">
        <label htmlFor="la-drawer-draft-input">预警草稿条件（仅内存）</label>
        <input
          id="la-drawer-draft-input"
          type="text"
          className="la-drawer-input"
          data-testid="step2-draft-input"
          aria-label="预警草稿条件"
          value={draftText}
          onChange={e => {
            setDraftText(e.target.value)
            if (confirmed) setConfirmed(false)
          }}
        />
      </div>
      <button
        type="button"
        className="la-drawer-btn"
        data-testid="step2-confirm-draft-btn"
        disabled={draftText.trim().length === 0}
        onClick={() => setConfirmed(true)}
      >
        确认内存预警草稿
      </button>
      <div className="la-drawer-hint" role="status" data-testid="step2-draft-status">
        {confirmed ? '草稿已暂存于内存（未创建生效预警规则，0 持久化）' : '草稿未激活（纯内存，0 持久化）'}
      </div>
      <div className="la-drawer-hint" data-testid="step2-dims-info">
        plan_id={dims.plan_id ?? 'null'} · plan_version={dims.plan_version ?? 'null'} · source_snapshot_hash={dims.source_snapshot_hash ?? 'null'} · bar_data_hash={dims.bar_data_hash ?? 'null'}
      </div>
    </div>
  )
}

export function DecisionStepsFlow({
  session,
  loaded,
  redlistOverride,
  now,
  confirmOpen,
  setConfirmOpen,
  onLiveMessage,
}: DecisionStepsFlowProps) {
  const { envelope } = session.built
  const readOnly = isReadOnlyDrawerMode(envelope, session.input.isHistoricalView, now, session.input.snapshotStale)
  const [selectedPlanKey, setSelectedPlanKey] = useState<string>('')
  const [step1Confirmed, setStep1Confirmed] = useState(false)
  const [showPlanReference, setShowPlanReference] = useState(false)
  const [step3Acknowledged, setStep3Acknowledged] = useState(false)
  const step3BtnRef = useRef<HTMLButtonElement | null>(null)
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null)
  const confirmSubmitRef = useRef<HTMLButtonElement | null>(null)

  const symbolPlans = useMemo(
    () => {
      const plans = loaded.status === 'ready' && loaded.data ? loaded.data.plans : []
      return plans.filter(p => Array.isArray(p.symbols) && p.symbols.some(s => s.symbol === envelope.symbol))
    },
    [loaded, envelope.symbol],
  )
  const activeSymbolPlans = useMemo(
    () => symbolPlans.filter(p => isPlanSelectableForContext(p, envelope)),
    [symbolPlans, envelope],
  )
  const filteredPlanCount = symbolPlans.length - activeSymbolPlans.length
  const planServiceAvailable = loaded.status === 'ready' && loaded.data !== null && loaded.data.planServiceAvailable

  const selectedPlan = useMemo<WatchPlan | null>(() => {
    if (!selectedPlanKey) return null
    return activeSymbolPlans.find(p => `${p.plan_id}::${p.plan_version}` === selectedPlanKey) ?? null
  }, [selectedPlanKey, activeSymbolPlans])

  const draftDims = useMemo<DraftSevenDims>(() => ({
    symbol: envelope.symbol,
    as_of: envelope.as_of,
    decision_cutoff: envelope.decision_cutoff,
    source_snapshot_hash: envelope.source_snapshot_hash,
    bar_data_hash: envelope.bar_data_hash,
    plan_id: selectedPlan?.plan_id ?? null,
    plan_version: selectedPlan?.plan_version ?? null,
  }), [envelope, selectedPlan])

  const draftDimsKey = computeDraftSevenDimsKey(draftDims)

  const redlistGate = useMemo(
    () => evaluateRedlistGate(redlistOverride ?? null, {
      symbol: envelope.symbol ?? '',
      as_of: envelope.as_of,
      source_snapshot_hash: envelope.source_snapshot_hash,
      bar_data_hash: envelope.bar_data_hash,
    }),
    [redlistOverride, envelope],
  )

  const wasConfirmOpenRef = useRef(false)
  useEffect(() => {
    if (confirmOpen) {
      confirmCancelRef.current?.focus({ preventScroll: true })
    } else if (wasConfirmOpenRef.current) {
      step3BtnRef.current?.focus({ preventScroll: true })
    }
    wasConfirmOpenRef.current = confirmOpen
  }, [confirmOpen])

  // 若可用活跃计划集合变化导致已选 key 失效，立即清空选择避免旧 key 残留。
  useEffect(() => {
    if (selectedPlanKey && !activeSymbolPlans.some(p => `${p.plan_id}::${p.plan_version}` === selectedPlanKey)) {
      setSelectedPlanKey('')
      setStep1Confirmed(false)
    }
  }, [selectedPlanKey, activeSymbolPlans])

  // 实时重检红榜与只读门：开窗后红榜转过期/不可用或上下文进入只读时立即关窗并清除确认状态。
  useEffect(() => {
    if (!redlistGate.executable || readOnly) {
      if (confirmOpen) setConfirmOpen(false)
      setStep3Acknowledged(false)
    }
  }, [redlistGate.executable, readOnly, confirmOpen, setConfirmOpen])

  // 七维上下文切换即重置步 3 确认痕迹。
  useEffect(() => {
    setStep3Acknowledged(false)
  }, [draftDimsKey])

  if (readOnly) {
    const adjustmentLabel = envelope.adjustment === 'forward' ? '前复权（forward）' : '不复权（none）'
    return (
      <section
        aria-label="历史与严格时点纯只读模式"
        data-testid="steps-readonly-mode"
        data-readonly-mode="true"
        className="la-drawer-steps"
      >
        <h3 className="la-drawer-section-title">三步人工确认流（已降级纯只读）</h3>
        <dl className="la-drawer-meta-list">
          <div className="la-drawer-meta-item" data-testid="ro-meta-source">
            <dt>历史来源</dt>
            <dd>{session.input.sourceLabel ?? '入口快照（只读来源）'}</dd>
          </div>
          <div className="la-drawer-meta-item" data-testid="ro-meta-source-as-of">
            <dt>source_as_of</dt>
            <dd className="la-num">{envelope.as_of ?? '暂无'}</dd>
          </div>
          <div className="la-drawer-meta-item" data-testid="ro-meta-decision-cutoff">
            <dt>decision_cutoff</dt>
            <dd>{envelope.decision_cutoff ?? '暂无（未接事件副基座）'}</dd>
          </div>
          <div className="la-drawer-meta-item" data-testid="ro-meta-adjustment">
            <dt>adjustment</dt>
            <dd>{adjustmentLabel}</dd>
          </div>
          <div className="la-drawer-meta-item" data-testid="ro-meta-share-asof-mode">
            <dt>share_asof_mode</dt>
            <dd>{envelope.share_asof_mode}</dd>
          </div>
          <div className="la-drawer-meta-item" data-testid="ro-meta-readonly-reason">
            <dt>只读原因</dt>
            <dd>
              {session.input.snapshotStale === true
                ? '入口选股快照已失效或已过期（筛选条件已变更 stale），结果失效不可执行，全部仅只读'
                : envelope.share_asof_mode === 'strict_pit'
                  ? '严格时点（strict_pit）口径仅允许只读核对，禁止带入当前执行'
                  : '历史日期或历史复盘视图不可写入当前执行上下文，全部仅只读'}
            </dd>
          </div>
        </dl>
        <button
          type="button"
          className="la-drawer-btn"
          data-testid="view-plan-reference-btn"
          onClick={() => {
            setShowPlanReference(true)
            onLiveMessage('正在只读查看计划参考，未发起任何写请求')
          }}
        >
          查看计划参考
        </button>
        {showPlanReference && (
          <div role="status" data-testid="plan-reference-result" className="la-drawer-hint">
            {symbolPlans.length > 0 ? (
              <ul className="la-drawer-fact-list">
                {symbolPlans.map(p => (
                  <li key={`${p.plan_id}::${p.plan_version}`} data-plan-id={p.plan_id}>
                    只读计划参考：{p.plan_id}（v{p.plan_version}）［{planStatusLabels(p).join('、')}］
                  </li>
                ))}
              </ul>
            ) : '暂无可展示的计划参考记录'}
            <div>以上仅为只读计划参考展示，未执行任何写入</div>
          </div>
        )}
      </section>
    )
  }

  return (
    <section aria-label="三步人工确认护栏" data-testid="steps-interactive-mode" data-readonly-mode="false" className="la-drawer-steps">
      <h3 className="la-drawer-section-title">三步人工确认护栏（永久 0 自动下单）</h3>

      <div className="la-drawer-step-block" data-testid="step1-section">
        <h4 className="la-drawer-step-title">步骤 1 · 带入观察计划</h4>
        {!planServiceAvailable ? (
          <>
            <div className="la-drawer-hint" role="status" data-testid="step1-disabled-reason">
              {loaded.status === 'loading'
                ? '观察计划服务状态核对中 · 观察计划服务未开启时保持禁用'
                : '观察计划服务未开启'}
            </div>
            <button type="button" className="la-drawer-btn" data-testid="step1-confirm-btn" disabled>
              带入观察计划
            </button>
          </>
        ) : (
          <>
            <div className="la-drawer-field">
              <label htmlFor="la-drawer-plan-select">选择观察计划（仅带入表单上下文）</label>
              <select
                id="la-drawer-plan-select"
                className="la-drawer-input"
                data-testid="step1-plan-select"
                aria-label="选择观察计划"
                value={selectedPlanKey}
                onChange={e => {
                  setSelectedPlanKey(e.target.value)
                  setStep1Confirmed(false)
                }}
              >
                <option value="">不指定计划（plan_id=null）</option>
                {activeSymbolPlans.map(p => (
                  <option key={`${p.plan_id}::${p.plan_version}`} value={`${p.plan_id}::${p.plan_version}`}>
                    {p.plan_id} · 第 {p.plan_version} 版
                  </option>
                ))}
              </select>
            </div>
            {activeSymbolPlans.length === 0 && (
              <div className="la-drawer-hint" role="status" data-testid="step1-no-active-plans">
                当前标的暂无满足当日与口径匹配的有效活跃观察计划（已排除归档/已替代/严格时点或口径冲突计划），仅可带入标的快照。
              </div>
            )}
            <div className="la-drawer-hint" data-testid="filtered-plans-count">
              已过滤的非活跃或口径不符计划数：{filteredPlanCount} 条
            </div>
            <button
              type="button"
              className="la-drawer-btn"
              data-testid="step1-confirm-btn"
              onClick={() => {
                setStep1Confirmed(true)
                onLiveMessage(`步骤 1 已带入 ${envelope.symbol} 快照上下文，未写入后端`)
              }}
            >
              确认带入观察计划
            </button>
            {step1Confirmed && (
              <div className="la-drawer-hint" role="status" data-testid="step1-confirmed-status">
                已带入当前快照上下文（纯前端表单，0 计划写请求）
              </div>
            )}
          </>
        )}
      </div>

      <div className="la-drawer-step-block" data-testid="step2-section">
        <h4 className="la-drawer-step-title">步骤 2 · 内存态预警草稿（七维切换即清零）</h4>
        <StepTwoDraftPanel key={draftDimsKey} dims={draftDims} dimsKey={draftDimsKey} />
      </div>

      <div className="la-drawer-step-block" data-testid="step3-section" data-redlist-status={redlistGate.state.redlist_status} data-redlist-stale={String(redlistGate.state.redlist_stale)}>
        <h4 className="la-drawer-step-title">步骤 3 · 模拟盘核对（红榜状态与过期分离）</h4>
        <div className="la-drawer-kv-list">
          <div className="la-drawer-kv" data-testid="redlist-status">
            <span>红榜状态</span>
            <strong>{REDLIST_STATUS_LABELS[redlistGate.state.redlist_status]}（{redlistGate.state.redlist_status}）</strong>
          </div>
          <div className="la-drawer-kv" data-testid="redlist-version">
            <span>版本字段</span>
            <span className="la-num">redlist_version={redlistGate.state.redlist_version ?? 'null'}</span>
          </div>
          <div className="la-drawer-kv" data-testid="redlist-stale">
            <span>过期标记</span>
            <span className="la-num">redlist_stale={String(redlistGate.state.redlist_stale)}</span>
          </div>
          {redlistGate.state.redlist_stale_reason !== null && (
            <div className="la-drawer-kv" data-testid="redlist-stale-reason">
              <span>过期原因</span>
              <span className="la-num">redlist_stale_reason={redlistGate.state.redlist_stale_reason}</span>
            </div>
          )}
        </div>

        {redlistGate.reasons.length > 0 ? (
          <ul className="la-drawer-block-reasons" role="status" data-testid="step3-block-reasons">
            {redlistGate.reasons.map(reason => <li key={reason}>{reason}</li>)}
          </ul>
        ) : (
          <div className="la-drawer-hint" role="status" data-testid="step3-ready-hint">
            红榜状态有效且未过期，4 项核对匹配时可发起二次确认（仍需人工确认，0 自动下单）
          </div>
        )}

        <button
          ref={step3BtnRef}
          type="button"
          className="la-drawer-btn la-drawer-btn--primary"
          data-testid="step3-paper-check-btn"
          disabled={!redlistGate.executable}
          onClick={() => setConfirmOpen(true)}
        >
          发起模拟盘核对
        </button>
        {step3Acknowledged && (
          <div className="la-drawer-hint" role="status" data-testid="step3-ack-status">
            已完成人工二次确认（未执行任何下单或写请求）
          </div>
        )}
      </div>

      {confirmOpen && (
        <div className="la-drawer-modal-backdrop" data-testid="step3-confirm-backdrop">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="模拟盘核对二次确认弹窗"
            className="la-drawer-modal"
            data-testid="step3-confirm-modal"
            onKeyDown={e => {
              if (e.key === 'Escape') return
              if (e.key !== 'Tab') return
              e.stopPropagation()
              const buttons = [confirmCancelRef.current, confirmSubmitRef.current].filter((el): el is HTMLButtonElement => el !== null)
              if (buttons.length === 0) return
              const active = document.activeElement as HTMLButtonElement | null
              const idx = active ? buttons.indexOf(active) : -1
              const nextIdx = e.shiftKey
                ? (idx <= 0 ? buttons.length - 1 : idx - 1)
                : (idx === -1 || idx >= buttons.length - 1 ? 0 : idx + 1)
              e.preventDefault()
              buttons[nextIdx].focus({ preventScroll: true })
            }}
          >
            <h4 className="la-drawer-step-title">二次确认：核对模拟盘观察计划</h4>
            <p className="la-drawer-hint">
              动词+对象：「确认核对 模拟盘观察计划 {envelope.symbol}」。此确认仅记录人工核对意愿，绝不自动下单、绝不写入规则。
            </p>
            <div className="la-drawer-modal-actions">
              <button
                ref={confirmCancelRef}
                type="button"
                className="la-drawer-btn"
                data-testid="step3-confirm-cancel"
                onClick={() => {
                  setConfirmOpen(false)
                  step3BtnRef.current?.focus({ preventScroll: true })
                }}
              >
                取消核对
              </button>
              <button
                ref={confirmSubmitRef}
                type="button"
                className="la-drawer-btn la-drawer-btn--primary"
                data-testid="step3-confirm-submit"
                disabled={!redlistGate.executable || readOnly}
                onClick={() => {
                  if (!redlistGate.executable || readOnly) {
                    setConfirmOpen(false)
                    setStep3Acknowledged(false)
                    return
                  }
                  setConfirmOpen(false)
                  setStep3Acknowledged(true)
                  onLiveMessage(`已人工确认核对 ${envelope.symbol} 计划，未执行任何下单`)
                  step3BtnRef.current?.focus({ preventScroll: true })
                }}
              >
                确认核对模拟盘计划
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

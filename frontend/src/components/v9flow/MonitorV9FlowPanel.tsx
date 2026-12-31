import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { AlertEvent } from '@/lib/api'
import {
  isV9FlowDisabled,
  v9FlowApi,
  type CandidatePlan,
  type EvidenceResolution,
  type WatchPlan,
} from '@/lib/api/v9Flow'
import type { V9FlowKVStoreLike } from '@/lib/v9FlowFlag'
import {
  formatV9FlowError,
  LinkStatusBadge,
  ResolutionStatusBadge,
  todayLocalIsoDate,
  useUnmountAbortSignal,
  v9PanelBtnCls,
  v9PanelInputCls,
  v9PanelPrimaryBtnCls,
  V9FlowDisabledNotice,
  writeV9FlowRefsDraft,
  readV9FlowRefsDraft,
} from './v9FlowShared'

type LastResolve = {
  resolution: EvidenceResolution
  sourceRef: Parameters<typeof v9FlowApi.resolveEvidence>[0]
  boundPlanId: string | null
  boundPlanVersion: number | null
}

function alertRuleVersion(ev: AlertEvent): string {
  const rv = (ev as AlertEvent & { rule_version?: string | null }).rule_version
  return typeof rv === 'string' && rv.trim() ? rv : 'unknown'
}

export function MonitorV9FlowPanel({
  alerts,
  alertsLoading = false,
}: {
  localStore: V9FlowKVStoreLike | null
  alerts: AlertEvent[]
  alertsLoading?: boolean
}) {
  const nextSignal = useUnmountAbortSignal()
  const [tradeDate, setTradeDate] = useState(todayLocalIsoDate)
  const [bindValue, setBindValue] = useState('') // `${plan_id}::${plan_version}`，默认不预选
  const [targetDate, setTargetDate] = useState('')
  const [lastResolve, setLastResolve] = useState<LastResolve | null>(null)
  const [carryPlan, setCarryPlan] = useState<WatchPlan | null>(null)
  const [carryIdempotent, setCarryIdempotent] = useState(false)
  const [carryError, setCarryError] = useState<string | null>(null)
  const [resolveError, setResolveError] = useState<string | null>(null)
  const [backendDisabled, setBackendDisabled] = useState(false)
  const [draftAddedCount, setDraftAddedCount] = useState<number | null>(null)

  const activeQuery = useQuery({
    queryKey: ['v9-flow', 'active', tradeDate],
    queryFn: ({ signal }) => v9FlowApi.active(tradeDate, signal),
    enabled: Boolean(tradeDate),
    staleTime: 5_000,
    retry: false,
  })

  const activePlans: WatchPlan[] = activeQuery.data && !isV9FlowDisabled(activeQuery.data)
    ? activeQuery.data.active_plans.filter(p => p.status === 'confirmed')
    : []
  const disabled = backendDisabled || isV9FlowDisabled(activeQuery.data)

  const findBound = (val: string) => {
    if (!val) return { plan_id: null, plan_version: null }
    const [id, ver] = val.split('::')
    return { plan_id: id ?? null, plan_version: Number(ver) || null }
  }

  const resolveMut = useMutation({
    mutationFn: ({ ref, bind }: { ref: Parameters<typeof v9FlowApi.resolveEvidence>[0]; bind: { plan_id: string | null; plan_version: number | null } }) =>
      v9FlowApi.resolveEvidence({ ...ref, plan_id: bind.plan_id, plan_version: bind.plan_version }, nextSignal()),
    onSuccess: (res, vars) => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setLastResolve({
        resolution: res.resolution,
        sourceRef: vars.ref,
        boundPlanId: vars.bind.plan_id,
        boundPlanVersion: vars.bind.plan_version,
      })
      setResolveError(null)
      setDraftAddedCount(null)
    },
    onError: err => { setResolveError(formatV9FlowError(err)) },
  })

  const carryMut = useMutation({
    mutationFn: (plan: WatchPlan) => v9FlowApi.carryOver({
      source_plan_id: plan.plan_id,
      source_plan_version: plan.plan_version,
      base_trade_date: tradeDate,
      ...(targetDate ? { target_trade_date: targetDate } : {}),
    }, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setCarryPlan(res.plan)
      setCarryIdempotent(res.idempotent)
      setCarryError(null)
    },
    onError: err => { setCarryError(formatV9FlowError(err)); setCarryPlan(null) },
  })

  const runResolveForAlert = (ev: AlertEvent) => {
    const bind = findBound(bindValue)
    const ref = {
      uid: ev.uid ?? null,
      event_time: ev.ts,
      rule_version: alertRuleVersion(ev),
      rule_id: ev.rule_id ?? null,
      symbol: ev.symbol ?? null,
    }
    resolveMut.mutate({ ref, bind })
  }

  return (
    <section data-testid="v9-monitor-flow-panel" className="shrink-0 space-y-3 border-b border-border bg-surface/80 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-foreground">V9 跨日主流程 · 当日生效观察计划与只读证据核验</div>
        <label className="flex items-center gap-2 text-xs text-secondary">
          生效交易日（effective_trade_date）
          <input type="date" aria-label="当日生效计划查询日期" data-testid="v9-active-date-input" value={tradeDate} onChange={e => setTradeDate(e.target.value)} className={v9PanelInputCls} />
        </label>
      </div>

      {disabled ? <V9FlowDisabledNotice /> : (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {/* 左：当日已确认生效版本 + 次日显式沿用 */}
          <div className="space-y-2 rounded-card border border-border bg-surface/60 p-2.5">
            <div className="text-xs font-medium text-foreground">当日已确认生效版本（仅 confirmed，共 {activePlans.length} 个）</div>
            {activeQuery.isLoading && <div className="text-xs text-muted">加载生效计划中…</div>}
            {activeQuery.isError && <div role="alert" className="text-xs text-red-300">{formatV9FlowError(activeQuery.error)}</div>}
            {!activeQuery.isLoading && !activeQuery.isError && activePlans.length === 0 && (
              <div className="text-xs text-muted">该生效交易日暂无已确认生效计划（草稿不生效）</div>
            )}
            <div data-testid="v9-active-plans" className="max-h-44 space-y-2 overflow-y-auto">
              {activePlans.map(p => (
                <div key={`${p.plan_id}-${p.plan_version}`} data-testid={`v9-active-plan-${p.plan_id}`} className="space-y-1 rounded border border-border/70 bg-elevated/30 p-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold text-foreground">{p.plan_id} v{p.plan_version}</span>
                    <span className="text-emerald-400">{p.status}</span>
                    <span className="text-muted">effective_trade_date={p.effective_trade_date}</span>
                  </div>
                  <div className="text-secondary">
                    source_as_of=<span className="font-mono">{p.source_as_of ?? 'null'}</span>
                    {' · '}source_strategy={p.source_strategy ?? 'null'}
                    {' · '}share_asof_mode={p.share_asof_mode ?? 'null'}
                  </div>
                  <div className="flex items-center gap-1 text-secondary">
                    <span className="shrink-0">source_snapshot_hash：</span>
                    <span className="truncate font-mono" title={p.source_snapshot_hash ?? undefined}>{p.source_snapshot_hash ?? 'null'}</span>
                  </div>
                  <div className="text-muted">标的：{(p.symbols ?? []).map(s => s.symbol).join('、')}</div>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      data-testid={`v9-carryover-btn-${p.plan_id}`}
                      disabled={carryMut.isPending || disabled}
                      onClick={() => carryMut.mutate(p)}
                      className={v9PanelBtnCls}
                    >
                      显式沿用到下一交易日（生成草稿）
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <label className="flex flex-wrap items-center gap-2 text-[11px] text-secondary">
              指定沿用目标交易日（留空则服务端按交易日历推下一开放交易日）：
              <input type="date" aria-label="沿用目标交易日" data-testid="v9-carryover-target-date" value={targetDate} onChange={e => setTargetDate(e.target.value)} className={v9PanelInputCls} />
            </label>
            {carryError && <div role="alert" data-testid="v9-carryover-error" className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-xs text-red-300">{carryError}</div>}
            {carryPlan && (
              <div data-testid="v9-carryover-result" className="rounded border border-emerald-500/30 bg-emerald-500/5 px-2 py-1.5 text-xs">
                <div>
                  {carryIdempotent ? '幂等命中已有草稿（未重复新建）' : '已生成下一交易日草稿（未自动生效）'}：
                  <span className="font-mono font-semibold">{carryPlan.plan_id} v{carryPlan.plan_version}</span>
                  {' · '}status=<b>{carryPlan.status}</b> · effective_trade_date={carryPlan.effective_trade_date}
                </div>
                <div className="text-[11px] text-secondary">
                  carried_from={carryPlan.carried_from_plan_id} v{carryPlan.carried_from_version} · 溯源 hash={carryPlan.source_snapshot_hash ?? 'null'}
                  {' '}· 需在选股/计划页显式确认后才生效
                </div>
              </div>
            )}
          </div>

          {/* 右：告警事件只读解析 + 六态与正交 link_status */}
          <div className="space-y-2 rounded-card border border-border bg-surface/60 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">告警事件只读解析（POST /evidence/resolve）</span>
              <label className="flex items-center gap-1.5 text-[11px] text-secondary">
                显式绑定计划版本（可选，默认不绑定）：
                <select aria-label="证据解析计划绑定" data-testid="v9-resolve-bind-select" value={bindValue} onChange={e => setBindValue(e.target.value)} className={v9PanelInputCls}>
                  <option value="">不绑定（服务端返回候选，禁预选）</option>
                  {activePlans.map(p => (
                    <option key={`${p.plan_id}-${p.plan_version}`} value={`${p.plan_id}::${p.plan_version}`}>{p.plan_id} v{p.plan_version}</option>
                  ))}
                </select>
              </label>
            </div>

            {alertsLoading ? <div className="text-xs text-muted">加载告警中…</div> : (
              <div className="max-h-36 space-y-1 overflow-y-auto">
                {alerts.length === 0 && <div className="text-xs text-muted">暂无告警事件</div>}
                {alerts.slice(0, 50).map((ev, idx) => (
                  <div key={`${ev.uid ?? ev.ts}-${idx}`} className="flex flex-wrap items-center gap-2 rounded border border-border/50 px-2 py-1 text-[11px]">
                    <span className="font-mono font-medium text-foreground">{ev.symbol ?? '无标的'}</span>
                    <span className="text-muted">uid={ev.uid ?? '缺失'} · ts={ev.ts} · rule_id={ev.rule_id ?? '无'} · rule_version={alertRuleVersion(ev)}</span>
                    <button
                      type="button"
                      data-testid={`v9-resolve-btn-${idx}`}
                      data-alert-uid={ev.uid ?? ''}
                      disabled={resolveMut.isPending || disabled}
                      onClick={() => runResolveForAlert(ev)}
                      className={`${v9PanelBtnCls} ml-auto`}
                    >
                      只读解析证据
                    </button>
                  </div>
                ))}
              </div>
            )}

            {resolveError && <div role="alert" data-testid="v9-resolve-error" className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-xs text-red-300">{resolveError}</div>}

            {lastResolve && (
              <div data-testid="v9-resolve-result" className="space-y-2 rounded border border-border bg-elevated/30 p-2 text-xs">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <div className="text-[10px] text-muted">实时核验六态</div>
                    <ResolutionStatusBadge status={lastResolve.resolution.resolution_status} />
                    <div className="text-[11px] text-secondary">reason={lastResolve.resolution.reason}</div>
                    {lastResolve.resolution.error_code && <div className="text-[11px] text-red-300">error_code={lastResolve.resolution.error_code}</div>}
                    {lastResolve.resolution.missing_fields?.length > 0 && (
                      <div className="text-[11px] text-amber-300">missing_fields={lastResolve.resolution.missing_fields.join(',')}</div>
                    )}
                  </div>
                  <div className="space-y-1">
                    <div className="text-[10px] text-muted">正交关联状态 link_status（与六态独立）</div>
                    <div><LinkStatusBadge status={lastResolve.resolution.link_status} reason={lastResolve.resolution.link_reason} /></div>
                    <div className="text-[11px] text-secondary">link_reason={lastResolve.resolution.link_reason}</div>
                  </div>
                </div>

                {lastResolve.resolution.resolution_status === 'RESOLVED' && lastResolve.resolution.evidence_card && (
                  <div data-testid="v9-evidence-card-box" className="rounded border border-emerald-500/20 bg-emerald-500/5 p-1.5 text-[11px] text-secondary">
                    证据卡已精确命中（validation_status={String(lastResolve.resolution.evidence_card.validation_status ?? 'unknown')}）：
                    <span className="font-mono">{String(lastResolve.resolution.evidence_card.message ?? lastResolve.resolution.evidence_card.rule_name ?? lastResolve.resolution.evidence_card.title ?? '已核验')}</span>
                  </div>
                )}
                {lastResolve.resolution.resolution_status === 'EXPIRED_PRUNED' && (
                  <div data-testid="v9-expired-notice" className="rounded border border-amber-400/30 bg-amber-400/10 p-1.5 text-[11px] text-amber-200">
                    证据已过 7 天 / 5000 条留存窗口被裁剪（EXPIRED_PRUNED），仅保留冻结摘要可追溯，绝不展示或冒用新证据。
                  </div>
                )}
                {lastResolve.resolution.resolution_status === 'RULE_VERSION_MISMATCH' && (
                  <div className="text-[11px] text-amber-200">规则已删除或版本变更，保留原 rule_version，绝不继承新规则证据。</div>
                )}

                {lastResolve.resolution.link_status === 'UNVERIFIED_LINK' && (
                  <div data-testid="v9-candidate-plans" className="space-y-1.5 rounded border border-orange-400/30 bg-orange-400/5 p-2">
                    <div className="text-[11px] font-medium text-orange-200">
                      候选计划版本（{lastResolve.resolution.candidate_plans?.length ?? 0} 个，未预选、未自动认领，请人工显式选择）：
                    </div>
                    {(lastResolve.resolution.candidate_plans?.length ?? 0) === 0 && (
                      <div className="text-[11px] text-muted">无匹配当时生效窗口的候选计划版本（link_reason={lastResolve.resolution.link_reason}）</div>
                    )}
                    {(lastResolve.resolution.candidate_plans ?? []).map((c: CandidatePlan) => (
                      <div key={`${c.plan_id}-${c.plan_version}`} data-testid={`v9-candidate-${c.plan_id}-${c.plan_version}`} className="flex flex-wrap items-center gap-2 rounded border border-border/50 bg-surface/60 px-2 py-1 text-[11px]">
                        <span className="font-mono font-medium">{c.plan_id} v{c.plan_version}</span>
                        <span className="text-muted">status={c.status} · effective={c.effective_trade_date}</span>
                        <span className="text-secondary">source_as_of={c.source_as_of ?? 'null'} · <span className="font-mono" title={c.source_snapshot_hash ?? undefined}>source_snapshot_hash={c.source_snapshot_hash ?? 'null'}</span></span>
                        <button
                          type="button"
                          data-testid={`v9-bind-candidate-${c.plan_id}-${c.plan_version}`}
                          onClick={() => resolveMut.mutate({
                            ref: lastResolve.sourceRef,
                            bind: { plan_id: c.plan_id, plan_version: c.plan_version },
                          })}
                          disabled={resolveMut.isPending || disabled}
                          className={`${v9PanelPrimaryBtnCls} ml-auto`}
                        >
                          人工选择此版本并重新解析
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="v9-add-to-review-draft-btn"
                    onClick={() => {
                      const ref = {
                        ...lastResolve.sourceRef,
                        plan_id: lastResolve.boundPlanId,
                        plan_version: lastResolve.boundPlanVersion,
                      }
                      const prev = readV9FlowRefsDraft()
                      const key = `${ref.uid}|${ref.event_time}|${ref.rule_version}|${ref.plan_id ?? ''}|${ref.plan_version ?? ''}`
                      const exists = prev.some(p => `${p.uid}|${p.event_time}|${p.rule_version}|${p.plan_id ?? ''}|${p.plan_version ?? ''}` === key)
                      const next = exists ? prev : [...prev, ref]
                      if (writeV9FlowRefsDraft(next)) setDraftAddedCount(next.length)
                      else setDraftAddedCount(-1)
                    }}
                    className={v9PanelBtnCls}
                  >
                    交接此引用到复盘草稿（本标签页）
                  </button>
                  {draftAddedCount !== null && draftAddedCount > 0 && <span className="text-[11px] text-emerald-400">本标签页复盘引用草稿共 {draftAddedCount} 条，请前往复盘页显式保存。</span>}
                  {draftAddedCount === -1 && <span className="text-[11px] text-red-300">sessionStorage 不可用，未能写入草稿。</span>}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

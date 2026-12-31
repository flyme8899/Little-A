import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  isV9FlowDisabled,
  v9FlowApi,
  type V9ShareAsofMode,
  type WatchPlan,
} from '@/lib/api/v9Flow'
import type { V9FlowKVStoreLike } from '@/lib/v9FlowFlag'
import {
  formatV9FlowError,
  todayLocalIsoDate,
  useUnmountAbortSignal,
  v9PanelBtnCls,
  v9PanelInputCls,
  v9PanelPrimaryBtnCls,
  V9FlowDisabledNotice,
} from './v9FlowShared'

function defaultPlanId(): string {
  return `vp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function StockPickerV9FlowPanel({
  localStore: _localStore,
  symbols,
  asOf,
  snapshotVer,
  sourceStrategy,
  stale = false,
}: {
  localStore: V9FlowKVStoreLike | null
  symbols: string[]
  asOf: string | null
  snapshotVer: string | null
  sourceStrategy: string | null
  stale?: boolean
}) {
  const queryClient = useQueryClient()
  const nextSignal = useUnmountAbortSignal()
  const [planId, setPlanId] = useState(defaultPlanId)
  const [effectiveDate, setEffectiveDate] = useState(() => asOf || todayLocalIsoDate())
  const [shareMode, setShareMode] = useState<'' | 'display_compat' | 'strict_pit'>('')
  const [currentPlan, setCurrentPlan] = useState<WatchPlan | null>(null)
  const [plans, setPlans] = useState<WatchPlan[] | null>(null)
  const [detailPlanId, setDetailPlanId] = useState<string | null>(null)
  const [versions, setVersions] = useState<WatchPlan[] | null>(null)
  const [backendDisabled, setBackendDisabled] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (asOf) setEffectiveDate(asOf)
  }, [asOf])

  const healthQuery = useQuery({
    queryKey: ['v9-flow', 'health'],
    queryFn: ({ signal }) => v9FlowApi.health(signal),
    staleTime: 30_000,
    retry: false,
  })
  const disabled = backendDisabled || isV9FlowDisabled(healthQuery.data)

  const createMut = useMutation({
    mutationFn: () => v9FlowApi.createPlan({
      plan_id: planId.trim(),
      effective_trade_date: effectiveDate.trim(),
      source_as_of: asOf,
      source_strategy: sourceStrategy,
      source_snapshot_hash: snapshotVer,
      share_asof_mode: (shareMode || null) as V9ShareAsofMode,
      symbols,
    }, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) {
        setBackendDisabled(true)
        return
      }
      setCurrentPlan(res.plan)
      setError(null)
      setNotice(`已创建独立草稿 ${res.plan.plan_id} v${res.plan.plan_version}（未自动生效，需显式确认）`)
    },
    onError: err => { setNotice(null); setError(formatV9FlowError(err)) },
  })

  const confirmMut = useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) => v9FlowApi.confirmPlan(id, version, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) {
        setBackendDisabled(true)
        return
      }
      if (currentPlan && currentPlan.plan_id === res.plan.plan_id) setCurrentPlan(res.plan)
      if (versions) setVersions(prev => prev ? prev.map(v => v.plan_id === res.plan.plan_id && v.plan_version === res.plan.plan_version ? res.plan : v) : prev)
      void queryClient.invalidateQueries({ queryKey: ['v9-flow', 'active'] })
      setError(null)
      setNotice(`已确认生效版本 ${res.plan.plan_id} v${res.plan.plan_version}（独立观察计划，未触碰 /lots 或 /paper）`)
    },
    onError: err => { setNotice(null); setError(formatV9FlowError(err)) },
  })

  const listMut = useMutation({
    mutationFn: () => v9FlowApi.listPlans(undefined, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setPlans(res.plans)
      setError(null)
    },
    onError: err => setError(formatV9FlowError(err)),
  })

  const detailMut = useMutation({
    mutationFn: (id: string) => v9FlowApi.getPlan(id, nextSignal()),
    onSuccess: (res, id) => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setDetailPlanId(id)
      setVersions(res.versions)
      setError(null)
    },
    onError: err => setError(formatV9FlowError(err)),
  })

  return (
    <section data-testid="v9-picker-flow-panel" className="space-y-2.5 rounded-card border border-accent/30 bg-surface/90 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-foreground">V9 观察计划（独立草稿 → 显式确认，绝不自动下单）</div>
        <span className="text-[10px] text-muted">与 /lots、/paper 物理隔离</span>
      </div>

      {disabled ? <V9FlowDisabledNotice /> : (
        <>
          <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-2">
            <label className="flex items-center gap-2">
              <span className="w-28 shrink-0 text-secondary">计划 ID（plan_id）</span>
              <input aria-label="观察计划 plan_id" data-testid="v9-plan-id-input" value={planId} onChange={e => setPlanId(e.target.value)} className={`${v9PanelInputCls} flex-1 font-mono`} />
            </label>
            <label className="flex items-center gap-2">
              <span className="w-28 shrink-0 text-secondary">生效交易日</span>
              <input aria-label="计划生效交易日" data-testid="v9-plan-date-input" type="date" value={effectiveDate} onChange={e => setEffectiveDate(e.target.value)} className={`${v9PanelInputCls} flex-1`} />
            </label>
            <div className="text-secondary">冻结标的数：<b className="text-foreground">{symbols.length}</b> 只</div>
            <div className="text-secondary">来源口径（share_asof_mode）：<b className="text-foreground">选股页未提供，默认 null（不冒用）</b></div>
            <div className="text-secondary">选股时点（source_as_of）：<b className="text-foreground font-mono">{asOf ?? '未提供'}</b></div>
            <div className="text-secondary">来源策略（source_strategy）：<b className="text-foreground font-mono">{sourceStrategy ?? '多来源/未指定'}</b></div>
            <div className="flex items-center gap-1 text-secondary md:col-span-2">
              <span className="shrink-0">来源快照签名（source_snapshot_hash）：</span>
              <span className="truncate font-mono text-[11px] text-foreground" title={snapshotVer ?? undefined} data-testid="v9-picker-snapshot-hash">{snapshotVer ?? '未提供'}</span>
            </div>
          </div>
          {stale && <div className="text-[11px] text-amber-400">当前选股快照参数已变更（stale），建议重新运行选股后再冻结名单。</div>}

          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="观察计划股本口径" data-testid="v9-plan-share-mode-select" value={shareMode} onChange={e => setShareMode(e.target.value as typeof shareMode)} className={v9PanelInputCls}>
              <option value="">口径留空（null，未指定）</option>
              <option value="display_compat">display_compat（显示兼容）</option>
              <option value="strict_pit">strict_pit（严格时点 PIT）</option>
            </select>
            <button
              type="button"
              data-testid="v9-create-plan-btn"
              disabled={disabled || symbols.length === 0 || !planId.trim() || !effectiveDate.trim() || createMut.isPending}
              onClick={() => createMut.mutate()}
              className={v9PanelPrimaryBtnCls}
            >
              {createMut.isPending ? '创建中…' : '创建观察计划草稿'}
            </button>
            <button type="button" data-testid="v9-list-plans-btn" onClick={() => listMut.mutate()} disabled={listMut.isPending || disabled} className={v9PanelBtnCls}>
              查询已有观察计划
            </button>
          </div>

          {error && <div role="alert" data-testid="v9-picker-flow-error" className="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-300">{error}</div>}
          {notice && <div data-testid="v9-picker-flow-notice" className="text-xs text-emerald-400">{notice}</div>}

          {currentPlan && (
            <div data-testid="v9-current-plan" className="space-y-1.5 rounded border border-border bg-elevated/40 p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-foreground">{currentPlan.plan_id}</span>
                <span>v{currentPlan.plan_version}</span>
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${currentPlan.status === 'confirmed' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-accent/10 text-accent'}`}>
                  状态：{currentPlan.status}
                </span>
                <span className="text-secondary">生效日：{currentPlan.effective_trade_date}</span>
              </div>
              <div className="text-[11px] text-secondary">
                溯源：source_as_of={currentPlan.source_as_of ?? 'null'} · source_snapshot_hash=
                <span className="font-mono" title={currentPlan.source_snapshot_hash ?? undefined}>{currentPlan.source_snapshot_hash ?? 'null'}</span>
                {' '}· share_asof_mode={currentPlan.share_asof_mode ?? 'null'}
              </div>
              {currentPlan.status === 'draft' && (
                <button
                  type="button"
                  data-testid="v9-confirm-plan-btn"
                  onClick={() => confirmMut.mutate({ id: currentPlan.plan_id, version: currentPlan.plan_version })}
                  disabled={confirmMut.isPending || disabled}
                  className={v9PanelPrimaryBtnCls}
                >
                  {confirmMut.isPending ? '确认中…' : '确认生效版本'}
                </button>
              )}
            </div>
          )}

          {plans && (
            <div data-testid="v9-plans-list" className="max-h-40 space-y-1 overflow-y-auto rounded border border-border/60 p-2 text-[11px]">
              <div className="font-medium text-secondary">已有计划版本（共 {plans.length} 条，点击查看同计划全部版本）：</div>
              {plans.length === 0 && <div className="text-muted">暂无观察计划</div>}
              {plans.map(p => (
                <div key={`${p.plan_id}-${p.plan_version}`} className="flex flex-wrap items-center gap-2">
                  <button type="button" onClick={() => detailMut.mutate(p.plan_id)} className="font-mono text-accent hover:underline">
                    {p.plan_id} v{p.plan_version}
                  </button>
                  <span>{p.status}</span>
                  <span className="text-muted">{p.effective_trade_date}</span>
                </div>
              ))}
            </div>
          )}

          {versions && detailPlanId && (
            <div data-testid="v9-plan-versions" className="space-y-1 rounded border border-border/60 p-2 text-[11px]">
              <div className="font-medium text-secondary">计划 {detailPlanId} 的全部版本：</div>
              {versions.map(v => (
                <div key={v.plan_version} className="flex flex-wrap items-center gap-2">
                  <span className="font-mono">v{v.plan_version}</span>
                  <span>{v.status}</span>
                  <span>{v.effective_trade_date}</span>
                  <span className="truncate text-muted" title={v.source_snapshot_hash ?? undefined}>hash={v.source_snapshot_hash ?? 'null'}</span>
                  {v.status === 'draft' && (
                    <button
                      type="button"
                      data-testid={`v9-confirm-version-${v.plan_version}`}
                      onClick={() => confirmMut.mutate({ id: v.plan_id, version: v.plan_version })}
                      disabled={confirmMut.isPending || disabled}
                      className={v9PanelBtnCls}
                    >
                      确认 v{v.plan_version} 生效
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {disabled && healthQuery.isError && !backendDisabled && (
        <div role="alert" className="text-xs text-red-300">{formatV9FlowError(healthQuery.error)}</div>
      )}
    </section>
  )
}

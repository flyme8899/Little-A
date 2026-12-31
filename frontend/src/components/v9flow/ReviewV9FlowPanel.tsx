import { useEffect, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  isV9FlowDisabled,
  v9FlowApi,
  type ClientEvidenceRef,
  type V9Review,
} from '@/lib/api/v9Flow'
import type { V9FlowKVStoreLike } from '@/lib/v9FlowFlag'
import {
  formatV9FlowError,
  LinkStatusBadge,
  readV9FlowRefsDraft,
  RESOLUTION_STATUSES,
  ResolutionStatusBadge,
  todayLocalIsoDate,
  useUnmountAbortSignal,
  v9PanelBtnCls,
  v9PanelInputCls,
  v9PanelPrimaryBtnCls,
  V9FlowDisabledNotice,
} from './v9FlowShared'

export function ReviewV9FlowPanel({
  reports,
  initialReportId,
  initialRefs,
}: {
  localStore: V9FlowKVStoreLike | null
  reports: { id: string; as_of: string }[]
  initialReportId?: string | null
  initialRefs?: ClientEvidenceRef[]
}) {
  const nextSignal = useUnmountAbortSignal()
  const [reviewReportId, setReviewReportId] = useState(initialReportId ?? '')
  const [reviewReportDate, setReviewReportDate] = useState(
    () => reports.find(r => r.id === initialReportId)?.as_of ?? todayLocalIsoDate(),
  )
  const [queryDate, setQueryDate] = useState(() => todayLocalIsoDate())
  const [pendingRefs, setPendingRefs] = useState<ClientEvidenceRef[]>(() => initialRefs ?? readV9FlowRefsDraft())
  const [review, setReview] = useState<V9Review | null>(null)
  const [reviewList, setReviewList] = useState<V9Review[] | null>(null)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [backendDisabled, setBackendDisabled] = useState(false)
  const healthQuery = useQuery({
    queryKey: ['v9-flow', 'health'],
    queryFn: ({ signal }) => v9FlowApi.health(signal),
    staleTime: 30_000,
    retry: false,
  })
  const disabled = backendDisabled || isV9FlowDisabled(healthQuery.data)

  useEffect(() => {
    if (!initialReportId) return
    setReviewReportId(initialReportId)
    const found = reports.find(r => r.id === initialReportId)
    if (found?.as_of) setReviewReportDate(found.as_of)
  }, [initialReportId, reports])

  const saveMut = useMutation({
    mutationFn: () => v9FlowApi.saveReview({
      review_report_id: reviewReportId.trim(),
      review_report_date: reviewReportDate.trim(),
      evidence_refs: pendingRefs,
    }, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setReview(res.review)
      setSaveNotice(res.idempotent
        ? `幂等返回已存在的绑定（idempotent=true，未重算冻结摘要）：${res.review.review_report_id}`
        : `已按真实 review_report_id 原子保存引用绑定：${res.review.review_report_id}`)
      setActionError(null)
    },
    onError: err => { setActionError(formatV9FlowError(err)); setSaveNotice(null) },
  })

  const listMut = useMutation({
    mutationFn: (date: string) => v9FlowApi.listReviews(date, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setReviewList(res.reviews)
      setActionError(null)
      // 绝不静默选最新：仅列出列表，由用户显式点击回读
    },
    onError: err => setActionError(formatV9FlowError(err)),
  })

  const getMut = useMutation({
    mutationFn: (id: string) => v9FlowApi.getReview(id, nextSignal()),
    onSuccess: res => {
      if (isV9FlowDisabled(res)) { setBackendDisabled(true); return }
      setReview(res.review)
      setActionError(null)
    },
    onError: err => { setActionError(formatV9FlowError(err)); setReview(null) },
  })

  const updateRefBinding = (idx: number, patch: Partial<Pick<ClientEvidenceRef, 'plan_id' | 'plan_version'>>) => {
    setPendingRefs(prev => prev.map((r, i) => i === idx ? { ...r, ...patch } : r))
  }

  const pickReport = (id: string) => {
    setReviewReportId(id)
    const found = reports.find(r => r.id === id)
    if (found?.as_of) setReviewReportDate(found.as_of)
  }

  return (
    <section data-testid="v9-review-flow-panel" className="space-y-3 rounded-card border border-accent/30 bg-surface/90 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-foreground">V9 复盘证据引用（绑定真实持久化 review_report_id，不可变冻结 + 实时六态核验）</div>
        <button
          type="button"
          data-testid="v9-refresh-draft-refs-btn"
          onClick={() => setPendingRefs(readV9FlowRefsDraft())}
          className={v9PanelBtnCls}
        >
          读取本标签页盯盘交接草稿
        </button>
      </div>

      {disabled ? <V9FlowDisabledNotice /> : (
        <>
          <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-4">
            <label className="flex items-center gap-2 md:col-span-2">
              <span className="w-32 shrink-0 text-secondary">review_report_id</span>
              <input aria-label="复盘报告ID" data-testid="v9-review-report-id-input" value={reviewReportId} onChange={e => setReviewReportId(e.target.value)} placeholder="mkr_*（真实持久化报告）" className={`${v9PanelInputCls} flex-1 font-mono`} />
            </label>
            <label className="flex items-center gap-2">
              <span className="w-24 shrink-0 text-secondary">复盘报告日</span>
              <input type="date" aria-label="复盘报告日期" data-testid="v9-review-report-date-input" value={reviewReportDate} onChange={e => setReviewReportDate(e.target.value)} className={`${v9PanelInputCls} flex-1`} />
            </label>
            <label className="flex items-center gap-2">
              <span className="w-24 shrink-0 text-secondary">选择历史报告</span>
              <select aria-label="选择持久化复盘报告" data-testid="v9-review-report-select" value={reports.some(r => r.id === reviewReportId) ? reviewReportId : ''} onChange={e => pickReport(e.target.value)} className={`${v9PanelInputCls} flex-1`}>
                <option value="">手动指定/未选择</option>
                {reports.map(r => <option key={r.id} value={r.id}>{r.as_of} · {r.id}</option>)}
              </select>
            </label>
          </div>

          <div className="space-y-2 rounded border border-border bg-elevated/30 p-2.5">
            <div className="text-xs font-medium text-foreground">待保存引用（{pendingRefs.length} 条，须显式填写 plan_id 与 plan_version；保存前绝不自动提交）</div>
            {pendingRefs.length === 0 && (
              <div className="text-xs text-muted">暂无引用草稿。可在盯盘页解析证据后点「交接此引用到复盘草稿」，或点击上方「读取本标签页盯盘交接草稿」。</div>
            )}
            <div data-testid="v9-pending-refs" className="space-y-1.5">
              {pendingRefs.map((r, idx) => (
                <div key={`${r.uid ?? 'nuid'}-${r.event_time}-${idx}`} className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="font-mono font-medium">{r.symbol ?? '无标的'}</span>
                  <span className="text-muted">uid={r.uid ?? 'null'} · event_time={r.event_time} · rv={r.rule_version}</span>
                  <label className="flex items-center gap-1">
                    plan_id
                    <input aria-label={`引用${idx}计划ID`} data-testid={`v9-ref-plan-id-${idx}`} value={r.plan_id ?? ''} onChange={e => updateRefBinding(idx, { plan_id: e.target.value || null })} className={`${v9PanelInputCls} w-28 font-mono`} />
                  </label>
                  <label className="flex items-center gap-1">
                    版本
                    <input aria-label={`引用${idx}计划版本`} type="number" min={1} data-testid={`v9-ref-plan-version-${idx}`} value={r.plan_version ?? ''} onChange={e => updateRefBinding(idx, { plan_version: e.target.value ? Number(e.target.value) : null })} className={`${v9PanelInputCls} w-16`} />
                  </label>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="v9-save-review-btn"
                disabled={saveMut.isPending || !reviewReportId.trim() || !reviewReportDate.trim() || pendingRefs.length === 0}
                onClick={() => saveMut.mutate()}
                className={v9PanelPrimaryBtnCls}
              >
                {saveMut.isPending ? '保存中…' : '保存引用绑定（POST /reviews）'}
              </button>
              <button
                type="button"
                data-testid="v9-get-review-btn"
                disabled={getMut.isPending || !reviewReportId.trim()}
                onClick={() => getMut.mutate(reviewReportId.trim())}
                className={v9PanelBtnCls}
              >
                精确回读该报告（GET /reviews/{'{id}'}）
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="flex items-center gap-2 text-secondary">
              按复盘日查询多报告（绝不静默选最新）：
              <input type="date" aria-label="按日查询复盘绑定日期" data-testid="v9-review-date-query-input" value={queryDate} onChange={e => setQueryDate(e.target.value)} className={v9PanelInputCls} />
            </label>
            <button type="button" data-testid="v9-list-reviews-btn" disabled={listMut.isPending || !queryDate} onClick={() => listMut.mutate(queryDate)} className={v9PanelBtnCls}>
              查询当日绑定列表（GET /reviews?review_date=）
            </button>
          </div>

          {actionError && <div role="alert" data-testid="v9-review-action-error" className="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-300">{actionError}</div>}
          {saveNotice && <div data-testid="v9-review-save-notice" className="text-xs text-emerald-400">{saveNotice}</div>}

          {reviewList && (
            <div data-testid="v9-review-list" className="space-y-1.5 rounded border border-border p-2.5 text-xs">
              <div className="font-medium text-secondary">按日查询结果（共 {reviewList.length} 份，请显式点击回读）：</div>
              {reviewList.length === 0 && <div className="text-muted">该日期暂无复盘引用绑定</div>}
              {reviewList.map(r => (
                <div key={r.review_report_id} data-testid={`v9-review-list-item-${r.review_report_id}`} className="flex flex-wrap items-center gap-2 rounded bg-elevated/30 px-2 py-1">
                  <span className="font-mono font-medium">{r.review_report_id}</span>
                  <span className="text-secondary">review_report_date={r.review_report_date}</span>
                  <span className="text-muted">引用数={r.evidence_refs?.length ?? 0}</span>
                  <button
                    type="button"
                    data-testid={`v9-load-review-${r.review_report_id}`}
                    onClick={() => getMut.mutate(r.review_report_id)}
                    className={`${v9PanelBtnCls} ml-auto`}
                  >
                    精确回读此报告
                  </button>
                </div>
              ))}
            </div>
          )}

          {review && (
            <div data-testid="v9-review-detail" className="space-y-3 rounded border border-border bg-base/40 p-3 text-xs">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-mono font-semibold text-foreground">{review.review_report_id}</span>
                  <span className="text-secondary">review_report_date={review.review_report_date}</span>
                  <span className="text-secondary">report_as_of={review.report_as_of ?? 'null'}</span>
                  {review.review_report_date_matches_report === false && (
                    <span data-testid="v9-report-asof-mismatch" className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                      披露：report_as_of 与 review_report_date 不一致（仅披露不拒绝）
                    </span>
                  )}
                </div>
                <div data-testid="v9-resolution-counts" className="flex flex-wrap gap-1.5">
                  {RESOLUTION_STATUSES.map(st => (
                    <span key={st} data-testid={`v9-count-${st}`} className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10px] font-mono">
                      {st}: {review.resolution_counts?.[st] ?? 0}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                {/* 冻结摘要（不可变） */}
                <div data-testid="v9-frozen-summary-section" className="space-y-2 rounded border border-accent/30 bg-accent/5 p-2.5">
                  <div className="text-xs font-semibold text-accent">冻结摘要（不可变，仅保存时服务端核验写入）</div>
                  {review.evidence_refs.map((ref, idx) => {
                    const planDate = ref.frozen_summary?.plan_effective_trade_date ?? ref.plan_effective_trade_date ?? null
                    return (
                      <div key={`f-${idx}`} data-testid={`v9-frozen-ref-${idx}`} className="space-y-1 rounded bg-surface/80 p-2 text-[11px]">
                        <div className="font-medium text-foreground">标的 {ref.symbol ?? '—'} · 计划 {ref.plan_id ?? '—'} v{ref.plan_version ?? '—'}</div>
                        <div className="text-secondary">
                          plan_effective_trade_date=<b data-testid={`v9-frozen-plan-date-${idx}`}>{planDate ?? 'null'}</b>
                          {' · '}review_report_date=<b>{ref.frozen_summary?.review_report_date ?? review.review_report_date}</b>
                        </div>
                        {planDate && planDate !== review.review_report_date && (
                          <div data-testid={`v9-cross-day-diff-${idx}`} className="rounded bg-amber-400/15 px-1.5 py-0.5 text-amber-200">
                            跨日差异：计划生效日 {planDate} ≠ 复盘报告日 {review.review_report_date}
                          </div>
                        )}
                        <div className="break-all text-secondary">
                          source_as_of=<span className="font-mono" data-testid={`v9-frozen-source-as-of-${idx}`}>{ref.source_as_of ?? ref.frozen_summary?.source_as_of ?? 'null'}</span>
                          {' · '}source_snapshot_hash=<span className="font-mono" title={String(ref.source_snapshot_hash ?? ref.frozen_summary?.source_snapshot_hash ?? '')} data-testid={`v9-frozen-hash-${idx}`}>{ref.source_snapshot_hash ?? ref.frozen_summary?.source_snapshot_hash ?? 'null'}</span>
                        </div>
                        <div className="text-muted">
                          saved_at_cst={ref.frozen_summary?.saved_at_cst ?? ref.saved_at_cst ?? '—'} · validation_status={ref.frozen_summary?.validation_status ?? 'unknown'}
                          {' · '}frozen_resolution_status={ref.frozen_resolution_status ?? ref.frozen_summary?.frozen_resolution_status ?? '—'}
                        </div>
                      </div>
                    )
                  })}
                </div>

                {/* 实时核验六态 */}
                <div data-testid="v9-live-resolution-section" className="space-y-2 rounded border border-emerald-500/30 bg-emerald-500/5 p-2.5">
                  <div className="text-xs font-semibold text-emerald-300">实时核验六态与正交 link_status（每次回读实时重算）</div>
                  {review.evidence_refs.map((ref, idx) => (
                    <div key={`l-${idx}`} data-testid={`v9-live-ref-${idx}`} className="space-y-1 rounded bg-surface/80 p-2 text-[11px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{ref.symbol ?? '—'}</span>
                        {ref.resolution_status && <ResolutionStatusBadge status={ref.resolution_status} />}
                      </div>
                      <div className="text-secondary">resolution_reason={ref.resolution_reason ?? '—'}</div>
                      <div><LinkStatusBadge status={ref.link_status ?? 'UNVERIFIED_LINK'} reason={ref.link_reason} /></div>
                      {ref.resolution_status === 'EXPIRED_PRUNED' && (
                        <div data-testid={`v9-live-expired-notice-${idx}`} className="rounded bg-amber-400/10 px-1.5 py-0.5 text-amber-200">
                          EXPIRED_PRUNED：7 天/5000 条窗口外已被裁剪，仅冻结摘要可追溯，绝不冒用新证据。
                        </div>
                      )}
                      {ref.resolution_status === 'RESOLVED' && ref.evidence_card && (
                        <div className="text-emerald-300">证据卡实时可读（validation_status={String(ref.evidence_card.validation_status ?? 'unknown')}）</div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* manual_references 与 auto_triggered_verified 分栏 */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div data-testid="v9-manual-references" className="rounded border border-border p-2.5">
                  <div className="text-xs font-semibold text-foreground">manual_references（人工引用，{review.manual_references?.length ?? 0} 条）</div>
                  <ul className="mt-1 space-y-0.5 text-[11px] text-secondary">
                    {(review.manual_references ?? []).map((r, i) => <li key={i}>{r.symbol ?? '—'} · {r.plan_id} v{r.plan_version} · uid={r.uid}</li>)}
                  </ul>
                </div>
                <div data-testid="v9-auto-triggered-verified" className="rounded border border-border p-2.5">
                  <div className="text-xs font-semibold text-foreground">auto_triggered_verified（服务端核验自动触发，{review.auto_triggered_verified?.length ?? 0} 条）</div>
                  {(review.auto_triggered_verified?.length ?? 0) === 0 ? (
                    <div className="mt-1 text-[11px] text-muted">无（本版仅支持 manual_reference，前端绝不自报 auto_triggered_verified）</div>
                  ) : (
                    <ul className="mt-1 space-y-0.5 text-[11px] text-secondary">
                      {(review.auto_triggered_verified ?? []).map((r, i) => <li key={i}>{r.symbol ?? '—'} · {r.plan_id} v{r.plan_version}</li>)}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}

import { createPortal } from 'react-dom'
import type { HealthResponse } from '@/lib/api/newsHubV2'
import {
  cleanUnknownText,
  formatTimestamp,
  getDegradedStateCopy,
  resolveGlobalQuotaUsed,
  resolveToolQuotaUsed,
} from '@/lib/newsHubV2Utils'
import { FreshnessMetaFooter } from './FreshnessMetaFooter'
import { useAccessibleDialog } from './useAccessibleDialog'

export interface HealthQuotaDrawerProps {
  open: boolean
  onClose: () => void
  health: HealthResponse | null
  loading: boolean
  error: string | null
  onRefresh: () => void
}

export function HealthQuotaDrawer({ open, onClose, health, loading, error, onRefresh }: HealthQuotaDrawerProps) {
  const { dialogRef, portalHost } = useAccessibleDialog<HTMLDivElement>(open, onClose)

  if (!open || !portalHost) return null

  const quota = health?.quota
  const used = resolveGlobalQuotaUsed(quota?.used_today)
  const limit = quota && Number.isFinite(quota.daily_limit) ? quota.daily_limit : null
  const buckets = quota?.tool_bucket_limits ? Object.entries(quota.tool_bucket_limits) : []
  const tables = health?.tables ? Object.entries(health.tables) : []
  const evictedByTable = health?.evicted_by_table ? Object.entries(health.evicted_by_table) : []
  const circuitOpen = Boolean(health?.circuit?.is_open)
  const circuitCopy = getDegradedStateCopy('STATE_CIRCUIT_OPEN', {
    nextRetryAt: health?.circuit?.next_retry_at ?? health?.next_retry_at ?? null,
  })
  const isDisabled = Boolean(health && (health.enabled === false || health.status === 'disabled'))

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="health-drawer-title"
        tabIndex={-1}
        style={{ overscrollBehavior: 'contain' }}
        className="max-h-[85vh] w-full max-w-lg overflow-y-auto overscroll-contain rounded-btn border border-border bg-base p-4 text-foreground focus-visible:ring-2 focus-visible:ring-accent"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="health-drawer-title" className="text-base font-semibold text-foreground">状态与配额</h2>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="rounded-btn border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs text-accent disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
            >
              刷新状态与配额
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-btn border border-border px-2.5 py-1 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
            >
              关闭抽屉
            </button>
          </div>
        </div>

        {loading ? <p role="status" className="mt-3 text-xs text-muted">正在加载状态与配额…</p> : null}
        {error ? <div role="alert" className="mt-3 rounded-btn border border-rose-300 bg-rose-50/40 p-2 text-xs text-rose-700">{error}</div> : null}

        {health ? (
          <div className="mt-3 space-y-4 text-xs text-secondary">
            {isDisabled ? (
              <p className="rounded-btn border border-border bg-elevated/40 p-2.5 text-sm text-foreground">
                后端资讯工作台当前未启用（默认关闭状态），此处仅展示开关与本地缓存状态，不会自动发起数据请求。
              </p>
            ) : null}

            <section aria-label="熔断状态" className="space-y-2">
              <h3 className="font-semibold text-foreground">熔断状态：{circuitOpen ? '已触发熔断保护' : '熔断未开启'}</h3>
              {circuitOpen ? (
                <div className="rounded-btn border border-amber-300/60 bg-amber-50/30 p-2.5">
                  <p className="font-medium text-foreground">{circuitCopy.title}</p>
                  <p className="mt-1 tabular-nums">
                    下次重试时间 {formatTimestamp(health.circuit?.next_retry_at ?? health.next_retry_at)}
                    {health.circuit?.retry_after_seconds !== undefined
                      ? ` · 倒计时 ${Math.max(0, health.circuit.retry_after_seconds)} 秒`
                      : ''}
                  </p>
                </div>
              ) : null}
            </section>

            <section aria-label="全局日额度" className="space-y-2">
              <h3 className="font-semibold text-foreground">全局日额度</h3>
              {quota ? (
                <>
                  <p className="text-sm font-medium text-foreground tabular-nums">{used} / {limit !== null ? limit : '未知'}</p>
                  <div
                    role="progressbar"
                    aria-label="全局日额度使用进度"
                    aria-valuemin={0}
                    aria-valuemax={limit !== null ? Math.max(1, limit) : 1}
                    aria-valuenow={used}
                    className="h-2 w-full overflow-hidden rounded bg-elevated"
                  >
                    <div
                      className="h-full bg-accent"
                      style={{ width: `${limit !== null && limit > 0 ? Math.min(100, (used / limit) * 100) : 0}%` }}
                    />
                  </div>
                </>
              ) : (
                <p className="text-muted">额度信息尚未返回</p>
              )}
            </section>

            <section aria-label="工具分桶配额" className="space-y-1.5">
              <h3 className="font-semibold text-foreground">工具分桶配额上限</h3>
              {buckets.length > 0 ? (
                <ul className="space-y-1 tabular-nums">
                  {buckets.map(([bucket, max]) => {
                    const safeLimit = Number.isFinite(max) ? max : 0
                    const toolUsed = resolveToolQuotaUsed(quota?.used_today, bucket)
                    return (
                      <li key={bucket} className="space-y-1 rounded bg-elevated/30 px-2 py-1">
                        <div className="flex justify-between gap-2">
                          <span>{cleanUnknownText(bucket)}</span>
                          <span className="shrink-0">已用 {toolUsed} / 上限 {max}</span>
                        </div>
                        <div
                          role="progressbar"
                          aria-label={`${cleanUnknownText(bucket)} 分桶额度使用进度`}
                          aria-valuemin={0}
                          aria-valuemax={Math.max(1, safeLimit)}
                          aria-valuenow={toolUsed}
                          className="h-1.5 w-full overflow-hidden rounded bg-elevated"
                        >
                          <div
                            className="h-full bg-accent"
                            style={{ width: `${safeLimit > 0 ? Math.min(100, (toolUsed / safeLimit) * 100) : 0}%` }}
                          />
                        </div>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className="text-muted">未配置分桶上限明细</p>
              )}
              {quota?.session_daily_limit !== undefined ? (
                <p className="tabular-nums">会话日限额 {quota.session_daily_limit}</p>
              ) : null}
            </section>

            <section aria-label="本地缓存表条数" className="space-y-1.5">
              <h3 className="font-semibold text-foreground">本地缓存表条数</h3>
              {tables.length > 0 ? (
                <ul className="space-y-1 tabular-nums">
                  {tables.map(([tableName, val]) => {
                    const rows = typeof val === 'number' ? val : (val?.rows ?? 0)
                    return (
                      <li key={tableName} className="flex justify-between gap-2 rounded bg-elevated/30 px-2 py-1">
                        <span>{cleanUnknownText(tableName)} 表条数</span>
                        <span className="shrink-0">{rows}</span>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
              <p className="tabular-nums">累计容量淘汰 {health.evicted_count ?? 0} 条</p>
              {evictedByTable.length > 0 ? (
                <ul className="space-y-0.5 tabular-nums text-muted">
                  {evictedByTable.map(([tableName, count]) => (
                    <li key={tableName}>{cleanUnknownText(tableName)}：淘汰 {count} 条</li>
                  ))}
                </ul>
              ) : null}
            </section>

            <FreshnessMetaFooter
              compact
              source={health.source}
              pubTime={health.pub_time}
              fetchedAtCst={health.fetched_at_cst}
              lastSuccessAt={health.last_success_at}
              freshnessStatus={health.freshness_status}
            />
          </div>
        ) : null}
      </div>
    </div>,
    portalHost,
  )
}

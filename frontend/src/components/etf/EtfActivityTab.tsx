import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { EtfHotItem } from '@/lib/api/etfCenter'
import { etfCenterApi } from '@/lib/api/etfCenter'
import { cn } from '@/lib/cn'
import {
  formatMethodologyFormula,
  formatMethodologyPolicy,
  formatShareChangeWan,
  formatUnsigned,
  minuteStatusLabel,
  pctToneClass,
} from '@/lib/etfCenterUtils'

export function EtfActivityTab() {
  const [windowDays, setWindowDays] = useState<10 | 20 | 60>(20)
  const [expandedSym, setExpandedSym] = useState<string | null>(null)

  const query = useQuery({
    queryKey: ['etf-center', 'hot', windowDays],
    queryFn: ({ signal }) => etfCenterApi.hot({ window_days: windowDays, limit: 30, signal }),
    placeholderData: prev => prev,
    retry: false,
  })

  const data = query.data
  const items = data?.items ?? []
  const dailyInsufficient = items.length === 0 || items.every(i => i.amount_percentile === null)
  const method = data?.methodology

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="历史分位窗口">
          <span className="mr-1 text-xs text-muted">窗口：</span>
          {([10, 20, 60] as const).map(w => (
            <button
              key={w}
              type="button"
              onClick={() => setWindowDays(w)}
              aria-pressed={windowDays === w}
              className={cn(
                'min-h-[44px] min-w-[44px] rounded border px-2 text-xs font-mono',
                windowDays === w ? 'border-accent bg-accent/10 text-accent' : 'border-border text-muted',
              )}
            >
              {w}日
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">截至日期：<span className="font-mono tabular-nums">{data?.as_of_trade_date || '未知'}</span></span>
      </div>

      {/* 表头紧贴去推荐化说明 */}
      <div className="rounded border border-border bg-elevated/40 px-3 py-2 text-xs text-foreground">
        本页仅按客观历史分位与份额变动幅度排序展示，<strong>份额减少也可能排在前列</strong>；不构成买卖推荐。
      </div>

      {method && (
        <div className="text-[11px] leading-relaxed text-muted">
          <div>方法说明：{method.formula ? `权重公式 ${formatMethodologyFormula(method.formula)}；` : ''}最小历史样本 {method.min_history_days ?? '未知'} 日；参照样本数 {data?.covered_etf_count ?? 0} 只；统计窗口实际样本 {data?.sample_window_days ?? '未知'} 日。</div>
          {method.missing_policy && <div>缺失处理：{formatMethodologyPolicy(method.missing_policy)}</div>}
        </div>
      )}

      {query.isLoading && (
        <div aria-busy="true" data-testid="hot-skeleton" className="space-y-2">
          {[0, 1, 2].map(i => <div key={i} className="h-12 animate-pulse rounded bg-elevated motion-reduce:animate-none" />)}
        </div>
      )}
      {query.isError && (
        <div role="alert" className="rounded border border-danger/30 p-4 text-xs text-danger">
          活跃度数据加载失败：{query.error instanceof Error ? query.error.message : '网络异常'}
          <button type="button" onClick={() => { void query.refetch() }} className="ml-2 min-h-[44px] rounded border border-border px-3 text-foreground">重试</button>
        </div>
      )}

      {/* 日频样本不足与分钟不可评分列物理呈现 */}
      <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2" data-testid="hot-status-cols">
        <div className="rounded border border-border p-2.5">
          <div className="font-medium text-foreground">日频样本状态</div>
          <div className={cn('mt-1', dailyInsufficient ? 'text-warning' : 'text-muted')}>
            {dailyInsufficient ? '日频样本不足，暂无可编排名的有效分位样本' : `已覆盖 ${data?.covered_etf_count ?? 0} 只有效日频标的`}
          </div>
        </div>
        <div className="rounded border border-border p-2.5">
          <div className="font-medium text-foreground">分钟级可评性</div>
          <div className="mt-1 text-muted">{minuteStatusLabel(data?.minute_hot_status)}（不影响上方有效日频榜单）</div>
        </div>
      </div>

      {!query.isLoading && !query.isError && items.length === 0 && (
        <div className="rounded border border-border p-8 text-center text-xs text-muted">当前窗口无落盘 ETF 活跃度样本（仅反映已落盘数据现状）。</div>
      )}

      {items.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-0 text-xs" data-testid="hot-table">
            <thead>
              <tr className="border-b border-border text-left text-[11px] text-muted">
                <th className="px-2 py-2 font-medium">名次</th>
                <th className="px-2 py-2 font-medium">代码与名称</th>
                <th className="px-2 py-2 text-right font-medium">成交额历史分位</th>
                <th className="px-2 py-2 text-right font-medium">份额变化（万份）</th>
                <th className="px-2 py-2 font-medium">样本状态</th>
                <th className="px-2 py-2 text-right font-medium">明细</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                let validRank = 0
                return items.map(item => (
                  <HotRow
                    key={item.symbol}
                    rank={item.hot_score != null ? ++validRank : null}
                  item={item}
                  expanded={expandedSym === item.symbol}
                    onToggle={() => setExpandedSym(prev => (prev === item.symbol ? null : item.symbol))}
                  />
                ))
              })()}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function HotRow({ rank, item, expanded, onToggle }: { rank: number | null; item: EtfHotItem; expanded: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className="border-b border-border/40">
        <td className="px-2 py-2 font-mono tabular-nums">{rank ?? '—'}</td>
        <td className="px-2 py-2">
          <div className="font-medium">{item.name || item.symbol}</div>
          <div className="font-mono text-[11px] text-muted">{item.symbol}</div>
        </td>
        <td className="px-2 py-2 text-right font-mono tabular-nums">
          {item.amount_percentile == null ? '—' : formatUnsigned(item.amount_percentile * 100, 1, '%')}
        </td>
        <td className={cn('px-2 py-2 text-right font-mono tabular-nums', item.share_change_1d != null && pctToneClass(item.share_change_1d))}>
          {formatShareChangeWan(item.share_change_1d)}
        </td>
        <td className="px-2 py-2 text-muted">{item.unobservable_reason ? '日频核心分项样本不足' : '有效'}</td>
        <td className="px-2 py-2 text-right">
          <button type="button" aria-expanded={expanded} onClick={onToggle} className="min-h-[44px] px-2 text-xs text-accent">明细</button>
        </td>
      </tr>
      {expanded && (
        <tr className="border-b border-border/40 bg-elevated/20 text-[11px]">
          <td colSpan={6} className="px-2 py-2 font-mono tabular-nums text-muted">
            {/* hot_score 仅普通等宽数字保留原量纲，无进度条/星级/红绿强弱 */}
            <span>份额变动绝对分位：{item.share_change_abs_rank_pct == null ? '—' : formatUnsigned(item.share_change_abs_rank_pct * 100, 1, '%')}</span>
            <span className="mx-3">·</span>
            <span data-testid={`hot-score-${item.symbol}`}>综合分位原值（0~1）：{item.hot_score == null ? '—' : formatUnsigned(item.hot_score, 6)}</span>
            {item.unobservable_reason && <span className="ml-3 font-sans">原因：日频历史或份额分项缺失（未补零）</span>}
          </td>
        </tr>
      )}
    </>
  )
}


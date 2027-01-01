import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useDecisionDrawer } from '@/components/ux/decisionDrawer/DecisionDrawerContext'
import { buildEtfDrawerInput } from '@/components/ux/decisionDrawer/entryAdapters'
import type { EtfRankingItem, EtfSortBy, EtfSortOrder } from '@/lib/api/etfCenter'
import { etfCenterApi } from '@/lib/api/etfCenter'
import { cn } from '@/lib/cn'
import {
  formatAmountYi,
  formatInflowYi,
  formatPctChg,
  formatShareChangeWan,
  formatTotalSharesYi,
  formatUnsigned,
  missingReasonLabel,
  pctToneClass,
  pickArticleFlowYi,
  pickDerivedInflowYi,
  pickExchangeChange,
  sortByLabel,
  type WindowPeriod,
} from '@/lib/etfCenterUtils'

export interface EtfRankingTabProps {
  selectedCodes: string[]
  onToggleCompare: (code: string) => void
}

const PAGE_SIZE = 50

const isChangeSortBy = (s: EtfSortBy): boolean =>
  s === 'change_1d' || s === 'change_5d' || s === 'change_20d'

const changeSortForPeriod = (w: WindowPeriod): EtfSortBy => `change_${w}d`

export function EtfRankingTab({ selectedCodes, onToggleCompare }: EtfRankingTabProps) {
  const [sortBy, setSortBy] = useState<EtfSortBy>('amount')
  const [order, setOrder] = useState<EtfSortOrder>('desc')
  const [period, setPeriod] = useState<WindowPeriod>(1)
  const [category, setCategory] = useState('')
  const [qInput, setQInput] = useState('')
  const [qApplied, setQApplied] = useState('')
  const [offset, setOffset] = useState(0)
  const [expandedCode, setExpandedCode] = useState<string | null>(null)

  // 切窗口时联动份额变动排序（后端合法字段为 change_1d / change_5d / change_20d，带 d 后缀）
  const changeSortBy: EtfSortBy = isChangeSortBy(sortBy)
    ? changeSortForPeriod(period)
    : sortBy

  const query = useQuery({
    queryKey: ['etf-center', 'ranking', changeSortBy, order, category, qApplied, offset, PAGE_SIZE],
    queryFn: ({ signal }) => etfCenterApi.ranking({
      sort_by: changeSortBy, order, category: category || undefined, q: qApplied || undefined,
      limit: PAGE_SIZE, offset, signal,
    }),
    placeholderData: prev => prev,
    retry: false,
  })

  const changeWindowSort = (w: WindowPeriod) => {
    setPeriod(w)
    if (isChangeSortBy(sortBy)) {
      setSortBy(changeSortForPeriod(w))
      setOffset(0)
    }
  }

  const toggleSort = (field: EtfSortBy) => {
    const target = isChangeSortBy(field) ? changeSortForPeriod(period) : field
    setOffset(0)
    if (sortBy === target) setOrder(o => (o === 'desc' ? 'asc' : 'desc'))
    else { setSortBy(target); setOrder('desc') }
  }

  const data = query.data
  const items = data?.items ?? []
  const total = data?.total ?? 0
  const isFiltered = !!category || !!qApplied
  const isPartial = items.some(i =>
    pickExchangeChange(i, period) === null || pickArticleFlowYi(i, period) === null)

  const ariaSort = (field: EtfSortBy) => {
    const eff = isChangeSortBy(field) ? changeSortForPeriod(period) : field
    if (sortBy !== eff) return 'none'
    return order === 'desc' ? 'descending' : 'ascending'
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const curPage = Math.floor(offset / PAGE_SIZE) + 1

  const clearFilters = () => {
    setCategory('')
    setQInput('')
    setQApplied('')
    setOffset(0)
  }

  return (
    <div className="space-y-3">
      {/* 筛选与窗口工具栏 */}
      <form
        onSubmit={e => { e.preventDefault(); setQApplied(qInput.trim()); setOffset(0) }}
        className="flex flex-wrap items-end gap-2"
      >
        <div>
          <label htmlFor="etf-rank-q" className="block text-[11px] text-muted">搜索名称或代码</label>
          <input
            id="etf-rank-q"
            value={qInput}
            onChange={e => setQInput(e.target.value)}
            placeholder="如 510300 / 沪深300"
            className="mt-0.5 min-h-[44px] w-44 rounded-btn border border-border bg-base px-2.5 text-base md:text-xs font-mono outline-none focus:border-accent"
          />
        </div>
        {Array.isArray(data?.categories) && data.categories.length > 0 && (
          <div>
            <label htmlFor="etf-rank-cat" className="block text-[11px] text-muted">分类（跟踪指数）</label>
            <select
              id="etf-rank-cat"
              value={category}
              onChange={e => { setCategory(e.target.value); setOffset(0) }}
              className="mt-0.5 min-h-[44px] max-w-[10rem] rounded-btn border border-border bg-base px-2 text-base md:text-xs outline-none"
            >
              <option value="">全部分类</option>
              {data.categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        )}
        <button type="submit" className="min-h-[44px] rounded-btn bg-accent px-3 text-xs font-medium text-white">查询</button>
        {isFiltered && (
          <button type="button" onClick={clearFilters} className="min-h-[44px] rounded-btn border border-border px-3 text-xs text-muted hover:text-foreground">
            清空筛选
          </button>
        )}
        <div className="ml-auto flex items-center gap-1" role="group" aria-label="份额变动统计期数">
          <span className="mr-1 text-[11px] text-muted">窗口：</span>
          {([1, 5, 20] as const).map(w => (
            <button
              key={w}
              type="button"
              onClick={() => changeWindowSort(w)}
              aria-pressed={period === w}
              className={cn(
                'min-h-[44px] min-w-[44px] rounded-btn border px-2 text-xs font-mono',
                period === w ? 'border-accent bg-accent/10 text-accent' : 'border-border text-muted',
              )}
            >
              {w}期
            </button>
          ))}
        </div>
      </form>

      {/* 日期与统计口径条 */}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
        <span>行情截至：<span className="font-mono tabular-nums">{data?.kline_as_of_trade_date || '未知'}</span></span>
        <span>份额截至：<span className="font-mono tabular-nums">{data?.shares_as_of_trade_date || '未知'}</span></span>
        <span>窗口基准：按交易日基线回推 {period} 期（跨缺口按已确认基线还原，不等同连续自然日）</span>
        <span>排序：<span className="text-foreground">{sortByLabel(changeSortBy)}（{order === 'desc' ? '降序' : '升序'}）</span></span>
      </div>

      {query.isLoading && (
        <div data-testid="ranking-skeleton" aria-busy="true" className="min-h-[320px] space-y-2">
          {[0, 1, 2, 3, 4].map(i => <div key={i} className="h-12 animate-pulse rounded bg-elevated motion-reduce:animate-none" />)}
        </div>
      )}

      {query.isError && (
        <div className="rounded border border-danger/30 bg-danger/5 p-4 text-xs text-danger" role="alert">
          <p>排行加载失败：{query.error instanceof Error ? query.error.message : '网络或服务异常'}</p>
          <button type="button" onClick={() => { void query.refetch() }} className="mt-2 min-h-[44px] rounded border border-border px-3 text-foreground">重试</button>
        </div>
      )}

      {!query.isLoading && !query.isError && items.length === 0 && (
        <div className="rounded border border-border bg-surface p-8 text-center text-xs text-muted">
          {isFiltered ? (
            <>
              <p>筛选无结果</p>
              <button type="button" onClick={clearFilters} className="mt-2 min-h-[44px] rounded border border-border px-3 text-foreground">一键清空筛选</button>
            </>
          ) : (
            <p>当前尚无落盘 ETF 行情或份额数据（仅展示本地已落盘现状，不承诺立即补齐）。</p>
          )}
        </div>
      )}

      {items.length > 0 && (
        <>
          {isPartial && <p className="text-[11px] text-warning">部分指标存在缺失（显示「—」并附原因），未跨来源补零或回填。</p>}

          {/* 桌面 1440 两层表头 9 列（>= md 显示） */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full border-collapse text-xs" data-testid="ranking-table-desktop">
              <thead>
                <tr className="border-b border-border text-[11px] text-muted">
                  <th rowSpan={2} className="px-2 py-2 text-left font-medium">基金名称与代码</th>
                  <th rowSpan={2} className="px-2 py-2 text-right font-medium">收盘</th>
                  <th rowSpan={2} aria-sort={ariaSort('pct_chg')} className="px-2 py-2 text-right font-medium">
                    <SortBtn label="涨跌幅" active={sortBy === 'pct_chg'} onClick={() => toggleSort('pct_chg')} />
                  </th>
                  <th rowSpan={2} aria-sort={ariaSort('amount')} className="px-2 py-2 text-right font-medium">
                    <SortBtn label="成交额（亿元）" active={sortBy === 'amount'} onClick={() => toggleSort('amount')} />
                  </th>
                  <th rowSpan={2} aria-sort={ariaSort('shares')} className="px-2 py-2 text-right font-medium">
                    <SortBtn label="总份额（亿份）" active={sortBy === 'shares'} onClick={() => toggleSort('shares')} />
                  </th>
                  <th colSpan={3} className="border-l border-border/70 px-2 py-1.5 text-center font-medium">三套份额资金口径（{period} 期）</th>
                  <th rowSpan={2} className="px-2 py-2 text-center font-medium">加入对比</th>
                </tr>
                <tr className="border-b border-border text-[10px] text-muted">
                  <th aria-sort={ariaSort('change_1d')} className="border-l border-border/70 px-2 py-1 text-right font-medium">
                    <button type="button" onClick={() => toggleSort('change_1d')} className="min-h-[32px] font-mono hover:text-accent">
                      披露变动·万份{sortBy.startsWith('change_') ? (order === 'desc' ? '↓' : '↑') : ''}
                    </button>
                  </th>
                  <th className="px-2 py-1 text-right font-medium">按份额变化估算·亿元</th>
                  <th className="px-2 py-1 text-right font-medium">权威稿件·亿元</th>
                </tr>
              </thead>
              <tbody>
                {items.map(item => (
                  <DesktopRow key={item.symbol} item={item} period={period} selected={selectedCodes.includes(item.symbol)} onToggle={() => onToggleCompare(item.symbol)} fallbackAsOf={data?.kline_as_of_trade_date ?? data?.as_of_trade_date ?? null} fetching={query.isFetching} />
                ))}
              </tbody>
            </table>
          </div>

          {/* 手机端（< md，360/390/320）：免横滑单层卡片，两行三格/窄屏三行回流 */}
          <div className="space-y-2 md:hidden" data-testid="ranking-cards-mobile">
            {items.map(item => (
              <MobileRankCard
                key={item.symbol}
                item={item}
                period={period}
                sortBy={changeSortBy}
                expanded={expandedCode === item.symbol}
                onExpand={() => setExpandedCode(prev => (prev === item.symbol ? null : item.symbol))}
                selected={selectedCodes.includes(item.symbol)}
                onToggle={() => onToggleCompare(item.symbol)}
                fallbackAsOf={data?.kline_as_of_trade_date ?? data?.as_of_trade_date ?? null}
                fetching={query.isFetching}
              />
            ))}
          </div>

          {/* 分页 */}
          <div className="flex items-center justify-between gap-2 pt-2 text-xs">
            <span className="font-mono tabular-nums text-muted">第 {curPage} / {totalPages} 页 · 共 {total} 只 · 已选对比 {selectedCodes.length} 只</span>
            <div className="flex gap-2">
              <button type="button" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))} className="min-h-[44px] rounded border border-border px-3 disabled:opacity-40">上一页</button>
              <button type="button" disabled={curPage >= totalPages} onClick={() => setOffset(o => o + PAGE_SIZE)} className="min-h-[44px] rounded border border-border px-3 disabled:opacity-40">下一页</button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function SortBtn({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cn('min-h-[32px] text-left hover:text-accent', active && 'text-accent')}>
      {label}
    </button>
  )
}

function ArticleCell({ item, period, className = '' }: { item: EtfRankingItem; period: WindowPeriod; className?: string }) {
  const v = pickArticleFlowYi(item, period)
  if (v === null) {
    return (
      <div className={cn('text-right font-mono tabular-nums text-muted', className)} title="权威稿件在该窗口未提供或缺样本">
        <div>—</div>
        <div className="text-[10px]">该窗口未提供</div>
      </div>
    )
  }
  return (
    <div className={cn('text-right font-mono tabular-nums', pctToneClass(v), className)}>
      <div>{formatInflowYi(v)}</div>
      {item.article_authoritative.flow_diverged === true && (
        <div className="text-[10px] font-sans text-warning">口径有差异</div>
      )}
    </div>
  )
}

function EtfDecisionButton({ item, fallbackAsOf, pending, mobile }: { item: EtfRankingItem; fallbackAsOf: string | null; pending: boolean; mobile?: boolean }): ReactNode {
  const { enabled, openDrawer } = useDecisionDrawer()
  const input = buildEtfDrawerInput(item, { kline_as_of_trade_date: fallbackAsOf })
  if (!enabled || !input) return null
  const title = pending ? 'ETF 数据正在加载或刷新，请稍候' : '打开个股决策抽屉'
  return (
    <button
      type="button"
      className="ml-2 rounded border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-[11px] text-accent disabled:opacity-50"
      data-testid={mobile ? `ux2-etf-drawer-mobile-${item.symbol}` : `ux2-etf-drawer-${item.symbol}`}
      aria-label={`打开 ${item.symbol} 决策抽屉`}
      disabled={pending}
      title={title}
      onClick={e => openDrawer(input, e.currentTarget)}
    >
      决策
    </button>
  )
}

function DesktopRow({ item, period, selected, onToggle, fallbackAsOf, fetching }: { item: EtfRankingItem; period: WindowPeriod; selected: boolean; onToggle: () => void; fallbackAsOf: string | null; fetching: boolean }) {
  const ex = item.exchange_reported_shares
  const chg = pickExchangeChange(item, period)
  const inflow = pickDerivedInflowYi(item, period)
  const dateDiff = !!ex.as_of_trade_date && !!item.kline_trade_date && ex.as_of_trade_date !== item.kline_trade_date
  return (
    <tr className="border-b border-border/40 hover:bg-elevated/30">
      <td className="px-2 py-2">
        <div className="font-medium text-foreground">{item.name || item.symbol}</div>
        <div className="font-mono text-[11px] text-muted">
          {item.symbol}{item.category ? ` · ${item.category}` : ''}
          <EtfDecisionButton item={item} fallbackAsOf={fallbackAsOf} pending={fetching} />
        </div>
        {dateDiff && <div className="text-[10px] text-warning">日期不同（行情 {item.kline_trade_date} / 份额 {ex.as_of_trade_date}）</div>}
      </td>
      <td className="px-2 py-2 text-right font-mono tabular-nums">{formatUnsigned(item.close, 3)}</td>
      <td className={cn('px-2 py-2 text-right font-mono tabular-nums', pctToneClass(item.pct_chg))}>{formatPctChg(item.pct_chg)}</td>
      <td className="px-2 py-2 text-right font-mono tabular-nums">{formatAmountYi(item.amount)}</td>
      <td className="px-2 py-2 text-right font-mono tabular-nums">{formatTotalSharesYi(ex.shares)}</td>
      <td className="border-l border-border/50 px-2 py-2 text-right font-mono tabular-nums">
        {chg === null ? <span className="text-muted" title={missingReasonLabel(ex.missing_reason)}>—</span> : <span className={pctToneClass(chg)}>{formatShareChangeWan(chg)}</span>}
      </td>
      <td className="px-2 py-2 text-right font-mono tabular-nums">
        {inflow === null ? <span className="text-muted" title={missingReasonLabel(item.derived_estimate.missing_reason)}>—</span> : <span className={pctToneClass(inflow)}>{formatInflowYi(inflow)}</span>}
      </td>
      <td className="px-2 py-2"><ArticleCell item={item} period={period} /></td>
      <td className="px-2 py-2 text-center">
        <CompareCheckbox code={item.symbol} selected={selected} onToggle={onToggle} />
      </td>
    </tr>
  )
}

function CompareCheckbox({ code, selected, onToggle }: { code: string; selected: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      data-testid={`compare-toggle-${code}`}
      aria-pressed={selected}
      aria-label={`${selected ? '移出' : '加入'}对比 ${code}`}
      onClick={onToggle}
      className={cn(
        'min-h-[44px] min-w-[44px] rounded border px-2 text-xs',
        selected ? 'border-accent bg-accent/10 text-accent' : 'border-border text-muted hover:text-foreground',
      )}
    >
      {selected ? '已选' : '+对比'}
    </button>
  )
}

function MobileRankCard({
  item, period, sortBy, expanded, onExpand, selected, onToggle, fallbackAsOf, fetching,
}: {
  item: EtfRankingItem; period: WindowPeriod; sortBy: EtfSortBy
  expanded: boolean; onExpand: () => void; selected: boolean; onToggle: () => void
  fallbackAsOf: string | null; fetching: boolean
}) {
  const ex = item.exchange_reported_shares
  const chg = pickExchangeChange(item, period)
  const inflow = pickDerivedInflowYi(item, period)
  let sortVal = '—'
  if (sortBy === 'amount') sortVal = `${formatAmountYi(item.amount)} 亿元`
  else if (sortBy === 'pct_chg') sortVal = formatPctChg(item.pct_chg)
  else if (sortBy === 'shares') sortVal = `${formatTotalSharesYi(ex.shares)} 亿份`
  else sortVal = `${formatShareChangeWan(chg)} 万份`

  const reasons = [
    chg === null ? `披露变动：${missingReasonLabel(ex.missing_reason)}` : null,
    inflow === null ? `估算：${missingReasonLabel(item.derived_estimate.missing_reason)}` : null,
    pickArticleFlowYi(item, period) === null ? `稿件：${item.article_authoritative.missing_reason ? missingReasonLabel(item.article_authoritative.missing_reason) : '该窗口未提供'}` : null,
  ].filter(Boolean)

  return (
    <div className="rounded border border-border bg-surface p-2.5 text-xs" data-testid={`rank-card-${item.symbol}`}>
      {/* 首行：名称+完整代码+当前排序值+加入对比 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="break-words font-medium text-foreground">{item.name || item.symbol}</div>
          <div className="font-mono text-[11px] text-muted">{item.symbol}</div>
        </div>
        <div className="flex items-center gap-1.5">
          <span className={cn('font-mono tabular-nums text-xs', sortBy === 'pct_chg' ? pctToneClass(item.pct_chg) : 'text-foreground')}>{sortVal}</span>
          <CompareCheckbox code={item.symbol} selected={selected} onToggle={onToggle} />
        </div>
      </div>

      {/* 次行固定三格（窄屏自动回流三行） */}
      <div className="mt-2 grid grid-cols-1 gap-1 min-[360px]:grid-cols-3" data-testid="rank-card-three-cols">
        <div className="flex items-baseline justify-between min-[360px]:block">
          <div className="text-[10px] text-muted">份额变动·万份</div>
          <div className={cn('text-right font-mono tabular-nums', chg !== null && pctToneClass(chg))}>{formatShareChangeWan(chg)}</div>
        </div>
        <div className="flex items-baseline justify-between min-[360px]:block">
          <div className="text-[10px] text-muted">估算·亿元</div>
          <div className={cn('text-right font-mono tabular-nums', inflow !== null && pctToneClass(inflow))}>{formatInflowYi(inflow)}</div>
        </div>
        <div className="flex items-baseline justify-between min-[360px]:block">
          <div className="text-[10px] text-muted">稿件·亿元</div>
          <div className="text-right font-mono tabular-nums">
            {pickArticleFlowYi(item, period) === null ? <span className="text-muted">—</span> : <span className={pctToneClass(pickArticleFlowYi(item, period))}>{formatInflowYi(pickArticleFlowYi(item, period))}</span>}
          </div>
        </div>
      </div>

      {ex.as_of_trade_date !== item.kline_trade_date && (
        <div className="mt-1 text-[10px] text-warning">日期不同：行情 {item.kline_trade_date || '未知'} / 份额 {ex.as_of_trade_date || '未知'}</div>
      )}

      <div className="mt-2 flex items-center justify-between border-t border-border/40 pt-1.5">
        <button type="button" onClick={onExpand} aria-expanded={expanded} className="min-h-[44px] text-xs text-accent">
          {expanded ? '收起明细' : '明细与缺失原因'}
        </button>
        <EtfDecisionButton item={item} fallbackAsOf={fallbackAsOf} pending={fetching} mobile />
      </div>
      {expanded && (
        <div className="space-y-1 pb-1 text-[11px] text-muted">
          <div>收盘：<span className="font-mono tabular-nums text-foreground">{formatUnsigned(item.close, 3)}</span> · 涨跌幅：<span className={cn('font-mono tabular-nums', pctToneClass(item.pct_chg))}>{formatPctChg(item.pct_chg)}</span></div>
          <div>成交额：<span className="font-mono tabular-nums text-foreground">{formatAmountYi(item.amount)}</span> 亿元</div>
          <div>总份额：<span className="font-mono tabular-nums text-foreground">{formatTotalSharesYi(ex.shares)}</span> 亿份</div>
          <div>份额统计日：<span className="font-mono tabular-nums">{ex.as_of_trade_date || '未知'}</span> · 行情统计日：<span className="font-mono tabular-nums">{item.kline_trade_date || '未知'}</span></div>
          {item.article_authoritative.flow_diverged === true && <div className="text-warning">估算与稿件口径有差异（本页不判定哪一方更准确）</div>}
          {reasons.map(r => <div key={r!} className="text-warning">缺失说明：{r}</div>)}
        </div>
      )}
    </div>
  )
}

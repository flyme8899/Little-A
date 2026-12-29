import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { EtfCompareResponse } from '@/lib/api/etfCenter'
import { etfCenterApi } from '@/lib/api/etfCenter'
import { cn } from '@/lib/cn'
import {
  addSymbolToSelection,
  analyzePortfolioGaps,
  formatSigned,
  formatShareChangeWan,
  formatUnsigned,
  isValidEtfCode6,
  priceBasisLabel,
  rebalanceModeLabel,
  sanitizeUiText,
  splitContiguousSegments,
  validateWeights,
} from '@/lib/etfCenterUtils'

const SERIES_STYLE: Array<{ label: string; dash: string; color: string }> = [
  { label: '实线', dash: '', color: '#3B82F6' },
  { label: '虚线', dash: '6 4', color: '#10B981' },
  { label: '点线', dash: '2 3', color: '#F59E0B' },
  { label: '长短划线', dash: '10 3 2 3', color: '#6366F1' },
  { label: '点划相间', dash: '1 3', color: '#EC4899' },
  { label: '短划', dash: '4 2', color: '#14B8A6' },
  { label: '长划', dash: '8 2', color: '#A855F7' },
  { label: '双线点', dash: '12 2 2 2', color: '#94A3B8' },
]

export interface EtfCompareTabProps {
  selectedCodes: string[]
  onChangeCodes: (next: string[]) => void
  onLimitExceeded?: () => void
}

export function EtfCompareTab({ selectedCodes, onChangeCodes, onLimitExceeded }: EtfCompareTabProps) {
  const [codeInput, setCodeInput] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [liveMsg, setLiveMsg] = useState('')
  const [days, setDays] = useState<20 | 60 | 120>(60)

  // 草稿权重（按代码绑定，编辑不触发请求，点「应用权重」才生效）
  const [draftWeights, setDraftWeights] = useState<Record<string, string>>(() => defaultEqualWeights(selectedCodes))
  const [weightErrors, setWeightErrors] = useState<Record<string, string>>({})
  const [appliedParams, setAppliedParams] = useState<{ symbols: string[]; weights?: number[]; days: number } | null>(null)
  const [dirty, setDirty] = useState(false)
  const [hiddenSyms, setHiddenSyms] = useState<string[]>([])
  const [showTable, setShowTable] = useState(false)
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({})

  useEffect(() => {
    // 当已选代码集合变化时同步补齐新代码默认权重并标记「尚未应用」
    setDraftWeights(prev => {
      const next: Record<string, string> = {}
      for (const s of selectedCodes) next[s] = prev[s] ?? defaultEqualWeights(selectedCodes)[s]
      return next
    })
    setDirty(true)
  }, [selectedCodes.join(',')])

  const selectionDirty = useMemo(() => {
    if (!appliedParams) return selectedCodes.length >= 2
    return appliedParams.symbols.join(',') !== selectedCodes.join(',')
  }, [appliedParams, selectedCodes])

  const query = useQuery({
    queryKey: ['etf-center', 'compare', appliedParams?.symbols ?? [], appliedParams?.weights ?? null, appliedParams?.days ?? 60],
    enabled: !!appliedParams && appliedParams.symbols.length >= 2,
    queryFn: ({ signal }) => etfCenterApi.compare({
      symbols: appliedParams!.symbols, weights: appliedParams!.weights, days: appliedParams!.days, signal,
    }),
    retry: false,
  })

  const addCode = (raw: string) => {
    setAddError(null)
    if (!isValidEtfCode6(raw)) {
      setAddError('请输入 6 位数字基金代码（如 510300 或 510300.SH）')
      return
    }
    const res = addSymbolToSelection(selectedCodes, raw, 8)
    if (res.limitExceeded) {
      setAddError(`最多选择 8 只，第 9 只 ${res.code} 未加入（已保留原 8 只）`)
      onLimitExceeded?.()
      setLiveMsg(`已选 ${selectedCodes.length} 只：已满 8 只，${res.code} 未加入`)
      return
    }
    if (res.duplicate) {
      setLiveMsg(`代码 ${res.code} 已在已选列表中（按代码去重）`)
      return
    }
    onChangeCodes(res.next)
    setLiveMsg(`已选 ${res.next.length} 只基金`)
    setCodeInput('')
  }

  const removeCode = (code: string) => {
    const next = selectedCodes.filter(c => c !== code)
    onChangeCodes(next)
    setLiveMsg(`已移除 ${code}，当前已选 ${next.length} 只`)
  }

  const applyWeights = () => {
    if (selectedCodes.length < 2 || selectedCodes.length > 8) {
      setAddError('对比与组合需选择 2–8 只不重复基金代码')
      return
    }
    const check = validateWeights(selectedCodes, draftWeights)
    if (!check.valid) {
      setWeightErrors(check.errors)
      const first = check.orderedErrors[0]?.symbol
      if (first) inputRefs.current[first]?.focus()
      return
    }
    setWeightErrors({})
    setDirty(false)
    setAddError(null)
    setAppliedParams({ symbols: [...selectedCodes], weights: check.weights, days })
  }

  const data = query.data
  const gapInfo = data ? analyzePortfolioGaps(data) : null

  return (
    <div className="space-y-3">
      <div aria-live="polite" className="sr-only" data-testid="compare-live-region">{liveMsg}</div>

      {/* 已选代码区 */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted">已选 {selectedCodes.length} / 8 只（按 6 位代码去重，允许同名异码）：</span>
          {selectedCodes.map(code => (
            <span key={code} className="inline-flex items-center gap-1 rounded border border-border bg-elevated px-2 py-1 font-mono text-xs">
              {code}
              <button type="button" onClick={() => removeCode(code)} aria-label={`移除 ${code}`} className="min-h-[28px] min-w-[28px] text-muted hover:text-danger">×</button>
            </span>
          ))}
          {selectedCodes.length === 0 && <span className="text-xs text-muted">尚未选择（可从全景排行「+对比」带入或下方输入代码）</span>}
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="etf-compare-add" className="block text-[11px] text-muted">添加基金代码（2–8 只）</label>
            <input
              id="etf-compare-add"
              value={codeInput}
              onChange={e => setCodeInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCode(codeInput) } }}
              placeholder="510300 或 159915"
              className="mt-0.5 min-h-[44px] w-44 rounded border border-border bg-base px-2.5 font-mono text-base md:text-xs"
            />
          </div>
          <button type="button" onClick={() => addCode(codeInput)} className="min-h-[44px] rounded bg-accent px-3 text-xs font-medium text-white">添加代码</button>
          {selectedCodes.length >= 2 && (
            <button
              type="button"
              onClick={() => {
                setAppliedParams(null)
                setWeightErrors({})
                setAddError(null)
              }}
              className="min-h-[44px] rounded border border-border px-3 text-xs text-muted"
            >
              清空本次对比
            </button>
          )}
        </div>
        {addError && <p role="alert" className="text-xs text-danger">{addError}</p>}
      </div>

      {/* 权重编辑区（按代码绑定，点应用权重才发请求） */}
      {selectedCodes.length > 0 && (
        <div className="space-y-2 rounded border border-border bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium">自定义权重（正有限数，后端自动归一）</span>
            <div className="flex items-center gap-2">
              {days !== 60 && <span className="text-muted">窗口：{days} 日</span>}
              {dirty || selectionDirty ? (
                <span data-testid="weights-dirty-badge" className="text-warning">尚未应用</span>
              ) : appliedParams ? (
                <span className="text-emerald-600 dark:text-emerald-400">已应用</span>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1 pb-1" role="group" aria-label="对比窗口">
            {([20, 60, 120] as const).map(d => (
              <button
                key={d}
                type="button"
                onClick={() => { setDays(d); setDirty(true) }}
                aria-pressed={days === d}
                className={cn('min-h-[44px] rounded border px-2.5 text-xs font-mono', days === d ? 'border-accent text-accent bg-accent/10' : 'border-border text-muted')}
              >
                {d}日
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-4">
            {selectedCodes.map(code => {
              const err = weightErrors[code]
              const inputId = `weight-${code}`
              const errId = `weight-err-${code}`
              return (
                <div key={code}>
                  <label htmlFor={inputId} className="block font-mono text-xs">{code}</label>
                  <input
                    id={inputId}
                    ref={el => { inputRefs.current[code] = el }}
                    type="number"
                    step="any"
                    min="0"
                    value={draftWeights[code] ?? ''}
                    aria-describedby={err ? errId : undefined}
                    aria-invalid={err ? 'true' : undefined}
                    onChange={e => {
                      const v = e.target.value
                      setDraftWeights(prev => ({ ...prev, [code]: v }))
                      setDirty(true)
                    }}
                    className={cn('mt-0.5 min-h-[44px] w-full rounded border bg-base px-2 font-mono text-base md:text-xs', err ? 'border-danger' : 'border-border')}
                  />
                  {err && <p id={errId} className="mt-0.5 text-[11px] text-danger">{err}</p>}
                </div>
              )
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="apply-weights-btn" onClick={applyWeights} className="min-h-[44px] rounded bg-accent px-4 text-xs font-medium text-white">应用权重</button>
            <button
              type="button"
              onClick={() => {
                const eq = defaultEqualWeights(selectedCodes)
                setDraftWeights(eq)
                setDirty(true)
              }}
              className="min-h-[44px] rounded border border-border px-3 text-xs text-muted hover:text-foreground"
            >
              重置为草稿等权
            </button>
          </div>
        </div>
      )}

      {!appliedParams && (
        <div className="rounded border border-border bg-surface p-6 text-center text-xs text-muted">
          请至少选择 2 只基金并点击「应用权重」生成对比（不会逐键自动发请求）。
        </div>
      )}

      {query.isLoading && (
        <div aria-busy="true" data-testid="compare-skeleton" className="min-h-[240px] animate-pulse rounded bg-elevated motion-reduce:animate-none" />
      )}

      {query.isError && (
        <div role="alert" className="rounded border border-danger/30 p-4 text-xs text-danger">
          对比数据加载失败：{query.error instanceof Error ? query.error.message : '网络异常'}
          <button type="button" onClick={() => { void query.refetch() }} className="ml-2 min-h-[44px] rounded border border-border px-3 text-foreground">重试</button>
        </div>
      )}

      {data && appliedParams && (
        <CompareResult
          data={data}
          appliedParams={appliedParams}
          hiddenSyms={hiddenSyms}
          onToggleLegend={(sym) => setHiddenSyms(prev => prev.includes(sym) ? prev.filter(s => s !== sym) : [...prev, sym])}
          showTable={showTable}
          onToggleTable={() => setShowTable(v => !v)}
          gapInfo={gapInfo}
        />
      )}
    </div>
  )
}

function CompareResult({
  data, appliedParams, hiddenSyms, onToggleLegend, showTable, onToggleTable, gapInfo,
}: {
  data: EtfCompareResponse
  appliedParams: { symbols: string[]; weights?: number[]; days: number }
  hiddenSyms: string[]
  onToggleLegend: (s: string) => void
  showTable: boolean
  onToggleTable: () => void
  gapInfo: ReturnType<typeof analyzePortfolioGaps> | null
}) {
  const series = Array.isArray(data.series) ? data.series : []
  const summary = Array.isArray(data.summary) ? data.summary : []

  const titleTag = `已应用参数：${appliedParams.symbols.join('、')} · ${appliedParams.days} 日窗口`

  // 颜色分配基于 appliedParams.symbols 稳定索引，隐藏曲线不改变组合权重
  const styleOf = (sym: string) => SERIES_STYLE[Math.max(0, appliedParams.symbols.indexOf(sym)) % SERIES_STYLE.length]

  // 纯 SVG 折线（无新依赖），支持断线 gap 分段
  const W = 720, H = 260, padL = 44, padR = 16, padT = 16, padB = 30
  const plotW = W - padL - padR, plotH = H - padT - padB
  const n = series.length
  const xOf = (idx: number) => padL + (n <= 1 ? plotW / 2 : (idx / (n - 1)) * plotW)

  const allVals = useMemo(() => {
    const vals: number[] = []
    series.forEach(r => {
      if (!hiddenSyms.includes('_portfolio')) {
        if (typeof r.portfolio_nav === 'number' && Number.isFinite(r.portfolio_nav)) vals.push(r.portfolio_nav)
      }
      for (const sym of appliedParams.symbols) {
        if (!hiddenSyms.includes(sym)) {
          const v = r.normalized_nav?.[sym]
          if (typeof v === 'number' && Number.isFinite(v)) vals.push(v)
        }
      }
    })
    return vals.length ? vals : [1]
  }, [series, hiddenSyms, appliedParams.symbols])

  const yMin = Math.min(...allVals, 1) * 0.98
  const yMax = Math.max(...allVals, 1) * 1.02
  const yOf = (v: number) => padT + (1 - (v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH

  const buildPath = (sym: string | null): string => {
    const segs = splitContiguousSegments(
      series.map(r => ({ trade_date: r.trade_date, _raw: r })),
      row => {
        const raw = (row as unknown as { _raw: EtfCompareResponse['series'][number] })._raw
        return sym === null ? raw.portfolio_nav : (raw.normalized_nav?.[sym] ?? null)
      },
    )
    // 直接按 series 索引映射 x，遇 null 中断 path（不连线）
    let d = ''
    let open = false
    series.forEach((row, i) => {
      const v = sym === null ? row.portfolio_nav : row.normalized_nav?.[sym]
      if (typeof v === 'number' && Number.isFinite(v)) {
        d += `${open ? ' L' : ' M'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`
        open = true
      } else {
        open = false
      }
    })
    void segs
    return d.trim()
  }

  return (
    <div className="space-y-3">
      <div className="rounded border border-border bg-surface p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">收盘价归一走势 · 起点 1.00</h3>
          <span data-testid="applied-params-title" className="font-mono text-[11px] text-muted">{titleTag}</span>
        </div>
        {appliedParams.symbols.join(',') !== data.symbols.join(',') && (
          <p className="mt-1 text-warning">当前展示为上一次已应用结果（请求参数与最新已选不同，属保留旧视图保护）。</p>
        )}

        {/* 图前口径与样本声明 */}
        <div className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-[11px] text-muted sm:grid-cols-2" data-testid="compare-meta-box">
          <div>申请窗口：{appliedParams.days} 个交易日 · 首末日期：{series[0]?.trade_date || '未知'} 至 {series[series.length - 1]?.trade_date || '未知'}</div>
          <div>共同有效点数：<span className="font-mono tabular-nums text-foreground">{gapInfo?.commonValidDates.length ?? 0}</span> · 缺口数：<span className="font-mono tabular-nums text-warning">{gapInfo?.gapDates.length ?? 0}</span></div>
          <div>价格口径：{priceBasisLabel(data.price_basis)}（分红：{data.dividend_included === false ? '不含分红' : '口径未提供'}）</div>
          <div>成本：{data.cost_included === false ? '不含交易成本' : '口径未提供'} · 调仓：{rebalanceModeLabel(data.rebalance_mode)}</div>
        </div>
        <p className="mt-1 text-[11px] text-muted">{sanitizeUiText(data.methodology_note)}</p>
        <p className="mt-1 text-[11px] text-muted">
          组合权重（服务端归一）：{Object.entries(data.normalized_weights || {}).map(([k, v]) => `${k}=${(v * 100).toFixed(1)}%`).join('，')}
        </p>

        {/* 无共同有效日 / 契约异常处理 */}
        {gapInfo?.contractAnomaly && (
          <div role="alert" data-testid="compare-contract-anomaly" className="mt-3 rounded border border-danger/40 bg-danger/5 p-3 text-danger">
            后端返回的模拟组合曲线在部分成分缺值日期仍给出了组合数值（契约差异日期：{gapInfo.anomalyDates.slice(0, 5).join('、')}），为防误导已暂停展示该组合曲线。
          </div>
        )}
        {!gapInfo || gapInfo.commonValidDates.length === 0 ? (
          <div className="mt-3 rounded border border-border p-4 text-xs text-muted" data-testid="compare-no-common">
            {data.missing_reason ? sanitizeUiText(data.missing_reason) : '所选标的无共同有效交易日'}，仅展示下方各标的单基金覆盖概况，请在上方调整代码或窗口。
          </div>
        ) : gapInfo.commonValidDates.length === 1 ? (
          <div className="mt-3 rounded border border-border p-4 text-xs text-muted">
            仅 1 个共同有效交易日（{gapInfo.commonValidDates[0]}），不计算区间涨跌或最大回撤，仅展示该日归一点位概况。
          </div>
        ) : (
          <>
            <svg
              viewBox={`0 0 ${W} ${H}`}
              className="mt-3 h-auto w-full max-w-full"
              role="img"
              aria-label="收盘价归一走势 · 起点 1.00 折线图（单只与模拟组合）"
            >
              <line x1={padL} y1={padT} x2={padL} y2={H - padB} stroke="currentColor" className="text-border" />
              <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} stroke="currentColor" className="text-border" />
              {appliedParams.symbols.map(sym => hiddenSyms.includes(sym) ? null : (
                <path key={sym} d={buildPath(sym)} fill="none" stroke={styleOf(sym).color} strokeWidth={1.6} strokeDasharray={styleOf(sym).dash} />
              ))}
              {!gapInfo.contractAnomaly && (
                <path
                  data-testid="portfolio-line"
                  d={buildPath(null)}
                  fill="none"
                  stroke="#111827"
                  className="text-foreground"
                  strokeWidth={2.2}
                  strokeDasharray="8 3"
                />
              )}
            </svg>

            {/* 图例：含代码、中文名称、线型说明，隐藏不改组合权重 */}
            <div className="mt-2 flex flex-wrap gap-2 text-xs" data-testid="compare-legend">
              {appliedParams.symbols.map(sym => (
                <button
                  key={sym}
                  type="button"
                  onClick={() => onToggleLegend(sym)}
                  aria-pressed={!hiddenSyms.includes(sym)}
                  className={cn('min-h-[44px] rounded border px-2 font-mono text-[11px]', hiddenSyms.includes(sym) ? 'border-border text-muted/50 line-through' : 'border-border text-foreground')}
                >
                  {sym}（{styleOf(sym).label}）
                </button>
              ))}
              {!gapInfo.contractAnomaly && (
                <span className="flex items-center px-2 text-[11px] font-medium text-foreground">模拟组合（粗长短划实线）</span>
              )}
            </div>

            <div className="mt-2">
              <button type="button" aria-expanded={showTable} onClick={onToggleTable} className="min-h-[44px] rounded border border-border px-3 text-xs">
                {showTable ? '收起逐日数值表' : '查看逐日数值表（可键盘浏览）'}
              </button>
            </div>
            {showTable && (
              <div className="mt-2 max-h-72 overflow-auto">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="border-b border-border text-muted">
                      <th className="px-2 py-1.5 text-left">日期</th>
                      {appliedParams.symbols.map(s => <th key={s} className="px-2 py-1.5 text-right font-mono">{s}</th>)}
                      <th className="px-2 py-1.5 text-right">模拟组合</th>
                    </tr>
                  </thead>
                  <tbody>
                    {series.map(r => (
                      <tr key={r.trade_date} className="border-b border-border/30 font-mono tabular-nums">
                        <td className="px-2 py-1">{r.trade_date}</td>
                        {appliedParams.symbols.map(s => (
                          <td key={s} className="px-2 py-1 text-right">{r.normalized_nav?.[s] != null ? formatUnsigned(r.normalized_nav[s], 4) : '缺（断线）'}</td>
                        ))}
                        <td className="px-2 py-1 text-right">{r.portfolio_nav != null && !gapInfo.contractAnomaly ? formatUnsigned(r.portfolio_nav, 4) : '断线'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      {/* 汇总表：单标的区间统计 */}
      <div className="overflow-x-auto rounded border border-border bg-surface p-3">
        <h4 className="text-xs font-semibold">逐只标的区间统计（按各自有效交易日计算，非全收益）</h4>
        <table className="mt-2 w-full text-xs">
          <thead>
            <tr className="border-b border-border text-left text-[11px] text-muted">
              <th className="px-2 py-1.5">代码与名称</th>
              <th className="px-2 py-1.5 text-right">有效天数</th>
              <th className="px-2 py-1.5 text-right">区间涨跌</th>
              <th className="px-2 py-1.5 text-right">最大回撤</th>
              <th className="px-2 py-1.5 text-right">日均成交额（亿元）</th>
              <th className="px-2 py-1.5 text-right">区间份额变化（万份）</th>
            </tr>
          </thead>
          <tbody>
            {summary.map(row => {
              // 单点不显示涨跌/回撤
              const isSingle = row.valid_days < 2
              const ret = isSingle ? null : row.total_return_pct
              const mdd = isSingle ? null : row.max_drawdown_pct
              return (
                <tr key={row.symbol} className="border-b border-border/30 font-mono tabular-nums">
                  <td className="px-2 py-2 font-sans">
                    <div>{row.name || row.symbol}</div>
                    <div className="font-mono text-[11px] text-muted">{row.symbol}</div>
                  </td>
                  <td className="px-2 py-2 text-right">{row.valid_days}</td>
                  <td className={cn('px-2 py-2 text-right', ret !== null && (ret > 0 ? 'text-bull' : ret < 0 ? 'text-bear' : ''))}>
                    {ret === null ? (isSingle ? '单点不判' : '—') : formatSigned(ret, 2, '%')}
                  </td>
                  <td className="px-2 py-2 text-right">{mdd === null ? (isSingle ? '—' : '—') : `${formatUnsigned(Math.abs(mdd), 2)}%（按有效点计算）`}</td>
                  <td className="px-2 py-2 text-right">{row.avg_daily_amount != null && Number.isFinite(row.avg_daily_amount) ? (row.avg_daily_amount / 1e8).toFixed(2) : '—'}</td>
                  <td className="px-2 py-2 text-right">{formatShareChangeWan(row.share_change_period)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function defaultEqualWeights(codes: string[]): Record<string, string> {
  return Object.fromEntries(codes.map(c => [c, '1']))
}


import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { etfCenterApi } from '@/lib/api/etfCenter'
import { minuteStatusLabel, sanitizeUiText } from '@/lib/etfCenterUtils'

const DATASET_LABELS: Record<string, string> = {
  kline_etf_daily: 'ETF 日频行情',
  'fund_flow/etf_shares': '交易所实披份额（合计）',
  'fund_flow/etf_shares_sse': '交易所实披份额（沪市 SSE）',
  'fund_flow/etf_shares_szse': '交易所实披份额（深市 SZSE）',
  adj_factor_etf: 'ETF 复权与折算因子表',
  etf_meta: 'ETF 元数据参考表',
  kline_etf_minute: 'ETF 分钟行情分区',
}

const META_KEYS = new Set(['etf_meta', 'adj_factor_etf'])
const ORDER = [
  'kline_etf_daily',
  'fund_flow/etf_shares',
  'fund_flow/etf_shares_sse',
  'fund_flow/etf_shares_szse',
  'adj_factor_etf',
  'etf_meta',
  'kline_etf_minute',
]

export function EtfCoverageTab() {
  const [days, setDays] = useState<30 | 60 | 120>(30)
  const query = useQuery({
    queryKey: ['etf-center', 'coverage', days],
    queryFn: ({ signal }) => etfCenterApi.coverage({ days, signal }),
    placeholderData: prev => prev,
    retry: false,
  })

  const data = query.data
  const datasets = data?.datasets ?? {}
  const shareGaps = data?.share_gap_dates ?? []
  const hasDenominator = data && Object.values(datasets).some(d => (d?.expected_days ?? 0) > 0)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1" role="group" aria-label="盘点统计区间">
          <span className="mr-1 text-muted">统计区间：</span>
          {([30, 60, 120] as const).map(d => (
            <button
              key={d}
              type="button"
              onClick={() => setDays(d)}
              aria-pressed={days === d}
              className={`min-h-[44px] rounded border px-2 font-mono ${days === d ? 'border-accent bg-accent/10 text-accent' : 'border-border text-muted'}`}
            >
              {d}日
            </button>
          ))}
        </div>
        <span className="text-muted">截至参考日：<span className="font-mono tabular-nums">{data?.as_of_trade_date || '未知'}</span></span>
      </div>

      {query.isLoading && <div data-testid="coverage-skeleton" aria-busy="true" className="h-48 animate-pulse rounded bg-elevated motion-reduce:animate-none" />}
      {query.isError && (
        <div role="alert" className="rounded border border-danger/30 p-4 text-xs text-danger">
          覆盖数据加载失败：{query.error instanceof Error ? query.error.message : '网络异常'}
          <button type="button" onClick={() => { void query.refetch() }} className="ml-2 min-h-[44px] rounded border border-border px-3 text-foreground">重试</button>
        </div>
      )}

      {data && (
        <>
          {data.missing_reason && !hasDenominator && (
            <p className="text-xs text-warning">统计区间未检查/缺分母：{sanitizeUiText(data.missing_reason)}</p>
          )}

          {/* 份额缺口摘要：仅检查成功且区间明确、缺口数组为空才显示「区间内无缺口」 */}
          <div className="rounded border border-border p-3 text-xs">
            <div className="font-medium">交易所实披份额缺口汇总</div>
            {hasDenominator && data.as_of_trade_date ? (
              shareGaps.length === 0 ? (
                <p className="mt-1 text-emerald-600 dark:text-emerald-400">区间内无缺口（按本地交易日参照核对）</p>
              ) : (
                <div className="mt-1">
                  <p className="text-warning">区间内存在份额缺口 {shareGaps.length} 日（优先排前）：</p>
                  <div className="mt-1 flex flex-wrap gap-1.5 font-mono tabular-nums text-[11px]">
                    {shareGaps.map(d => <span key={d} className="rounded border border-warning/30 bg-warning/5 px-1.5 py-0.5">{d}</span>)}
                  </div>
                </div>
              )
            ) : (
              <p className="mt-1 text-muted">未检查（缺交易日分母或统计区间，不判定为有缺口或无缺口）。</p>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border text-left text-[11px] text-muted">
                  <th className="px-2 py-2 font-medium">数据集</th>
                  <th className="px-2 py-2 font-medium">状态</th>
                  <th className="px-2 py-2 text-right font-medium">覆盖 / 记录数</th>
                  <th className="px-2 py-2 font-medium">最新日期</th>
                  <th className="px-2 py-2 font-medium">备注与缺口（缺口优先）</th>
                </tr>
              </thead>
              <tbody>
                {ORDER.filter(k => datasets[k]).map(key => {
                  const st = datasets[key]
                  const isMeta = META_KEYS.has(key)
                  // 防误导特别要求：分交易所 latest_trade_date===null && covered_days===0 显式写「所选统计窗口内无记录」
                  const isExchangeNoWindowRecord = (key === 'fund_flow/etf_shares_sse' || key === 'fund_flow/etf_shares_szse')
                    && st.latest_trade_date === null && st.covered_days === 0
                  const allMissing = !isMeta && st.expected_days > 0 && st.covered_days === 0
                  return (
                    <tr key={key} className="border-b border-border/40 align-top">
                      <td className="px-2 py-2 font-medium">{DATASET_LABELS[key] ?? key}</td>
                      <td className="px-2 py-2 text-[11px]">
                        {isMeta ? (
                          <span className="text-muted">{st.exists ? '参考表已存在（不按交易日计覆盖）' : '参考表未落盘'}</span>
                        ) : isExchangeNoWindowRecord ? (
                          <span className="text-warning">所选统计窗口内无记录</span>
                        ) : allMissing ? (
                          <span className="text-danger">全部缺失</span>
                        ) : st.covered_days < st.expected_days ? (
                          <span className="text-warning">部分覆盖</span>
                        ) : (
                          <span className="text-muted">覆盖完整</span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right font-mono tabular-nums">
                        {isMeta ? `记录 ${st.record_count}` : `${st.covered_days} / ${st.expected_days} 天`}
                      </td>
                      <td className="px-2 py-2 font-mono text-[11px] tabular-nums">{st.latest_trade_date || '未知'}</td>
                      <td className="px-2 py-2 text-[11px] text-muted">
                        {isExchangeNoWindowRecord && <div>统计窗口内暂无该交易所记录（不代表历史从未落盘）。</div>}
                        {st.missing_dates?.length > 0 && (
                          <div className="mb-1 text-warning">缺失日期（前 5）：{st.missing_dates.slice(0, 5).join('、')}</div>
                        )}
                        <div>{key === 'kline_etf_minute' ? minuteStatusLabel(st.note) : sanitizeUiText(st.note)}</div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="rounded border border-border bg-elevated/30 p-3 text-xs text-muted" data-testid="deferred-capabilities-box">
            <div className="font-medium text-foreground">暂未开放能力说明</div>
            <p className="mt-1">· 实时折溢价（IOPV）：盘后日频数据无法替代实时 IOPV，本版不开放且不设假页签。</p>
            <p>· 分钟级风格监测：分钟可评性当前为「{minuteStatusLabel(data.minute_sample_status)}」，缺连续分钟样本时不做风格强弱推断。</p>
          </div>
        </>
      )}
    </div>
  )
}

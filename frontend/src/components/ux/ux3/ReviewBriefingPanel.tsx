import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useDecisionDrawer } from '@/components/ux/decisionDrawer/DecisionDrawerContext'
import { normalizeAshareSymbolCode } from '@/components/ux/decisionDrawer/entryAdapters'
import { todayCstDate } from '@/components/ux/decisionDrawer/contract'
import { copyText } from '@/lib/clipboard'
import {
  formatNullableMetric,
  LOCAL_BRIEFING_DEGRADED_TEXT,
  isStrictIsoDate,
  toShanghaiClockParts,
  type LocalBriefingDailyResponse,
  type LocalBriefingRiskItem,
} from '@/lib/localBriefing'
import { RedlistSourceBadge } from './RedlistSourceBadge'
import { formatPoolLabel, textOrNone, UnexpiredSlots } from './BriefingSharedBlocks'
import { useLocalBriefingDaily } from './useLocalBriefingDaily'

/** 云端无本机桥接时的诚实只读提示（PR-UX4-2 R2）：绝不补零、绝不伪造任何数字。 */
const CLOUD_READONLY_TEXT = '当前为云端环境，本机 Pro-Lite 复盘桥接仅本机运行；可前往以下页面查看云端数据'
const CLOUD_READONLY_LINKS = [
  { to: '/stock-analysis', label: '个股分析专业图表', testId: 'ux3-cloud-link-stock-analysis' },
  { to: '/indices', label: '大盘指数', testId: 'ux3-cloud-link-indices' },
  { to: '/stock-picker', label: '选股器', testId: 'ux3-cloud-link-stock-picker' },
] as const

function CloudReadonlyBar() {
  return (
    <div className="ux3-cloud-readonly" role="status" data-testid="ux3-cloud-readonly-banner">
      <p className="ux3-cloud-readonly-text">{CLOUD_READONLY_TEXT}</p>
      <nav className="ux3-cloud-readonly-links" aria-label="云端只读快捷入口">
        {CLOUD_READONLY_LINKS.map(link => (
          <Link key={link.to} to={link.to} className="ux3-cloud-link" data-testid={link.testId}>
            {link.label}
          </Link>
        ))}
      </nav>
    </div>
  )
}

export type RiskFilterKey = 'all' | 'announcement_high' | 'regulatory' | 'market_anomaly'
export type BriefingRiskLayerTag = '监管' | '高危公告' | '公告' | '盘面异动'

export const RISK_FILTER_LABELS: Readonly<Record<RiskFilterKey, string>> = Object.freeze({
  all: '全部',
  announcement_high: '高危公告',
  regulatory: '监管',
  market_anomaly: '盘面异动',
})

function isRegulatoryItem(item: LocalBriefingRiskItem): boolean {
  return /监管|regulat/i.test(`${item.status ?? ''} ${item.trigger} ${item.evidence_ref ?? ''}`)
}

/** 公告监管层条目的唯一口径标签（与筛选视图无关，跨「全部/高危公告/监管」完全一致）。 */
export function announcementLayerTag(item: LocalBriefingRiskItem): BriefingRiskLayerTag {
  if (isRegulatoryItem(item)) return '监管'
  const sev = typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : ''
  if (sev === 'high' || sev === 'critical' || item.severity?.trim() === '高危') return '高危公告'
  return '公告'
}

/** 风险集中索引纯筛选：先按统一唯一标签归类再筛选，trigger 原文绝不改动。 */
export function filterBriefingRisks(
  daily: Pick<LocalBriefingDailyResponse, 'risk_announcement_regulatory' | 'risk_market_anomaly'> | null,
  filter: RiskFilterKey,
): Array<{ item: LocalBriefingRiskItem; layerTag: BriefingRiskLayerTag }> {
  if (!daily) return []
  const tagged: Array<{ item: LocalBriefingRiskItem; layerTag: BriefingRiskLayerTag }> = [
    ...(daily.risk_announcement_regulatory ?? []).map(item => ({ item, layerTag: announcementLayerTag(item) })),
    ...(daily.risk_market_anomaly ?? []).map(item => ({ item, layerTag: '盘面异动' as const })),
  ]
  if (filter === 'announcement_high') return tagged.filter(t => t.layerTag === '高危公告')
  if (filter === 'regulatory') return tagged.filter(t => t.layerTag === '监管')
  if (filter === 'market_anomaly') return tagged.filter(t => t.layerTag === '盘面异动')
  return tagged
}

export interface ReviewBriefingPanelProps {
  readonly now?: Date
}

/** B-07 交互式盘后复盘卡片页（仅在 tf-ux-3-cockpit-briefing ON 时由 Review 挂载）。 */
export function ReviewBriefingPanel({ now }: ReviewBriefingPanelProps) {
  const nowDate = now ?? new Date()
  const cst = toShanghaiClockParts(nowDate)
  const todayStr = todayCstDate(nowDate)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [dateInput, setDateInput] = useState('')
  const [riskFilter, setRiskFilter] = useState<RiskFilterKey>('all')
  const [showMarkdown, setShowMarkdown] = useState(false)
  const [copyHint, setCopyHint] = useState<string | null>(null)
  const { statusData, daily, statusErrorKind, dailyErrorKind, loading, available } = useLocalBriefingDaily(selectedDate)
  const drawer = useDecisionDrawer()

  const activeDate = daily?.date ?? selectedDate ?? statusData?.latest_date ?? null
  const isHistorical = activeDate !== null && activeDate !== todayStr
  const filteredRisks = useMemo(() => filterBriefingRisks(daily, riskFilter), [daily, riskFilter])

  const handleDateInput = (value: string) => {
    setDateInput(value)
    if (value === '') {
      // 清空输入立即回到最新复盘，绝不被受控 value 弹回原日期
      setSelectedDate(null)
      return
    }
    // 非空须为真实公历 YYYY-MM-DD（拒绝 2026-02-31 之类非法日期发出 422 请求）
    if (isStrictIsoDate(value)) setSelectedDate(value)
  }

  const openSymbol = (symbol: string, name: string | null, triggerEl: HTMLElement, evidenceRefs?: readonly unknown[]) => {
    drawer.openDrawer({
      symbol,
      name,
      asOf: daily?.as_of ?? daily?.date ?? null,
      barDataHash: null,
      sourceSnapshotHash: daily?.source_snapshot_hash ?? null,
      decisionCutoff: null,
      // 历史复盘日强制只读抽屉；当日非交易日等由 UX-2 自身 as_of 门再核。
      isHistoricalView: isHistorical,
      evidenceRefs,
      sourceLabel: 'UX-3 盘后复盘卡片',
    }, triggerEl)
  }

  const compItems = daily?.previous_day_comparison ?? []
  const compHead = compItems[0]

  // PR-UX4-2 R2：云端折叠严格只认 404（disabled）；本机 200 unavailable 保持原诚实降级卡与切日控件
  const cloudReadonly = !loading && !available
    && (statusErrorKind === 'disabled' || dailyErrorKind === 'disabled')

  if (cloudReadonly) {
    return (
      <section
        data-ux3-scope=""
        className="ux3-panel"
        data-testid="ux3-review-briefing"
        data-ux3-cloud-readonly="true"
        aria-label="交互式盘后复盘卡片"
      >
        <div className="ux3-header-row">
          <h2 className="ux3-title">交互式盘后复盘卡片（B-07）</h2>
          <span className="ux3-muted">CST {cst.date} {cst.hhmm} · 只读</span>
        </div>
        <CloudReadonlyBar />
      </section>
    )
  }

  return (
    <section data-ux3-scope="" className="ux3-panel" data-testid="ux3-review-briefing" aria-label="交互式盘后复盘卡片">
      <div className="ux3-header-row">
        <h2 className="ux3-title">交互式盘后复盘卡片（B-07）</h2>
        <div className="ux3-badge-row">
          <label htmlFor="ux3-briefing-date-input" className="ux3-subtle">复盘日期</label>
          <input
            id="ux3-briefing-date-input"
            type="date"
            className="ux3-date-input"
            data-testid="briefing-date-input"
            value={dateInput || (selectedDate ?? '')}
            onChange={e => handleDateInput(e.target.value)}
          />
          <button type="button" className="ux3-btn" data-testid="briefing-latest-date-btn" onClick={() => { setSelectedDate(null); setDateInput('') }}>
            最新复盘
          </button>
        </div>
      </div>

      {(statusData?.available_dates?.length ?? 0) > 0 && (
        <div className="ux3-period-tabs" role="group" aria-label="可用复盘日期快捷选择">
          {statusData!.available_dates.slice(0, 8).map(d => (
            <button
              key={d}
              type="button"
              className={`ux3-btn${activeDate === d ? ' ux3-btn-active' : ''}`}
              aria-pressed={activeDate === d}
              data-testid={`briefing-date-btn-${d}`}
              onClick={() => { setSelectedDate(d); setDateInput(d) }}
            >
              {d}
            </button>
          ))}
        </div>
      )}

      <div className="ux3-meta-strip" data-testid="briefing-date-meta">
        <span>复盘日期：<strong data-testid="briefing-active-date">{activeDate ?? '暂无'}</strong></span>
        <span>数据 as_of：<strong>{daily?.as_of ?? '暂无'}</strong></span>
        <span>gap_days：<strong data-testid="briefing-meta-gap-days">{daily?.gap_days ?? '暂无'}</strong></span>
        <span className="ux3-muted">CST {cst.date} {cst.hhmm} · 仅取本机快照</span>
      </div>

      {isHistorical && daily && (
        <div className="ux3-degraded" role="status" style={{ borderColor: 'var(--ux3-info-border)', background: 'var(--ux3-info-bg)', color: 'var(--ux3-info-text)' }} data-testid="briefing-historical-isolation">
          历史复盘日 {daily.date}：以下速览与对照 100% 隔离今日实时情绪
        </div>
      )}

      {!available && !loading && (
        <div className="ux3-degraded" role="status" data-testid="briefing-degraded-card">
          {LOCAL_BRIEFING_DEGRADED_TEXT}
        </div>
      )}

      {/* 1. 5 行核心速览 */}
      <div className="ux3-card" style={{ marginBottom: 10 }} data-testid="briefing-summary-section">
        <h3 className="ux3-card-title">1. 核心速览（5 行）</h3>
        <ul className="ux3-summary-list">
          {Array.from({ length: 5 }, (_, i) => (
            <li key={i} className="ux3-summary-row" data-testid={`briefing-summary-${i}`}>
              <span className="ux3-muted">{i + 1}.</span>
              <span>{textOrNone(daily?.summary_lines?.[i])}</span>
            </li>
          ))}
        </ul>
      </div>

      {/* 2. 12 字段昨日同口径对照 */}
      <div className="ux3-card" style={{ marginBottom: 10 }} data-testid="briefing-comparison-section">
        <div className="ux3-header-row">
          <h3 className="ux3-card-title">2. 昨日同口径对照（12 字段）</h3>
          <span className="ux3-muted" data-testid="briefing-comparison-gap-days">gap_days：{daily?.gap_days ?? '暂无'}</span>
        </div>
        <div className="ux3-subtle" style={{ marginBottom: 6 }}>
          对照日期：{textOrNone(compHead?.report_date ?? daily?.date)} vs 昨日 {textOrNone(compHead?.previous_trade_date)}
        </div>
        <div className="ux3-table-wrap">
          <table className="ux3-table" data-testid="briefing-comparison-table">
            <thead>
              <tr>
                <th>指标</th>
                <th style={{ textAlign: 'right' }}>本期</th>
                <th style={{ textAlign: 'right' }}>昨日</th>
                <th style={{ textAlign: 'right' }}>差值</th>
                <th style={{ textAlign: 'right' }}>间隔天数</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {compItems.length > 0 ? (
                compItems.slice(0, 12).map((item, idx) => (
                  <tr key={`${item.metric_key ?? 'm'}-${idx}`} data-testid={`briefing-comp-row-${idx}`}>
                    <td>{textOrNone(item.metric_key)}</td>
                    <td className="ux3-td-num">{formatNullableMetric(item.current_value, 2, item.unit ?? '')}</td>
                    <td className="ux3-td-num" data-testid={`briefing-prev-val-${idx}`}>{formatNullableMetric(item.previous_value, 2, item.unit ?? '')}</td>
                    <td className="ux3-td-num">{item.delta === null || item.delta === undefined ? '暂无' : formatNullableMetric(item.delta, 2)}</td>
                    <td className="ux3-td-num">{item.gap_days === null || item.gap_days === undefined ? '暂无' : String(item.gap_days)}</td>
                    <td>{item.missing_reason ? textOrNone(item.missing_reason) : textOrNone(item.comparison_status)}</td>
                  </tr>
                ))
              ) : (
                <tr><td colSpan={6} className="ux3-muted">暂无昨日同口径对照数据</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 3. 可筛选风险集中索引 */}
      <div className="ux3-card" style={{ marginBottom: 10 }} data-testid="briefing-risk-section">
        <h3 className="ux3-card-title">3. 风险集中索引（原文保真）</h3>
        <div className="ux3-period-tabs" role="group" aria-label="风险筛选">
          {(Object.keys(RISK_FILTER_LABELS) as RiskFilterKey[]).map(key => (
            <button
              key={key}
              type="button"
              className={`ux3-btn${riskFilter === key ? ' ux3-btn-active' : ''}`}
              aria-pressed={riskFilter === key}
              data-testid={`risk-filter-${key}`}
              onClick={() => setRiskFilter(key)}
            >
              {RISK_FILTER_LABELS[key]}
            </button>
          ))}
        </div>
        {filteredRisks.length > 0 ? (
          <ul className="ux3-list" data-testid="briefing-risk-list">
            {filteredRisks.map(({ item, layerTag }, idx) => {
              const sym = normalizeAshareSymbolCode(item.symbol)
              return (
                <li key={`${layerTag}-${item.symbol ?? ''}-${idx}`} className="ux3-list-item" data-testid={`briefing-risk-item-${idx}`}>
                  <div className="ux3-item-head">
                    <RedlistSourceBadge
                      kind="info"
                      tone={layerTag === '盘面异动' ? 'warn' : layerTag === '公告' ? 'neutral' : 'risk'}
                      label={layerTag}
                    />
                    {sym && <span className="ux3-code">{sym}</span>}
                    <strong>{textOrNone(item.name)}</strong>
                    <span className="ux3-muted">{textOrNone(item.event_time)}</span>
                  </div>
                  <p className="ux3-summary-row" style={{ margin: 0 }} data-testid="briefing-risk-trigger"><span>{item.trigger}</span></p>
                  {sym && (
                    <div className="ux3-item-head" style={{ marginTop: 6, marginBottom: 0 }}>
                      <button
                        type="button"
                        className="ux3-btn"
                        data-testid={`briefing-risk-open-${sym}`}
                        disabled={!drawer.enabled}
                        title={!drawer.enabled ? '决策抽屉开关未开启（默认 OFF）' : undefined}
                        onClick={e => openSymbol(sym, item.name, e.currentTarget)}
                      >
                        决策
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="ux3-muted">当前筛选条件下暂无风险记录</div>
        )}
      </div>

      {/* 4. 精选候选双行卡 + 二级 Markdown 原件入口 */}
      <div className="ux3-card" style={{ marginBottom: 10 }} data-testid="briefing-candidates-section">
        <h3 className="ux3-card-title">4. 精选候选双行卡</h3>
        {daily && daily.selected_candidates.length > 0 ? (
          <ul className="ux3-list">
            {daily.selected_candidates.map(c => {
              const sym = normalizeAshareSymbolCode(c.symbol)
              const poolLabel = formatPoolLabel(c.pool)
              return (
                <li key={c.symbol} className="ux3-list-item" data-testid={`briefing-candidate-${c.symbol}`}>
                  <div className="ux3-item-head ux3-cand-line1" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
                    <span className="ux3-badge-row">
                      <span className="ux3-code">{c.symbol}</span>
                      <strong>{textOrNone(c.name)}</strong>
                      {poolLabel && <RedlistSourceBadge kind="theme" tone="info" label={poolLabel} />}
                    </span>
                    <span className="ux3-num" style={{ marginLeft: 0 }}>
                      收盘 {formatNullableMetric(c.close, 2)} · 涨跌 {formatNullableMetric(c.pct_chg, 2, '%')}
                    </span>
                  </div>
                  <div className="ux3-cand-line2 ux3-subtle" style={{ marginBottom: 6 }}>
                    {c.line1 ? textOrNone(c.line1) : '暂无'}｜{c.line2 ? textOrNone(c.line2) : '暂无'}
                  </div>
                  {sym && (
                    <button
                      type="button"
                      className="ux3-btn"
                      data-testid={`briefing-candidate-open-${sym}`}
                      disabled={!drawer.enabled}
                      title={!drawer.enabled ? '决策抽屉开关未开启（默认 OFF）' : undefined}
                      onClick={e => openSymbol(sym, c.name, e.currentTarget, c.evidence_refs)}
                    >
                      决策
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="ux3-muted" style={{ marginBottom: 8 }}>精选候选暂无记录</div>
        )}

        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="ux3-btn ux3-btn-markdown"
            aria-expanded={showMarkdown}
            data-testid="briefing-markdown-toggle"
            onClick={() => setShowMarkdown(v => !v)}
          >
            {showMarkdown ? '收起原件 Markdown' : '查看/复制原件 Markdown'}
          </button>
          {showMarkdown && (
            <div data-testid="briefing-markdown-panel">
              <div className="ux3-item-head" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="ux3-btn ux3-btn-markdown"
                  data-testid="briefing-markdown-copy"
                  disabled={!daily?.markdown}
                  onClick={async () => {
                    if (!daily?.markdown) return
                    const ok = await copyText(daily.markdown)
                    setCopyHint(ok ? '已复制原件' : '复制失败，请手动选择复制')
                  }}
                >
                  复制原件
                </button>
                {copyHint && <span className="ux3-muted" role="status">{copyHint}</span>}
              </div>
              <pre className="ux3-markdown-pre" data-testid="briefing-markdown-original">{daily?.markdown ?? '暂无'}</pre>
            </div>
          )}
        </div>
      </div>

      <UnexpiredSlots />
    </section>
  )
}

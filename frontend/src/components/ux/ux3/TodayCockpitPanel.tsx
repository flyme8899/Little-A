import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useDecisionDrawer } from '@/components/ux/decisionDrawer/DecisionDrawerContext'
import { normalizeAshareSymbolCode } from '@/components/ux/decisionDrawer/entryAdapters'
import {
  formatNullableMetric,
  LOCAL_BRIEFING_DEGRADED_TEXT,
  resolveUx3MarketPeriod,
  toShanghaiClockParts,
  UX3_PERIOD_LABELS,
  UX3_PERIOD_ORDER,
  type LocalBriefingEtfQuote,
  type LocalBriefingRiskItem,
  type Ux3MarketPeriod,
} from '@/lib/localBriefing'
import { isV9FlowDisabled, v9FlowApi, type WatchPlan } from '@/lib/api/v9Flow'
import { WATCH_PLAN_DISABLED_TEXT } from '@/components/ux/decisionDrawer/drawerDataSource'
import { RedlistSourceBadge } from './RedlistSourceBadge'
import { useLastUx3RedlistFactForSymbol } from './Ux3DecisionDrawerProvider'
import { useLocalBriefingDaily } from './useLocalBriefingDaily'
import { formatPoolLabel, formatSeverityLabel, textOrNone, UnexpiredSlots } from './BriefingSharedBlocks'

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

function EtfBlock({ testId, title, code, quote }: { testId: string; title: string; code: string; quote: LocalBriefingEtfQuote | null }) {
  return (
    <div className="ux3-card" data-testid={testId}>
      <div className="ux3-item-head">
        <strong>{title}</strong>
        <span className="ux3-code">{quote?.symbol ?? code}</span>
      </div>
      <div className="ux3-kv-row"><span className="ux3-subtle">涨跌幅</span><span className="ux3-num">{formatNullableMetric(quote?.pct_chg, 2, '%')}</span></div>
      <div className="ux3-kv-row"><span className="ux3-subtle">成交额（亿）</span><span className="ux3-num">{formatNullableMetric(quote?.amount_yi, 2)}</span></div>
      <div className="ux3-kv-row"><span className="ux3-subtle">量比（中位20日）</span><span className="ux3-num">{formatNullableMetric(quote?.vr_med20, 2)}</span></div>
      <div className="ux3-kv-row"><span className="ux3-subtle">尾盘30分占比</span><span className="ux3-num">{formatNullableMetric(quote?.tail30_share_pct, 2, '%')}</span></div>
    </div>
  )
}

function RiskRow({
  item,
  layerLabel,
  tone,
  drawerEnabled,
  onOpen,
}: {
  item: LocalBriefingRiskItem
  layerLabel: string
  tone: 'risk' | 'warn'
  drawerEnabled: boolean
  onOpen: (symbol: string, name: string | null, triggerEl: HTMLElement) => void
}) {
  const sym = normalizeAshareSymbolCode(item.symbol)
  const lastRedlist = useLastUx3RedlistFactForSymbol(sym)
  const sev = formatSeverityLabel(item.severity)
  return (
    <li className="ux3-list-item">
      <div className="ux3-item-head">
        {sym && <span className="ux3-code">{sym}</span>}
        <strong>{textOrNone(item.name)}</strong>
        <RedlistSourceBadge tone={tone} kind="redlist" label={layerLabel} redlistStatus={lastRedlist?.redlistStatus ?? null} sameSourceVerified={lastRedlist?.sameSourceVerified ?? false} />
        {sev && <span className="ux3-muted">{sev}</span>}
      </div>
      {/* 原文引号与官方术语 100% 原样保真 */}
      <div className="ux3-summary-row"><span>{item.trigger}</span></div>
      {sym && (
        <div className="ux3-item-head" style={{ marginTop: 6 }}>
          <button
            type="button"
            className="ux3-btn"
            data-testid={`cockpit-risk-open-${sym}`}
            disabled={!drawerEnabled}
            title={!drawerEnabled ? '决策抽屉开关未开启（默认 OFF）' : undefined}
            onClick={e => onOpen(sym, item.name, e.currentTarget)}
          >
            决策
          </button>
        </div>
      )}
    </li>
  )
}

export interface TodayCockpitPanelProps {
  readonly now?: Date
}

/** B-06 今日交易驾驶舱（仅在 tf-ux-3-cockpit-briefing ON 时由 Dashboard 挂载）。 */
export function TodayCockpitPanel({ now }: TodayCockpitPanelProps) {
  const [nowMs, setNowMs] = useState(() => (now ?? new Date()).getTime())
  const [manualPeriod, setManualPeriod] = useState<Ux3MarketPeriod | null>(null)
  const [plansState, setPlansState] = useState<{ status: 'loading' | 'disabled' | 'ready' | 'error'; plans: WatchPlan[] }>({ status: 'loading', plans: [] })
  const { daily, statusData, statusErrorKind, dailyErrorKind, available, loading } = useLocalBriefingDaily(null)
  const drawer = useDecisionDrawer()

  useEffect(() => {
    if (now) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [now])

  const nowDate = now ?? new Date(nowMs)
  const cst = toShanghaiClockParts(nowDate)
  const actualPeriod = resolveUx3MarketPeriod(nowDate)
  const activePeriod = manualPeriod ?? actualPeriod
  const todayStr = cst.date
  const targetDate = daily?.date ?? daily?.as_of ?? null
  const isHistoricalView = targetDate !== null && targetDate !== todayStr

  const plansSeqRef = useRef(0)
  useEffect(() => {
    const currentSeq = ++plansSeqRef.current
    const controller = new AbortController()
    ;(async () => {
      try {
        const health = await v9FlowApi.health(controller.signal)
        if (controller.signal.aborted || seqGuardFailed()) return
        if (isV9FlowDisabled(health) || (health as { enabled?: boolean }).enabled !== true) {
          setPlansState({ status: 'disabled', plans: [] })
          return
        }
        const listRes = await v9FlowApi.listPlans(undefined, controller.signal)
        if (controller.signal.aborted || seqGuardFailed()) return
        if (isV9FlowDisabled(listRes) || (listRes as { enabled?: boolean }).enabled !== true) {
          setPlansState({ status: 'disabled', plans: [] })
          return
        }
        const rawPlans = (listRes as { plans?: WatchPlan[] }).plans
        setPlansState({ status: 'ready', plans: Array.isArray(rawPlans) ? rawPlans : [] })
      } catch {
        if (controller.signal.aborted || seqGuardFailed()) return
        setPlansState({ status: 'disabled', plans: [] })
      }
    })()
    function seqGuardFailed() {
      return plansSeqRef.current !== currentSeq
    }
    return () => controller.abort()
  }, [])

  const openSymbol = (symbol: string, name: string | null, triggerEl: HTMLElement, evidenceRefs?: readonly unknown[]) => {
    drawer.openDrawer({
      symbol,
      name,
      asOf: daily?.as_of ?? daily?.date ?? null,
      barDataHash: null,
      sourceSnapshotHash: daily?.source_snapshot_hash ?? null,
      decisionCutoff: null,
      isHistoricalView,
      evidenceRefs,
      sourceLabel: 'UX-3 今日驾驶舱',
    }, triggerEl)
  }

  const draftPlans = plansState.plans.filter(p => p.status === 'draft')
  const summaryRows = Array.from({ length: 5 }, (_, i) => daily?.summary_lines?.[i] ?? '暂无')

  // PR-UX4-2 R2：云端折叠严格只认 404（disabled）；本机 200 unavailable 不误报云端；
  // 不整卡 early return，独立接口驱动的 v9FlowApi 观察计划区照常渲染
  const cloudReadonly = !loading && !available
    && (statusErrorKind === 'disabled' || dailyErrorKind === 'disabled')

  return (
    <section
      data-ux3-scope=""
      className="ux3-panel"
      data-testid="ux3-today-cockpit"
      data-ux3-cloud-readonly={cloudReadonly ? 'true' : undefined}
      aria-label="今日交易驾驶舱"
    >
      <div className="ux3-header-row">
        <h2 className="ux3-title">今日交易驾驶舱（B-06）</h2>
        <span className="ux3-muted">Asia/Shanghai · {cst.hhmm} · 只读</span>
      </div>

      <div className="ux3-period-tabs" role="group" aria-label="驾驶舱时段视角">
        {UX3_PERIOD_ORDER.map(p => (
          <button
            key={p}
            type="button"
            className={`ux3-btn${activePeriod === p ? ' ux3-btn-active' : ''}`}
            aria-pressed={activePeriod === p}
            data-testid={`cockpit-period-btn-${p}`}
            onClick={() => setManualPeriod(p === actualPeriod ? null : p)}
          >
            {UX3_PERIOD_LABELS[p]}
          </button>
        ))}
        {manualPeriod !== null && (
          <button type="button" className="ux3-btn" data-testid="cockpit-reset-period" onClick={() => setManualPeriod(null)}>
            恢复自动时段
          </button>
        )}
      </div>

      <div className="ux3-meta-strip" data-testid="ux3-cockpit-context-strip">
        <span>当前视角：<strong data-testid="cockpit-active-period">{UX3_PERIOD_LABELS[activePeriod]}</strong>{manualPeriod !== null ? '（手动切换视角）' : '（自动时段）'}</span>
        <span>实际当前时段：<strong data-testid="cockpit-actual-period">{UX3_PERIOD_LABELS[actualPeriod]}</strong></span>
        {!cloudReadonly && (
          <>
            <span>数据 as_of：<strong className="ux3-num" style={{ marginLeft: 4 }} data-testid="cockpit-data-as-of">{daily?.as_of ?? '暂无'}</strong></span>
            <span>gap_days：<strong className="ux3-num" style={{ marginLeft: 4 }} data-testid="cockpit-gap-days">{daily?.gap_days ?? '暂无'}</strong></span>
          </>
        )}
      </div>

      {cloudReadonly ? (
        <CloudReadonlyBar />
      ) : (
        <>
          {!available && !loading && (
            <div className="ux3-degraded" role="status" data-testid="ux3-cockpit-degraded">
              {LOCAL_BRIEFING_DEGRADED_TEXT}
            </div>
          )}
          {statusData && statusData.status === 'unavailable' && available && (
            <div className="ux3-subtle" style={{ marginBottom: 8 }}>状态快照暂不可用，以下为最近可用盘后复盘只读内容。</div>
          )}

          <div className="ux3-card" style={{ marginBottom: 10 }} data-testid="ux3-cockpit-five-lines">
            <h3 className="ux3-card-title">核心速览（5 行{isHistoricalView ? ` · 数据日 ${targetDate} 非今日` : ''}）</h3>
            <ul className="ux3-summary-list">
              {summaryRows.map((line, idx) => (
                <li key={idx} className="ux3-summary-row" data-testid={`cockpit-summary-line-${idx}`}>
                  <span className="ux3-muted">{idx + 1}.</span>
                  <span>{textOrNone(line)}</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      <div className="ux3-card-grid">
        {!cloudReadonly && (
          <>
            <div className="ux3-card" data-testid="ux3-card-temperature">
              <h3 className="ux3-card-title">市场温度计与三股力量雷达</h3>
              <div className="ux3-card-grid">
                <EtfBlock testId="etf-510300-card" title="沪深300ETF 主锚" code="510300.SH" quote={daily?.etf_510300 ?? null} />
                <EtfBlock testId="etf-510310-card" title="沪深300ETF 次锚" code="510310.SH" quote={daily?.etf_510310 ?? null} />
              </div>
            </div>

            <div className="ux3-card" data-testid="ux3-card-risk">
              <h3 className="ux3-card-title">观察池排雷红绿灯（双层独立）</h3>
              <div className="ux3-subtle" style={{ marginBottom: 4 }} data-testid="cockpit-risk-ann-count">公告监管层（{daily ? String(daily.risk_announcement_regulatory.length) : '暂无'}）</div>
              {daily && daily.risk_announcement_regulatory.length > 0 ? (
                <ul className="ux3-list" style={{ marginBottom: 8 }}>
                  {daily.risk_announcement_regulatory.map((item, idx) => (
                    <RiskRow
                      key={`ar-${item.symbol ?? ''}-${idx}`}
                      item={item}
                      layerLabel="公告监管"
                      tone="risk"
                      drawerEnabled={drawer.enabled}
                      onOpen={(sym, name, el) => openSymbol(sym, name, el)}
                    />
                  ))}
                </ul>
              ) : (
                <div className="ux3-muted" style={{ marginBottom: 8 }}>公告监管层暂无记录</div>
              )}
              <div className="ux3-subtle" style={{ marginBottom: 4 }} data-testid="cockpit-risk-ano-count">盘面异动层（{daily ? String(daily.risk_market_anomaly.length) : '暂无'}）</div>
              {daily && daily.risk_market_anomaly.length > 0 ? (
                <ul className="ux3-list">
                  {daily.risk_market_anomaly.map((item, idx) => (
                    <RiskRow
                      key={`an-${item.symbol ?? ''}-${idx}`}
                      item={item}
                      layerLabel="盘面异动"
                      tone="warn"
                      drawerEnabled={drawer.enabled}
                      onOpen={(sym, name, el) => openSymbol(sym, name, el)}
                    />
                  ))}
                </ul>
              ) : (
                <div className="ux3-muted">盘面异动层暂无记录</div>
              )}
            </div>
          </>
        )}

        <div className="ux3-card" data-testid="ux3-card-watch-plans">
          <h3 className="ux3-card-title">观察计划待确认卡（只读）</h3>
          {plansState.status === 'loading' && <div className="ux3-muted">正在读取观察计划状态…</div>}
          {plansState.status === 'disabled' && <div className="ux3-muted" data-testid="cockpit-watch-plan-fallback">{WATCH_PLAN_DISABLED_TEXT}</div>}
          {plansState.status === 'error' && <div className="ux3-muted">观察计划暂不可用</div>}
          {plansState.status === 'ready' && (
            draftPlans.length > 0 ? (
              <ul className="ux3-list" data-testid="cockpit-watch-plan-list">
                {draftPlans.slice(0, 5).map(p => (
                  <li key={`${p.plan_id}-${p.plan_version}`} className="ux3-list-item">
                    <div className="ux3-item-head">
                      <span>计划 {p.plan_id} v{p.plan_version}</span>
                      <span className="ux3-muted">生效 {p.effective_trade_date || '暂无'}</span>
                    </div>
                    <div className="ux3-badge-row">
                      {(Array.isArray(p.symbols) ? p.symbols : []).map(s => {
                        const sym = normalizeAshareSymbolCode(s?.symbol)
                        return sym ? <span key={s.symbol} className="ux3-code">{sym}</span> : null
                      })}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="ux3-muted" data-testid="cockpit-watch-plan-empty">暂无待确认观察计划</div>
            )
          )}
        </div>

        {!cloudReadonly && (
          <div className="ux3-card" data-testid="ux3-card-selection">
            <h3 className="ux3-card-title">盘后精选与外盘速览</h3>
            {daily && daily.selected_candidates.length > 0 ? (
              <ul className="ux3-list" style={{ marginBottom: 8 }}>
                {daily.selected_candidates.slice(0, 8).map(c => {
                  const sym = normalizeAshareSymbolCode(c.symbol)
                  const poolLabel = formatPoolLabel(c.pool)
                  return (
                    <li key={c.symbol} className="ux3-list-item">
                      <div className="ux3-item-head">
                        <span className="ux3-code">{c.symbol}</span>
                        <strong>{textOrNone(c.name)}</strong>
                        <span className="ux3-num">{formatNullableMetric(c.pct_chg, 2, '%')}</span>
                      </div>
                      <div className="ux3-badge-row" style={{ marginBottom: 4 }}>
                        {poolLabel && <RedlistSourceBadge kind="theme" tone="info" label={poolLabel} />}
                      </div>
                      <div className="ux3-subtle">{c.line1 ? textOrNone(c.line1) : textOrNone(c.line2)}</div>
                      {sym && (
                        <button
                          type="button"
                          className="ux3-btn"
                          style={{ marginTop: 6 }}
                          data-testid={`cockpit-candidate-open-${sym}`}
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
              <div className="ux3-muted" style={{ marginBottom: 8 }}>盘后精选暂无记录</div>
            )}
            <div className="ux3-kv-row" data-testid="cockpit-overseas-brief">
              <span className="ux3-subtle">外盘速览</span>
              <span className="ux3-muted">暂无（本机桥接未提供公开外盘字段）</span>
            </div>
          </div>
        )}
      </div>

      {!cloudReadonly && (
        <div style={{ marginTop: 10 }}>
          <UnexpiredSlots />
        </div>
      )}
    </section>
  )
}

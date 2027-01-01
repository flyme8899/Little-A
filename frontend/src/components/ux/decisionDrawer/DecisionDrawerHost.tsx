import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { deriveFactIdsFromEvidenceRefs } from '@/lib/marketStateEnvelope'
import { LaFreshnessPill } from '../LaFreshnessPill'
import { LaStatePlaceholder } from '../LaStatePlaceholder'
import { useOverlayRoot } from '../OverlayRootProvider'
import { DECISION_CUTOFF_EMPTY_TEXT, evaluateRedlistGate, REDLIST_STATUS_LABELS, todayCstDate, type RedlistState } from './contract'
import type { ActiveDrawerSession, LoadedDrawerState } from './DecisionDrawerContext'
import { ANNOUNCEMENT_RISK_EMPTY_TEXT, INTRADAY_SIGNAL_LABELS } from './drawerDataSource'
import { DecisionStepsFlow } from './DecisionStepsFlow'
import './decisionDrawer.css'

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

export interface DecisionDrawerHostProps {
  readonly session: ActiveDrawerSession
  readonly loaded: LoadedDrawerState
  readonly closeDrawer: () => void
  readonly redlistState?: RedlistState | ((input: DecisionDrawerOpenInputLike) => RedlistState | undefined)
  readonly now?: Date
}

type DecisionDrawerOpenInputLike = ActiveDrawerSession['input']

function panelErrorKind(status: string): 'forbidden' | 'offline' | 'http500' | 'unavailable' {
  if (status === 'forbidden') return 'forbidden'
  if (status === 'offline') return 'offline'
  if (status === 'unavailable') return 'unavailable'
  return 'http500'
}

export function DecisionDrawerHost({ session, loaded, closeDrawer, redlistState, now }: DecisionDrawerHostProps) {
  const overlay = useOverlayRoot()
  const panelRef = useRef<HTMLElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const confirmOpenRef = useRef(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [liveMessage, setLiveMessage] = useState(`已打开 ${session.built.envelope.symbol ?? ''} 个股决策抽屉`)
  const titleId = `la-drawer-title-${session.seq}`
  const { envelope } = session.built

  useEffect(() => {
    confirmOpenRef.current = confirmOpen
  }, [confirmOpen])

  useEffect(() => {
    closeBtnRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      if (confirmOpenRef.current) {
        setConfirmOpen(false)
      } else {
        closeDrawer()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [closeDrawer])

  const derivedFacts = useMemo(
    () => deriveFactIdsFromEvidenceRefs(session.input.evidenceRefs, {
      symbol: envelope.symbol ?? '',
      as_of: envelope.as_of,
      source_snapshot_hash: envelope.source_snapshot_hash,
    }),
    [session.input.evidenceRefs, envelope],
  )

  const matchedEvidenceRefs = useMemo(() => {
    if (derivedFacts.evidence_status !== 'available') return []
    const validIds = new Set(derivedFacts.fact_ids)
    const seen = new Set<string>()
    const out: Array<Record<string, unknown>> = []
    for (const item of session.input.evidenceRefs ?? []) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const ref = item as Record<string, unknown>
      // 与 deriveFactIdsFromEvidenceRefs 完全一致的上下文过滤，防异标的重名 uid 混入左栏。
      if (typeof ref.symbol === 'string' && ref.symbol.trim() && ref.symbol !== envelope.symbol) continue
      if (envelope.as_of !== null && typeof ref.as_of === 'string' && ref.as_of.trim() && ref.as_of !== envelope.as_of) continue
      if (
        envelope.source_snapshot_hash !== null
        && typeof ref.source_snapshot_hash === 'string'
        && ref.source_snapshot_hash.trim()
        && ref.source_snapshot_hash !== envelope.source_snapshot_hash
      ) {
        continue
      }
      const id = typeof ref.uid === 'string' && ref.uid.trim()
        ? ref.uid
        : typeof ref.id === 'string' && ref.id.trim() ? ref.id : null
      if (id !== null && validIds.has(id) && !seen.has(id)) {
        seen.add(id)
        out.push(ref)
      }
    }
    return out
  }, [derivedFacts, session.input.evidenceRefs, envelope])

  const resolvedRedlist = typeof redlistState === 'function' ? redlistState(session.input) : redlistState
  const headerRedlistGate = useMemo(
    () => evaluateRedlistGate(resolvedRedlist ?? null, {
      symbol: envelope.symbol ?? '',
      as_of: envelope.as_of,
      source_snapshot_hash: envelope.source_snapshot_hash,
      bar_data_hash: envelope.bar_data_hash,
    }),
    [resolvedRedlist, envelope],
  )

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab' || confirmOpenRef.current) return
    const panel = panelRef.current
    if (!panel) return
    const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter(el => el.getAttribute('aria-hidden') !== 'true')
    if (focusables.length === 0) {
      e.preventDefault()
      panel.focus()
      return
    }
    const active = document.activeElement as HTMLElement | null
    const idx = active ? focusables.indexOf(active) : -1
    const nextIdx = e.shiftKey
      ? (idx <= 0 ? focusables.length - 1 : idx - 1)
      : (idx === -1 || idx >= focusables.length - 1 ? 0 : idx + 1)
    e.preventDefault()
    focusables[nextIdx].focus({ preventScroll: true })
  }

  const marketRisk = loaded.data?.marketRisk ?? null
  // 日期隔离判定只看目标日期与 strict_pit，不受失效快照只读降级误伤。
  const dateIsolated = envelope.share_asof_mode === 'strict_pit' || envelope.as_of === null || envelope.as_of !== todayCstDate(now)
  const intradayCrossDateHidden = Boolean(
    marketRisk && dateIsolated && (marketRisk.cache_date === null || marketRisk.cache_date !== envelope.as_of),
  )
  const dragonFallbackOrMismatch = Boolean(
    marketRisk && (marketRisk.dragonTigerIsFallback === true || marketRisk.dragonTigerTradeDate !== envelope.as_of),
  )
  const factIdsAttr = derivedFacts.fact_ids.join(',')
  const mappedFreshness = session.built.mappedFreshness

  const content = (
    <div
      data-la-drawer-scope=""
      data-la-theme={overlay ? overlay.theme : undefined}
      data-drawer-seq={session.seq}
      className="la-drawer-root"
    >
      <div className="la-drawer-backdrop" aria-hidden="true" onClick={closeDrawer} />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="la-drawer-panel"
        data-testid="ux2-decision-drawer"
        onKeyDown={onPanelKeyDown}
      >
        <div className="la-drawer-sr-only" role="status" aria-live="polite" data-testid="drawer-live-region">
          {liveMessage}
        </div>

        <header className="la-drawer-header">
          <div className="la-drawer-header-main">
            <h2 id={titleId} className="la-drawer-title">{envelope.symbol ?? '未知标的'} 个股决策抽屉</h2>
            {session.input.name && <span className="la-drawer-subtitle">{session.input.name}</span>}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="la-drawer-btn la-drawer-close-btn"
            aria-label="关闭决策抽屉"
            data-testid="drawer-close-btn"
            onClick={closeDrawer}
          >
            关闭（Esc）
          </button>
        </header>

        <section className="la-drawer-common-header" aria-label="共同语义头" data-testid="drawer-common-header" data-layout-section="common-header">
          <div className="la-drawer-status-row">
            <strong className="la-drawer-title" data-testid="header-symbol">{envelope.symbol ?? '暂无标的'}</strong>
            <LaFreshnessPill status={envelope.freshness_status} interval={envelope.interval} />
            {mappedFreshness?.stale_reason === 'delayed' && (
              <span className="la-drawer-tag-warn" data-testid="freshness-delay-subtitle">延迟</span>
            )}
            {mappedFreshness && (
              <span className="la-drawer-meta-chip" data-testid="freshness-status-raw" data-freshness-raw={mappedFreshness.freshness_status_raw ?? undefined}>
                原始新鲜度：{mappedFreshness.freshness_status_raw ?? '暂无'}
              </span>
            )}
          </div>
          <div className="la-drawer-meta-grid">
            <div className="la-drawer-kv" data-testid="header-as-of">
              <span>source_as_of</span>
              <span className="la-num">{envelope.as_of ?? '暂无'}</span>
            </div>
            <div className="la-drawer-kv" data-testid="header-decision-cutoff">
              <span>decision_cutoff</span>
              <strong>{DECISION_CUTOFF_EMPTY_TEXT}</strong>
            </div>
            <div className="la-drawer-kv" data-testid="header-source-snapshot-hash">
              <span>source_snapshot_hash</span>
              <span className="la-num" title={envelope.source_snapshot_hash ?? undefined}>
                {envelope.source_snapshot_hash ?? 'null（严格空值）'}
              </span>
            </div>
            <div className="la-drawer-kv" data-testid="header-bar-data-hash">
              <span>bar_data_hash</span>
              <span className="la-num" title={envelope.bar_data_hash ?? undefined}>
                {envelope.bar_data_hash ?? 'null（严格空值）'}
              </span>
            </div>
          </div>

          {/* 顶部 2 行排雷速览条：与正文详细栏共用同一 derivedFacts 与 redlistGate */}
          <div className="la-drawer-risk-strip" data-testid="drawer-risk-summary-strip">
            <div
              className="la-drawer-risk-strip-row"
              data-testid="risk-strip-row-facts"
              data-fact-ids={factIdsAttr}
              data-evidence-status={derivedFacts.evidence_status}
            >
              排雷速览 1/2 · 关联证据因子 {derivedFacts.fact_ids.length} 项 · 证据标识状态：
              {derivedFacts.evidence_status === 'available' ? '可派生（available）' : '不可用（unavailable）'}
            </div>
            <div
              className="la-drawer-risk-strip-row"
              data-testid="risk-strip-row-redlist"
              data-redlist-status={headerRedlistGate.state.redlist_status}
            >
              排雷速览 2/2 · 红榜状态：{REDLIST_STATUS_LABELS[headerRedlistGate.state.redlist_status]}（{headerRedlistGate.state.redlist_status}）
              {' · '}
              {headerRedlistGate.state.redlist_stale
                ? `已过期（${headerRedlistGate.state.redlist_stale_reason ?? '无原因码'}）`
                : '未标记过期'}
            </div>
          </div>
        </section>

        <div className="la-drawer-body-grid">
          {/* 锁定顺序 2：左催化证据 */}
          <section className="la-drawer-col-section" aria-label="左栏催化与事件证据" data-testid="drawer-left-catalyst" data-layout-section="catalyst">
            <h3 className="la-drawer-section-title">催化与事件证据（纯只读）</h3>
            {derivedFacts.evidence_status === 'available' ? (
              <ul className="la-drawer-evidence-list" data-testid="drawer-evidence-list">
                {matchedEvidenceRefs.map((ref, idx) => {
                  const id = (typeof ref.uid === 'string' && ref.uid) || (typeof ref.id === 'string' && ref.id) || ''
                  const title = typeof ref.title === 'string' && ref.title.trim()
                    ? ref.title
                    : typeof ref.summary === 'string' && ref.summary.trim()
                      ? ref.summary
                      : typeof ref.reason === 'string' && ref.reason.trim()
                        ? ref.reason
                        : '已核验引用标识（只读）'
                  return (
                    <li key={`${id}-${idx}`} className="la-drawer-evidence-item">
                      <span className="la-drawer-evidence-id la-num">{id}</span>
                      <span className="la-drawer-evidence-title">{title}</span>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <LaStatePlaceholder kind="unavailable" detail="暂无关联催化证据" />
            )}

            <div
              className="la-drawer-fact-detail"
              data-testid="drawer-fact-ids-detail"
              data-fact-ids={factIdsAttr}
              data-evidence-status={derivedFacts.evidence_status}
            >
              <strong>正文排雷与证据明细（同源）</strong>
              <div className="la-drawer-hint">
                证据状态：{derivedFacts.evidence_status === 'available' ? '可派生（available）' : '不可用（unavailable）'}
              </div>
              {derivedFacts.fact_ids.length > 0 ? (
                <ul className="la-drawer-fact-list">
                  {derivedFacts.fact_ids.map(fid => <li key={fid} className="la-num" data-fact-id={fid}>{fid}</li>)}
                </ul>
              ) : (
                <div className="la-drawer-hint">fact_ids：暂无稳定证据标识（不从序号或哈希伪造）</div>
              )}
            </div>

            <div className="la-drawer-a2-slot" data-testid="a2-reaction-slot" data-a2-lit="false" data-status="unavailable">
              <LaStatePlaceholder kind="unavailable" detail="A2 事件-盘面反应插槽（未点亮静态占位，未满 20 日观察窗）" />
            </div>
          </section>

          {/* 锁定顺序 3：右双层排雷与三步护栏 */}
          <div className="la-drawer-col-right" data-testid="drawer-right-column" data-layout-section="risk-and-guard">
            <section aria-label="公告与监管层" data-testid="risk-announcement-section" data-status="unavailable" className="la-drawer-col-section">
              <h3 className="la-drawer-section-title">公告与监管层</h3>
              <LaStatePlaceholder kind="unavailable" detail={ANNOUNCEMENT_RISK_EMPTY_TEXT} />
            </section>

            <section aria-label="盘面与异动层" data-testid="risk-market-section" className="la-drawer-col-section">
              <h3 className="la-drawer-section-title">盘面与异动层（只读 · 双源独立降级）</h3>

              {/* 盘中异动子区块：独立错误状态 + 日期隔离 */}
              <div className="la-drawer-step-block" data-testid="intraday-sub-block">
                <strong>盘中异动</strong>
                <div className="la-drawer-hint" data-testid="intraday-cache-date">
                  盘中异动数据日期：{marketRisk?.cache_date ?? '暂无'}
                </div>
                {loaded.status === 'loading' ? (
                  <LaStatePlaceholder kind="loading" detail="正在读取盘中异动只读数据" />
                ) : loaded.status === 'error' ? (
                  <LaStatePlaceholder kind="offline" detail="盘中异动请求未成功，未展示替代数值" />
                ) : marketRisk && marketRisk.status !== 'ok' ? (
                  <LaStatePlaceholder
                    kind={panelErrorKind(marketRisk.status)}
                    detail={marketRisk.status === 'forbidden' ? '当前账号无权查看盘中异动数据' : '盘中异动数据不可用，未做补零或乐观推断'}
                  />
                ) : marketRisk ? (
                  intradayCrossDateHidden ? (
                    <div className="la-drawer-hint la-drawer-tag-warn" data-testid="intraday-date-mismatch-notice" data-cross-date-hidden="true">
                      历史/严格时点视图下已隐藏非目标日期（{envelope.as_of ?? '暂无'}）或缺失日期的盘中异动（实际日期 {marketRisk.cache_date ?? '暂无'}），避免跨时点混用
                    </div>
                  ) : marketRisk.items.length > 0 ? (
                    <ul className="la-drawer-evidence-list" data-testid="market-intraday-list">
                      {marketRisk.items.map(item => (
                        <li key={item.symbol} className="la-drawer-evidence-item">
                          <span>{item.name || item.symbol}</span>
                          <span className="la-num">{item.symbol}</span>
                          <span className="la-drawer-tag-neutral">
                            {Array.isArray(item.signals) ? item.signals.map(s => INTRADAY_SIGNAL_LABELS[s] ?? '异动记录').join('、') : '异动记录'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <LaStatePlaceholder kind="empty" detail="当前标的暂无已返回的盘中异动记录" />
                  )
                ) : null}
              </div>

              {/* 龙虎榜子区块：独立状态渲染，不受盘中异动 403 影响 */}
              <div className="la-drawer-dragon-tiger la-drawer-step-block" data-testid="dragon-tiger-sub-block">
                <strong>龙虎榜（官方只读口径）</strong>
                <div className="la-drawer-hint" data-testid="dragon-tiger-trade-date">
                  龙虎榜交易日期：{marketRisk?.dragonTigerTradeDate ?? '暂无'}
                </div>
                {loaded.status === 'loading' ? (
                  <LaStatePlaceholder kind="loading" detail="正在读取龙虎榜只读数据" />
                ) : loaded.status === 'error' ? (
                  <LaStatePlaceholder kind="unavailable" detail="龙虎榜数据暂不可用，未做推测填充" />
                ) : !marketRisk || marketRisk.dragonTigerStatus === 'source_unavailable' ? (
                  <div className="la-drawer-hint">龙虎榜只读数据源暂不可用，未做推测填充</div>
                ) : marketRisk.dragonTigerStatus !== 'ok' ? (
                  <LaStatePlaceholder
                    kind={panelErrorKind(marketRisk.dragonTigerStatus)}
                    detail="龙虎榜只读数据暂不可用，未做推测填充"
                  />
                ) : (
                  <>
                    {dragonFallbackOrMismatch && (
                      <div className="la-drawer-hint la-drawer-tag-warn" data-testid="dragon-tiger-fallback-banner">
                        回退交易日：{marketRisk.dragonTigerTradeDate ?? '暂无'}（非目标日期 {envelope.as_of ?? '暂无'}）
                      </div>
                    )}
                    {marketRisk.dragonTigerItems.length === 0 ? (
                      <div className="la-drawer-hint">未匹配到当前标的的龙虎榜记录</div>
                    ) : (
                      <ul className="la-drawer-evidence-list" data-testid="dragon-tiger-list">
                        {marketRisk.dragonTigerItems.slice(0, 10).map((item, i) => {
                          const rec = item as unknown as Record<string, unknown>
                          const label = typeof rec.name === 'string' ? rec.name : envelope.symbol ?? ''
                          const code = [rec.thscode, rec.ticker, rec.symbol, rec.code]
                            .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? envelope.symbol ?? '暂无'
                          return (
                            <li key={`${code}-${i}`} className="la-drawer-evidence-item" data-testid="dragon-tiger-item">
                              <span>{label}</span><span className="la-num">{code}</span>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </>
                )}
              </div>
            </section>

            <section aria-label="B-02 图表定位只读插槽" className="la-drawer-col-section">
              <h3 className="la-drawer-section-title">图表定位联动（纯只读挂点）</h3>
              {session.input.chartNavigationSlot && envelope.source_snapshot_hash !== null ? (
                <div data-testid="chart-navigation-slot">{session.input.chartNavigationSlot}</div>
              ) : (
                <div data-testid="chart-navigation-slot" data-status="unavailable">
                  <LaStatePlaceholder kind="unavailable" detail="图表定位暂不可用（未接定位契约或 source_snapshot_hash 缺失）" />
                </div>
              )}
            </section>

            <DecisionStepsFlow
              session={session}
              loaded={loaded}
              redlistOverride={resolvedRedlist}
              now={now}
              confirmOpen={confirmOpen}
              setConfirmOpen={setConfirmOpen}
              onLiveMessage={setLiveMessage}
            />
          </div>
        </div>
      </aside>
    </div>
  )

  const target = overlay?.overlayContainer ?? document.body
  return createPortal(content, target)
}

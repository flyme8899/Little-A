/**
 * V9-S3a 新版基金中心 · 盘后日频版（默认严格 OFF，纯只读，与 `FundFlow.tsx` 完全隔离）。
 *
 * - OFF 态访问 `/etf`：返回 `<Navigate to="/fund-flow" replace />`（0 循环、0 `/api/etf-center/*` 请求）。
 * - 四页签手动激活（方向键移焦点、Home/End、Enter/Space 激活后才挂载查询面板发请求），URL 同步 `?tab=`。
 * - 对比已选代码由页面级持有，跨页签/跨分页保留；OFF→ON 交叉开关时按独立 flag 守卫。
 */
import { useRef, useState, type KeyboardEvent } from 'react'
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom'
import { cn } from '@/lib/cn'
import { useContext } from 'react'
import { UiV9LocalStoreContext, useEtfCenterFlag, type KVStoreLike } from '@/lib/uiV9Flags'
import { useUxDerivedSubFlagEnabled } from '@/lib/uxMasterPreviewFlag'
import { addSymbolToSelection } from '@/lib/etfCenterUtils'
import { EtfRankingTab } from '@/components/etf/EtfRankingTab'
import { EtfActivityTab } from '@/components/etf/EtfActivityTab'
import { EtfCompareTab } from '@/components/etf/EtfCompareTab'
import { EtfCoverageTab } from '@/components/etf/EtfCoverageTab'
import { EtfMethodologyDialog } from '@/components/etf/EtfMethodologyDialog'

export const ETF_TABS = [
  { key: 'ranking', full: '全景排行', short: '排行' },
  { key: 'hot', full: '日频活跃度', short: '活跃度' },
  { key: 'compare', full: '对比与组合', short: '对比' },
  { key: 'coverage', full: '数据覆盖', short: '覆盖' },
] as const

export type EtfTabKey = (typeof ETF_TABS)[number]['key']

function validTab(raw: string | null): EtfTabKey {
  return ETF_TABS.some(t => t.key === raw) ? (raw as EtfTabKey) : 'ranking'
}

export function EtfCenterPage({ localStore }: { localStore?: KVStoreLike | null } = {}) {
  const ctxStore = useContext(UiV9LocalStoreContext)
  const flagStore = localStore !== undefined ? localStore : ctxStore
  const flagBase = useEtfCenterFlag(flagStore)
  const etfDerivedEnabled = useUxDerivedSubFlagEnabled('etfCenter', flagBase.enabled, flagStore)
  const flag = { ...flagBase, enabled: etfDerivedEnabled }

  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const activeTab = validTab(searchParams.get('tab'))
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const [focusTab, setFocusTab] = useState<EtfTabKey>(activeTab)

  const [selectedCodes, setSelectedCodes] = useState<string[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [methodologyOpen, setMethodologyOpen] = useState(false)
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false)

  // OFF 态：单次重定向回 /fund-flow（在挂载任何查询页签之前返回，0 请求）
  if (!flag.enabled) {
    return <Navigate to="/fund-flow" replace />
  }

  const activateTab = (key: EtfTabKey) => {
    const next = new URLSearchParams(searchParams)
    if (key === 'ranking') next.delete('tab')
    else next.set('tab', key)
    setSearchParams(next, { replace: false })
    setFocusTab(key)
    setMobileMoreOpen(false)
  }

  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let targetIdx: number | null = null
    if (e.key === 'ArrowRight') targetIdx = (idx + 1) % ETF_TABS.length
    else if (e.key === 'ArrowLeft') targetIdx = (idx - 1 + ETF_TABS.length) % ETF_TABS.length
    else if (e.key === 'Home') targetIdx = 0
    else if (e.key === 'End') targetIdx = ETF_TABS.length - 1
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      activateTab(ETF_TABS[idx].key)
      return
    }
    if (targetIdx !== null) {
      e.preventDefault()
      const t = ETF_TABS[targetIdx].key
      setFocusTab(t)
      tabRefs.current[t]?.focus()
    }
  }

  const toggleCompareCode = (code: string) => {
    if (selectedCodes.includes(code)) {
      setSelectedCodes(prev => prev.filter(c => c !== code))
      return
    }
    const r = addSymbolToSelection(selectedCodes, code, 8)
    if (r.limitExceeded) {
      setNotice(`最多 8 只，第 9 只 ${code} 未加入对比（已保留原 8 只）`)
    } else if (r.added) {
      setSelectedCodes(r.next)
      setNotice(null)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-base text-foreground">
      {/* 页头 */}
      <header className="border-b border-border px-4 py-3 md:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold md:text-lg">ETF 中心 · 盘后日频</h1>
            <p className="mt-0.5 text-[11px] text-muted">
              盘后日频数据 · 三套来源独立分列{flag.localStorageUnavailable ? <span className="text-warning"> · 当前仅本标签页生效（本地存储不可用）</span> : null}
            </p>
          </div>

          {/* 桌面快捷区 */}
          <div className="hidden flex-wrap items-center gap-2 md:flex">
            {flag.isUrlPreview && (
              <button
                type="button"
                data-testid="etf-keep-on-device-btn"
                onClick={flag.enableEtfCenter}
                className="min-h-[44px] rounded-btn border border-accent/40 bg-accent/10 px-3 text-xs font-medium text-accent hover:bg-accent/20"
              >
                保持开启（本设备）
              </button>
            )}
            <button type="button" onClick={() => setMethodologyOpen(true)} className="min-h-[44px] rounded-btn border border-border px-3 text-xs text-secondary hover:text-foreground">数据口径</button>
            <Link to="/fund-flow" className="flex min-h-[44px] items-center rounded-btn border border-border px-3 text-xs text-secondary hover:text-foreground">份额与资金 ↗</Link>
            <Link to="/dsa?section=etf" className="flex min-h-[44px] items-center rounded-btn border border-border px-3 text-xs text-secondary hover:text-foreground">ETF 轮动 ↗</Link>
            <button
              type="button"
              data-testid="etf-center-close-btn"
              onClick={flag.disableEtfCenter}
              className="min-h-[44px] rounded-btn border border-border px-3 text-xs text-muted hover:text-foreground"
            >
              关闭 ETF 中心（回退原入口）
            </button>
          </div>

          {/* 移动端「更多操作」菜单 */}
          <div className="relative md:hidden">
            <button
              type="button"
              aria-expanded={mobileMoreOpen}
              onClick={() => setMobileMoreOpen(v => !v)}
              className="min-h-[44px] rounded-btn border border-border px-3 text-xs text-secondary"
            >
              更多操作
            </button>
            {mobileMoreOpen && (
              <div className="absolute right-0 z-30 mt-1 flex w-56 flex-col gap-1 rounded-card border border-border bg-surface p-2 shadow-lg" data-testid="mobile-more-menu">
                {flag.isUrlPreview && (
                  <button type="button" onClick={() => { flag.enableEtfCenter(); setMobileMoreOpen(false) }} className="min-h-[44px] rounded px-2 text-left text-xs text-accent">保持开启（本设备）</button>
                )}
                <button type="button" onClick={() => { setMethodologyOpen(true); setMobileMoreOpen(false) }} className="min-h-[44px] rounded px-2 text-left text-xs">数据口径</button>
                <Link to="/fund-flow" onClick={() => setMobileMoreOpen(false)} className="flex min-h-[44px] items-center rounded px-2 text-xs">份额与资金 ↗</Link>
                <Link to="/dsa?section=etf" onClick={() => setMobileMoreOpen(false)} className="flex min-h-[44px] items-center rounded px-2 text-xs">ETF 轮动 ↗</Link>
                <button
                  type="button"
                  data-testid="etf-center-close-btn-mobile"
                  onClick={flag.disableEtfCenter}
                  className="min-h-[44px] rounded px-2 text-left text-xs text-muted"
                >
                  关闭 ETF 中心（回退原入口）
                </button>
              </div>
            )}
          </div>
        </div>

        {/* 四页签（手动激活，移动短签/桌面全称） */}
        <div role="tablist" aria-label="ETF 中心功能页签" className="mt-2 grid grid-cols-4 gap-1 md:flex md:gap-2">
          {ETF_TABS.map((t, idx) => {
            const selected = activeTab === t.key
            return (
              <button
                key={t.key}
                ref={el => { tabRefs.current[t.key] = el }}
                role="tab"
                id={`etf-tab-${t.key}`}
                aria-selected={selected}
                aria-controls={`etf-panel-${t.key}`}
                tabIndex={selected || focusTab === t.key ? 0 : -1}
                onKeyDown={e => onTabKeyDown(e, idx)}
                onClick={() => activateTab(t.key)}
                className={cn(
                  'min-h-[44px] rounded-btn border px-2 text-xs font-medium transition-colors motion-reduce:transition-none',
                  selected ? 'border-accent bg-accent/10 text-accent' : 'border-border text-muted hover:text-foreground',
                )}
              >
                <span className="hidden md:inline">{t.full}</span>
                <span className="md:hidden">{t.short}</span>
              </button>
            )
          })}
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto px-3 pb-24 pt-3 md:px-5 md:pb-6" data-testid="etf-center-body">
        {notice && <div role="status" className="mb-2 rounded border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning">{notice}</div>}
        <div className="mb-2 text-sm font-semibold">{ETF_TABS.find(t => t.key === activeTab)?.full}</div>
        <div role="tabpanel" id={`etf-panel-${activeTab}`} aria-labelledby={`etf-tab-${activeTab}`}>
          {activeTab === 'ranking' && <EtfRankingTab selectedCodes={selectedCodes} onToggleCompare={toggleCompareCode} />}
          {activeTab === 'hot' && <EtfActivityTab />}
          {activeTab === 'compare' && <EtfCompareTab selectedCodes={selectedCodes} onChangeCodes={setSelectedCodes} />}
          {activeTab === 'coverage' && <EtfCoverageTab />}
        </div>
      </main>

      {methodologyOpen && <EtfMethodologyDialog onClose={() => setMethodologyOpen(false)} />}
      <span className="sr-only">{location.pathname}</span>
    </div>
  )
}


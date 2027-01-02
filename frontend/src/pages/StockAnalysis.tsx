import { useState, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, type UseQueryOptions } from '@tanstack/react-query'
import { Sparkles, LineChart, History as HistoryIcon, Loader2, ExternalLink, Bell, AlertTriangle } from 'lucide-react'
import { PageHeader } from '@/components/PageHeader'
import { EmptyState } from '@/components/EmptyState'
import { StockFinancialSearch } from '@/components/financials/StockFinancialSearch'
import { StockPreviewDialog } from '@/components/StockPreviewDialog'
import { LastStockChip } from '@/components/LastStockChip'
import { AnalysisKChart, type PriceLevel, type LevelType } from '@/components/stock-analysis/AnalysisKChart'
import { StockIntradayChart } from '@/components/StockIntradayChart'
import { TradeMarksOverlay } from '@/components/trade-marks/TradeMarksPanel'
import { PriceAlertDialog } from '@/components/stock-analysis/PriceAlertDialog'
import { api, type ImaResearchReport, type KlineRow, type ResearchReport, type StockLevels } from '@/lib/api'
import { useLastStock } from '@/lib/useLastStock'
import { QK } from '@/lib/queryKeys'
import { toast } from '@/components/Toast'
import { klineDailyQueryOptions } from '@/lib/kline'
import { useUx1cChartWorkspaceFlag } from '@/lib/ux1cChartWorkspaceFlag'
import { getRawStorageItem, trySetRawStorageItem } from '@/lib/storage'
import type { KVStoreLike } from '@/lib/chartV9Flag'
import { Ux1cPageWorkspaceAdapter } from '@/components/chartWorkspace/Ux1cPageWorkspaceAdapter'
import { useUx1cPageWorkspaceEntry } from '@/components/chartWorkspace/ux1cPageWorkspaceEntry'
import {
  extractUx1cHttpErrorDetail,
  resolveUx1cBypassChartState,
  truncateUx1cBypassRowsAtAsOf,
  ux1cBypassLiveDailyRange,
  ux1cBypassTodayCst,
  type Ux1cBypassResolver,
} from '@/lib/ux1cBypassChartState'
import {
  startAnalysis, findTodayReport, useHistoryReports,
  deleteReport, openHistoryReport, loadHistory,
} from '@/lib/stockAnalysisStore'

/** UX-1C 图表工作区开关的本地存储适配器（经 @/lib/storage 集中封装；仅 ON 门内 hook 才读取） */
const chartWorkspaceStore: KVStoreLike = {
  getItem: (key) => getRawStorageItem(key),
  setItem: (key, value) => { trySetRawStorageItem(key, value) },
}

/**
 * 个股分析页 —— 日 K + 关键价位(压力/支撑/密集区/枢轴/前高前低)+ AI 四维分析。
 *
 * 与财务分析页的区别:
 *  - 以【行情 + 关键价位】为视觉主体(专用日 K 图表,不复用个股对话框图表)
 *  - AI 分析输出客观技术状态与风险提示(非买卖建议、非财务质量评级)
 *  - 报告胶囊用蓝色系,与财务分析(紫色)并存
 */
export function StockAnalysis() {
  const location = useLocation()
  // PR-UX4-4 顶层入口门：chart 工作区 URL 参数 / ?ux_preview=1 / 有效存储预览记录任一命中才进入
  // WorkspaceGate；默认 OFF（无任何入口）不挂载开关 hook（0 chart 键读取、0 存储写入、0 新挂载、0 额外请求）
  const enterWorkspaceGate = useUx1cPageWorkspaceEntry(location.search)
  if (!enterWorkspaceGate) return <StockAnalysisPage workspaceSearch={null} />
  return <StockAnalysisWorkspaceGate search={location.search} />
}

function StockAnalysisWorkspaceGate({ search }: { search: string }) {
  const flag = useUx1cChartWorkspaceFlag(chartWorkspaceStore)
  return <StockAnalysisPage workspaceSearch={flag.enabled ? search : null} />
}

function StockAnalysisPage({ workspaceSearch }: { workspaceSearch: string | null }) {
  const location = useLocation()
  const navigate = useNavigate()
  // UX-1C 工作区 ON：本页内旧个股详情弹窗（StockPanel/StockDailyKChart 旧旁路）与旧分钟子图
  // （StockIntradayChart 的 klineMinuteQueryOptions 旁路）均无法在严格白名单内透传 chartState，
  // 故 ON 态在本页本地停用（fail-closed，0 隐藏旁路请求）；默认 OFF 100% 原样。
  const workspaceMode = workspaceSearch !== null
  // 工作区 ON 时以 URL symbol 为初始标的（适配器会把工作区切票结果写回 URL，刷新/回退可恢复）
  const [symbol, setSymbol] = useState<string>(() => (
    workspaceSearch !== null ? (new URLSearchParams(workspaceSearch).get('symbol') ?? '').trim() : ''
  ))
  // PR-UX4-4 R3：股票名称与对应 symbol 绑定存储，杜绝任何路径的「代码-名称」错配（P2-1）
  const [nameFor, setNameFor] = useState<{ symbol: string; name: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const [confirmReport, setConfirmReport] = useState<{ id: string; created_at: string; focus: string } | null>(null)
  const [previewSymbol, setPreviewSymbol] = useState<string | null>(null)
  const [showPriceAlerts, setShowPriceAlerts] = useState(false)
  const { last: lastStock, remember: rememberStock } = useLastStock('stock-analysis')
  // PR-UX4-4 R2：URL symbol 为唯一渲染键（外部切票立即生效，不与 URL 回写互相覆盖）；
  // URL 暂无 symbol 时回落到页面状态（自选首只恢复 / 顶部搜索选中当帧即可渲染，等 URL 落定后由 URL 接管）。
  const urlSymbol = workspaceSearch !== null
    ? (new URLSearchParams(workspaceSearch).get('symbol') ?? '').trim()
    : ''
  const activeSymbol = workspaceMode ? (urlSymbol || symbol) : symbol
  // 仅当名称记录的 symbol 与当前 activeSymbol 严格一致才使用该名称；否则回落 lastStock（同样按 symbol 校验），再无则空串。
  const boundName = nameFor?.symbol === activeSymbol
    ? nameFor.name
    : (lastStock?.symbol === activeSymbol ? lastStock.name : '')
  // ON 态预览弹窗同样走真实收敛：为当前预览标的解析 chart_state_v1（纯内存、0 请求），
  // strict_pit / 非法状态由弹窗内 StockPanel → 图表本地 fail-closed（0 发 K 线 HTTP）。
  const previewResolver = useMemo(
    () => workspaceSearch !== null && previewSymbol !== null
      ? resolveUx1cBypassChartState({ search: workspaceSearch, symbol: previewSymbol, todayCst: ux1cBypassTodayCst() })
      : null,
    [workspaceSearch, previewSymbol],
  )

  // 进入页面立即加载历史报告(供右侧常驻列表)。store 内部有 historyLoaded 去重, 重复调用安全。
  useEffect(() => { loadHistory() }, [])

  // 自动恢复上次选中的股票(切走再回来不丢)。useLastStock 的 last 来自 localStorage, 同步可用。
  useEffect(() => {
    if (!symbol && lastStock) {
      setSymbol(lastStock.symbol)
      setNameFor({ symbol: lastStock.symbol, name: lastStock.name })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 工作区 ON：URL symbol 变化（浏览器前进后退 / 页面外链）同步到页面状态（单向同步，绝不反向写 URL）；
  // 名称同步按新 symbol 重新绑定/清空，绝不把旧股名带到新代码上。
  useEffect(() => {
    if (workspaceSearch === null) return
    if (!urlSymbol) return
    if (urlSymbol !== symbol) setSymbol(urlSymbol)
    setNameFor(prev => {
      if (prev?.symbol === urlSymbol) return prev
      if (lastStock?.symbol === urlSymbol) return { symbol: urlSymbol, name: lastStock.name }
      return prev === null ? prev : null
    })
  }, [workspaceSearch, urlSymbol, symbol, lastStock?.symbol, lastStock?.name])

  /** 页面自身发起切票（顶部搜索 / 上次查看 / 自选引导）：同一事件内写状态 + 收敛 URL symbol（保留其余参数）。 */
  const onSelect = (sym: string, nm: string) => {
    setSymbol(sym)
    setNameFor({ symbol: sym, name: nm })
    setConfirmReport(null)
    setShowPriceAlerts(false)
    rememberStock(sym, nm)
    if (workspaceSearch !== null) {
      const params = new URLSearchParams(location.search)
      if ((params.get('symbol') ?? '').trim() !== sym) {
        params.set('symbol', sym)
        const qs = params.toString()
        navigate(
          { pathname: location.pathname, search: qs ? `?${qs}` : '', hash: location.hash },
          { replace: true },
        )
      }
    }
  }

  /** 适配器内工作区切票回调：URL 由适配器同事务写回，这里只同步页面状态，避免用旧 location 二次覆盖 URL。 */
  const onWorkspaceSelectSymbol = (sym: string) => {
    const stockName = sym === lastStock?.symbol ? lastStock.name : ''
    setNameFor(stockName ? { symbol: sym, name: stockName } : null)
    setConfirmReport(null)
    setShowPriceAlerts(false)
    setSymbol(sym)
    rememberStock(sym, stockName)
  }

  const handleAnalyze = async () => {
    if (!activeSymbol || checking) return
    setChecking(true)
    try {
      // 当日已分析过 → 二次确认(查看今日报告 / 重新分析)
      const today = await findTodayReport(activeSymbol)
      if (today) {
        setConfirmReport({ id: today.id, created_at: today.created_at, focus: today.focus })
      } else {
        await doAnalysis()
      }
    } catch {
      await doAnalysis()
    } finally {
      setChecking(false)
    }
  }

  const doAnalysis = async () => {
    const r = await startAnalysis(activeSymbol, boundName)
    if (r.error) toast(r.error, 'error')
  }

  return (
    <>
      <PageHeader
        title="个股分析"
        subtitle="日 K · 关键价位 · AI 四维分析(技术 / 基本面 / 财务 / 消息面)"
        right={
          <div className="flex items-center gap-2">
            <LastStockChip stock={lastStock} onSelect={onSelect} />
          </div>
        }
      />

      <div className={workspaceMode ? 'w-full px-4 lg:px-8 py-6 space-y-6' : 'w-full px-8 py-6 space-y-6'}>
        {/* 搜索栏 */}
        <div className={workspaceMode ? 'flex flex-wrap items-center gap-3' : 'flex items-center gap-3'}>
          <div className={workspaceMode ? 'w-full max-w-72 min-w-0' : 'w-72'}>
            <StockFinancialSearch onSelect={onSelect} assetTypes="stock,index" />
          </div>
          {activeSymbol && (
            <>
              <button
                onClick={() => setPreviewSymbol(activeSymbol)}
                title="查看个股日 K 详情"
                className="group flex items-center gap-2 text-sm rounded-md px-1.5 py-0.5 -mx-1.5 hover:bg-elevated transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <span className="text-foreground font-medium group-hover:text-sky-300 transition-colors">{boundName || activeSymbol}</span>
                <span className="text-[10px] font-mono text-muted">{activeSymbol}</span>
                <ExternalLink className="h-3 w-3 text-muted opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
              <button
                onClick={handleAnalyze}
                disabled={checking}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn bg-gradient-to-r from-sky-500/25 to-blue-500/15 border border-sky-400/30 text-sky-300 text-xs font-medium hover:from-sky-500/35 hover:to-blue-500/25 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                AI 个股分析
              </button>
              <button
                onClick={() => setShowPriceAlerts(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn border border-sky-400/25 bg-sky-400/[0.08] text-sky-300 text-xs font-medium hover:border-sky-400/40 hover:bg-sky-400/[0.12] transition-all"
                title="设置价格点位提醒"
              >
                <Bell className="h-3.5 w-3.5" />
                点位提醒
              </button>
            </>
          )}
        </div>

        {/* 主体:左侧当前个股看板 + 右侧常驻历史报告 */}
        <div className={workspaceMode ? 'grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_288px] gap-6 items-start' : 'grid grid-cols-[1fr_288px] gap-6 items-start'}>
          <div className="min-w-0">
            {!activeSymbol ? (
              workspaceMode ? (
                // 工作区 ON 且尚无当前标的（新会话无 lastStock）：从自选首只自动恢复，失败才落空态
                <StockAnalysisWorkspaceNoSymbol workspaceSearch={workspaceSearch} onPick={(sym) => onSelect(sym, '')} />
              ) : (
                <EmptyState
                  icon={LineChart}
                  title="选择一只股票开始分析"
                  hint="搜索代码或名称,查看日 K 与关键价位,并可让 AI 进行技术面 / 基本面 / 财务面 / 消息面四维综合分析。"
                />
              )
            ) : (
              <StockAnalysisBoard
                symbol={activeSymbol}
                workspaceSearch={workspaceSearch}
                recentSymbol={lastStock?.symbol ?? null}
                onSelectSymbol={onWorkspaceSelectSymbol}
              />
            )}
          </div>
          <HistorySidebar />
        </div>
      </div>

      {/* 二次确认:已有历史报告 */}
      {confirmReport && (
        <ConfirmModal
          report={confirmReport}
          onView={() => { openHistoryReport(confirmReport.id); setConfirmReport(null) }}
          onRedo={async () => { setConfirmReport(null); await doAnalysis() }}
          onClose={() => setConfirmReport(null)}
        />
      )}

      {/* 个股日 K 详情对话框(点击名称/代码打开；ON 态透传收敛上下文，strict_pit/非法状态由内部 fail-closed) */}
      <StockPreviewDialog
        symbol={previewSymbol}
        name={previewSymbol === activeSymbol && boundName ? boundName : undefined}
        triggerInfo={null}
        ux1cContext={workspaceMode ? previewResolver : null}
        onClose={() => setPreviewSymbol(null)}
      />

      {showPriceAlerts && activeSymbol && (
        <PriceAlertDialog
          key={activeSymbol}
          symbol={activeSymbol}
          name={boundName}
          onClose={() => setShowPriceAlerts(false)}
        />
      )}
    </>
  )
}

// ===== 分析看板:日 K + 关键价位 =====
interface StockAnalysisDailyData {
  symbol?: string
  name?: string
  rows?: readonly KlineRow[]
  source?: string
}

function StockAnalysisBoard({
  symbol,
  workspaceSearch,
  recentSymbol,
  onSelectSymbol,
}: {
  symbol: string
  workspaceSearch: string | null
  recentSymbol?: string | null
  onSelectSymbol?: (symbol: string) => void
}) {
  // 默认 OFF（物理四零）：100% 既有渲染与请求路径，不挂载适配器 / 工作区
  if (workspaceSearch === null) {
    return <StockAnalysisBoardLive symbol={symbol} resolver={null} />
  }
  return (
    <StockAnalysisWorkspaceBoard
      symbol={symbol}
      workspaceSearch={workspaceSearch}
      recentSymbol={recentSymbol ?? null}
      onSelectSymbol={onSelectSymbol}
    />
  )
}

/** 工作区 ON 分支：页面层 R2 fail-closed 门控 + 共用挂载适配器（单实例互切）。 */
function StockAnalysisWorkspaceBoard({
  symbol,
  workspaceSearch,
  recentSymbol,
  onSelectSymbol,
}: {
  symbol: string
  workspaceSearch: string
  recentSymbol: string | null
  onSelectSymbol?: (symbol: string) => void
}) {
  const resolver = resolveUx1cBypassChartState({ search: workspaceSearch, symbol, todayCst: ux1cBypassTodayCst() })
  const symbols = useStockAnalysisWorkspaceSymbols(symbol, recentSymbol, resolver.state === 'ready')

  // ON 态非法 chart_state_v1 / strict_pit / 非日 K 周期：本地拦截，0 发 K 线 HTTP，原样中文错态
  // （两视图统一 fail-closed；canonical context 仍由适配器单事务同步，便于后续血缘检查器同帧读到真值）
  if (resolver.state !== 'ready') {
    return (
      <div data-ux1c-bypass="stock-analysis" data-ux1c-bypass-state={resolver.state}>
        <Ux1cPageWorkspaceAdapter
          route="/stock-analysis"
          symbols={symbols}
          activeSymbol={symbol}
          onSelectSymbol={onSelectSymbol}
          asOf={resolver.asOf}
          shareAsofMode={resolver.chartState?.share_asof_mode ?? null}
          adjustment={resolver.chartState?.adjustment ?? 'none'}
          strictPit={resolver.state === 'strict_pit_blocked'}
          sourceSnapshotHash={resolver.chartState?.source_snapshot_hash ?? null}
          gateBlocked
          gateFallback={<StockAnalysisBlockedState resolver={resolver} />}
          renderClassic={() => <StockAnalysisBlockedState resolver={resolver} />}
        />
      </div>
    )
  }
  return (
    <Ux1cPageWorkspaceAdapter
      route="/stock-analysis"
      symbols={symbols}
      activeSymbol={symbol}
      onSelectSymbol={onSelectSymbol}
      asOf={resolver.asOf}
      shareAsofMode={resolver.chartState?.share_asof_mode ?? null}
      adjustment={resolver.chartState?.adjustment ?? 'none'}
      sourceSnapshotHash={resolver.chartState?.source_snapshot_hash ?? null}
      renderClassic={() => <StockAnalysisBoardLive symbol={symbol} resolver={resolver} />}
    />
  )
}

/** 无标的自选引导里用的占位标的（仅用于探测 URL 参数是否非法/阻断，绝不进入渲染 / 请求）。 */
const UX1C_NO_SYMBOL_PLACEHOLDER = '000000.SH'

/**
 * 工作区 ON 且无当前标的：
 * - URL 的 as_of / interval / share_asof_mode / adjustment 等参数已解析为非 ready（非法/阻断）时，
 *   立即呈现拦截提示（绝不显示加载中，0 请求）；占位标的仅参与解析，不写 URL、不发请求。
 * - URL 参数合法时才进入自选首只自动恢复。
 */
function StockAnalysisWorkspaceNoSymbol({
  workspaceSearch,
  onPick,
}: {
  workspaceSearch: string
  onPick: (symbol: string) => void
}) {
  const provisional = resolveUx1cBypassChartState({
    search: workspaceSearch,
    symbol: UX1C_NO_SYMBOL_PLACEHOLDER,
    todayCst: ux1cBypassTodayCst(),
  })
  if (provisional.state !== 'ready') {
    return (
      <div data-ux1c-bypass="stock-analysis" data-ux1c-bypass-state={provisional.state}>
        <Ux1cPageWorkspaceAdapter
          route="/stock-analysis"
          symbols={[]}
          activeSymbol=""
          asOf={provisional.asOf}
          shareAsofMode={provisional.chartState?.share_asof_mode ?? null}
          adjustment={provisional.chartState?.adjustment ?? 'none'}
          strictPit={provisional.state === 'strict_pit_blocked'}
          sourceSnapshotHash={provisional.chartState?.source_snapshot_hash ?? null}
          gateBlocked
          gateFallback={<StockAnalysisBlockedState resolver={provisional} />}
          renderClassic={() => <StockAnalysisBlockedState resolver={provisional} />}
        />
      </div>
    )
  }
  return <StockAnalysisWorkspaceSymbolBootstrap onPick={onPick} />
}

/** 自选列表里第一只非空标的（纯函数，便于渲染期判定已有可恢复标的）。 */
function firstWatchlistSymbol(data: unknown): string {
  const entries = (data as { symbols?: unknown } | undefined)?.symbols
  if (!Array.isArray(entries)) return ''
  for (const entry of entries) {
    const raw = typeof entry === 'string'
      ? entry
      : (entry && typeof (entry as { symbol?: unknown }).symbol === 'string'
        ? (entry as { symbol: string }).symbol
        : '')
    const trimmed = raw.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/**
 * 工作区 ON 且无当前标的时的自选首只引导（仅 ON 分支渲染，默认 OFF 0 挂载 / 0 请求 / 0 存储写入）。
 * 自选为空或请求失败时呈现空态 Card（绝不停在加载中）。
 */
function StockAnalysisWorkspaceSymbolBootstrap({ onPick }: { onPick: (symbol: string) => void }) {
  const watchQ = useQuery({
    queryKey: QK.watchlist,
    queryFn: () => api.watchlistList(),
    staleTime: 60_000,
  })
  const picked = useMemo(() => firstWatchlistSymbol(watchQ.data), [watchQ.data])
  useEffect(() => {
    if (picked) onPick(picked)
  }, [picked, onPick])
  if (!picked && (watchQ.isSuccess || watchQ.isError)) {
    return (
      <EmptyState
        icon={LineChart}
        title="选择一只股票开始分析"
        hint="自选列表暂无可恢复的标的，请使用顶部搜索选择一只股票开始分析。"
      />
    )
  }
  return (
    <div className="flex items-center justify-center py-16 text-xs text-muted" data-testid="ux1c-workspace-symbol-bootstrap">
      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      正在从自选恢复当前标的…
    </div>
  )
}

/** 工作区 ON 的 R2 本地错态（原样中文提示 + 中性「价格 —」占位，绝不展示当前价）。 */
function StockAnalysisBlockedState({ resolver }: { resolver: Ux1cBypassResolver }) {
  return (
    <div className="space-y-4" data-ux1c-bypass="stock-analysis" data-ux1c-bypass-state={resolver.state}>
      <div
        role="alert"
        data-ux1c-chart-state={resolver.state}
        data-ux1c-chart-state-reason={resolver.reason ?? ''}
        className="rounded-card border border-border/60 bg-danger/10 px-4 py-6 text-xs leading-5 text-danger"
      >
        {resolver.messageZh}
      </div>
      {/* [R2 P2-1] 历史 strict_pit / 非法状态：绝不展示当前价，仅中性占位 */}
      <div className="flex items-baseline gap-2 px-1 text-xs text-muted" data-ux1c-price-state="unavailable">
        <span>价格</span>
        <span className="font-mono text-foreground" data-ux1c-price-source="unavailable">—</span>
      </div>
    </div>
  )
}

/**
 * 工作区标的列表：当前标的置首 + 已有自选（GET /api/watchlist）+ 最近访问（useLastStock），
 * 去重且至少含当前标的；仅在 ON 态（ready）启用查询，默认 OFF 0 额外请求。
 */
function useStockAnalysisWorkspaceSymbols(
  activeSymbol: string,
  recentSymbol: string | null,
  enabled: boolean,
): string[] {
  const watchQ = useQuery({
    queryKey: QK.watchlist,
    queryFn: () => api.watchlistList(),
    enabled,
    staleTime: 60_000,
  })
  // 「当前标的置首」在进入工作区时锚定一次：列表顺序保持稳定，避免切票时重排导致工作区行索引
  // 指向瞬时错位（单实例行上下文防串票契约）；后续自选/最近标的只追加去重。
  const leadSymbolRef = useRef<string>(activeSymbol)
  if (!leadSymbolRef.current && activeSymbol) leadSymbolRef.current = activeSymbol
  return useMemo(() => {
    const out: string[] = []
    const push = (candidate: unknown) => {
      if (typeof candidate !== 'string') return
      const sym = candidate.trim()
      if (!sym || out.includes(sym)) return
      out.push(sym)
    }
    push(leadSymbolRef.current)
    push(activeSymbol)
    push(recentSymbol)
    const entries = watchQ.data?.symbols
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry === 'string') push(entry)
        else if (entry && typeof (entry as { symbol?: unknown }).symbol === 'string') {
          push((entry as { symbol: string }).symbol)
        }
      }
    }
    return out
  }, [activeSymbol, recentSymbol, watchQ.data])
}

function StockAnalysisBoardLive({ symbol, resolver }: { symbol: string; resolver: Ux1cBypassResolver | null }) {
  // [R2 P2-1] ON 态历史视图（历史 display_compat as_of）：停用「当前关键价位」查询并改用 as_of 收盘价
  const isHistorical = resolver !== null && resolver.asOf !== null
  const wsDailyRange = resolver === null
    ? null
    : (resolver.dailyRange ?? ux1cBypassLiveDailyRange(ux1cBypassTodayCst()))
  const wsDailyOptions = resolver !== null
    && resolver.chartState !== null
    && resolver.pitContext !== null
    && wsDailyRange !== null
    ? klineDailyQueryOptions(symbol, wsDailyRange, undefined, resolver.chartState, resolver.pitContext)
    : null

  const klineOptions: UseQueryOptions<StockAnalysisDailyData> = wsDailyOptions
    ? {
        // ON 态：统一走 klineDailyQueryOptions（chartState + 四维 PIT 尾，与 PR #357/#360 同源）
        queryKey: wsDailyOptions.queryKey,
        queryFn: wsDailyOptions.queryFn,
        placeholderData: wsDailyOptions.placeholderData,
        enabled: !!symbol,
        staleTime: 60_000,
      }
    : {
        // 默认 OFF：既有查询键与行为 100% 原样（QK.kline 既有位置下标不变，chart_state 维度为 ''）
        queryKey: QK.kline(symbol, '', ''),
        queryFn: () => api.klineDaily(symbol, 250),
        enabled: !!symbol,
        staleTime: 60_000,
      }

  const kline = useQuery(klineOptions)

  const levelsQ = useQuery<StockLevels>({
    // [R2 P2-1] 历史视图用独立 inactive key（enabled=false，0 HTTP），同时避免读到实时关键价位缓存
    queryKey: isHistorical
      ? (['ux1c-bypass-inactive', 'stock-levels', symbol] as const)
      : QK.stockLevels(symbol),
    queryFn: isHistorical
      ? async (): Promise<StockLevels> => { throw new Error('UX1C_BYPASS_INACTIVE') }
      : () => api.stockAnalysisLevels(symbol, 250),
    enabled: !!symbol && !isHistorical,
    staleTime: 60_000,
  })

  const rawRows = kline.data?.rows
  const truncateAfter = resolver?.truncateAfter ?? null
  const rows = useMemo(() => {
    const base = (rawRows ?? []) as KlineRow[]
    return truncateAfter !== null ? truncateUx1cBypassRowsAtAsOf(base, truncateAfter) : base
  }, [rawRows, truncateAfter])

  let chart: ReactNode
  if (kline.isLoading) {
    chart = <div className="flex items-center justify-center py-20"><Loader2 className="h-5 w-5 animate-spin text-muted" /></div>
  } else if (kline.isError) {
    if (resolver !== null) {
      // [R2 P3-2] ON 态 422：不降级重发，原样展示后端中文 detail；无有效 detail 才回退通用中文错误
      const klineError = extractUx1cHttpErrorDetail(kline.error)
      chart = (
        <div
          role="alert"
          data-ux1c-kline-error="stock-analysis-daily"
          data-ux1c-error-status={klineError.status != null ? String(klineError.status) : ''}
          className="rounded-card border border-danger/40 bg-danger/10 px-4 py-6 text-xs leading-5 text-danger"
        >
          {klineError.detail ?? '日 K 数据加载失败'}
        </div>
      )
    } else {
      chart = (
        <EmptyState
          icon={AlertTriangle}
          title="日 K 数据加载失败"
          hint="请检查网络或数据源配置后重试。"
        />
      )
    }
  } else if (rows.length === 0) {
    chart = <EmptyState icon={LineChart} title="暂无日 K 数据" hint="该标的尚未同步日 K,请先在数据页或自选页同步。" />
  } else {
    chart = <StockAnalysisChart symbol={symbol} rows={rows} levels={levelsQ.data} resolver={resolver} />
  }

  return (
    <div className="space-y-4" data-ux1c-bypass={resolver !== null ? 'stock-analysis' : undefined} data-ux1c-bypass-state={resolver?.state}>
      {chart}
      <ResearchReports symbol={symbol} />
    </div>
  )
}

function StockAnalysisChart({
  symbol,
  rows,
  levels: levelsData,
  resolver,
}: {
  symbol: string
  rows: KlineRow[]
  levels?: StockLevels
  resolver: Ux1cBypassResolver | null
}) {
  const levels = (levelsData?.levels ?? {}) as Record<LevelType, PriceLevel[]>
  const rangeStart = String(rows[0].date).slice(0, 10)
  const rangeEnd = String(rows[rows.length - 1].date).slice(0, 10)

  // 涨跌色:最后一根 K 线收 vs 前一根收(无前日则按开收判断)
  const isHistorical = resolver !== null && resolver.asOf !== null
  const last = rows[rows.length - 1]
  const prev = rows[rows.length - 2]
  const historicalClose = last != null && Number.isFinite(Number(last.close)) ? Number(last.close) : null
  // [R2 P2-1] 历史视图价格 = 截至 as_of 截断后日 K 最后一根收盘价（无可用行 → '—'），绝不混入当前价
  const curCloseText = isHistorical
    ? (historicalClose != null ? historicalClose.toFixed(2) : '—')
    : (levelsData?.close?.toFixed(2) ?? '—')
  const isUp = last != null ? (prev ? last.close >= prev.close : last.close >= last.open) : false

  return (
    <div className="rounded-card border border-border/60 bg-surface/40 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/40">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <LineChart className="h-4 w-4 text-sky-400 shrink-0" />
            <span className="text-sm font-medium text-foreground">关键价位分析</span>
          </div>
          <div className="flex items-baseline gap-2 shrink-0">
            <span className="text-[10px] text-muted">{rows.length} 个交易日</span>
            <span className="text-[10px] text-muted/60">·</span>
            <span
              className="text-[10px] text-muted"
              data-ux1c-price-label={resolver !== null ? (isHistorical ? 'as_of_close' : 'current') : undefined}
            >
              {isHistorical ? `截至 ${resolver?.asOf ?? ''} 收盘` : '当前价'}
            </span>
            <span
              className={`text-[16px] leading-6 font-mono font-bold ${isUp ? 'text-bull' : 'text-bear'}`}
              data-ux1c-price-source={resolver !== null ? (isHistorical ? 'as_of_close' : 'levels') : undefined}
            >
              {curCloseText}
            </span>
          </div>
        </div>
      </div>
      <div className="p-3">
        <TradeMarksOverlay
          symbol={symbol}
          start={rangeStart}
          end={rangeEnd}
          intradayDate={rangeEnd}
        >
          {overlay => (
            <>
              <AnalysisKChart
                rows={rows}
                levels={levels}
                series={levelsData?.series}
                seriesDates={levelsData?.dates}
                defaultLevelTypes={['sr', 'pivot', 'keltner_s']}
                markers={overlay.markers}
                extraPriceLines={overlay.priceLines}
                onMarkerHover={overlay.onMarkerHover}
                height={480}
              />
              {overlay.showT && (
                <div className="mt-3 border-t border-border/40 pt-3">
                  <div className="mb-1 text-[10px] text-muted">做T提醒 · {rangeEnd}</div>
                  <StockIntradayChart
                    symbol={symbol}
                    date={rangeEnd}
                    height={280}
                    prevClose={prev?.close}
                    vwapBand={overlay.vwapBand}
                    priceLines={overlay.minutePriceLines}
                    tradeMarks={overlay.minuteMarks}
                    showT={overlay.showT}
                    ux1cContext={resolver}
                  />
                </div>
              )}
            </>
          )}
        </TradeMarksOverlay>
      </div>
    </div>
  )
}

function ResearchReports({ symbol }: { symbol: string }) {
  const reports = useQuery({
    queryKey: QK.researchReports(symbol),
    queryFn: () => api.researchForStock(symbol),
    enabled: !!symbol,
    staleTime: 5 * 60_000,
  })
  const rows = reports.data?.reports ?? []
  const imaRows = reports.data?.ima_reports ?? []

  return (
    <div className="rounded-card border border-border/60 bg-surface/40 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/40 flex items-center gap-2">
        <span className="text-sm font-medium text-foreground">机构研报</span>
        <span className="text-[10px] text-muted">东财列表给标题和 PDF。知识库研报带正文</span>
      </div>
      {reports.isLoading ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="h-4 w-4 animate-spin text-muted" />
        </div>
      ) : reports.isError ? (
        <div className="px-4 py-8 text-center">
          <p className="text-xs text-muted">研报加载失败</p>
          <button
            type="button"
            onClick={() => reports.refetch()}
            className="mt-2 text-[11px] text-sky-300 hover:text-sky-200"
          >
            重试
          </button>
        </div>
      ) : rows.length === 0 && imaRows.length === 0 ? (
        <div className="px-4 py-8 text-center">
          <p className="text-xs text-muted">暂无机构研报</p>
          <p className="text-[10px] text-muted/60 mt-1">自选和热门事件里的股票会在收盘后增量同步</p>
        </div>
      ) : (
        <>
          {rows.length > 0 && (
            <ul className="divide-y divide-border/40">
              {rows.map(row => (
                <ResearchRow key={row.info_code} row={row} />
              ))}
            </ul>
          )}
          {imaRows.length > 0 && (
            <div className={rows.length > 0 ? 'border-t border-border/40' : ''}>
              <div className="px-4 pt-3 text-[10px] text-muted">知识库研报 · 提及这只股票</div>
              <ul className="divide-y divide-border/40">
                {imaRows.map(row => (
                  <ImaResearchRow key={row.media_id} row={row} />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function ImaResearchRow({ row }: { row: ImaResearchReport }) {
  const names = row.symbols.map(item => item.name || item.symbol).filter(Boolean).join('、')
  return (
    <li className="px-4 py-2.5">
      <div className="flex items-center gap-2 min-w-0">
        <span className="min-w-0 text-xs text-foreground truncate">{row.title}</span>
        <span className="ml-auto shrink-0 text-[10px] font-mono text-muted">{row.publish_date}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-muted">
        {row.broker && <span>{row.broker}</span>}
        {names && <span>{names}</span>}
      </div>
      {row.summary && <p className="mt-1 text-[11px] text-muted line-clamp-2">{row.summary}</p>}
      {row.body && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-sky-300">查看正文</summary>
          {row.source_note && <p className="mt-1 text-[10px] text-muted">{row.source_note}</p>}
          <p className="mt-1 whitespace-pre-wrap text-[11px] leading-5 text-foreground/90">{row.body}</p>
        </details>
      )}
    </li>
  )
}

function ResearchRow({ row }: { row: ResearchReport }) {
  const eps = [row.eps_this, row.eps_next, row.eps_two]
    .map(value => (value == null || !Number.isFinite(value) ? '—' : value.toFixed(2)))
    .join(' / ')
  const title = (
    <span className="text-xs text-foreground group-hover:text-sky-300 truncate">{row.title}</span>
  )
  return (
    <li className="px-4 py-2.5">
      <div className="flex items-center gap-2 min-w-0">
        {row.pdf_url ? (
          <a
            href={row.pdf_url}
            target="_blank"
            rel="noreferrer"
            className="group flex items-center gap-1.5 min-w-0"
          >
            {title}
            <ExternalLink className="h-3 w-3 shrink-0 text-muted" />
          </a>
        ) : title}
        <span className="ml-auto shrink-0 text-[10px] font-mono text-muted">{row.publish_date}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-muted">
        {row.broker && <span>{row.broker}</span>}
        {row.rating && <span className="text-sky-300/80">{row.rating}</span>}
        <span className="font-mono">EPS {eps}</span>
      </div>
    </li>
  )
}

// ===== 左侧常驻:历史报告侧栏(所有股票,按时间倒序平铺) =====
function HistorySidebar() {
  const { reports, loaded } = useHistoryReports()

  return (
    <aside className="self-start sticky top-0">
      <div className="rounded-card border border-border/60 bg-surface/40 overflow-hidden">
        <div className="px-3 py-2.5 border-b border-border/40 flex items-center gap-2">
          <HistoryIcon className="h-3.5 w-3.5 text-sky-400 shrink-0" />
          <span className="text-xs font-medium text-foreground">历史报告</span>
          {loaded && reports.length > 0 && (
            <span className="ml-auto text-[10px] text-muted">{reports.length}</span>
          )}
        </div>

        {!loaded ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-4 w-4 animate-spin text-muted" />
          </div>
        ) : reports.length === 0 ? (
          <div className="px-3 py-10 text-center">
            <p className="text-xs text-muted">还没有任何个股分析报告</p>
            <p className="text-[10px] text-muted/60 mt-1">选一只股票,点「AI 个股分析」生成</p>
          </div>
        ) : (
          <div className="max-h-[calc(100vh-220px)] overflow-y-auto p-2 space-y-1.5">
            {reports.map(r => (
              <div
                key={r.id}
                className="group rounded-lg border border-border/40 bg-elevated/20 p-2.5 hover:border-border hover:bg-elevated/40 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    onClick={() => openHistoryReport(r.id)}
                    className="flex-1 text-left min-w-0"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-foreground truncate">{r.name || r.symbol}</span>
                      <span className="text-[10px] font-mono text-muted shrink-0">{r.symbol}</span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted">
                      <span>{fmtRelative(r.created_at)}</span>
                      {r.close != null && <span className="font-mono">价 {r.close.toFixed(2)}</span>}
                      {r.focus && <span className="text-sky-300/70 truncate">关注: {r.focus}</span>}
                    </div>
                    {r.summary && (
                      <div className="mt-1 text-[11px] text-muted truncate">{r.summary}</div>
                    )}
                  </button>
                  <button
                    onClick={() => { deleteReport(r.id); toast('已删除', 'success') }}
                    className="shrink-0 text-[10px] text-muted/60 hover:text-danger transition-colors px-1 py-0.5 opacity-0 group-hover:opacity-100"
                    title="删除"
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  )
}

// ===== 二次确认弹窗 =====
function ConfirmModal({ report, onView, onRedo, onClose }: {
  report: { id: string; created_at: string; focus: string }
  onView: () => void
  onRedo: () => void
  onClose: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={onClose}>
      <div
        className="w-full max-w-sm bg-surface border border-border rounded-2xl p-5 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 mb-2">
          <HistoryIcon className="h-4 w-4 text-sky-400" />
          <span className="text-sm font-medium text-foreground">该个股已有分析报告</span>
        </div>
        <p className="text-xs text-secondary leading-relaxed mb-1">
          最近一次报告生成于 <span className="text-foreground">{fmtRelative(report.created_at)}</span>。
        </p>
        {report.focus && <p className="text-xs text-muted mb-1">关注点: {report.focus}</p>}
        <p className="text-xs text-muted mb-4">可直接查看历史,或重新生成一份新报告。</p>
        <div className="flex gap-2">
          <button onClick={onView}
            className="flex-1 h-8 rounded-lg bg-elevated border border-border text-xs text-secondary hover:text-foreground transition-colors">
            查看历史
          </button>
          <button onClick={onRedo}
            className="flex-1 h-8 rounded-lg bg-gradient-to-r from-sky-500/20 to-blue-500/15 border border-sky-400/30 text-xs text-sky-300 hover:from-sky-500/30 transition-all">
            重新分析
          </button>
        </div>
      </div>
    </div>
  )
}

function fmtRelative(iso: string): string {
  try {
    const t = new Date(iso).getTime()
    const diff = Date.now() - t
    if (diff < 60_000) return '刚刚'
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
    if (diff < 7 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`
    return new Date(iso).toLocaleDateString('zh-CN')
  } catch { return iso }
}

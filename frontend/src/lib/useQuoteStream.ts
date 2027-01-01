import { useEffect, useRef, useCallback, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { SSE_INVALIDATE_PREFIXES, QK } from './queryKeys'
import { klineDailyLatestQueryOptions, mergeLatestKlineRow } from './kline'
import { getQueryConfig } from './useQueryConfig'
import { toast } from '@/components/Toast'
import { pushAlertToasts } from '@/components/AlertToast'
import { feedReviewEvent } from './reviewStore'
import { api, type KlineDailyLatestResponse, type KlineDailyResponse, type StrategyAlertEvent } from './api'

// ===== 全局 SSE 连接状态 (模块级 store, 仿 AlertToast.tsx 模式) =====
// 实时行情 SSE 断开时 UI 无感知 → 会漏掉策略告警。这里暴露连接状态,
// 供 Layout 顶部渲染徽标、连续失败 N 次后弹一次 toast。
export type QuoteStreamStatus = 'connected' | 'reconnecting' | 'disconnected'

let _streamStatus: QuoteStreamStatus = 'disconnected'
const _statusListeners = new Set<() => void>()

// 连续失败到达该阈值后弹一次 toast (只弹一次, 恢复后重置)
const FAILS_BEFORE_TOAST = 3
// 指数退避上限
const BACKOFF_CAP_MS = 60_000

function _emitStatus() {
  _statusListeners.forEach((fn) => fn())
}

function _setStatus(s: QuoteStreamStatus) {
  if (_streamStatus === s) return
  _streamStatus = s
  _emitStatus()
}

function _subscribeStatus(fn: () => void) {
  _statusListeners.add(fn)
  return () => {
    _statusListeners.delete(fn)
  }
}

function _getStatus() {
  return _streamStatus
}

/** React hook: 读取全局实时行情 SSE 连接状态 (供 Layout 徽标使用) */
export function useQuoteStreamStatus(): QuoteStreamStatus {
  return useSyncExternalStore(_subscribeStatus, _getStatus, () => 'disconnected' as const)
}

// ===== 数据恢复状态 (与 SSE 连接态正交) =====
// 连接恢复 ≠ 数据恢复：断线重连握手成功仅说明链路连通，须等严格单调推进的有效
// quotes_updated (ts > lastAcceptedTs) 到达并派发后才进入 fresh。
// 注意：此处仅做同源 ts 单调水线防回退，不代表也不设定连续交易新鲜度阈值 τ (τ = 待定)。
export type QuoteStreamDataStatus = 'idle' | 'recovering' | 'fresh'

let _dataStatus: QuoteStreamDataStatus = 'idle'
const _dataStatusListeners = new Set<() => void>()
let _lastAcceptedTs: number | null = null
let _hadDisconnect = false

// 聚焦股 latest 拉取代次/版本守卫（模块级，cleanup 复位，避免 SPA 重挂后迟到旧响应写回）
let _focusReqGenSeq = 0
const _focusCommitted = new Map<string, { gen: number; eventTs: number }>()

function _setDataStatus(s: QuoteStreamDataStatus) {
  if (_dataStatus === s) return
  _dataStatus = s
  _dataStatusListeners.forEach((fn) => fn())
}

function _subscribeDataStatus(fn: () => void) {
  _dataStatusListeners.add(fn)
  return () => {
    _dataStatusListeners.delete(fn)
  }
}

/** React hook: 获取行情数据同步状态 (idle 初始未断线 / recovering 断线后待新鲜包 / fresh 已推进) */
export function useQuoteStreamDataStatus(): QuoteStreamDataStatus {
  return useSyncExternalStore(_subscribeDataStatus, () => _dataStatus, () => 'idle' as const)
}

/**
 * 解析 quotes_updated 载荷 ts：仅接受有限正数 ts（后端 intraday.py 实际发送 {ts, symbol_count}）。
 * 缺失 data / 非合法 JSON / 非对象 / 缺 ts / 非有限数字 / <=0 一律返回 null（调用方拒收且不抛异常）。
 * 兼容说明：正常态下无 ts 的老包也不再盲刷新，以免同日旧数据回退或恢复态误判 fresh。
 */
function _parseQuotesUpdatedTs(e: Event): number | null {
  const raw = (e as MessageEvent).data
  let payload: unknown
  try {
    if (typeof raw === 'string') {
      if (!raw.trim()) return null
      payload = JSON.parse(raw)
    } else if (raw !== null && typeof raw === 'object') {
      payload = raw
    } else {
      return null
    }
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object') return null
  const ts = (payload as Record<string, unknown>).ts
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  return ts
}

/** 北京时间今日 YYYY-MM-DD（与 K 线 cnToday 同口径）。 */
function _cnToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

function _hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

/** 解析 queryKey[5] 的 chartStateQueryDimension JSON 9 元组（非 PIT 6 维 key 返回 null）。 */
function _parseChartStateDimension(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0 || !raw.startsWith('[')) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length !== 9) return null
    return {
      symbol: parsed[1],
      trade_date: parsed[3],
      as_of: parsed[4],
      share_asof_mode: parsed[5],
      adjustment: parsed[6],
      source_snapshot_hash: parsed[7],
    }
  } catch {
    return null
  }
}

/**
 * P2-2 严格白名单合并条件（33 条款 4）：仅当全部 5 条同时满足才允许 SSE tick 写入 K 线缓存。
 * 同步覆盖 queryKey[5]（chartStateQueryDimension 9 元组）与 queryKey[6..9]（PIT 尾部维度）。
 * 任一条件不满足 → 返回 false，调用方物理跳过写入（0 字节改动）。
 */
/** 仅对显式带 chartState 维度（queryKey[5] 非空）的键实施 5 条件白名单；默认 6 维 legacy 键保持既有兼容行为。 */
export function isSseMergeAllowedForKey(
  queryKey: readonly unknown[],
  adjustment: unknown,
  today: string = _cnToday(),
  expectedSymbol?: string,
): boolean {
  // 0) 仅 K 线键参与判定，且 symbol 精确一致
  if (queryKey[0] !== 'kline') return false
  if (expectedSymbol !== undefined && queryKey[1] !== expectedSymbol) return false
  // 3) adjustment 精确一致（none 与 forward 严格隔离，未明示或非法值跳过）
  if (adjustment !== 'none' && adjustment !== 'forward') return false

  const cs = _parseChartStateDimension(queryKey[5])
  const has6DimChartState = typeof queryKey[5] === 'string' && queryKey[5].length > 0
  if (has6DimChartState && !cs) return false
  if (cs) {
    // 1) 绝不写 strict_pit；未明示 display_compat 时不得乐观写实时缓存
    if (cs.share_asof_mode !== 'display_compat') return false
    // 3) chartState 口径必须与本 tick 精确一致（6 维 chartState 默认 none 仅与 none tick 合并）
    if (cs.adjustment !== (adjustment === 'none' && cs.adjustment === undefined ? 'none' : adjustment)) return false
    // 4) 非历史视图（as_of / trade_date 均不得为历史日期）
    if (cs.as_of != null && cs.as_of !== '' && cs.as_of !== today) return false
    if (cs.trade_date != null && cs.trade_date !== '' && cs.trade_date !== today) return false
  }

  const hasPitTail = queryKey.length >= 10
    && [6, 7, 8, 9].some(i => queryKey[i] !== undefined && queryKey[i] !== null)
  if (hasPitTail) {
    // 10 维 PIT 尾部携带真实 PIT 维度（非全 null 占位）时严格按尾部四维判定；
    // cs 与尾部并存时两者均须满足白名单，任一侧不满足即拒写（P1-B）
    if (queryKey[7] !== 'display_compat') return false
    if (queryKey[8] !== adjustment) return false
    const asOf = queryKey[6]
    if (asOf !== null && asOf !== undefined && asOf !== '' && asOf !== today) return false
  }

  // 5) 缓存未标记 stale 且上下文未失配（context_status !== 'unavailable'）
  for (let i = 10; i < queryKey.length; i += 1) {
    if (queryKey[i] === 'unavailable' || queryKey[i] === 'stale') return false
  }
  return true
}

/** 对单份 K 线缓存数据执行 P2-2 五条件白名单判定。 */
function _isSseMergeAllowedForCachedData(
  symbol: string,
  data: unknown,
  today: string,
): boolean {
  if (!data || typeof data !== 'object') return false
  const d = data as Record<string, unknown>
  // 2) symbol 精确一致
  if (d.symbol !== symbol) return false
  // 1) 绝不写 strict_pit
  if (d.share_asof_mode === 'strict_pit') return false
  // 3) adjustment 精确一致，未明示或非法一律跳过；默认 legacy 缓存视作 'none'
  const adjustment = _hasOwn(d, 'adjustment') ? d.adjustment : 'none'
  if (adjustment !== 'none' && adjustment !== 'forward') return false
  // 4) 非历史视图（as_of 为 null/undefined 或等于当日北京时间交易日）
  const asOf = d.as_of
  if (asOf !== null && asOf !== undefined && asOf !== '' && asOf !== today) return false
  // 5) 缓存未标记 stale 且上下文未失配
  if (d.stale === true || d.context_status === 'unavailable') return false
  return true
}

/** 统一判定：queryKey[5] chartState + PIT 尾部 + 缓存数据三层全部满足五条件白名单。 */
function _isQueryEligible(
  queryKey: readonly unknown[],
  data: unknown,
  adjustment: unknown,
  today: string,
  symbol: string,
): boolean {
  if (!isSseMergeAllowedForKey(queryKey, adjustment, today, symbol)) return false
  // P1-A：无论 6 维 legacy / chartState / 10 维 PIT 尾键，data 自带显式 PIT 字段一律单独过白名单
  if (hasExplicitPitContext(data) && !_isSseMergeAllowedForCachedData(symbol, data, today)) return false
  const cachedAdjustment = resolveCachedAdjustment(data, queryKey)
  return cachedAdjustment === adjustment
}

function hasExplicitPitContext(d: unknown): boolean {
  return !!d && typeof d === 'object' && (
    _hasOwn(d as object, 'share_asof_mode')
    || _hasOwn(d as object, 'adjustment')
    || _hasOwn(d as object, 'as_of')
    || _hasOwn(d as object, 'context_status')
    || _hasOwn(d as object, 'stale')
  )
}

/**
 * 解析缓存口径。
 *
 * P3-2 后端对接口径（main@148448ba 实测）：`GET /api/kline/daily/latest` 当前不接受
 * 也不回显 `adjustment`，且后端缺省实际返回**前复权** OHLC；legacy 无显式 `adjustment`
 * 声明的旧缓存同样默认前复权口径。因此本函数返回的 `'none'` 仅代表「无显式声明的
 * legacy 默认口径」，真实复权语义以 P3-2 合并段的无回显 fail-closed 规则为准。
 */
function resolveCachedAdjustment(data: unknown, queryKey: readonly unknown[]): unknown {
  if (data && typeof data === 'object' && _hasOwn(data as object, 'adjustment')) {
    return (data as Record<string, unknown>).adjustment
  }
  if (queryKey.length >= 10 && queryKey[8] !== undefined && queryKey[8] !== null) return queryKey[8]
  const cs = _parseChartStateDimension(queryKey[5])
  if (cs && cs.adjustment !== undefined) return cs.adjustment
  return 'none'
}

/** P3-2：缓存是否在 data / queryKey[8]（PIT 尾）/ cs.adjustment 任一处显式声明了 adjustment 口径。 */
function _hasExplicitAdjustmentDeclaration(data: unknown, queryKey: readonly unknown[]): boolean {
  if (data && typeof data === 'object' && _hasOwn(data as object, 'adjustment')) return true
  if (queryKey.length >= 10 && queryKey[8] !== undefined && queryKey[8] !== null) return true
  const cs = _parseChartStateDimension(queryKey[5])
  if (cs && cs.adjustment !== undefined && cs.adjustment !== null) return true
  return false
}

// ===== 焦点股票注册表 (个股对话框用) =====
// 个股对话框打开时注册当前 symbol, SSE quotes_updated 推送时只取当日最新行，
// 再原位更新该 symbol 的日K查询缓存，避免重复下载整段历史。
// 不加进 SSE_INVALIDATE_PREFIXES 全局列表 —— 避免回测弹窗等也每秒重拉。
let _focusSymbol: string | null = null

/** 注册当前焦点股票 (个股对话框打开时调用)。 */
export function setFocusSymbol(symbol: string): void {
  _focusSymbol = symbol
}

/** 清除焦点股票 (个股对话框关闭时调用)。 */
export function clearFocusSymbol(): void {
  _focusSymbol = null
}

/**
 * 全局 SSE hook: 监听后端行情更新推送 + 策略监控通知。
 *
 * - 行情更新 (quotes_updated): 根据 sseRefreshPages 配置过滤 invalidation
 * - 策略监控通知 (strategy_alert): 通过 onAlert 回调弹 toast
 *
 * 应在顶层 Layout 中调用一次。
 */
export function useQuoteStream(
  enabled: boolean,
  sseRefreshPages: Record<string, boolean> | undefined,
  onAlert?: (alerts: StrategyAlertEvent[]) => void,
) {
  const qc = useQueryClient()
  const esRef = useRef<EventSource | null>(null)
  const retryRef = useRef<ReturnType<typeof setTimeout>>()
  const pagesRef = useRef(sseRefreshPages)
  pagesRef.current = sseRefreshPages

  const handleAlerts = useCallback((alerts: StrategyAlertEvent[]) => {
    // depth 系统接管通知: 单独处理, 不走 strategy 回调
    const depthAlerts = alerts.filter(a => a.source === 'depth')
    const strategyAlerts = alerts.filter(a => a.source !== 'depth')

    // depth 通知直接 toast(防刷屏: 后端已在状态切换时才推)
    for (const a of depthAlerts.slice(0, 1)) {
      toast(a.message, 'success')
    }

    // 监控告警: 用专用 AlertToast (整批只响一声, 每条都弹, 受 maxVisible 上限保护)
    if (strategyAlerts.length > 0) {
      // 有 onAlert 回调时走回调, 否则弹 AlertToast
      if (onAlert) {
        onAlert(strategyAlerts)
      }
      // 批量弹通知 (去掉了 slice(0,2) 截断, 让每只新命中都弹 toast; 声音整批只响一次)
      pushAlertToasts(strategyAlerts as any)
    }
  }, [onAlert])

  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  useEffect(() => {
    // SSE 始终连接 — 监控告警不依赖实时行情开关
    // (quotes_updated 行情刷新受 enabled 控制, strategy_alert 始终处理)

    // 连续失败计数 (用于指数退避 + 到阈值弹一次 toast)
    let failCount = 0
    let toastFired = false
    let disposed = false

    const connect = () => {
      _setStatus(failCount > 0 ? 'reconnecting' : _streamStatus)
      const es = new EventSource('/api/intraday/stream')
      esRef.current = es

      es.onopen = () => {
        if (disposed) return
        // 连接成功: 重置退避与 toast 标记
        failCount = 0
        toastFired = false
        _setStatus('connected')
        // 断线重连握手成功不代表行情数据已恢复；首次正常建连保持 idle 不打扰
        if (_hadDisconnect) _setDataStatus('recovering')
      }

      // sse-starlette ping 心跳走 SSE comment，不会到达这里

      es.addEventListener('quotes_updated', (e) => {
        // 旧 ES 实例回调或组件卸载后派发直接忽略
        if (disposed || esRef.current !== es) return
        // 实时行情未开启时不处理行情刷新
        if (!enabledRef.current) return
        const eventTs = _parseQuotesUpdatedTs(e)
        if (eventTs === null) return
        // 同交易日/同源严格单调水线：旧包或重复包直接拒收（不失效缓存、不拉 latest、不转 fresh）
        if (_lastAcceptedTs !== null && eventTs <= _lastAcceptedTs) return
        _lastAcceptedTs = eventTs
        _setDataStatus('fresh')
        // 按用户配置过滤 invalidation
        const pages = pagesRef.current
        if (pages) {
          // 只 invalidate 开启的页面对应的 prefix
          const activePrefixes = SSE_INVALIDATE_PREFIXES.filter((p) => {
            // 'quote-status' 始终刷新 (全局状态)
            if (p === 'quote-status') return true
            // 兼容旧配置: 自选页用精确前缀 watchlist-enriched, 未单独设置时沿用旧 'watchlist' 开关
            if (
              p === 'watchlist-enriched' &&
              pages[p] === undefined
            ) {
              return pages['watchlist'] !== false
            }
            return pages[p] !== false
          })
          qc.invalidateQueries({
            predicate: (query) =>
              activePrefixes.some(
                (prefix) => String(query.queryKey[0]).startsWith(prefix),
              ),
          })
        } else {
          // 无配置时全部刷新 (向后兼容)
          qc.invalidateQueries({
            predicate: (query) =>
              SSE_INVALIDATE_PREFIXES.some(
                (prefix) => String(query.queryKey[0]).startsWith(prefix),
              ),
          })
        }
        // 焦点股票日K增量刷新: 只取内存中的当日行并合并缓存尾部。
        if (_focusSymbol) {
          const symbol = _focusSymbol
          // P2-2 逐条白名单门控：仅当现存 K 线缓存全被拦截（无任一合法实时缓存）时才物理跳过 latest 请求；
          // 若同股并存 display_compat 与 strict_pit/历史/forward 缓存，仅更新合法缓存，其余 0 字节改动。
          const todayCn = _cnToday()
          const cachedLatest = qc.getQueryData<KlineDailyLatestResponse>(klineDailyLatestQueryOptions(symbol).queryKey)
          const allKlineQueries = qc.getQueryCache().findAll({ queryKey: ['kline', symbol] })
          const latestCacheAllowed = !hasExplicitPitContext(cachedLatest)
            || _isSseMergeAllowedForCachedData(symbol, cachedLatest, todayCn)
          if (!latestCacheAllowed) return
          const hasLiveCandidate = allKlineQueries.some(q =>
            // P1-C(a)：none 与 forward 两种实时口径均视为潜在候选，避免仅 forward 缓存时误判全拦截
            (['none', 'forward'] as const).some(adj =>
              isSseMergeAllowedForKey(q.queryKey, adj, todayCn, symbol)
              && (!hasExplicitPitContext(q.state.data)
                || _isQueryEligible(q.queryKey, q.state.data, adj, todayCn, symbol)),
            ),
          )
          if (allKlineQueries.length > 0 && !hasLiveCandidate) return
          // 直接发起独立请求（绕开 fetchQuery 同 key 在途去重），用单调 gen + eventTs 拒绝迟到旧响应
          const gen = ++_focusReqGenSeq
          void api.klineDailyLatest(symbol)
            .then((latest) => {
              if (disposed || _focusSymbol !== symbol || !latest.row) return
              if (latest.symbol && latest.symbol !== symbol) return
              const committed = _focusCommitted.get(symbol)
              if (committed && (gen < committed.gen || eventTs < committed.eventTs)) return
              // 6) 校验 latest 自身 PIT 字段（strict_pit / stale / unavailable / 历史 as_of / 非法 adjustment 一律拒收）
              const latestRecord = latest as unknown as Record<string, unknown>
              if (latestRecord.share_asof_mode !== undefined && latestRecord.share_asof_mode !== null
                && latestRecord.share_asof_mode !== 'display_compat') return
              if (latestRecord.stale === true || latestRecord.context_status === 'unavailable') return
              const latestAsOf = latestRecord.as_of
              if (latestAsOf !== undefined && latestAsOf !== null && latestAsOf !== '' && latestAsOf !== todayCn) return
              // P3-2：区分 latest 响应是否显式回显 adjustment。
              // 回显合法 none/forward → 按精确相等口径合并同口径缓存；
              // 未回显（真实后端缺省实际返回前复权价）→ latestAdjustment=null，仅允许合并进
              // 无显式 adjustment 声明的 legacy 旧缓存（同为后端默认前复权口径），
              // 对任何显式声明 none/forward 的 PIT/chartState 缓存 fail-closed 跳过写入（防复权混价）。
              const latestEchoesAdjustment = _hasOwn(latestRecord, 'adjustment')
                && (latestRecord.adjustment === 'none' || latestRecord.adjustment === 'forward')
              if (_hasOwn(latestRecord, 'adjustment') && !latestEchoesAdjustment) return
              const latestAdjustment: 'none' | 'forward' | null = latestEchoesAdjustment
                ? latestRecord.adjustment as 'none' | 'forward'
                : null
              const latestDate = String(latest.row.date).slice(0, 10)
              const latestKey = klineDailyLatestQueryOptions(symbol).queryKey
              const currentLatest = qc.getQueryData<KlineDailyLatestResponse>(latestKey)
              if (currentLatest && !_isSseMergeAllowedForCachedData(symbol, currentLatest, todayCn)) return
              const queries = qc.getQueryCache().findAll({ queryKey: ['kline', symbol] })
              const eligibleQueries = queries.filter(q =>
                (latestAdjustment === null && _hasExplicitAdjustmentDeclaration(q.state.data, q.queryKey))
                  ? false
                  : _isQueryEligible(q.queryKey, q.state.data, latestAdjustment ?? 'none', todayCn, symbol),
              )
              const candidateDates = [
                currentLatest?.row?.date,
                ...eligibleQueries.map(q => (q.state.data as KlineDailyResponse | undefined)?.rows.at(-1)?.date),
              ]
                .map(d => (d == null ? '' : String(d).slice(0, 10)))
                .filter(Boolean)
              const maxCachedDate = candidateDates.length > 0
                ? candidateDates.reduce((a, b) => (b > a ? b : a))
                : null
              if (maxCachedDate !== null && latestDate < maxCachedDate) return
              // P1-C(b)：latestKey 仅在 currentLatest 无显式异口径冲突时原样写回 latest（0 注入 0 污染）；
              // 异口径冲突时跳过 latestKey 写入，仅按响应口径合并 eligibleQueries。
              const currentLatestRecord = currentLatest as unknown as Record<string, unknown> | undefined
              const currentLatestAdjustment = currentLatestRecord && _hasOwn(currentLatestRecord, 'adjustment')
                ? currentLatestRecord.adjustment
                : undefined
              const latestKeyWritable = !currentLatestRecord
                || currentLatestAdjustment === undefined
                || currentLatestAdjustment === null
                || currentLatestAdjustment === latestAdjustment
              const acceptedVersion = committed?.eventTs
              _focusCommitted.set(symbol, { gen, eventTs })
              if (latestKeyWritable) qc.setQueryData(latestKey, latest)
              for (const query of eligibleQueries) {
                const start = String(query.queryKey[2] ?? '')
                const end = String(query.queryKey[3] ?? '')
                if (latestDate < start || latestDate > end) continue
                const currentData = qc.getQueryData<KlineDailyResponse>(query.queryKey)
                if (currentData && !_isQueryEligible(query.queryKey, currentData, latestAdjustment ?? 'none', todayCn, symbol)) continue
                qc.setQueryData<KlineDailyResponse>(
                  query.queryKey,
                  current => mergeLatestKlineRow(current, latest, { version: eventTs, acceptedVersion }),
                )
              }
            })
            .catch(() => {})
        }
      })

      es.addEventListener('strategy_results_updated', () => {
        // 策略监控完成后只刷新策略结果缓存，不扩散到其他行情页面。
        qc.invalidateQueries({ queryKey: ['screener-cached'] })
      })

      es.addEventListener('depth_updated', () => {
        // 五档修正完成: 刷新连板梯队 + 看板封单数据。
        // 不受实时行情开关限制 — 修正轮询独立于行情轮询, 用户开了修正就想看实时封单。
        qc.invalidateQueries({ queryKey: ['limit-ladder'] })
        qc.invalidateQueries({ queryKey: ['overview-market'] })
      })

      es.addEventListener('strategy_alert', (e: MessageEvent) => {
        try {
          const data = JSON.parse(e.data)
            const alerts: StrategyAlertEvent[] = data.alerts || []
            if (alerts.length > 0) {
              handleAlerts(alerts)
              // 实时刷新触发记录列表 + 监控中心徽标
              qc.invalidateQueries({ queryKey: ['alerts'] })
              qc.invalidateQueries({ queryKey: ['alerts-total'] })
            }
        } catch {
          // 忽略解析错误
        }
      })

      // 定时复盘流式进度: 后端到点生成时把 meta/delta/done 推来, 喂进 reviewStore
      // 开着复盘页可看到「边生成边显示」, 切走再回来也能看到生成中/已生成
      es.addEventListener('review_progress', (e: MessageEvent) => {
        try {
          const evt = JSON.parse(e.data)
          feedReviewEvent(evt)
          // done(后端已归档) → 刷新历史列表, 让新报告出现并可查看
          if (evt.type === 'done') {
            qc.invalidateQueries({ queryKey: QK.reviewReports })
          }
        } catch {
          // 忽略解析错误
        }
      })

      es.onerror = () => {
        if (disposed) return
        _hadDisconnect = true
        _setDataStatus('recovering')
        es.close()
        esRef.current = null
        failCount += 1
        _setStatus('reconnecting')
        // 连续失败到阈值 → 弹一次 toast (漏行情=可能漏策略告警, 需明确告知)
        if (failCount >= FAILS_BEFORE_TOAST && !toastFired) {
          toastFired = true
          toast('实时连接已断开，正在重连…', 'error')
        }
        // 指数退避 (base * 2^(n-1), 上限 60s), 替代原来固定 5s
        const base = getQueryConfig().sse.reconnectDelay
        const delay = Math.min(base * 2 ** (failCount - 1), BACKOFF_CAP_MS)
        retryRef.current = setTimeout(connect, delay)
      }
    }

    connect()

    return () => {
      disposed = true
      clearTimeout(retryRef.current)
      if (esRef.current) {
        esRef.current.close()
        esRef.current = null
      }
      _lastAcceptedTs = null
      _hadDisconnect = false
      _focusReqGenSeq = 0
      _focusCommitted.clear()
      _setStatus('disconnected')
      _setDataStatus('idle')
    }
  }, [qc, handleAlerts])
}

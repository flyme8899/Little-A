import { ApiError, request } from '@/lib/api/core'
import { isV9FlowDisabled, v9FlowApi, type WatchPlan } from '@/lib/api/v9Flow'
import type { AbnormalIntradayPayload, AbnormalIntradayRow } from '@/lib/api/monitor'
import type { DragonTigerPayload, DragonTigerStockItem } from '@/lib/api/review'
import type { DecisionDrawerOpenInput } from './contract'
import type { MarketStateEnvelope } from '@/lib/marketStateEnvelope'

export const WATCH_PLAN_DISABLED_TEXT = '观察计划服务未开启'
export const ANNOUNCEMENT_RISK_EMPTY_TEXT = '暂未接入公告排雷源'

export type ReadOnlySourceErrorKind = 'forbidden' | 'unavailable' | 'offline' | 'disabled'

export interface MarketRiskLayerData {
  readonly status: ReadOnlySourceErrorKind | 'ok'
  readonly cache_date: string | null
  readonly items: readonly AbnormalIntradayRow[]
  readonly dragonTigerStatus: ReadOnlySourceErrorKind | 'ok' | 'source_unavailable'
  readonly dragonTigerTradeDate: string | null
  /** 后端是否回退到上一已发布交易日（state=fallback_prev 或显式 fallback_prev=true）。 */
  readonly dragonTigerIsFallback?: boolean
  readonly dragonTigerItems: readonly DragonTigerStockItem[]
}

export interface DrawerLoadedData {
  readonly planServiceAvailable: boolean
  readonly planServiceMessage: string | null
  readonly plans: readonly WatchPlan[]
  readonly marketRisk: MarketRiskLayerData
}

/** 纯只读数据适配源（可依赖注入）；实现方只允许发起 GET 读请求。 */
export type DrawerDataLoader = (
  input: DecisionDrawerOpenInput,
  envelope: MarketStateEnvelope,
  signal: AbortSignal,
) => Promise<DrawerLoadedData>

function classifyError(err: unknown): ReadOnlySourceErrorKind {
  if (err instanceof ApiError || (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number')) {
    const status = (err as { status: number }).status
    if (status === 403) return 'forbidden'
    if (status === 401 || status === 404) return 'disabled'
    return 'unavailable'
  }
  return 'offline'
}

function classifyPlanError(err: unknown): { available: false; message: string } {
  void classifyError(err)
  return { available: false, message: WATCH_PLAN_DISABLED_TEXT }
}

/**
 * 龙虎榜标的匹配：优先 thscode 精确匹配完整 symbol（不区分大小写、去空）；缺少 thscode 时回退 ticker 匹配 6 位代码，兼容 symbol/code。
 */
export function matchDragonTigerItem(rec: Record<string, unknown>, fullSymbol: string, symbolCode: string): boolean {
  const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toUpperCase() : '')
  const fullU = norm(fullSymbol)
  const codeU = norm(symbolCode)
  const th = norm(rec.thscode)
  if (th) return th === fullU || th === codeU
  const tk = norm(rec.ticker)
  if (tk) return tk === codeU
  for (const key of ['symbol', 'code']) {
    const val = norm(rec[key])
    if (val && (val === fullU || val === codeU)) return true
  }
  return false
}

async function loadMarketRiskLayer(
  envelope: MarketStateEnvelope,
  signal: AbortSignal,
): Promise<MarketRiskLayerData> {
  let status: MarketRiskLayerData['status'] = 'ok'
  let cacheDate: string | null = null
  let items: AbnormalIntradayRow[] = []
  try {
    const payload = await request<AbnormalIntradayPayload>(
      `/api/abnormal/intraday?limit=500`,
      { method: 'GET', signal, quiet: true },
    )
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    cacheDate = payload.cache_date ?? null
    items = Array.isArray(payload.rows)
      ? payload.rows.filter(r => r && r.symbol === envelope.symbol)
      : []
  } catch (err) {
    if (signal.aborted) throw err
    const kind = classifyError(err)
    status = kind === 'disabled' ? 'unavailable' : kind
  }

  let dragonTigerStatus: MarketRiskLayerData['dragonTigerStatus'] = 'ok'
  let dragonTigerTradeDate: string | null = null
  let dragonTigerIsFallback = false
  let dragonTigerItems: DragonTigerStockItem[] = []
  try {
    const qs = envelope.as_of ? `?date=${encodeURIComponent(envelope.as_of)}` : ''
    const payload = await request<DragonTigerPayload>(
      `/api/market-recap/dragon-tiger${qs}`,
      { method: 'GET', signal, quiet: true },
    )
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    dragonTigerTradeDate = payload.trade_date ?? null
    dragonTigerIsFallback = payload.state === 'fallback_prev' || (payload as unknown as { fallback_prev?: unknown }).fallback_prev === true
    if (payload.state === 'ok' || payload.state === 'fallback_prev') {
      const rawItems = payload.all?.stock_items
      if (Array.isArray(rawItems)) {
        const fullSymbol = envelope.symbol ?? ''
        const symbolCode = fullSymbol.split('.')[0]
        dragonTigerItems = rawItems.filter(item => matchDragonTigerItem(item as unknown as Record<string, unknown>, fullSymbol, symbolCode))
      }
    } else {
      dragonTigerStatus = 'source_unavailable'
    }
  } catch (err) {
    if (signal.aborted) throw err
    const kind = classifyError(err)
    dragonTigerStatus = kind === 'disabled' ? 'unavailable' : kind
  }

  return {
    status,
    cache_date: cacheDate,
    items,
    dragonTigerStatus,
    dragonTigerTradeDate,
    dragonTigerIsFallback,
    dragonTigerItems,
  }
}

/**
 * 默认只读供数源（全部为 GET + quiet + signal，0 POST、0 写请求）：
 * - 观察计划服务：GET /api/v9-flow/health + GET /api/v9-flow/plans；enabled=false / 404 / 不可达 → 观察计划服务未开启；
 * - 盘面与异动层：GET /api/abnormal/intraday + GET /api/market-recap/dragon-tiger；
 * - 绝不请求 /api/event-attribution/* 或 /api/redlist/*。
 */
export const defaultDrawerDataLoader: DrawerDataLoader = async (_input, envelope, signal) => {
  let planServiceAvailable = false
  let planServiceMessage: string | null = WATCH_PLAN_DISABLED_TEXT
  let plans: readonly WatchPlan[] = []

  try {
    const health = await v9FlowApi.health(signal)
    if (!signal.aborted && !isV9FlowDisabled(health) && (health as { enabled?: boolean }).enabled === true) {
      const listRes = await v9FlowApi.listPlans(envelope.as_of ? { trade_date: envelope.as_of } : undefined, signal)
      if (!signal.aborted) {
        if (!isV9FlowDisabled(listRes) && (listRes as { enabled?: boolean }).enabled === true && Array.isArray((listRes as { plans?: WatchPlan[] }).plans)) {
          planServiceAvailable = true
          planServiceMessage = null
          plans = (listRes as { plans: WatchPlan[] }).plans
        }
      }
    }
  } catch (err) {
    if (signal.aborted) throw err
    const mapped = classifyPlanError(err)
    planServiceAvailable = mapped.available
    planServiceMessage = mapped.message
    plans = []
  }

  const marketRisk = await loadMarketRiskLayer(envelope, signal)
  return {
    planServiceAvailable,
    planServiceMessage: planServiceAvailable ? null : planServiceMessage,
    plans,
    marketRisk,
  }
}

export const INTRADAY_SIGNAL_LABELS: Readonly<Record<string, string>> = {
  limit_up: '涨停',
  broken: '炸板',
  recovery: '跌停翘板',
  limit_down: '跌停',
  new_high: '新高',
  new_low: '新低',
  volume_surge: '放量',
}

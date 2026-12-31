export const NEWS_HUB_V2_MAIN_POOL = [
  'USDCNH', 'EURUSD', 'USDJPY', 'XAUUSD', 'XAGUSD', 'COPPER', 'USOIL', 'UKOIL',
  'SPX', 'DJI', 'HSI', 'N225', 'GDAXI',
] as const

export const QUOTE_FALLBACK_NAMES: Record<string, string> = {
  USDCNH: '美元/人民币',
  EURUSD: '欧元/美元',
  USDJPY: '美元/日元',
  XAUUSD: '现货黄金',
  XAGUSD: '现货白银',
  COPPER: '现货铜',
  USOIL: 'WTI原油',
  UKOIL: '布伦特原油',
  SPX: '标普500指数',
  DJI: '道琼斯工业指数',
  HSI: '香港恒生指数',
  N225: '日经225指数',
  GDAXI: '德国DAX30指数',
}

export const QUOTE_GROUPS: ReadonlyArray<{ label: string; codes: readonly string[] }> = [
  { label: '汇率', codes: ['USDCNH', 'EURUSD', 'USDJPY'] },
  { label: '商品', codes: ['XAUUSD', 'XAGUSD', 'COPPER', 'USOIL', 'UKOIL'] },
  { label: '外盘股指', codes: ['SPX', 'DJI', 'HSI', 'N225', 'GDAXI'] },
]

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatTimestamp(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '未知'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '未知'
    const ms = Math.abs(value) < 1e11 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? '未知' : formatLocalDate(d)
  }
  const s = value.trim()
  if (!s || /^unknown$/i.test(s)) return '未知'
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s)
  if (m) {
    const [, y, mo, da, h, mi] = m
    if (Number(mo) >= 1 && Number(mo) <= 12 && Number(da) >= 1 && Number(da) <= 31
      && Number(h) <= 23 && Number(mi) <= 59) {
      return `${y}-${mo}-${da} ${h}:${mi}`
    }
    return '未知'
  }
  const ts = Date.parse(s)
  if (Number.isNaN(ts)) return '未知'
  return formatLocalDate(new Date(ts))
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function resolveGlobalQuotaUsed(usedToday: unknown): number {
  if (isNonNegativeFiniteNumber(usedToday)) return usedToday
  if (!usedToday || typeof usedToday !== 'object' || Array.isArray(usedToday)) return 0
  const globalBucket = (usedToday as Record<string, unknown>).global
  if (!globalBucket || typeof globalBucket !== 'object' || Array.isArray(globalBucket)) return 0
  const value = (globalBucket as Record<string, unknown>).global
  return isNonNegativeFiniteNumber(value) ? value : 0
}

export function resolveToolQuotaUsed(usedToday: unknown, bucket: string): number {
  if (!usedToday || typeof usedToday !== 'object' || Array.isArray(usedToday)) return 0
  const toolBucket = (usedToday as Record<string, unknown>).tool
  if (!toolBucket || typeof toolBucket !== 'object' || Array.isArray(toolBucket)) return 0
  const value = (toolBucket as Record<string, unknown>)[bucket]
  return isNonNegativeFiniteNumber(value) ? value : 0
}

export function cleanUnknownText(text: unknown): string {
  if (text === null || text === undefined) return '未知'
  const cleaned = String(text).replace(/\bunknown\b/gi, '未知').trim()
  return cleaned === '' ? '未知' : cleaned
}

export function formatTextOrUnknown(text: unknown): string {
  if (text === null || text === undefined) return '未知'
  if (typeof text === 'string' && text.trim() === '') return '未知'
  return cleanUnknownText(text)
}

export function safeHttpUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null
  const s = url.trim()
  if (!s.startsWith('https://') && !s.startsWith('http://')) return null
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : null
  } catch {
    return null
  }
}

export function formatAge(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '未知'
  if (seconds < 60) return `${Math.floor(seconds)} 秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1).replace(/\.0$/, '')} 小时`
  return `${Math.floor(seconds / 86400)} 天`
}

export type FreshnessLevel = 'live' | 'delayed' | 'stale_cache' | 'circuit_open' | 'error' | 'unknown'

export interface FreshnessEvaluation {
  level: FreshnessLevel
  icon: string
  label: string
  text: string
  ageSeconds: number | null
  ageText: string | null
}

const FRESHNESS_SEVERITY: Record<Exclude<FreshnessLevel, 'unknown' | 'circuit_open'>, number> = {
  live: 0,
  delayed: 1,
  stale_cache: 2,
  error: 3,
}

export function parseCstTimestampMs(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return NaN
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NaN
    return Math.abs(value) < 1e11 ? value * 1000 : value
  }
  const s = value.trim()
  if (!s || /^unknown$/i.test(s)) return NaN
  const hasTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s)
  if (hasTz) return new Date(s).getTime()
  const localMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(s)
  if (localMatch) {
    const tail = localMatch[2].length === 5 ? `${localMatch[2]}:00` : localMatch[2]
    return new Date(`${localMatch[1]}T${tail}+08:00`).getTime()
  }
  return new Date(s).getTime()
}

export function evaluateFreshness(input: {
  freshness_status?: string | null
  fetched_at_cst?: string | null
  last_success_at?: string | null
  pub_time?: string | null
  refresh_error?: string | null
  circuitIsOpen?: boolean
  nowMs?: number
}): FreshnessEvaluation {
  if (input.circuitIsOpen || input.freshness_status === 'circuit_open') {
    return { level: 'circuit_open', icon: '⊘', label: '源已熔断', text: '⊘ 源已熔断', ageSeconds: null, ageText: null }
  }
  const ref = input.last_success_at || input.fetched_at_cst || input.pub_time
  const ts = parseCstTimestampMs(ref)
  if (!ref || Number.isNaN(ts)) {
    return {
      level: 'unknown',
      icon: '○',
      label: '未知（数据时间缺失）',
      text: '○ 未知（数据时间缺失）',
      ageSeconds: null,
      ageText: null,
    }
  }
  const ageSeconds = Math.max(0, Math.floor(((input.nowMs ?? Date.now()) - ts) / 1000))
  const ageLevel = ageSeconds < 300 ? 'live' : ageSeconds < 1800 ? 'delayed' : 'stale_cache'
  let level: FreshnessEvaluation['level'] = ageLevel
  if (
    input.freshness_status === 'live'
    || input.freshness_status === 'delayed'
    || input.freshness_status === 'stale_cache'
    || input.freshness_status === 'error'
  ) {
    const backendLevel = input.freshness_status
    if (FRESHNESS_SEVERITY[backendLevel] > FRESHNESS_SEVERITY[ageLevel]) level = backendLevel
  }
  if (level === 'live' && typeof input.refresh_error === 'string' && input.refresh_error.trim() !== '') {
    level = 'delayed'
  }
  if (level === 'live') {
    return { level, icon: '●', label: '实时', text: '● 实时', ageSeconds, ageText: formatAge(ageSeconds) }
  }
  if (level === 'delayed') {
    return { level, icon: '◐', label: '延迟', text: '◐ 延迟', ageSeconds, ageText: formatAge(ageSeconds) }
  }
  if (level === 'stale_cache') {
    const ageText = `数据年龄约 ${formatAge(ageSeconds)}`
    return { level, icon: '◔', label: '缓存陈旧', text: `◔ 缓存陈旧（${ageText}）`, ageSeconds, ageText }
  }
  return { level: 'error', icon: '✕', label: '异常', text: '✕ 异常', ageSeconds, ageText: formatAge(ageSeconds) }
}

export type DegradedStateCode =
  | 'STATE_BACKEND_DISABLED'
  | 'STATE_CIRCUIT_OPEN'
  | 'STATE_STALE_CACHE'
  | 'STATE_UNKNOWN_TIMESTAMP'
  | 'STATE_NO_CACHE'
  | 'STATE_KLINE_EMPTY_24H'
  | 'STATE_ARTICLE_PLACEHOLDER'
  | 'STATE_UNCOVERED_OR_HTTP_ERR'

export const DEGRADED_STATE_CODES: readonly DegradedStateCode[] = [
  'STATE_BACKEND_DISABLED',
  'STATE_CIRCUIT_OPEN',
  'STATE_STALE_CACHE',
  'STATE_UNKNOWN_TIMESTAMP',
  'STATE_NO_CACHE',
  'STATE_KLINE_EMPTY_24H',
  'STATE_ARTICLE_PLACEHOLDER',
  'STATE_UNCOVERED_OR_HTTP_ERR',
]

export function getDegradedStateCopy(
  code: DegradedStateCode,
  extra?: { ageSeconds?: number | null; nextRetryAt?: string | null; refreshError?: string | null },
): {
  code: DegradedStateCode
  title: string
  description: string
  actionLabel: string
  secondaryLabel?: string
} {
  switch (code) {
    case 'STATE_BACKEND_DISABLED':
      return {
        code,
        title: '后端资讯工作台未启用',
        description: 'news_hub_v2_enabled 或 jin10_mcp_enabled 默认关闭，本页不会发起外部数据请求。',
        actionLabel: '返回热门事件',
      }
    case 'STATE_CIRCUIT_OPEN':
      return {
        code,
        title: '金十数据源已触发保护熔断',
        description: `当前数据年龄${extra?.ageSeconds != null ? `约 ${formatAge(extra.ageSeconds)}` : '未知'}；下次允许重试时间：${formatTimestamp(extra?.nextRetryAt ?? null)}。熔断期间优先展示本地快照，不会自动重试。`,
        actionLabel: '查看配额与熔断详情',
      }
    case 'STATE_STALE_CACHE':
      return {
        code,
        title: '当前为陈旧/延迟缓存快照',
        description: `当前展示本地快照，数据年龄${extra?.ageSeconds != null ? `约 ${formatAge(extra.ageSeconds)}` : '未知'}；与实时源存在时间差或刷新未确认成功，请以数据时间戳为准。`,
        actionLabel: '手动刷新当前视图',
      }
    case 'STATE_UNKNOWN_TIMESTAMP':
      return {
        code,
        title: '数据时点未知（已降级展示）',
        description: '缺少可信抓取或最近成功时间戳，按未知时点降级展示，未标记为实时。',
        actionLabel: '手动刷新当前视图',
        secondaryLabel: '查看状态详情',
      }
    case 'STATE_NO_CACHE':
      return {
        code,
        title: '本地尚未建立快照（或已按容量淘汰）',
        description: '本地快照为空且非网络异常。',
        actionLabel: '立即受控刷新',
      }
    case 'STATE_KLINE_EMPTY_24H':
      return {
        code,
        title: '近 24 小时无 1 分钟线数据 / 尚未拉取',
        description: '当前品种在 24 小时窗口内无缓存分钟线或尚未拉取。',
        actionLabel: '刷新微图（计入额度）',
        secondaryLabel: '关闭微图',
      }
    case 'STATE_ARTICLE_PLACEHOLDER':
      return {
        code,
        title: '原文正文不可用（占位/音频提示已拦截）',
        description: '正文不可用，仅保留标题、时间与原文外链。',
        actionLabel: '前往原文查看',
      }
    case 'STATE_UNCOVERED_OR_HTTP_ERR':
    default:
      return {
        code: 'STATE_UNCOVERED_OR_HTTP_ERR',
        title: '请求未完成（参数未覆盖或接口异常）',
        description: '参数超出覆盖范围或接口返回异常，请根据下方提示调整后重试。',
        actionLabel: '重试请求',
        secondaryLabel: '前往市场总览',
      }
  }
}

export type HttpErrorKind = 'uncovered' | 'unauthorized' | 'network' | 'server'

export function classifyHttpErrorState(err: unknown): HttpErrorKind {
  const status = (err as { status?: unknown } | null | undefined)?.status
  if (status === 422) return 'uncovered'
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 0 || err instanceof TypeError) return 'network'
  return 'server'
}

export function formatApiErrorZh(err: unknown): string {
  switch (classifyHttpErrorState(err)) {
    case 'uncovered':
      return '请求参数未获覆盖（仅限锁定 13 只主池或有效参数），请调整后重试。'
    case 'unauthorized':
      return '当前会话无权限访问该数据，请先确认登录状态。'
    case 'network':
      return '网络连接异常或请求超时，请稍后重试。'
    case 'server':
    default:
      return '资讯服务暂时异常，请稍后重试。'
  }
}

export function classifyPanelDegradedState(
  resp: {
    enabled?: boolean
    status?: string
    freshness_status?: string | null
    fetched_at_cst?: string | null
    last_success_at?: string | null
    pub_time?: string | null
    refresh_error?: string | null
  } | null,
  circuitIsOpen?: boolean,
): DegradedStateCode | null {
  if (resp && (resp.enabled === false || resp.status === 'disabled')) return 'STATE_BACKEND_DISABLED'
  if (circuitIsOpen || resp?.freshness_status === 'circuit_open') return 'STATE_CIRCUIT_OPEN'
  if (!resp) return null
  if (resp.status === 'no_cache') return 'STATE_NO_CACHE'
  const fresh = evaluateFreshness({
    freshness_status: resp.freshness_status,
    fetched_at_cst: resp.fetched_at_cst,
    last_success_at: resp.last_success_at,
    pub_time: resp.pub_time,
    refresh_error: resp.refresh_error,
    circuitIsOpen,
  })
  if (fresh.level === 'unknown' || resp.freshness_status === 'error') return 'STATE_UNKNOWN_TIMESTAMP'
  if (fresh.level === 'stale_cache' || fresh.level === 'delayed') return 'STATE_STALE_CACHE'
  return null
}

export function getFlashStableKey(item: {
  url?: string | null
  source_id?: string | number | null
  pub_time?: string | null
}): string {
  const sid = item.source_id === null || item.source_id === undefined ? '' : String(item.source_id)
  const base = sid !== '' ? `sid:${sid}` : `url:${item.url ?? ''}`
  return `${base}|${item.pub_time ?? ''}`
}

export function getClusterStableKey(c: { cluster_id: string }): string {
  return c.cluster_id
}

export function countNewItems<T>(base: T[], next: T[], keyFn: (t: T) => string): number {
  const keys = new Set(base.map(keyFn))
  let count = 0
  for (const item of next) {
    const k = keyFn(item)
    if (!keys.has(k)) {
      keys.add(k)
      count += 1
    }
  }
  return count
}

export function resolveBrowseUpdate<T>(
  displayed: T[],
  incoming: T[],
  frozen: boolean,
  keyFn: (t: T) => string,
): { displayed: T[]; pending: T[] | null; newCount: number } {
  if (frozen) {
    const newCount = countNewItems(displayed, incoming, keyFn)
    if (newCount > 0) return { displayed, pending: incoming, newCount }
    return { displayed, pending: null, newCount: 0 }
  }
  return { displayed: incoming, pending: null, newCount: 0 }
}

export function filterCalendarEntries<
  T extends {
    star?: number | null
    actual?: string | null
    revised?: string | null
    country?: string | null
    region?: string | null
    title?: string | null
  },
>(
  entries: T[],
  filter: { minStar?: number; status?: 'all' | 'pending' | 'published' | 'revised'; keyword?: string },
): T[] {
  const minStar = filter.minStar ?? 3
  const status = filter.status ?? 'all'
  const kw = (filter.keyword ?? '').trim().toLowerCase()
  return entries.filter(e => {
    if (Number(e.star ?? 0) < minStar) return false
    const actual = (e.actual ?? '').trim()
    const revised = (e.revised ?? '').trim()
    if (status === 'pending' && actual !== '') return false
    if (status === 'published' && actual === '') return false
    if (status === 'revised' && revised === '') return false
    if (kw) {
      const hay = `${e.country ?? ''} ${e.region ?? ''} ${e.title ?? ''}`.toLowerCase()
      if (!hay.includes(kw)) return false
    }
    return true
  })
}

export function summarizeHolidays(
  raw: unknown,
): Array<{ date: string; items: Array<{ exchange: string; reason: string }>; label: string }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const out: Array<{ date: string; items: Array<{ exchange: string; reason: string }>; label: string }> = []
  for (const [date, val] of Object.entries(raw as Record<string, unknown>)) {
    const items: Array<{ exchange: string; reason: string }> = []
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object') {
          const rec = item as { exchange?: unknown; reason?: unknown }
          items.push({ exchange: cleanUnknownText(rec.exchange), reason: cleanUnknownText(rec.reason) })
        } else if (typeof item === 'string') {
          items.push({ exchange: '交易所', reason: cleanUnknownText(item) })
        }
      }
    } else if (val && typeof val === 'object') {
      for (const [exchange, reason] of Object.entries(val as Record<string, unknown>)) {
        const text = reason && typeof reason === 'object'
          ? (reason as { reason?: unknown }).reason
          : reason
        items.push({ exchange: cleanUnknownText(exchange), reason: cleanUnknownText(text) })
      }
    } else if (typeof val === 'string') {
      items.push({ exchange: '交易所', reason: cleanUnknownText(val) })
    }
    if (items.length > 0) {
      out.push({
        date,
        items,
        label: `${date}：${items.map(i => `${i.exchange} ${i.reason}`).join('、')}`,
      })
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

export function guardHistoricalEntry<
  T extends {
    actual?: string | null
    revised?: string | null
    revision_id?: number | string | null
    fetched_at_cst?: string | null
    as_of_cst?: string | null
    is_historical?: boolean
  },
>(entry: T, cutoffIso?: string | null, revisionFilter?: number | null): T {
  const next = { ...entry }
  const effectiveCutoff = cutoffIso ?? (entry.is_historical && entry.as_of_cst ? entry.as_of_cst : undefined)
  let postCutoff = false
  if (effectiveCutoff && entry.fetched_at_cst) {
    const fetchedMs = parseCstTimestampMs(entry.fetched_at_cst)
    const cutoffMs = parseCstTimestampMs(effectiveCutoff)
    if (!Number.isNaN(fetchedMs) && !Number.isNaN(cutoffMs) && fetchedMs > cutoffMs) postCutoff = true
  }
  if (revisionFilter != null && Number.isFinite(Number(revisionFilter))) {
    const rev = Number(entry.revision_id)
    if (Number.isFinite(rev) && rev > Number(revisionFilter)) postCutoff = true
  }
  if (postCutoff) {
    next.actual = null
    next.revised = null
  }
  return next
}

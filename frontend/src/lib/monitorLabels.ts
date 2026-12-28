import { cnSignal } from '@/lib/signals'

/**
 * 监控中心 / 告警弹层上的规则类型、事件类型。
 * 这些键会直接出现在行内标签和通知徽标上，不能把原始英文键露给用户。
 */
const MONITOR_TAG_LABELS: Record<string, string> = {
  strategy: '策略',
  signal: '信号',
  price: '价格',
  market: '异动',
  sector: '板块',
  abnormal: '异动',
  abnormal_up: '上涨异动',
  abnormal_down: '下跌异动',
  volume_delta: '放量',
  date: '日期',
  date_reminder: '日期',
  ladder: '封单',
  paper: '模拟盘',
  paper_fill: '模拟盘',
  holdings: '持仓标的',
  buy_signal: '买入',
  sell_signal: '卖出',
  pool_entry: '进入',
  pool_exit: '移出',
  new_entry: '进入',
  dropped: '移出',
}

/**
 * 买卖信号命中层的 family chip。
 *
 * 只有两类对外: `minute_event`(事件) / `daily_fundamental`(基本面)。
 * `composite` **首批不渲染入口** —— 复合信号还没走完验证, 给它一个永远空的 chip
 * 只是在暗示"这里以后会有东西"。后端也不会返回 composite 命中, 这里是双保险。
 */
export const HIT_FAMILY_LABELS: Record<string, string> = {
  minute_event: '事件',
  daily_fundamental: '基本面',
}

/**
 * `direction_label` → 中文。**研究口径**, 不是下单方向。
 *
 * 刻意不用「买入 / 卖出」: 那两个字在本仓别处都是可执行动作。「偏多 / 偏空 / 观察」
 * 描述的是这条记录在研究上的倾向, 看完之后要不要动手与它无关。
 */
export const HIT_DIRECTION_LABELS: Record<string, string> = {
  research_buy: '研究·偏多',
  research_sell: '研究·偏空',
  research_watch: '研究·观察',
}

/** 命中 family → chip 文案; 未知或 composite 返回 null(不渲染)。 */
export function hitFamilyLabel(family: string | null | undefined): string | null {
  const raw = (family ?? '').trim()
  if (!raw) return null
  return HIT_FAMILY_LABELS[raw] ?? null
}

/** 命中 direction_label → 中文; 未知返回 null(不渲染, 也不回退成英文键)。 */
export function hitDirectionLabel(label: string | null | undefined): string | null {
  const raw = (label ?? '').trim()
  if (!raw) return null
  return HIT_DIRECTION_LABELS[raw] ?? null
}

function isInternalKey(raw: string): boolean {
  return /^[a-z][a-z0-9_]*$/.test(raw)
}

/**
 * 监控标签：已知类型给中文，内置信号走 cnSignal，认不出的内部键用「其他」。
 * 已经是中文的规则名、自定义名称原样保留。
 */
export function monitorTagLabel(key: string | null | undefined, customNames?: Record<string, string>): string {
  const raw = (key ?? '').trim()
  if (!raw) return '其他'
  if (raw.startsWith('sector_')) return '板块'
  if (MONITOR_TAG_LABELS[raw]) return MONITOR_TAG_LABELS[raw]
  const named = cnSignal(raw, customNames)
  if (named !== raw) return named
  if (isInternalKey(raw)) return '其他'
  return raw
}

/** 异动窗口 3d/10d/30d → 3日。any 或空表示不限窗口。 */
export function abnormalWindowLabel(window: string | null | undefined): string {
  if (!window || window === 'any') return '全部窗口'
  const match = /^(\d+)d$/i.exec(window.trim())
  if (match) return `${match[1]}日窗口`
  return '其他窗口'
}

/**
 * 告警正文里的内部写法。历史记录已经落盘，展示时再转一次。
 * 例如「间隔 3s」「3d偏离」。
 */
export function monitorDisplayText(text: string | null | undefined): string {
  if (!text) return ''
  return text
    .replace(/间隔\s*(\d+(?:\.\d+)?)\s*s\b/gi, '间隔 $1秒')
    .replace(/(^|[^\w])(\d+)d(?=偏离)/gi, '$1$2日')
    .replace(/\((\d+)\s*d\)/gi, '($1日)')
}

/**
 * 行内徽标：可读的规则名原样展示；空文本或内部键改走中文标签。
 */
export function monitorBadgeText(
  text: string | null | undefined,
  fallbackKey: string | null | undefined,
  customNames?: Record<string, string>,
): string {
  const shown = monitorDisplayText(text).trim()
  if (shown && !isInternalKey(shown)) return shown
  return monitorTagLabel(fallbackKey || shown, customNames)
}

/** 监控规则 scope → 中文标签 (不把原始英文键露给用户)。 */
export const MONITOR_SCOPE_LABELS: Record<string, string> = {
  symbols: '指定标的',
  watchlist_group: '自选分组',
  holdings: '持仓标的',
  all: '全市场',
  sector: '板块',
}

export function monitorScopeLabel(scope: string | null | undefined): string {
  const raw = (scope ?? '').trim()
  if (!raw) return '其他'
  return MONITOR_SCOPE_LABELS[raw] ?? '其他'
}

/**
 * 告警/可回测信号二分元数据 → 中文徽章。
 * 老历史记录没有这两个字段: 空值返回 '' (不渲染徽章), 未知键安全回退「其他」。
 */
export const ALERT_EVIDENCE_CLASS_LABELS: Record<string, string> = {
  alert_only: '盘中告警',
  backtestable_signal: '可回测信号',
}

export const ALERT_BAR_STATE_LABELS: Record<string, string> = {
  intraday_forming: '盘中形成中',
  bar_closed: 'K线已闭合',
  eod_confirmed: '收盘确认',
  'n/a': '',
}

/** 「可回测信号」徽章的 title 提示: 避免与 reverse 策略的「风险提示」误读。 */
export const BACKTESTABLE_SIGNAL_TITLE =
  '具备仓内回测路径，不代表已验证正期望；请结合策略验证标注判断'

function _alertLabelKey(value: unknown): string {
  // 损坏 JSON 可能把字段写成数字/对象: 只接受字符串, 其余按缺失处理 (不抛 TypeError)。
  return typeof value === 'string' ? value.trim() : ''
}

function _alertLabel(table: Record<string, string>, raw: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(table, raw) ? table[raw] : undefined
}

export function alertEvidenceClassLabel(
  evidenceClass: unknown,
  source?: unknown,
): string {
  const raw = _alertLabelKey(evidenceClass)
  if (!raw) return ''
  if (raw === 'alert_only' && source === 'date') return '规则提醒'
  return _alertLabel(ALERT_EVIDENCE_CLASS_LABELS, raw) ?? '其他'
}

/** 仅「可回测信号」附带 title 提示; 其余分级/老记录无提示。 */
export function alertEvidenceClassTitle(
  evidenceClass: unknown,
  source?: unknown,
): string {
  return alertEvidenceClassLabel(evidenceClass, source) === ALERT_EVIDENCE_CLASS_LABELS.backtestable_signal
    ? BACKTESTABLE_SIGNAL_TITLE
    : ''
}

export function alertBarStateLabel(barState: unknown): string {
  const raw = _alertLabelKey(barState)
  if (!raw) return ''
  return _alertLabel(ALERT_BAR_STATE_LABELS, raw) ?? '其他'
}

// ===== 只读信号证据卡 (evidence_card_v1) =====

export const EVIDENCE_CARD_STATUS_LABELS: Record<string, string> = {
  PASS: '通过',
  WARN: '警示',
  BLOCK: '阻断',
  INDETERMINATE: '不可判',
}

export const EVIDENCE_CARD_BLOCK_LABELS: Record<string, string> = {
  stale_market_data: '行情陈旧',
  evidence_expired: '证据已过期',
}

export const EVIDENCE_CARD_MISSING_LABELS: Record<string, string> = {
  sample_purpose: '样本用途',
  pool: '样本池',
  time_window: '时间窗',
  executable_at: '可执行时点',
  cost_assumption: '成本假设',
  benchmark_comparison: '基准对比',
  market_asof_ts: '行情时点',
  rule_version: '规则版本',
  validation_status_unknown: '验证状态未知',
  rule_version_mismatch: '规则参数已变更',
}

export const EVIDENCE_OBSERVATION_MODE_LABELS: Record<string, string> = {
  intraday_forming: '盘中形成中',
  eod_snapshot: '盘后快照',
  calendar_only: '仅日历',
}

export const VALIDATION_STATUS_LABELS: Record<string, string> = {
  reverse: '风险提示',
  retired: '已下线',
  unverified: '未经验证',
  reference_only: '仅供参考',
  unknown: '未知',
}

/** 未知/损坏输入一律安全回退, 绝不把英文内部键露给用户。 */
export function evidenceCardStatusLabel(status: unknown): string {
  const raw = _alertLabelKey(status)
  if (!raw) return '未知'
  return _alertLabel(EVIDENCE_CARD_STATUS_LABELS, raw) ?? '其他'
}

export function evidenceCardBlockLabel(code: unknown): string {
  const raw = _alertLabelKey(code)
  if (!raw) return '其他'
  return _alertLabel(EVIDENCE_CARD_BLOCK_LABELS, raw) ?? '其他'
}

export function evidenceCardMissingLabel(field: unknown): string {
  const raw = _alertLabelKey(field)
  if (!raw) return '其他'
  return _alertLabel(EVIDENCE_CARD_MISSING_LABELS, raw) ?? '其他'
}

export function evidenceObservationModeLabel(mode: unknown): string {
  const raw = _alertLabelKey(mode)
  if (!raw) return '未知'
  return _alertLabel(EVIDENCE_OBSERVATION_MODE_LABELS, raw) ?? '未知'
}

export function validationStatusLabel(value: unknown): string {
  const raw = _alertLabelKey(value)
  if (!raw) return '未知'
  return _alertLabel(VALIDATION_STATUS_LABELS, raw) ?? '未知'
}

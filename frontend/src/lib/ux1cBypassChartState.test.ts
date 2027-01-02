import { describe, expect, it } from 'vitest'
import { chartStateQueryDimension } from '@/lib/chartStateV1'
import { klineDailyQueryOptions } from '@/lib/kline'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { UX1C_UNAVAILABLE_REASON_MESSAGES_ZH } from '@/lib/ux1cChartWorkspace'
import {
  UX1C_BYPASS_INVALID_MESSAGE_PREFIX,
  UX1C_BYPASS_STRICT_PIT_MESSAGE_ZH,
  extractUx1cHttpErrorDetail,
  resolveUx1cEffectiveMinuteDate,
  resolveUx1cConvergenceDailyGate,
  resolveUx1cConvergenceMinuteGate,
  resolveUx1cBypassChartState,
  truncateUx1cBypassRowsAtAsOf,
  ux1cBypassLiveDailyRange,
  ux1cBypassPitContext,
  ux1cBypassTodayCst,
} from '@/lib/ux1cBypassChartState'

const TODAY = '2026-12-30'
const SYMBOL = '600000.SH'

function resolve(search: string, symbol: string = SYMBOL) {
  return resolveUx1cBypassChartState({ search, symbol, todayCst: TODAY })
}

describe('PR-UX1C-bypass 纯函数底座：唯一 parseChartStateV1 解析 + 本地闸门', () => {
  it('实时态（无 as_of）：ready，四维 PIT 上下文恒存在且默认 adjustment=none，不产生历史区间', () => {
    const result = resolve('')
    expect(result.state).toBe('ready')
    expect(result.messageZh).toBeNull()
    expect(result.reason).toBeNull()
    expect(result.errors).toEqual([])
    expect(result.chartState).not.toBeNull()
    expect(result.chartState?.schema_version).toBe('chart_state_v1')
    expect(result.chartState?.symbol).toBe(SYMBOL)
    expect(result.chartState?.interval).toBe('day')
    expect(result.chartState?.as_of).toBeNull()
    expect(result.chartState?.share_asof_mode).toBeNull()
    expect(result.chartState?.adjustment).toBe('none')
    // 四维 PIT 上下文始终非空对象（保证 queryKey 尾部恒为 4 维）
    expect(result.pitContext).toEqual({
      as_of: null,
      share_asof_mode: null,
      adjustment: 'none',
      source_snapshot_hash: null,
    })
    expect(result.dailyRange).toBeNull()
    expect(result.truncateAfter).toBeNull()
  })

  it('历史 display_compat：end_date=as_of 且 start_date<end_date，截断阈值=as_of，latest_bar_time 不进 queryKey', () => {
    const result = resolve(
      '?interval=day&as_of=2026-06-01&share_asof_mode=display_compat&adjustment=forward'
      + '&source_snapshot_hash=snap-01&latest_bar_time=2026-06-01T10:00:00Z',
    )
    expect(result.state).toBe('ready')
    expect(result.chartState?.as_of).toBe('2026-06-01')
    expect(result.chartState?.share_asof_mode).toBe('display_compat')
    expect(result.chartState?.adjustment).toBe('forward')
    expect(result.chartState?.source_snapshot_hash).toBe('snap-01')
    expect(result.chartState?.latest_bar_time).toBe('2026-06-01T10:00:00Z')
    expect(result.pitContext).toEqual({
      as_of: '2026-06-01',
      share_asof_mode: 'display_compat',
      adjustment: 'forward',
      source_snapshot_hash: 'snap-01',
    })
    expect(result.dailyRange).toEqual({ start: '2025-12-01', end: '2026-06-01' })
    expect(result.dailyRange!.start < result.dailyRange!.end).toBe(true)
    expect(result.truncateAfter).toBe('2026-06-01')

    // chart_state 维度 9 元组不含 latest_bar_time
    const dimension = chartStateQueryDimension(result.chartState)
    expect(dimension).not.toContain('latest_bar_time')
    expect(dimension).not.toContain('2026-06-01T10:00:00Z')

    // 完整 10 维 queryKey：四维 PIT 严格追加在末尾，latest_bar_time 禁入，持久化 false
    const options = klineDailyQueryOptions(
      SYMBOL,
      result.dailyRange!,
      undefined,
      result.chartState,
      result.pitContext,
    )
    const key = options.queryKey as readonly unknown[]
    expect(key.length).toBe(10)
    expect(key.slice(0, 4)).toEqual(['kline', SYMBOL, '2025-12-01', '2026-06-01'])
    expect(key.slice(6)).toEqual(['2026-06-01', 'display_compat', 'forward', 'snap-01'])
    expect(JSON.stringify(key)).not.toContain('latest_bar_time')
    expect(JSON.stringify(key)).not.toContain('2026-06-01T10:00:00Z')
    expect(shouldPersistQuery({ queryKey: key, state: { status: 'success' } })).toBe(false)
    // 正对照（夹具非空转）：可持久化白名单族仍为 true
    expect(shouldPersistQuery({ queryKey: ['watchlist'], state: { status: 'success' } })).toBe(true)
  })

  it('历史 as_of 的 start_date 以 as_of 为终点安全回推，月底不溢出且绝不到挂', () => {
    const result = resolve('?as_of=2026-03-31&share_asof_mode=display_compat&adjustment=none')
    expect(result.state).toBe('ready')
    expect(result.dailyRange).toEqual({ start: '2025-09-30', end: '2026-03-31' })
    expect(result.dailyRange!.start < result.dailyRange!.end).toBe(true)
  })

  it.each(['raw', 'qfq', 'hfq', 'none2'])('非法 adjustment=%s：原样中文错态，不静默降级为 none', (bad) => {
    const result = resolve(`?adjustment=${bad}`)
    expect(result.state).toBe('invalid')
    expect(result.reason).toBe('invalid_chart_state')
    expect(result.chartState).toBeNull()
    expect(result.pitContext).toBeNull()
    expect(result.dailyRange).toBeNull()
    expect(result.messageZh?.startsWith(UX1C_BYPASS_INVALID_MESSAGE_PREFIX)).toBe(true)
    expect(result.messageZh).toContain('adjustment 仅支持')
    expect(result.messageZh).toContain(bad)
    expect(result.errors.some(error => error.code === 'invalid_adjustment')).toBe(true)
  })

  it('非法 as_of=2026-02-30：原样中文错态，不忽略非法参数', () => {
    const result = resolve('?adjustment=none&as_of=2026-02-30&share_asof_mode=display_compat')
    expect(result.state).toBe('invalid')
    expect(result.reason).toBe('invalid_chart_state')
    expect(result.chartState).toBeNull()
    expect(result.dailyRange).toBeNull()
    expect(result.messageZh).toContain('as_of 必须为日历合法')
    expect(result.messageZh).toContain('2026-02-30')
    expect(result.errors.some(error => error.code === 'invalid_as_of')).toBe(true)
  })

  it('strict_pit：本地拦截并给出与模块 B/C 同源的中文 strict_pit 不可用提示', () => {
    const result = resolve('?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none')
    expect(result.state).toBe('strict_pit_blocked')
    expect(result.reason).toBe('strict_pit_daily_unsupported')
    expect(result.messageZh).toBe(UX1C_BYPASS_STRICT_PIT_MESSAGE_ZH)
    expect(UX1C_BYPASS_STRICT_PIT_MESSAGE_ZH).toBe(
      UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.strict_pit_daily_unsupported,
    )
    expect(result.messageZh).toContain('strict_pit')
    expect(result.messageZh).toContain('未发任何请求')
    expect(result.pitContext?.share_asof_mode).toBe('strict_pit')
    expect(result.dailyRange).toEqual({ start: '2025-12-01', end: '2026-06-01' })
  })

  it('interval=1m 不在本页静默降级为日 K：本地拦截', () => {
    const result = resolve('?interval=1m')
    expect(result.state).toBe('interval_blocked')
    expect(result.reason).toBe('interval_not_supported')
    expect(result.messageZh).toContain('interval=1m')
    expect(result.messageZh).toContain('未发出任何 K 线 HTTP 请求')
    expect(result.dailyRange).toBeNull()
  })

  it('非法 interval / 重复参数 / visible_range / 空 symbol 一律 invalid（不降级）', () => {
    const badInterval = resolve('?interval=5m')
    expect(badInterval.state).toBe('invalid')
    expect(badInterval.messageZh).toContain('interval 仅支持')

    const duplicated = resolve('?adjustment=none&adjustment=forward')
    expect(duplicated.state).toBe('invalid')
    expect(duplicated.messageZh).toContain('重复')

    const forbidden = resolve('?visible_range=2026-01-01..2026-06-01')
    expect(forbidden.state).toBe('invalid')
    expect(forbidden.messageZh).toContain('visible_range')

    const noSymbol = resolveUx1cBypassChartState({ search: '', symbol: '   ', todayCst: TODAY })
    expect(noSymbol.state).toBe('invalid')
    expect(noSymbol.messageZh).toContain('symbol')
  })

  it('symbol 由页面注入（URL 中的历史 symbol 不覆盖当前选中标的）；parseChartStateV1 唯一解析', () => {
    const result = resolve('?symbol=000001.SH&interval=day&adjustment=none', '399006.SZ')
    expect(result.state).toBe('ready')
    expect(result.chartState?.symbol).toBe('399006.SZ')
    expect(chartStateQueryDimension(result.chartState)).toContain('399006.SZ')
  })

  it('ux1cBypassPitContext 始终映射四维（source_snapshot_hash 缺失严格 null）', () => {
    const result = resolve('?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none')
    expect(result.chartState).not.toBeNull()
    expect(ux1cBypassPitContext(result.chartState!)).toEqual({
      as_of: '2026-06-01',
      share_asof_mode: 'display_compat',
      adjustment: 'none',
      source_snapshot_hash: null,
    })
  })
})

describe('PR-UX1C-bypass 纯函数：区间 / 客户端未来行截断 / 上海时区日期', () => {
  it('truncateUx1cBypassRowsAtAsOf：丢弃晚于 as_of 的未来行；实时态原样拷贝', () => {
    const rows = [
      { date: '2026-05-29', close: 1 },
      { date: '2026-06-01', close: 2 },
      { date: '2026-06-02', close: 3 },
      { date: '2026-06-05', close: 4 },
    ]
    expect(truncateUx1cBypassRowsAtAsOf(rows, '2026-06-01').map(r => r.date)).toEqual([
      '2026-05-29',
      '2026-06-01',
    ])
    const live = truncateUx1cBypassRowsAtAsOf(rows, null)
    expect(live.map(r => r.date)).toEqual(rows.map(r => r.date))
    expect(live).not.toBe(rows)
  })

  it('ux1cBypassLiveDailyRange：12 个月安全回推且 start<end', () => {
    const range = ux1cBypassLiveDailyRange(TODAY, 12)
    expect(range).toEqual({ start: '2025-12-30', end: '2026-12-30' })
    expect(range.start < range.end).toBe(true)
  })

  it('ux1cBypassTodayCst：按 Asia/Shanghai 取日（跨 UTC 日界不提前/不拖后）', () => {
    expect(ux1cBypassTodayCst(new Date('2026-12-30T15:59:00.000Z'))).toBe('2026-12-30')
    expect(ux1cBypassTodayCst(new Date('2026-12-30T16:30:00.000Z'))).toBe('2026-12-31')
  })
})

describe('组件级收敛闸门（StockDailyKChart / StockIntradayChart / StockPanel 共用）', () => {
  it('日 K 闸门：ready + chartState/pitContext 对齐 → allowed；非 ready / 非法 / 标的不一致 / PIT 错配全部 fail-closed', () => {
    const ready = resolve('?share_asof_mode=display_compat&adjustment=none')
    expect(resolveUx1cConvergenceDailyGate(ready, SYMBOL)).toEqual({
      allowed: true,
      reason: null,
      messageZh: null,
    })

    const strict = resolve('?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none')
    const strictGate = resolveUx1cConvergenceDailyGate(strict, SYMBOL)
    expect(strictGate.allowed).toBe(false)
    expect(strictGate.reason).toBe('strict_pit_daily_unsupported')
    expect(strictGate.messageZh).toBe(UX1C_BYPASS_STRICT_PIT_MESSAGE_ZH)

    const invalid = resolve('?adjustment=raw')
    const invalidGate = resolveUx1cConvergenceDailyGate(invalid, SYMBOL)
    expect(invalidGate.allowed).toBe(false)
    expect(invalidGate.reason).toBe('invalid_chart_state')
    expect(invalidGate.messageZh).toContain('adjustment 仅支持')

    const wrongSymbol = resolveUx1cConvergenceDailyGate(ready, '000001.SH')
    expect(wrongSymbol.allowed).toBe(false)
    expect(wrongSymbol.messageZh).toContain('不一致')

    const pitMismatch = resolveUx1cConvergenceDailyGate(
      { ...ready, pitContext: { ...ready.pitContext!, adjustment: 'forward' } },
      SYMBOL,
    )
    expect(pitMismatch.allowed).toBe(false)
    expect(pitMismatch.messageZh).toContain('口径不一致')

    const missing = resolveUx1cConvergenceDailyGate(
      { ...ready, chartState: null, pitContext: null },
      SYMBOL,
    )
    expect(missing.allowed).toBe(false)
  })

  it('分钟闸门：允许仅实时 display_compat + adjustment=none + 非历史 as_of；forward/strict_pit/历史 as_of 一律 0 HTTP', () => {
    const liveOk = resolve('?share_asof_mode=display_compat&adjustment=none')
    expect(resolveUx1cConvergenceMinuteGate(liveOk, SYMBOL)).toEqual({
      allowed: true,
      reason: null,
      messageZh: null,
    })
    // share_asof_mode 缺省但 adjustment=none 的实时态同样允许
    const liveNoMode = resolve('')
    expect(resolveUx1cConvergenceMinuteGate(liveNoMode, SYMBOL).allowed).toBe(true)

    const forward = resolve('?share_asof_mode=display_compat&adjustment=forward')
    const forwardGate = resolveUx1cConvergenceMinuteGate(forward, SYMBOL)
    expect(forwardGate.allowed).toBe(false)
    expect(forwardGate.reason).toBe('minute_adjustment_unsupported')
    expect(forwardGate.messageZh).toBe(UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.minute_adjustment_unsupported)

    const strict = resolve('?as_of=2026-06-01&share_asof_mode=strict_pit&adjustment=none')
    const strictGate = resolveUx1cConvergenceMinuteGate(strict, SYMBOL)
    expect(strictGate.allowed).toBe(false)
    expect(strictGate.reason).toBe('history_minute_unavailable')
    expect(strictGate.messageZh).toBe(UX1C_UNAVAILABLE_REASON_MESSAGES_ZH.history_minute_unavailable)

    const history = resolve('?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none')
    expect(history.state).toBe('ready')
    const historyGate = resolveUx1cConvergenceMinuteGate(history, SYMBOL)
    expect(historyGate.allowed).toBe(false)
    expect(historyGate.reason).toBe('history_minute_unavailable')
    expect(historyGate.messageZh).toContain('历史时点')

    const invalid = resolve('?adjustment=raw')
    expect(resolveUx1cConvergenceMinuteGate(invalid, SYMBOL).allowed).toBe(false)

    const wrongSymbol = resolveUx1cConvergenceMinuteGate(liveOk, '000001.SH')
    expect(wrongSymbol.allowed).toBe(false)
    expect(wrongSymbol.messageZh).toContain('分时标的')

    const pitMismatch = resolveUx1cConvergenceMinuteGate(
      { ...liveOk, pitContext: { ...liveOk.pitContext!, source_snapshot_hash: 'snap-x' } },
      SYMBOL,
    )
    expect(pitMismatch.allowed).toBe(false)
    expect(pitMismatch.messageZh).toContain('口径不一致')
  })
})

describe('R2 纯函数：渲染期分钟日期门控 + HTTP 错误原文提取', () => {
  it('resolveUx1cEffectiveMinuteDate：OFF 原样；ON 晚于 as_of 立即失活；无 as_of 或合法日期原样', () => {
    // OFF 原样（零回归）
    expect(resolveUx1cEffectiveMinuteDate(false, '2026-06-02', '2026-05-30')).toBe('2026-06-02')
    expect(resolveUx1cEffectiveMinuteDate(false, null, null)).toBeNull()
    // ON：晚于 as_of → null（渲染期即 enabled=false，0 越界分钟 HTTP）
    expect(resolveUx1cEffectiveMinuteDate(true, '2026-06-02', '2026-05-30')).toBeNull()
    expect(resolveUx1cEffectiveMinuteDate(true, '2026-05-31', '2026-05-30')).toBeNull()
    // ON：等于 / 早于 / 实时无 as_of → 原样
    expect(resolveUx1cEffectiveMinuteDate(true, '2026-05-30', '2026-05-30')).toBe('2026-05-30')
    expect(resolveUx1cEffectiveMinuteDate(true, '2026-05-29', '2026-05-30')).toBe('2026-05-29')
    expect(resolveUx1cEffectiveMinuteDate(true, '2026-06-02', null)).toBe('2026-06-02')
    expect(resolveUx1cEffectiveMinuteDate(true, null, '2026-05-30')).toBeNull()
  })

  it('extractUx1cHttpErrorDetail：仅 422 原样返回后端 detail / ApiError.message，无有效 detail 返回 null', () => {
    // 松散错误对象：detail 优先且逐字节原样
    expect(extractUx1cHttpErrorDetail({ status: 422, detail: '后端原文 detail 中文', message: 'other' }))
      .toEqual({ status: 422, detail: '后端原文 detail 中文' })
    // ApiError 形状（core.ts 把后端 detail 放进 message）
    expect(extractUx1cHttpErrorDetail({ name: 'ApiError', status: 422, message: '复权口径不支持' }))
      .toEqual({ status: 422, detail: '复权口径不支持' })
    // data.detail 嵌套
    expect(extractUx1cHttpErrorDetail({ status: 422, data: { detail: '嵌套 detail' } }))
      .toEqual({ status: 422, detail: '嵌套 detail' })
    // 只认状态行 / 空串 / 非对象 → null（调用方回退通用中文错误）
    expect(extractUx1cHttpErrorDetail({ status: 422, message: '422 Unprocessable Entity' }))
      .toEqual({ status: 422, detail: null })
    expect(extractUx1cHttpErrorDetail({ status: 422, detail: '   ' }))
      .toEqual({ status: 422, detail: null })
    expect(extractUx1cHttpErrorDetail(null)).toEqual({ status: null, detail: null })
    expect(extractUx1cHttpErrorDetail('')).toEqual({ status: null, detail: null })
    expect(extractUx1cHttpErrorDetail('字符串 detail')).toEqual({ status: null, detail: null })
  })

  it('PR-UX4-2：非 422（403/404/500/无状态码网络错误）一律不透传原文，detail 恒为 null 由调用方回退中文通用文案', () => {
    // 浏览器网络 TypeError：绝不透传 Failed to fetch 英文原文
    expect(extractUx1cHttpErrorDetail(new TypeError('Failed to fetch')))
      .toEqual({ status: null, detail: null })
    expect(extractUx1cHttpErrorDetail(new TypeError('Failed to fetch')).detail).toBeNull()
    expect(String(extractUx1cHttpErrorDetail(new TypeError('Failed to fetch')).detail))
      .not.toContain('Failed to fetch')
    // 非 422 后端 detail / ApiError.message 即使非空也必须隐藏
    expect(extractUx1cHttpErrorDetail({ status: 500, detail: '后端 500 原始 detail', message: 'other' }))
      .toEqual({ status: 500, detail: null })
    expect(extractUx1cHttpErrorDetail({ status: 403, message: '无权限' }))
      .toEqual({ status: 403, detail: null })
    expect(extractUx1cHttpErrorDetail({ status: 404, data: { detail: '嵌套 detail' } }))
      .toEqual({ status: 404, detail: null })
    expect(extractUx1cHttpErrorDetail({ status: 0, message: '网络错误' }))
      .toEqual({ status: 0, detail: null })
    expect(extractUx1cHttpErrorDetail(new Error('Load failed')))
      .toEqual({ status: null, detail: null })
    // 正对照：422 仍原样展示（证明收紧未误伤 422）
    expect(extractUx1cHttpErrorDetail({ status: 422, detail: '后端 422 原文' }))
      .toEqual({ status: 422, detail: '后端 422 原文' })
  })
})

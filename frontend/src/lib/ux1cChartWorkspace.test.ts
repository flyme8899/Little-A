// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/core'
import {
  UX1C_INTERVAL_CAPABILITY_ALLOWLIST,
  UX1C_SHORTCUT_INTERVAL_KEYS,
  UX1C_WORKSPACE_INTERVALS,
  assertUx1cRowContextMatches,
  classifyUx1cEventAnchor,
  classifyUx1cFetchError,
  classifyUx1cMinuteResponse,
  classifyUx1cRollupResponse,
  canCommitUx1cOverlayResponse,
  filterUx1cWatchPlans,
  isolateUx1cDualHash,
  isUx1cMinuteRequestPermitted,
  parseUx1cFiniteNumber,
  readUx1cWorkspaceUrlParam,
  resolveUx1cChartWorkspaceEnabled,
  shouldHandleUx1cShortcut,
  stripUx1cWorkspaceParams,
  ux1cIntervalCapability,
  ux1cMarkerBarIndex,
  ux1cNormalizeMinuteStamp,
  ux1cSupportedEndpoint,
  computeUx1cDailyDateRange,
  ux1cShiftMonthsBack,
} from './ux1cChartWorkspace'
import { UX1C_UNAVAILABLE_REASON_MESSAGES_ZH } from './ux1cChartWorkspace'

beforeEach(() => {
  window.sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe('UX-1C 显式 URL 参数（显式 0 永久优先）', () => {
  it('chart_workspace=1 / tf-ui-v9-chart-workspace=1 各自生效', () => {
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=1')).toBe(true)
    expect(readUx1cWorkspaceUrlParam('?tf-ui-v9-chart-workspace=1')).toBe(true)
  })

  it('任一参数显式 0 永久优先：压过另一个 1、压过存储偏好', () => {
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=1&tf-ui-v9-chart-workspace=0')).toBe(false)
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=0&tf-ui-v9-chart-workspace=1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_workspace=0', '1', '1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?tf-ui-v9-chart-workspace=0&chart_workspace=1', '1', '1')).toBe(false)
  })

  it('非法值（true/yes/2/空串/乱码）忽略并回落下一优先级', () => {
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=true')).toBeNull()
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=yes')).toBeNull()
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=2')).toBeNull()
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=')).toBeNull()
    expect(readUx1cWorkspaceUrlParam('?chart_workspace=%E4%B9%B1%E7%A0%81')).toBeNull()
    expect(resolveUx1cChartWorkspaceEnabled('?chart_workspace=true', '1', null)).toBe(true)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_workspace=2', null, '1')).toBe(true)
  })

  it('?ux_preview=1 与 tf-ux-1b-theme 与图表工作区完全独立，不得隐式打开', () => {
    expect(resolveUx1cChartWorkspaceEnabled('?ux_preview=1', null, null)).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('', '1', null)).toBe(true)
    // ux_preview 开启但未显式设置图表工作区时，仅由既有存储偏好决定
    expect(resolveUx1cChartWorkspaceEnabled('?ux_preview=1&foo=bar', null, null)).toBe(false)
  })

  it('优先级回落链：显式 > session 预览 > localStorage 偏好 > 默认 false', () => {
    expect(resolveUx1cChartWorkspaceEnabled('', null, null)).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('', '1', null)).toBe(true)
    expect(resolveUx1cChartWorkspaceEnabled('', '0', null)).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('', null, '1')).toBe(true)
    expect(resolveUx1cChartWorkspaceEnabled('', null, '0')).toBe(false)
  })

  it('既有 chart_ws URL 显式值压过 session 预览与本地偏好；多值时任一 0 即 false', () => {
    expect(resolveUx1cChartWorkspaceEnabled('?chart_ws=0', '1', '1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_ws=1', null, '0')).toBe(true)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_ws=1&chart_ws=0', null, '1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_ws=1&chart_ws=1', null, '0')).toBe(true)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_ws=bad', '0', '1')).toBe(true)
  })

  it('P2-6 三参数任一显式 0 永久优先：压过其他参数的 1 与一切存储偏好', () => {
    expect(resolveUx1cChartWorkspaceEnabled('?chart_workspace=1&chart_ws=0', '1', '1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?tf-ui-v9-chart-workspace=1&chart_ws=0', '1', '1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_workspace=0&tf-ui-v9-chart-workspace=1&chart_ws=1', '1', '1')).toBe(false)
    expect(resolveUx1cChartWorkspaceEnabled('?chart_ws=1&chart_workspace=1&tf-ui-v9-chart-workspace=1', null, null)).toBe(true)
  })

  it('stripUx1cWorkspaceParams 只剥离两个显式参数与 chart_ws，保留其余 query 与 hash', () => {
    expect(stripUx1cWorkspaceParams('?chart_workspace=1&foo=bar')).toBe('?foo=bar')
    expect(stripUx1cWorkspaceParams('?tf-ui-v9-chart-workspace=0&chart_workspace=1&a=1')).toBe('?a=1')
    expect(stripUx1cWorkspaceParams('?chart_workspace=0')).toBe('')
    expect(stripUx1cWorkspaceParams('?chart_ws=1&chart_workspace=0')).toBe('')
    expect(stripUx1cWorkspaceParams('?chart_ws=0&foo=bar')).toBe('?foo=bar')
  })
})

describe('静态周期 capability allowlist（0 发 HTTP 的未支持周期）', () => {
  it('7 个周期与快捷键 1–7 一一对应', () => {
    expect(UX1C_WORKSPACE_INTERVALS).toEqual(['1m', '5m', '15m', '60m', 'day', 'week', 'month'])
    expect(UX1C_SHORTCUT_INTERVAL_KEYS).toEqual({
      '1': '1m', '2': '5m', '3': '15m', '4': '60m', '5': 'day', '6': 'week', '7': 'month',
    })
  })

  it('仅 main@f678a514 后端真实存在契约的周期放行：day/1m/week/month', () => {
    expect(ux1cIntervalCapability('day')).toEqual({ supported: true, endpoint: 'daily' })
    expect(ux1cIntervalCapability('1m')).toEqual({ supported: true, endpoint: 'minute' })
    expect(ux1cIntervalCapability('week')).toEqual({ supported: true, endpoint: 'rollup' })
    expect(ux1cIntervalCapability('month')).toEqual({ supported: true, endpoint: 'rollup' })
    expect(ux1cSupportedEndpoint('day')).toBe('daily')
    expect(ux1cSupportedEndpoint('1m')).toBe('minute')
    expect(ux1cSupportedEndpoint('week')).toBe('rollup')
    expect(ux1cSupportedEndpoint('month')).toBe('rollup')
  })

  it('5m/15m/60m 无后端聚合端点契约：本地 unavailable + unsupported_interval，禁止发请求', () => {
    for (const interval of ['5m', '15m', '60m'] as const) {
      const cap = UX1C_INTERVAL_CAPABILITY_ALLOWLIST[interval]
      expect(cap.supported).toBe(false)
      if (!cap.supported) expect(cap.reason).toBe('unsupported_interval')
      expect(ux1cSupportedEndpoint(interval)).toBeNull()
    }
  })
})

describe('显式中文原因枚举（unavailable / stale / 空数据 三态严格互斥）', () => {
  it('HTTP 403 → forbidden；422 → invalid_params；其余 → fetch_failed；中止 → aborted', () => {
    expect(classifyUx1cFetchError(new ApiError('无权限', 403))).toMatchObject({ kind: 'unavailable', reason: 'forbidden' })
    expect(classifyUx1cFetchError(new ApiError('参数非法', 422))).toMatchObject({ kind: 'unavailable', reason: 'invalid_params' })
    expect(classifyUx1cFetchError(new ApiError('服务器错误', 500))).toMatchObject({ kind: 'unavailable', reason: 'fetch_failed' })
    const abortError = new Error('aborted')
    abortError.name = 'AbortError'
    expect(classifyUx1cFetchError(abortError)).toMatchObject({ kind: 'aborted' })
    expect(classifyUx1cFetchError(new Error('boom'))).toMatchObject({ kind: 'unavailable', reason: 'fetch_failed' })
  })

  it('分钟响应：空集 → empty（绝不替代 unavailable）；返回日期早于请求日期 → stale', () => {
    expect(classifyUx1cMinuteResponse({ rows: [], date: '2026-12-31' }, '2026-12-31')).toMatchObject({ kind: 'empty', reason: 'empty_bars' })
    expect(classifyUx1cMinuteResponse({ rows: [{ open: 1 }], date: '2026-12-30' }, '2026-12-31')).toMatchObject({ kind: 'stale' })
    expect(classifyUx1cMinuteResponse({ rows: [{ open: 1 }], date: '2026-12-31' }, '2026-12-31')).toMatchObject({ kind: 'ready' })
    expect(classifyUx1cMinuteResponse({ rows: [{ open: 1 }], date: null }, null)).toMatchObject({ kind: 'ready' })
  })

  it('rollup 响应：空集 → empty；有桶 → ready（临时桶由 has_provisional_bar 独立角标表达）', () => {
    expect(classifyUx1cRollupResponse({ bars: [] })).toMatchObject({ kind: 'empty', reason: 'empty_bars' })
    expect(classifyUx1cRollupResponse({ bars: [{ period_start: '2026-12-29' }] })).toMatchObject({ kind: 'ready' })
  })

  it('三态原因文案全中文且互不替代（0 英文 unknown）', () => {
    for (const message of Object.values(UX1C_UNAVAILABLE_REASON_MESSAGES_ZH)) {
      expect(message).not.toMatch(/unknown/i)
      expect(message.length).toBeGreaterThan(8)
    }
  })
})

describe('分钟前置判定（分钟端点不接受 adjustment / as_of 查询参数）', () => {
  it('adjustment=none 允许发请求；forward → 本地 unavailable 0 发 HTTP，绝不静默降级', () => {
    expect(isUx1cMinuteRequestPermitted('none', null)).toEqual({ permitted: true, reason: null })
    const result = isUx1cMinuteRequestPermitted('forward', null)
    expect(result.permitted).toBe(false)
    expect(result.reason).toBe('minute_adjustment_unsupported')
  })

  it('strict_pit 分钟契约不存在：本地 unavailable + history_minute_unavailable，0 发 HTTP', () => {
    expect(isUx1cMinuteRequestPermitted('none', '2026-12-31', 'strict_pit')).toEqual({ permitted: false, reason: 'history_minute_unavailable' })
    expect(isUx1cMinuteRequestPermitted('none', null, 'strict_pit')).toEqual({ permitted: false, reason: 'history_minute_unavailable' })
    expect(isUx1cMinuteRequestPermitted('none', null, 'display_compat')).toEqual({ permitted: true, reason: null })
    expect(isUx1cMinuteRequestPermitted('none', null, null)).toEqual({ permitted: true, reason: null })
  })
})

describe('双哈希隔离（缺失严格 null，禁空串禁互填）', () => {
  it('缺失/空串/空白一律严格 null；合法值各自保留', () => {
    expect(isolateUx1cDualHash({})).toEqual({ source_snapshot_hash: null, bar_data_hash: null })
    expect(isolateUx1cDualHash({ source_snapshot_hash: '', bar_data_hash: '  ' })).toEqual({ source_snapshot_hash: null, bar_data_hash: null })
    expect(isolateUx1cDualHash({ source_snapshot_hash: 'abc', bar_data_hash: 'def' })).toEqual({ source_snapshot_hash: 'abc', bar_data_hash: 'def' })
  })

  it('rollup 场景：仅 bar_data_hash 透出，source_snapshot_hash 恒 null，bar_data_hash 绝不冒充快照哈希', () => {
    const isolated = isolateUx1cDualHash({ source_snapshot_hash: null, bar_data_hash: 'barchash64' })
    expect(isolated.source_snapshot_hash).toBeNull()
    expect(isolated.bar_data_hash).toBe('barchash64')
  })
})

describe('观察计划位资格过滤（排除 archived/superseded/strict_pit/跨 as_of 错配）', () => {
  const basePlan = { plan_id: 'p1', symbol: '600000.SH', price: 10.5, as_of: null, share_asof_mode: null, status: 'active' }

  it('当日交互模式：排除 archived / superseded / strict_pit / 绑定历史日期的计划', () => {
    const result = filterUx1cWatchPlans([
      basePlan,
      { ...basePlan, plan_id: 'p2', status: 'archived' },
      { ...basePlan, plan_id: 'p3', status: 'superseded' },
      { ...basePlan, plan_id: 'p4', share_asof_mode: 'strict_pit' },
      { ...basePlan, plan_id: 'p5', as_of: '2026-12-30' },
      { ...basePlan, plan_id: 'p6', symbol: '000001.SZ' },
      { ...basePlan, plan_id: 'p7', price: Number.NaN },
      { plan_id: '', symbol: '600000.SH', price: 1 },
    ], { symbol: '600000.SH', viewAsOf: null })
    expect(result.eligible.map(p => p.plan_id)).toEqual(['p1'])
    const reasons = Object.fromEntries(result.excluded.map(e => [e.plan_id, e.reason]))
    expect(reasons['p2']).toBe('archived')
    expect(reasons['p3']).toBe('superseded')
    expect(reasons['p4']).toBe('strict_pit')
    expect(reasons['p5']).toBe('as_of_mismatch')
    expect(reasons['p6']).toBe('symbol_mismatch')
    expect(reasons['p7']).toBe('invalid_price')
  })

  it('历史只读视图：跨日合格计划进入 staleInHistoryView（展示必须带跨日过期提示），不冒充当日计划', () => {
    const result = filterUx1cWatchPlans([
      basePlan,
      { ...basePlan, plan_id: 'p2', as_of: '2026-12-31' },
    ], { symbol: '600000.SH', viewAsOf: '2026-12-31' })
    // P3-5：历史视图下 as_of=null 的当前计划被排除（as_of_mismatch），仅绑定该历史日的计划合格
    expect(result.eligible.map(p => p.plan_id)).toEqual(['p2'])
    expect(result.staleInHistoryView).toEqual([])
    const crossDay = filterUx1cWatchPlans([{ ...basePlan, plan_id: 'p3', as_of: '2026-12-30' }], { symbol: '600000.SH', viewAsOf: '2026-12-31' })
    expect(crossDay.eligible).toEqual([])
    expect(crossDay.staleInHistoryView.map(p => p.plan_id)).toEqual(['p3'])
  })
})

describe('事件证据锚点（B-02 6 元组门禁 + 跨日 stale）', () => {
  const validAnchor = {
    symbol: '600000.SH',
    bar_time: '2026-12-31 14:55:00',
    adjustment: 'none',
    as_of: '2026-12-31',
    source_snapshot_hash: 'a'.repeat(64),
    rule_version: 'rule_v1',
  }

  it('6 元组齐全合法 → ready 且坐标可用', () => {
    expect(classifyUx1cEventAnchor(validAnchor, { symbol: '600000.SH', viewAsOf: '2026-12-31' })).toMatchObject({ status: 'ready' })
    expect(classifyUx1cEventAnchor(validAnchor, { symbol: '600000.SH', viewAsOf: null })).toMatchObject({ status: 'ready' })
  })

  it('异标锚点拒绝绘制：000001.SZ 锚点在 600519.SH 视图 → unavailable symbol_mismatch，不猜坐标', () => {
    const mismatched = classifyUx1cEventAnchor({ ...validAnchor, symbol: '000001.SZ' }, { symbol: '600519.SH', viewAsOf: null })
    expect(mismatched.status).toBe('unavailable')
    if (mismatched.status === 'unavailable') expect(mismatched.reason_code).toBe('symbol_mismatch')
    expect(mismatched.target).toBeNull()
  })

  it('bar_time 日期段与视图 as_of 跨日不一致 → stale 过期提示', () => {
    const staleBarTime = classifyUx1cEventAnchor({ ...validAnchor, bar_time: '2026-12-30 14:55:00' }, { symbol: '600000.SH', viewAsOf: '2026-12-31' })
    expect(staleBarTime.status).toBe('stale')
    expect(staleBarTime.target).toBeNull()
  })

  it('缺 source_snapshot_hash / 拿 bar_data_hash 冒充 → unavailable，绝不猜坐标', () => {
    const missing = classifyUx1cEventAnchor({ ...validAnchor, source_snapshot_hash: null }, { symbol: '600000.SH', viewAsOf: '2026-12-31' })
    expect(missing.status).toBe('unavailable')
    expect(missing.target).toBeNull()
    const impostor = classifyUx1cEventAnchor({ ...validAnchor, source_snapshot_hash: null, bar_data_hash: 'b'.repeat(64) }, { symbol: '600000.SH', viewAsOf: '2026-12-31' })
    expect(impostor.status).toBe('unavailable')
    if (impostor.status === 'unavailable') expect(impostor.reason_code).toBe('bar_data_hash_not_accepted')
  })

  it('6 元组合法但 as_of 与视图跨日不一致 → stale 过期提示（不猜坐标）', () => {
    const stale = classifyUx1cEventAnchor(validAnchor, { symbol: '600000.SH', viewAsOf: '2026-12-30' })
    expect(stale.status).toBe('stale')
    expect(stale.target).toBeNull()
  })
})

describe('受控快捷键防抢焦点红线', () => {
  const baseEvent = { defaultPrevented: false, ctrlKey: false, metaKey: false, altKey: false, target: null }

  it('输入类焦点（input/textarea/select/contenteditable）静默跳过', () => {
    const mkTarget = (tag: string, contentEditable = false) => ({ tagName: tag, isContentEditable: contentEditable })
    expect(shouldHandleUx1cShortcut({ ...baseEvent, target: mkTarget('INPUT') }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut({ ...baseEvent, target: mkTarget('TEXTAREA') }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut({ ...baseEvent, target: mkTarget('SELECT') }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut({ ...baseEvent, target: mkTarget('DIV', true) }, false)).toBe(false)
  })

  it('defaultPrevented / Ctrl|Meta|Alt / 高层浮层打开 一律静默跳过', () => {
    expect(shouldHandleUx1cShortcut({ ...baseEvent, defaultPrevented: true }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut({ ...baseEvent, ctrlKey: true }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut({ ...baseEvent, metaKey: true }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut({ ...baseEvent, altKey: true }, false)).toBe(false)
    expect(shouldHandleUx1cShortcut(baseEvent, true)).toBe(false)
  })

  it('正常按键（无焦点冲突、无修饰、无浮层）放行', () => {
    expect(shouldHandleUx1cShortcut({ ...baseEvent, target: { tagName: 'BUTTON' } }, false)).toBe(true)
    expect(shouldHandleUx1cShortcut(baseEvent, false)).toBe(true)
  })
})

describe('切票唯一行上下文（重复 symbol 防串票）', () => {
  it('rowIndex 或 symbol 任一不一致即拒绝提交', () => {
    expect(assertUx1cRowContextMatches({ rowIndex: 3, symbol: '600000.SH' }, { rowIndex: 3, symbol: '600000.SH' })).toBe(true)
    expect(assertUx1cRowContextMatches({ rowIndex: 3, symbol: '600000.SH' }, { rowIndex: 4, symbol: '600000.SH' })).toBe(false)
    expect(assertUx1cRowContextMatches({ rowIndex: 3, symbol: '600000.SH' }, { rowIndex: 3, symbol: '000001.SZ' })).toBe(false)
  })
})

describe('叠加层响应提交守卫（三重门，变异自证锁定）', () => {
  const base = { aborted: false, isCurrentSeq: true, rowMatches: true }
  it('全部通过才提交', () => {
    expect(canCommitUx1cOverlayResponse(base)).toBe(true)
  })
  it('已中止响应物理丢弃', () => {
    expect(canCommitUx1cOverlayResponse({ ...base, aborted: true })).toBe(false)
  })
  it('非当前 seq（晚到响应）物理丢弃，绝不改写可见状态', () => {
    expect(canCommitUx1cOverlayResponse({ ...base, isCurrentSeq: false })).toBe(false)
  })
  it('行上下文不匹配（重复 symbol 串票）物理丢弃', () => {
    expect(canCommitUx1cOverlayResponse({ ...base, rowMatches: false })).toBe(false)
  })
})

describe('R2（Grok R1 15 项）追加防线', () => {
  const dayBars = [
    { time: '2026-12-24', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
    { time: '2026-12-25', open: 10.5, high: 11.5, low: 9.5, close: 11, volume: 1 },
  ]
  const minuteBars = [
    { time: '2026-12-31 09:30:00', open: 10, high: 10.1, low: 9.9, close: 10, volume: 1 },
    { time: '2026-12-31 09:31:00', open: 10, high: 10.1, low: 9.9, close: 10, volume: 1 },
  ]
  const rangeBars = [
    { time: '2026-12-01 09:30:00', startTime: '2026-12-01 09:30:00', endTime: '2026-12-05 15:00:00', open: 9, high: 11, low: 8.5, close: 10, volume: 1 },
    { time: '2026-12-08 09:30:00', startTime: '2026-12-08 09:30:00', endTime: '2026-12-12 15:00:00', open: 10, high: 12, low: 9.5, close: 11, volume: 1 },
  ]

  it('P3-5 历史视图排除 as_of=null 的当前观察计划', () => {
    const result = filterUx1cWatchPlans([
      { plan_id: 'p-hist', symbol: '600000.SH', price: 10, as_of: '2026-12-31', share_asof_mode: null, status: 'active' },
      { plan_id: 'p-live', symbol: '600000.SH', price: 11, as_of: null, share_asof_mode: null, status: 'active' },
    ], { symbol: '600000.SH', viewAsOf: '2026-12-31' })
    expect(result.eligible.map(p => p.plan_id)).toEqual(['p-hist'])
    expect(result.excluded).toContainEqual({ plan_id: 'p-live', reason: 'as_of_mismatch' })
    // 当日视图仍排除绑定历史日期的计划
    const today = filterUx1cWatchPlans([{ plan_id: 'p-hist', symbol: '600000.SH', price: 10, as_of: '2026-12-31', share_asof_mode: null, status: 'active' }], { symbol: '600000.SH', viewAsOf: null })
    expect(today.eligible).toEqual([])
  })

  it('P3-9 当日视图（viewAsOf=null）同样校验锚点内部 as_of 与 bar_time 日期一致', () => {
    const validAnchor = {
      symbol: '600000.SH',
      bar_time: '2026-12-31 14:55:00',
      adjustment: 'none',
      as_of: '2026-12-31',
      source_snapshot_hash: 'a'.repeat(64),
      rule_version: 'rule_v1',
    }
    expect(classifyUx1cEventAnchor(validAnchor, { symbol: '600000.SH', viewAsOf: null })).toMatchObject({ status: 'ready' })
    // as_of ≠ bar_time 日期段：当日视图同样 stale，target null 不绘制
    const inconsistent = classifyUx1cEventAnchor({ ...validAnchor, bar_time: '2026-12-30 14:55:00' }, { symbol: '600000.SH', viewAsOf: null })
    expect(inconsistent.status).toBe('stale')
    expect(inconsistent.target).toBeNull()
  })

  it('P2-4 parseUx1cFiniteNumber：仅有限 number/非空数字字符串通过，其余拒收', () => {
    expect(parseUx1cFiniteNumber(10.5)).toBe(10.5)
    expect(parseUx1cFiniteNumber('10.5')).toBe(10.5)
    expect(parseUx1cFiniteNumber(' 12 ')).toBe(12)
    expect(parseUx1cFiniteNumber(null)).toBeNull()
    expect(parseUx1cFiniteNumber(undefined)).toBeNull()
    expect(parseUx1cFiniteNumber('')).toBeNull()
    expect(parseUx1cFiniteNumber('  ')).toBeNull()
    expect(parseUx1cFiniteNumber(true)).toBeNull()
    expect(parseUx1cFiniteNumber(false)).toBeNull()
    expect(parseUx1cFiniteNumber(Number.NaN)).toBeNull()
    expect(parseUx1cFiniteNumber(Number.POSITIVE_INFINITY)).toBeNull()
    expect(parseUx1cFiniteNumber('abc')).toBeNull()
  })

  it('P3-6 ux1cMarkerBarIndex：1m 精确分钟 / day 精确日期 / week-month 周期区间，未匹配 -1', () => {
    expect(ux1cMarkerBarIndex(minuteBars, '2026-12-31 09:31:00', '1m')).toBe(1)
    // 绝不把 14:59 画到 09:30（不同分钟一律 -1）
    expect(ux1cMarkerBarIndex(minuteBars, '2026-12-31 14:59:00', '1m')).toBe(-1)
    expect(ux1cMarkerBarIndex(dayBars, '2026-12-25 15:00:00', 'day')).toBe(1)
    expect(ux1cMarkerBarIndex(dayBars, '2026-12-26', 'day')).toBe(-1)
    expect(ux1cMarkerBarIndex(rangeBars, '2026-12-03 10:00:00', 'week')).toBe(0)
    expect(ux1cMarkerBarIndex(rangeBars, '2026-12-12 15:00:00', 'month')).toBe(1)
    expect(ux1cMarkerBarIndex(rangeBars, '2026-12-06', 'week')).toBe(-1)
  })

  it('P3-2 分钟时间戳规范化：T 与空格同分钟命中，Z 时区换算 CST 命中，非法返回 null', () => {
    // T vs 空格：同一分钟
    expect(ux1cNormalizeMinuteStamp('2026-12-30T10:30:00')).toBe('2026-12-30 10:30')
    expect(ux1cNormalizeMinuteStamp('2026-12-30 10:30:00')).toBe('2026-12-30 10:30')
    expect(ux1cNormalizeMinuteStamp('2026-12-30T10:30')).toBe('2026-12-30 10:30')
    // Z（UTC）→ CST +08:00：02:30Z = 10:30 CST
    expect(ux1cNormalizeMinuteStamp('2026-12-30T02:30:00Z')).toBe('2026-12-30 10:30')
    // 显式 +08:00 / -05:00 偏移换算
    expect(ux1cNormalizeMinuteStamp('2026-12-30T10:30:00+08:00')).toBe('2026-12-30 10:30')
    expect(ux1cNormalizeMinuteStamp('2026-12-30T21:30:00-05:00')).toBe('2026-12-31 10:30')
    // 无时区按 CST 本地分钟处理
    expect(ux1cNormalizeMinuteStamp('2026-12-30 23:59')).toBe('2026-12-30 23:59')
    // 非法时间
    expect(ux1cNormalizeMinuteStamp('2026-12-30')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('not-a-time')).toBeNull()
  })

  it('P3-2 ux1cMarkerBarIndex 混合时间戳格式：T 分隔/UTC Z 均与空格分钟命中绘制', () => {
    // 后端分钟序列化 T 分隔 vs 事件空格分隔：同分钟命中
    const tBars = [{ time: '2026-12-30T10:30:00', open: 1, high: 1, low: 1, close: 1, volume: 1 }]
    expect(ux1cMarkerBarIndex(tBars, '2026-12-30 10:30:00', '1m')).toBe(0)
    // UTC Z 与 CST 空格同一分钟命中
    const zBars = [{ time: '2026-12-30T02:30:00Z', open: 1, high: 1, low: 1, close: 1, volume: 1 }]
    expect(ux1cMarkerBarIndex(zBars, '2026-12-30 10:30:00', '1m')).toBe(0)
    // 不存在分钟仍未匹配不绘制
    expect(ux1cMarkerBarIndex(minuteBars, '2026-12-31 09:45:00', '1m')).toBe(-1)
  })

  it('P3-2 ux1cNormalizeMinuteStamp 严格校验：非法日历/时分秒/时区偏移一律 null', () => {
    expect(ux1cNormalizeMinuteStamp('2026-12-30 10:60')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('2026-02-29 14:59')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('2026-02-30T10:00:00Z')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('2026-12-30T10:00:00+99:99')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('2026-12-30T24:00:00+08:00')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('2026-12-30T10:00:00+25:00')).toBeNull()
    expect(ux1cNormalizeMinuteStamp('2026-12-30T10:00:00+08:60')).toBeNull()
    // 闰年合法日历仍放行
    expect(ux1cNormalizeMinuteStamp('2024-02-29 14:59')).toBe('2024-02-29 14:59')
  })

  it('P3-3③ 锚点侧 T/Z 规范化：空格 bars 与 +08:00/Z 锚点精确命中 0', () => {
    const spaceBars = [{ time: '2026-12-30 10:30:00', open: 1, high: 1, low: 1, close: 1, volume: 1 }]
    expect(ux1cMarkerBarIndex(spaceBars, '2026-12-30T10:30:00+08:00', '1m')).toBe(0)
    expect(ux1cMarkerBarIndex(spaceBars, '2026-12-30T02:30:00Z', '1m')).toBe(0)
    expect(ux1cMarkerBarIndex(spaceBars, '2026-12-30 10:31:00', '1m')).toBe(-1)
  })

  it('P2-2 computeUx1cDailyDateRange：as_of 终点安全回推 6 个月（start<end 不倒挂，月底不溢出）', () => {
    expect(computeUx1cDailyDateRange('2026-06-01', '2027-01-01')).toEqual({ start: '2025-12-01', end: '2026-06-01' })
    // 月底安全：2026-08-31 回推 6 个月 → 2026-02-28（不溢出为 03-03）
    expect(ux1cShiftMonthsBack('2026-08-31', 6)).toBe('2026-02-28')
    expect(computeUx1cDailyDateRange('2026-08-31', '2027-01-01')).toEqual({ start: '2026-02-28', end: '2026-08-31' })
    // 实时态无 asOf：以 todayCst 为终点前推 6 个月
    const live = computeUx1cDailyDateRange(null, '2027-01-01')
    expect(live).toEqual({ start: '2026-07-01', end: '2027-01-01' })
  })
})

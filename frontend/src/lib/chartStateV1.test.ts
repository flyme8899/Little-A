// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHART_STATE_V1_SCHEMA,
  chartStateQueryDimension,
  isStrictCalendarDate,
  parseChartStateV1,
  type ChartStateV1,
} from './chartStateV1'

function validRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: CHART_STATE_V1_SCHEMA,
    symbol: '600000.SH',
    interval: 'day',
    trade_date: '2026-12-31',
    as_of: '2026-12-30',
    share_asof_mode: 'strict_pit',
    adjustment: 'qfq',
    snapshot_version: 'AbC_pick-source:snapshot#42',
    source_page: 'stock-picker',
    latest_bar_time: '2026-12-31 15:00:00',
    ...overrides,
  }
}

function expectOk(input: unknown): ChartStateV1 {
  const result = parseChartStateV1(input)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`expected ok, got errors: ${JSON.stringify(result.errors)}`)
  return result.value
}

function expectError(input: unknown, field: string, code?: string) {
  const result = parseChartStateV1(input)
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected failure but parsed ok')
  const matched = result.errors.filter(error => error.field === field)
  expect(matched.length, `missing error for field ${field}: ${JSON.stringify(result.errors)}`).toBeGreaterThan(0)
  if (code) {
    expect(matched.some(error => error.code === code), `missing code ${code}: ${JSON.stringify(matched)}`).toBe(true)
  }
  // 失败态不得携带静默降级后的 value
  expect('value' in result).toBe(false)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('chart_state_v1 正向解析（plain object / URLSearchParams 纯内存）', () => {
  it('全量 10 字段解析成功并冻结只读输出，精确仅 10 字段且不含 visible_range', () => {
    const value = expectOk(validRaw())
    expect(Object.isFrozen(value)).toBe(true)
    expect(Object.keys(value)).toEqual([
      'schema_version',
      'symbol',
      'interval',
      'trade_date',
      'as_of',
      'share_asof_mode',
      'adjustment',
      'snapshot_version',
      'source_page',
      'latest_bar_time',
    ])
    expect(value).toEqual({
      schema_version: 'chart_state_v1',
      symbol: '600000.SH',
      interval: 'day',
      trade_date: '2026-12-31',
      as_of: '2026-12-30',
      share_asof_mode: 'strict_pit',
      adjustment: 'qfq',
      snapshot_version: 'AbC_pick-source:snapshot#42',
      source_page: 'stock-picker',
      latest_bar_time: '2026-12-31 15:00:00',
    })
    expect('visible_range' in value).toBe(false)
  })

  it('缺省字段默认：trade_date/as_of/share_asof_mode/snapshot_version/source_page/latest_bar_time=null，adjustment=raw', () => {
    const value = expectOk({ schema_version: 'chart_state_v1', symbol: '000001.SZ', interval: '1m' })
    expect(value.trade_date).toBeNull()
    expect(value.as_of).toBeNull()
    expect(value.share_asof_mode).toBeNull()
    expect(value.adjustment).toBe('raw')
    expect(value.snapshot_version).toBeNull()
    expect(value.source_page).toBeNull()
    expect(value.latest_bar_time).toBeNull()
  })

  it('symbol 去首尾空格；interval 仅 day/1m；share_asof_mode 未传/null/空串 -> null', () => {
    const trimmed = expectOk(validRaw({ symbol: '  300750.SZ  ' }))
    expect(trimmed.symbol).toBe('300750.SZ')
    for (const interval of ['day', '1m'] as const) {
      expect(expectOk(validRaw({ interval })).interval).toBe(interval)
    }
    for (const empty of [undefined, null, '']) {
      const value = expectOk(validRaw({ share_asof_mode: empty }))
      expect(value.share_asof_mode).toBeNull()
    }
    expect(expectOk(validRaw({ share_asof_mode: 'display_compat' })).share_asof_mode).toBe('display_compat')
    expect(expectOk(validRaw({ share_asof_mode: 'strict_pit' })).share_asof_mode).toBe('strict_pit')
  })

  it('adjustment 缺省 raw、显式 qfq 才为 qfq；latest_bar_time 接受有限数字/非空字符串/null', () => {
    const omitted = validRaw()
    delete omitted.adjustment
    expect(expectOk(omitted).adjustment).toBe('raw')
    expect(expectOk(validRaw({ adjustment: 'raw' })).adjustment).toBe('raw')
    expect(expectOk(validRaw({ adjustment: 'qfq' })).adjustment).toBe('qfq')

    expect(expectOk(validRaw({ latest_bar_time: 0 })).latest_bar_time).toBe(0)
    expect(expectOk(validRaw({ latest_bar_time: 1767171600 })).latest_bar_time).toBe(1767171600)
    expect(expectOk(validRaw({ latest_bar_time: '2026-12-31T15:00:00+08:00' })).latest_bar_time)
      .toBe('2026-12-31T15:00:00+08:00')
    expect(expectOk(validRaw({ latest_bar_time: null })).latest_bar_time).toBeNull()
  })

  it('snapshot_version 原串透传（不 trim/不改写），并允许合法闰年日历日期', () => {
    const value = expectOk(validRaw({
      snapshot_version: '  Sha256:AbC_123-xyz!  ',
      trade_date: '2024-02-29',
      as_of: '2026-03-01',
    }))
    expect(value.snapshot_version).toBe('  Sha256:AbC_123-xyz!  ')
    expect(value.trade_date).toBe('2024-02-29')
    expect(value.as_of).toBe('2026-03-01')
    expect(isStrictCalendarDate('2024-02-29')).toBe(true)
    expect(isStrictCalendarDate('2025-02-29')).toBe(false)
  })

  it('URLSearchParams 纯内存解析同样生效（字符串值、空 share_asof_mode、忽略页面无关参数）', () => {
    const params = new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: ' 000001.SZ ',
      interval: '1m',
      trade_date: '2026-12-30',
      as_of: '2026-12-29',
      share_asof_mode: '',
      adjustment: 'qfq',
      snapshot_version: 'hash-1',
      source_page: 'monitor',
      latest_bar_time: '1767171600',
      unrelated_ui_param: 'should-be-ignored',
    })
    const value = expectOk(params)
    expect(value).toEqual({
      schema_version: 'chart_state_v1',
      symbol: '000001.SZ',
      interval: '1m',
      trade_date: '2026-12-30',
      as_of: '2026-12-29',
      share_asof_mode: null,
      adjustment: 'qfq',
      snapshot_version: 'hash-1',
      source_page: 'monitor',
      latest_bar_time: '1767171600',
    })

    const minimal = expectOk(new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '510300.SH',
      interval: 'day',
    }))
    expect(minimal.adjustment).toBe('raw')
    expect(minimal.trade_date).toBeNull()
    expect(minimal.as_of).toBeNull()
    expect(minimal.share_asof_mode).toBeNull()
    expect(minimal.snapshot_version).toBeNull()
    expect(minimal.source_page).toBeNull()
    expect(minimal.latest_bar_time).toBeNull()
  })
})

describe('chart_state_v1 负向显式错误态（绝不静默降级）', () => {
  it('输入类型非 plain object / URLSearchParams 报 invalid_input', () => {
    for (const bad of [null, undefined, 'x', 42, [], true]) {
      expectError(bad, '_input', 'invalid_input')
    }
  })

  it('schema_version 缺失或其他值均显式报错', () => {
    expectError({ symbol: 'A', interval: 'day' }, 'schema_version')
    expectError(validRaw({ schema_version: 'chart_state_v2' }), 'schema_version', 'invalid_schema_version')
    expectError(validRaw({ schema_version: '' }), 'schema_version', 'invalid_schema_version')
    expectError(validRaw({ schema_version: 1 }), 'schema_version', 'invalid_schema_version')
  })

  it('symbol 非字符串或空白报错', () => {
    expectError(validRaw({ symbol: 123 }), 'symbol', 'invalid_symbol')
    expectError(validRaw({ symbol: '' }), 'symbol', 'invalid_symbol')
    expectError(validRaw({ symbol: '   ' }), 'symbol', 'invalid_symbol')
    expectError(validRaw({ symbol: null }), 'symbol', 'invalid_symbol')
  })

  it('interval 白名单外的 week/month/5m/60m 等一律显式报错，不降级', () => {
    for (const interval of ['week', 'month', '5m', '60m', 'DAY', '', null, 1]) {
      expectError(validRaw({ interval }), 'interval', 'invalid_interval')
    }
  })

  it('trade_date 非法日历日期/格式显式报错：2026-02-30、2026-13-01、20260101 等', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '20260101', '2026-2-3', '', '2025-02-29', 20261231]) {
      expectError(validRaw({ trade_date: bad }), 'trade_date', 'invalid_trade_date')
    }
    // 未传/trade_date null 仍为合法缺省 null
    expect(expectOk(validRaw({ trade_date: undefined })).trade_date).toBeNull()
    expect(expectOk(validRaw({ trade_date: null })).trade_date).toBeNull()
  })

  it('as_of 独立校验；与 trade_date 语义分离且互不回写', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '20260101', '', '2026/12/30']) {
      expectError(validRaw({ as_of: bad }), 'as_of', 'invalid_as_of')
    }
    const value = expectOk(validRaw({ trade_date: '2026-12-01', as_of: '2026-11-30' }))
    expect(value.trade_date).toBe('2026-12-01')
    expect(value.as_of).toBe('2026-11-30')

    // 只有 as_of 非法时 trade_date 仍被保留解析但不产生 ok 结果
    const onlyAsOfBad = parseChartStateV1(validRaw({ trade_date: '2026-12-01', as_of: 'bad' }))
    expect(onlyAsOfBad.ok).toBe(false)
    if (!onlyAsOfBad.ok) {
      expect(onlyAsOfBad.errors.every(error => error.field === 'as_of')).toBe(true)
    }
  })

  it('share_asof_mode 白名单外 legacy/auto/strict 等显式报错，不静默默认', () => {
    for (const bad of ['legacy', 'auto', 'strict', 'DISPLAY_COMPAT', ' ', 0, true]) {
      expectError(validRaw({ share_asof_mode: bad }), 'share_asof_mode', 'invalid_share_asof_mode')
    }
  })

  it('adjustment 非法值 hfq/RAW/空串/null 显式报错，不降级 raw', () => {
    for (const bad of ['hfq', 'RAW', 'Qfq', '', ' ', null, 1]) {
      expectError(validRaw({ adjustment: bad }), 'adjustment', 'invalid_adjustment')
    }
  })

  it('snapshot_version 仅接受非空字符串或 null：非字符串/空串/空白报错', () => {
    for (const bad of [123, '', '   ', {}, [], true]) {
      expectError(validRaw({ snapshot_version: bad }), 'snapshot_version', 'invalid_snapshot_version')
    }
    expect(expectOk(validRaw({ snapshot_version: null })).snapshot_version).toBeNull()
  })

  it('source_page 仅接受非空字符串或 null，严格类型校验', () => {
    for (const bad of [123, '', '   ', {}, false]) {
      expectError(validRaw({ source_page: bad }), 'source_page', 'invalid_source_page')
    }
    expect(expectOk(validRaw({ source_page: null })).source_page).toBeNull()
  })

  it('latest_bar_time 非法值报错：NaN/Infinity/bool/空串/对象数组', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, true, false, '', '   ', {}, [], undefined]) {
      if (bad === undefined) continue
      expectError(validRaw({ latest_bar_time: bad }), 'latest_bar_time', 'invalid_latest_bar_time')
    }
    // undefined 视为缺省 null
    const omitted = validRaw()
    delete omitted.latest_bar_time
    expect(expectOk(omitted).latest_bar_time).toBeNull()
  })

  it('visible_range 字段（object 与 URLSearchParams）显式报 forbidden_field', () => {
    expectError(validRaw({ visible_range: { start: '2026-01-01', end: '2026-12-31' } }), 'visible_range', 'forbidden_field')
    expectError(validRaw({ visible_range: null }), 'visible_range', 'forbidden_field')
    const params = new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '600000.SH',
      interval: 'day',
      visible_range: '2026-01-01..2026-12-31',
    })
    expectError(params, 'visible_range', 'forbidden_field')
  })

  it('object 未知字段与 URLSearchParams 重复字段显式报错（bar_data_version P0 未实现）', () => {
    expectError(validRaw({ bar_data_version: 'kline_v1' }), 'bar_data_version', 'unknown_field')
    expectError(validRaw({ random_field: 1 }), 'random_field', 'unknown_field')

    const duplicated = new URLSearchParams([
      ['schema_version', 'chart_state_v1'],
      ['symbol', '600000.SH'],
      ['symbol', '000001.SZ'],
      ['interval', 'day'],
    ])
    expectError(duplicated, 'symbol', 'duplicate_field')
  })

  it('解析过程不读写任何 localStorage/sessionStorage（纯内存，零落盘）', () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem')
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem')

    expectOk(validRaw())
    expectError(validRaw({ interval: 'week' }), 'interval')
    expectOk(new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '600000.SH',
      interval: 'day',
    }))

    expect(getItemSpy).not.toHaveBeenCalled()
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(removeItemSpy).not.toHaveBeenCalled()
  })
})

describe('chartStateQueryDimension 规范化 queryKey 状态维度', () => {
  it('null/undefined 返回空串（默认 OFF 零漂移）；有状态时按固定字段顺序确定性序列化', () => {
    expect(chartStateQueryDimension(null)).toBe('')
    expect(chartStateQueryDimension(undefined)).toBe('')

    const state = expectOk(validRaw())
    const dim = chartStateQueryDimension(state)
    expect(dim).toBe(chartStateQueryDimension(expectOk(validRaw())))
    expect(dim.startsWith('["chart_state_v1"')).toBe(true)
    // 不同属性插入顺序生成同一状态 -> 同一维度
    const reversed = Object.fromEntries(Object.entries(validRaw()).reverse())
    expect(chartStateQueryDimension(expectOk(reversed))).toBe(dim)
  })

  it('任意状态维度差异（raw/qfq、as_of、share_asof_mode、trade_date 等）均严格隔离', () => {
    const base = expectOk(validRaw())
    const baseDim = chartStateQueryDimension(base)
    const variants: ChartStateV1[] = [
      expectOk(validRaw({ adjustment: 'raw' })),
      expectOk(validRaw({ as_of: '2026-12-28' })),
      expectOk(validRaw({ as_of: null })),
      expectOk(validRaw({ share_asof_mode: 'display_compat' })),
      expectOk(validRaw({ share_asof_mode: null })),
      expectOk(validRaw({ trade_date: '2026-12-30' })),
      expectOk(validRaw({ trade_date: null })),
      expectOk(validRaw({ interval: '1m' })),
      expectOk(validRaw({ symbol: '000001.SZ' })),
      expectOk(validRaw({ snapshot_version: 'other-hash' })),
      expectOk(validRaw({ snapshot_version: null })),
      expectOk(validRaw({ source_page: 'watchlist' })),
      expectOk(validRaw({ latest_bar_time: 1767171600 })),
      expectOk(validRaw({ latest_bar_time: null })),
    ]
    const dims = new Set([baseDim, ...variants.map(chartStateQueryDimension)])
    expect(dims.size).toBe(variants.length + 1)
  })
})

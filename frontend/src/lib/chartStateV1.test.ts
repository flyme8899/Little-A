// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHART_STATE_V1_SCHEMA,
  CHART_V9_DF06_PREREQUISITE,
  chartStateQueryDimension,
  isStrictCalendarDate,
  parseChartStateV1,
  type ChartStateV1,
} from './chartStateV1'

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: CHART_STATE_V1_SCHEMA,
    symbol: '600000.SH',
    interval: 'day',
    trade_date: '2026-12-31',
    as_of: '2026-12-30',
    share_asof_mode: 'strict_pit',
    adjustment: 'forward',
    source_snapshot_hash: 'AbC_pick-source:snapshot#42',
    source_page: 'stock-picker',
    latest_bar_time: '2026-12-31 15:00:00',
    ...overrides,
  }
}

/** 仅用于「只传兼容别名 snapshot_version」场景，去掉主字段默认值。 */
function withoutSourceSnapshotHash(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const input = validInput(overrides)
  delete input.source_snapshot_hash
  return input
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
    const value = expectOk(validInput())
    expect(Object.isFrozen(value)).toBe(true)
    expect(Object.keys(value)).toEqual([
      'schema_version',
      'symbol',
      'interval',
      'trade_date',
      'as_of',
      'share_asof_mode',
      'adjustment',
      'source_snapshot_hash',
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
      adjustment: 'forward',
      source_snapshot_hash: 'AbC_pick-source:snapshot#42',
      source_page: 'stock-picker',
      latest_bar_time: '2026-12-31 15:00:00',
    })
    expect('snapshot_version' in value).toBe(false)
    expect('visible_range' in value).toBe(false)
  })

  it('缺省字段默认：trade_date/as_of/share_asof_mode/source_snapshot_hash/source_page/latest_bar_time=null，adjustment=none', () => {
    const value = expectOk({ schema_version: 'chart_state_v1', symbol: '000001.SZ', interval: '1m' })
    expect(value.trade_date).toBeNull()
    expect(value.as_of).toBeNull()
    expect(value.share_asof_mode).toBeNull()
    expect(value.adjustment).toBe('none')
    expect(value.source_snapshot_hash).toBeNull()
    expect(value.source_page).toBeNull()
    expect(value.latest_bar_time).toBeNull()
  })

  it('symbol 去首尾空格；interval 仅 day/1m；share_asof_mode 未传/null/空串 -> null', () => {
    const trimmed = expectOk(validInput({ symbol: '  300750.SZ  ' }))
    expect(trimmed.symbol).toBe('300750.SZ')
    for (const interval of ['day', '1m'] as const) {
      expect(expectOk(validInput({ interval })).interval).toBe(interval)
    }
    for (const empty of [undefined, null, '']) {
      const value = expectOk(validInput({ share_asof_mode: empty }))
      expect(value.share_asof_mode).toBeNull()
    }
    expect(expectOk(validInput({ share_asof_mode: 'display_compat' })).share_asof_mode).toBe('display_compat')
    expect(expectOk(validInput({ share_asof_mode: 'strict_pit' })).share_asof_mode).toBe('strict_pit')
  })

  it('adjustment 缺省 none、仅显式 forward 才为 forward', () => {
    const omitted = validInput()
    delete omitted.adjustment
    expect(expectOk(omitted).adjustment).toBe('none')
    expect(expectOk(validInput({ adjustment: 'none' })).adjustment).toBe('none')
    expect(expectOk(validInput({ adjustment: 'forward' })).adjustment).toBe('forward')
  })

  it('latest_bar_time 合法格式：有限安全非负整数；YYYY-MM-DD / 空格日期时间 / ISO T 日期时间(含 .sss 与时区)', () => {
    const validValues: Array<string | number> = [
      0,
      1767171600,
      Number.MAX_SAFE_INTEGER,
      '2026-12-31',
      '2024-02-29',
      '2026-12-31 09:30',
      '2026-12-31 09:30:59',
      '2026-12-31T09:30',
      '2026-12-31T09:30:59',
      '2026-12-31T09:30:59.123',
      '2026-12-31T09:30:59Z',
      '2026-12-31T09:30:59.123Z',
      '2026-12-31T09:30:59+08:00',
      '2026-12-31T09:30-05:30',
      '2026-12-31T23:59:59+23:59',
      '2026-12-31T00:00:00-00:00',
    ]
    for (const latest_bar_time of validValues) {
      expect(expectOk(validInput({ latest_bar_time })).latest_bar_time).toBe(latest_bar_time)
    }
    expect(expectOk(validInput({ latest_bar_time: null })).latest_bar_time).toBeNull()
    const omitted = validInput()
    delete omitted.latest_bar_time
    expect(expectOk(omitted).latest_bar_time).toBeNull()
  })

  it('source_snapshot_hash 原串透传（不 trim/不改写），并允许合法闰年日历日期', () => {
    const value = expectOk(validInput({
      source_snapshot_hash: '  Sha256:AbC_123-xyz!  ',
      trade_date: '2024-02-29',
      as_of: '2026-03-01',
    }))
    expect(value.source_snapshot_hash).toBe('  Sha256:AbC_123-xyz!  ')
    expect(value.trade_date).toBe('2024-02-29')
    expect(value.as_of).toBe('2026-03-01')
    expect(isStrictCalendarDate('2024-02-29')).toBe(true)
    expect(isStrictCalendarDate('2025-02-29')).toBe(false)
  })

  it('兼容别名 snapshot_version 显式映射到 source_snapshot_hash（object 与 URLSearchParams，原串不改写）', () => {
    const fromObject = expectOk(withoutSourceSnapshotHash({ snapshot_version: '  AbC_Alias-123  ' }))
    expect(fromObject.source_snapshot_hash).toBe('  AbC_Alias-123  ')
    expect('snapshot_version' in fromObject).toBe(false)

    const fromParams = expectOk(new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '600000.SH',
      interval: 'day',
      snapshot_version: 'Alias_URL_Hash_AbC',
    }))
    expect(fromParams.source_snapshot_hash).toBe('Alias_URL_Hash_AbC')
    expect('snapshot_version' in fromParams).toBe(false)
  })

  it('source_snapshot_hash 与 snapshot_version 同时传入：一致通过，不一致显式冲突错误，绝不静默覆盖', () => {
    const sameObject = expectOk(validInput({
      source_snapshot_hash: 'hash-same',
      snapshot_version: 'hash-same',
    }))
    expect(sameObject.source_snapshot_hash).toBe('hash-same')

    const sameParams = expectOk(new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '600000.SH',
      interval: 'day',
      source_snapshot_hash: 'hash-same',
      snapshot_version: 'hash-same',
    }))
    expect(sameParams.source_snapshot_hash).toBe('hash-same')

    expectError(
      validInput({ source_snapshot_hash: 'hash-main', snapshot_version: 'hash-alias' }),
      'source_snapshot_hash',
      'conflicting_snapshot_hash_alias',
    )
    expectError(
      new URLSearchParams({
        schema_version: 'chart_state_v1',
        symbol: '600000.SH',
        interval: 'day',
        source_snapshot_hash: 'hash-main',
        snapshot_version: 'hash-alias',
      }),
      'source_snapshot_hash',
      'conflicting_snapshot_hash_alias',
    )
    expectError(
      validInput({ source_snapshot_hash: null, snapshot_version: 'hash-alias' }),
      'source_snapshot_hash',
      'conflicting_snapshot_hash_alias',
    )
  })

  it('URLSearchParams 纯内存解析同样生效（字符串值、空 share_asof_mode、忽略页面无关参数）', () => {
    const params = new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: ' 000001.SZ ',
      interval: '1m',
      trade_date: '2026-12-30',
      as_of: '2026-12-29',
      share_asof_mode: '',
      adjustment: 'forward',
      source_snapshot_hash: 'hash-1',
      source_page: 'monitor',
      latest_bar_time: '2026-12-31T15:00:00+08:00',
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
      adjustment: 'forward',
      source_snapshot_hash: 'hash-1',
      source_page: 'monitor',
      latest_bar_time: '2026-12-31T15:00:00+08:00',
    })

    const minimal = expectOk(new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '510300.SH',
      interval: 'day',
    }))
    expect(minimal.adjustment).toBe('none')
    expect(minimal.trade_date).toBeNull()
    expect(minimal.as_of).toBeNull()
    expect(minimal.share_asof_mode).toBeNull()
    expect(minimal.source_snapshot_hash).toBeNull()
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
    expectError(validInput({ schema_version: 'chart_state_v2' }), 'schema_version', 'invalid_schema_version')
    expectError(validInput({ schema_version: '' }), 'schema_version', 'invalid_schema_version')
    expectError(validInput({ schema_version: 1 }), 'schema_version', 'invalid_schema_version')
  })

  it('symbol 非字符串或空白报错', () => {
    expectError(validInput({ symbol: 123 }), 'symbol', 'invalid_symbol')
    expectError(validInput({ symbol: '' }), 'symbol', 'invalid_symbol')
    expectError(validInput({ symbol: '   ' }), 'symbol', 'invalid_symbol')
    expectError(validInput({ symbol: null }), 'symbol', 'invalid_symbol')
  })

  it('interval 白名单外的 week/month/5m/60m 等一律显式报错，不降级', () => {
    for (const interval of ['week', 'month', '5m', '60m', 'DAY', '', null, 1]) {
      expectError(validInput({ interval }), 'interval', 'invalid_interval')
    }
  })

  it('trade_date 非法日历日期/格式显式报错：2026-02-30、2026-13-01、20260101 等', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '20260101', '2026-2-3', '', '2025-02-29', 20261231]) {
      expectError(validInput({ trade_date: bad }), 'trade_date', 'invalid_trade_date')
    }
    // 未传/trade_date null 仍为合法缺省 null
    expect(expectOk(validInput({ trade_date: undefined })).trade_date).toBeNull()
    expect(expectOk(validInput({ trade_date: null })).trade_date).toBeNull()
  })

  it('as_of 独立校验；与 trade_date 语义分离且互不回写', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '20260101', '', '2026/12/30']) {
      expectError(validInput({ as_of: bad }), 'as_of', 'invalid_as_of')
    }
    const value = expectOk(validInput({ trade_date: '2026-12-01', as_of: '2026-11-30' }))
    expect(value.trade_date).toBe('2026-12-01')
    expect(value.as_of).toBe('2026-11-30')

    // 只有 as_of 非法时 trade_date 仍被保留解析但不产生 ok 结果
    const onlyAsOfBad = parseChartStateV1(validInput({ trade_date: '2026-12-01', as_of: 'bad' }))
    expect(onlyAsOfBad.ok).toBe(false)
    if (!onlyAsOfBad.ok) {
      expect(onlyAsOfBad.errors.every(error => error.field === 'as_of')).toBe(true)
    }
  })

  it('share_asof_mode 白名单外 legacy/auto/strict 等显式报错，不静默默认', () => {
    for (const bad of ['legacy', 'auto', 'strict', 'DISPLAY_COMPAT', ' ', 0, true]) {
      expectError(validInput({ share_asof_mode: bad }), 'share_asof_mode', 'invalid_share_asof_mode')
    }
  })

  it('adjustment 非法值 raw/qfq/hfq/大小写/空串/null 一律显式报错，不降级或映射', () => {
    for (const bad of ['raw', 'qfq', 'hfq', 'NONE', 'FORWARD', 'Qfq', '', ' ', null, 1]) {
      expectError(validInput({ adjustment: bad }), 'adjustment', 'invalid_adjustment')
    }
  })

  it('source_snapshot_hash 主字段与兼容别名 snapshot_version 均严格校验：非字符串/空串/空白报错', () => {
    for (const key of ['source_snapshot_hash', 'snapshot_version'] as const) {
      for (const bad of [123, '', '   ', {}, [], true]) {
        const input = key === 'source_snapshot_hash'
          ? validInput({ [key]: bad })
          : withoutSourceSnapshotHash({ [key]: bad })
        expectError(input, 'source_snapshot_hash', 'invalid_source_snapshot_hash')
      }
    }
    expect(expectOk(validInput({ source_snapshot_hash: null })).source_snapshot_hash).toBeNull()
    expect(expectOk(withoutSourceSnapshotHash({ snapshot_version: null })).source_snapshot_hash).toBeNull()
  })

  it('source_page 仅接受非空字符串或 null，严格类型校验', () => {
    for (const bad of [123, '', '   ', {}, false]) {
      expectError(validInput({ source_page: bad }), 'source_page', 'invalid_source_page')
    }
    expect(expectOk(validInput({ source_page: null })).source_page).toBeNull()
  })

  it('latest_bar_time 非法格式/日历/时刻/时区/数字一律显式报错，绝不降级', () => {
    const badStrings = [
      '',
      ' ',
      'not-a-time',
      '2026-02-30 25:99:99',
      '2026-02-29T10:00:00Z',
      '2026-13-01',
      '2026-12-31T24:00:00Z',
      '2026-12-31T23:60:00Z',
      '2026-12-31T23:59:60Z',
      '2026-12-31T23:59:59+24:00',
      '2026-12-31T23:59:59+08:60',
      '2026-12-31T23:59:59+0800',
      '2026-12-31T23:59:59z',
      '2026-12-31 15:00:00Z',
      '2026-12-31T15:00:00.12Z',
      '1767171600',
      ' 2026-12-31',
      '2026-12-31 ',
      '2026-2-3',
      '20260101',
    ]
    for (const latest_bar_time of badStrings) {
      expectError(validInput({ latest_bar_time }), 'latest_bar_time', 'invalid_latest_bar_time')
    }
    const badNumbers = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]
    for (const latest_bar_time of badNumbers) {
      expectError(validInput({ latest_bar_time }), 'latest_bar_time', 'invalid_latest_bar_time')
    }
    for (const latest_bar_time of [true, false, {}, []]) {
      expectError(validInput({ latest_bar_time }), 'latest_bar_time', 'invalid_latest_bar_time')
    }
  })

  it('visible_range 字段（object 与 URLSearchParams）显式报 forbidden_field', () => {
    expectError(validInput({ visible_range: { start: '2026-01-01', end: '2026-12-31' } }), 'visible_range', 'forbidden_field')
    expectError(validInput({ visible_range: null }), 'visible_range', 'forbidden_field')
    const params = new URLSearchParams({
      schema_version: 'chart_state_v1',
      symbol: '600000.SH',
      interval: 'day',
      visible_range: '2026-01-01..2026-12-31',
    })
    expectError(params, 'visible_range', 'forbidden_field')
  })

  it('object 未知字段与 URLSearchParams 重复字段显式报错（bar_data_version P0 未实现）', () => {
    expectError(validInput({ bar_data_version: 'kline_v1' }), 'bar_data_version', 'unknown_field')
    expectError(validInput({ random_field: 1 }), 'random_field', 'unknown_field')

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

    expectOk(validInput())
    expectError(validInput({ interval: 'week' }), 'interval')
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

    const state = expectOk(validInput())
    const dim = chartStateQueryDimension(state)
    expect(dim).toBe(chartStateQueryDimension(expectOk(validInput())))
    expect(dim.startsWith('["chart_state_v1"')).toBe(true)
    // 不同属性插入顺序生成同一状态 -> 同一维度
    const reversed = Object.fromEntries(Object.entries(validInput()).reverse())
    expect(chartStateQueryDimension(expectOk(reversed))).toBe(dim)
  })

  it('任意状态维度差异（none/forward、as_of、share_asof_mode、trade_date 等）均严格隔离', () => {
    const base = expectOk(validInput())
    const baseDim = chartStateQueryDimension(base)
    const variants: ChartStateV1[] = [
      expectOk(validInput({ adjustment: 'none' })),
      expectOk(validInput({ as_of: '2026-12-28' })),
      expectOk(validInput({ as_of: null })),
      expectOk(validInput({ share_asof_mode: 'display_compat' })),
      expectOk(validInput({ share_asof_mode: null })),
      expectOk(validInput({ trade_date: '2026-12-30' })),
      expectOk(validInput({ trade_date: null })),
      expectOk(validInput({ interval: '1m' })),
      expectOk(validInput({ symbol: '000001.SZ' })),
      expectOk(validInput({ source_snapshot_hash: 'other-hash' })),
      expectOk(validInput({ source_snapshot_hash: null })),
      expectOk(validInput({ source_page: 'watchlist' })),
    ]
    const dims = new Set([baseDim, ...variants.map(chartStateQueryDimension)])
    expect(dims.size).toBe(variants.length + 1)
  })

  it('latest_bar_time 不参与 queryKey 状态维度序列化：仅回执变化复用同一 key', () => {
    const base = expectOk(validInput({ latest_bar_time: '2026-12-31 15:00:00' }))
    const changedType = expectOk(validInput({ latest_bar_time: 1767171600 }))
    const cleared = expectOk(validInput({ latest_bar_time: null }))
    expect(chartStateQueryDimension(changedType)).toBe(chartStateQueryDimension(base))
    expect(chartStateQueryDimension(cleared)).toBe(chartStateQueryDimension(base))
    // 保留解析值与严格类型校验
    expect(changedType.latest_bar_time).toBe(1767171600)
    expect(cleared.latest_bar_time).toBeNull()
  })
})

describe('DF-06 / CF-15 只读契约前置声明', () => {
  it('导出只读前置常量：adjustment=none 盘中 live 行缺 raw_close/raw_high/raw_low，未修前不得判复权展示通过', () => {
    expect(Object.isFrozen(CHART_V9_DF06_PREREQUISITE)).toBe(true)
    expect(Object.isFrozen(CHART_V9_DF06_PREREQUISITE.missingLiveColumns)).toBe(true)
    expect(CHART_V9_DF06_PREREQUISITE.code).toBe('DF-06')
    expect(CHART_V9_DF06_PREREQUISITE.cf).toBe('CF-15')
    expect(CHART_V9_DF06_PREREQUISITE.adjustment).toBe('none')
    expect(CHART_V9_DF06_PREREQUISITE.missingLiveColumns).toEqual(['raw_close', 'raw_high', 'raw_low'])
    expect(CHART_V9_DF06_PREREQUISITE.backendFixRequired).toBe(true)
    expect(CHART_V9_DF06_PREREQUISITE.resolvedInThisPr).toBe(false)
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('DF-06')
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('CF-15')
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('raw_close')
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('raw_high')
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('raw_low')
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('未修前不得判复权展示通过')
    expect(CHART_V9_DF06_PREREQUISITE.statement).toContain('本纯前端 PR 不改后端')
  })
})

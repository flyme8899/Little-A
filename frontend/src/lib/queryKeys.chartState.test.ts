// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { klineDailyQueryOptions, klineMinuteQueryOptions } from './kline'
import { chartStateQueryDimension, parseChartStateV1, type ChartStateV1 } from './chartStateV1'
import { shouldPersistQuery } from './queryPersist'
import { QK } from './queryKeys'

vi.mock('@/lib/api', () => ({
  api: {
    klineDaily: vi.fn(),
    klineMinute: vi.fn(),
  },
}))

const SYMBOL = '600000.SH'
const START = '2026-12-01'
const END = '2026-12-31'
const DATE = '2026-12-31'

function parseOk(input: Record<string, unknown>): ChartStateV1 {
  const result = parseChartStateV1({
    schema_version: 'chart_state_v1',
    symbol: SYMBOL,
    interval: 'day',
    ...input,
  })
  if (!result.ok) throw new Error(`fixture parse failed: ${JSON.stringify(result.errors)}`)
  return result.value
}

describe('QK.kline / QK.klineMinute 末尾追加 chart_state 维度（既有位置下标 100% 兼容）', () => {
  it('QK.kline：index 0..4 保持原义，index 5 为规范化 chart_state 维度', () => {
    const base = QK.kline(SYMBOL, START, END, '')
    expect(base).toHaveLength(6)
    expect(base[0]).toBe('kline')
    expect(base[1]).toBe(SYMBOL)
    expect(base[2]).toBe(START)
    expect(base[3]).toBe(END)
    expect(base[4]).toBe('')
    expect(base[5]).toBe('')

    const state = parseOk({ adjustment: 'forward', as_of: '2026-12-30' })
    const withState = QK.kline(SYMBOL, START, END, 'ext', state)
    expect(withState).toHaveLength(6)
    expect(withState[0]).toBe('kline')
    expect(withState[1]).toBe(SYMBOL)
    expect(withState[2]).toBe(START)
    expect(withState[3]).toBe(END)
    expect(withState[4]).toBe('ext')
    expect(withState[5]).toBe(chartStateQueryDimension(state))
    expect(withState[5]).not.toBe('')
  })

  it('QK.klineMinute：index 0..2 保持原义，index 3 为规范化 chart_state 维度', () => {
    const base = QK.klineMinute(SYMBOL, DATE)
    expect(base).toHaveLength(4)
    expect(base[0]).toBe('kline-minute')
    expect(base[1]).toBe(SYMBOL)
    expect(base[2]).toBe(DATE)
    expect(base[3]).toBe('')

    const state = parseOk({ interval: '1m', adjustment: 'forward' })
    const withState = QK.klineMinute(SYMBOL, DATE, state)
    expect(withState).toHaveLength(4)
    expect(withState[0]).toBe('kline-minute')
    expect(withState[1]).toBe(SYMBOL)
    expect(withState[2]).toBe(DATE)
    expect(withState[3]).toBe(chartStateQueryDimension(state))
    expect(withState[3]).not.toBe('')
  })

  it('确定性序列化：同一状态重复构造 key 相等；不同状态维度严格隔离', () => {
    const noneState = parseOk({ adjustment: 'none' })
    const forwardState = parseOk({ adjustment: 'forward' })
    const asOfA = parseOk({ as_of: '2026-12-29' })
    const asOfB = parseOk({ as_of: '2026-12-30' })
    const modeA = parseOk({ share_asof_mode: 'display_compat' })
    const modeB = parseOk({ share_asof_mode: 'strict_pit' })
    const dateA = parseOk({ trade_date: '2026-12-30' })
    const dateB = parseOk({ trade_date: '2026-12-31' })

    // 相同状态不同对象实例/字段插入顺序 -> key 完全相等
    const noneReordered = parseOk({ adjustment: 'none', symbol: SYMBOL })
    expect(QK.kline(SYMBOL, START, END, '', noneState)).toEqual(QK.kline(SYMBOL, START, END, '', noneReordered))
    expect(QK.klineMinute(SYMBOL, DATE, noneState)).toEqual(QK.klineMinute(SYMBOL, DATE, noneReordered))

    // 任一有效状态维度不同 -> key 不同
    const pairs = [
      [QK.kline(SYMBOL, START, END, '', noneState), QK.kline(SYMBOL, START, END, '', forwardState)],
      [QK.kline(SYMBOL, START, END, '', asOfA), QK.kline(SYMBOL, START, END, '', asOfB)],
      [QK.kline(SYMBOL, START, END, '', modeA), QK.kline(SYMBOL, START, END, '', modeB)],
      [QK.kline(SYMBOL, START, END, '', dateA), QK.kline(SYMBOL, START, END, '', dateB)],
      [QK.klineMinute(SYMBOL, DATE, noneState), QK.klineMinute(SYMBOL, DATE, forwardState)],
      [QK.klineMinute(SYMBOL, DATE, asOfA), QK.klineMinute(SYMBOL, DATE, asOfB)],
    ]
    for (const [a, b] of pairs) {
      expect(a).not.toEqual(b)
    }

    // 默认无状态 key 与任一激活状态 key 也不同，避免串用默认缓存
    expect(QK.kline(SYMBOL, START, END, '')).not.toEqual(QK.kline(SYMBOL, START, END, '', noneState))
    expect(QK.klineMinute(SYMBOL, DATE)).not.toEqual(QK.klineMinute(SYMBOL, DATE, noneState))
  })

  it('latest_bar_time 不参与 queryKey 维度：仅只读回执变化时复用同一 key', () => {
    const stateA = parseOk({ adjustment: 'none', latest_bar_time: '2026-12-31 15:00:00' })
    const stateB = parseOk({ adjustment: 'none', latest_bar_time: 1767171600 })
    const stateC = parseOk({ adjustment: 'none', latest_bar_time: null })

    expect(chartStateQueryDimension(stateA)).toBe(chartStateQueryDimension(stateB))
    expect(chartStateQueryDimension(stateA)).toBe(chartStateQueryDimension(stateC))
    expect(QK.kline(SYMBOL, START, END, '', stateA)).toEqual(QK.kline(SYMBOL, START, END, '', stateB))
    expect(QK.klineMinute(SYMBOL, DATE, stateA)).toEqual(QK.klineMinute(SYMBOL, DATE, stateB))
  })

  it('source_snapshot_hash 进入维度；snapshot_version 别名显式映射为同一 key，哈希不同严格隔离', () => {
    const hashA = parseOk({ source_snapshot_hash: 'Hash_AbC_123' })
    const hashAFromAlias = parseOk({ snapshot_version: 'Hash_AbC_123' })
    const hashB = parseOk({ source_snapshot_hash: 'Hash_XyZ_456' })

    expect(QK.kline(SYMBOL, START, END, '', hashA)).toEqual(QK.kline(SYMBOL, START, END, '', hashAFromAlias))
    expect(QK.klineMinute(SYMBOL, DATE, hashA)).toEqual(QK.klineMinute(SYMBOL, DATE, hashAFromAlias))
    expect(QK.kline(SYMBOL, START, END, '', hashA)).not.toEqual(QK.kline(SYMBOL, START, END, '', hashB))
    expect(QK.klineMinute(SYMBOL, DATE, hashA)).not.toEqual(QK.klineMinute(SYMBOL, DATE, hashB))
  })
})

describe('React Query 缓存隔离与 placeholderData 状态守卫', () => {
  it('none vs forward 日K/分时分别写入独立缓存，查询函数各调用一次且互不覆盖', async () => {
    const noneState = parseOk({ adjustment: 'none' })
    const forwardState = parseOk({ adjustment: 'forward' })
    const range = { start: START, end: END }
    const noneOptions = klineDailyQueryOptions(SYMBOL, range, '', noneState)
    const forwardOptions = klineDailyQueryOptions(SYMBOL, range, '', forwardState)

    const dailyMock = vi.mocked(api.klineDaily)
    dailyMock.mockImplementationOnce(async symbol => ({
      symbol,
      rows: [{ date: DATE, open: 1, high: 1, low: 1, close: 1, volume: 1 }],
    }))
    dailyMock.mockImplementationOnce(async symbol => ({
      symbol,
      rows: [{ date: DATE, open: 2, high: 2, low: 2, close: 2, volume: 2 }],
    }))

    const minuteMock = vi.mocked(api.klineMinute)
    minuteMock.mockImplementationOnce(async symbol => ({ symbol, date: DATE, rows: [], source: 'live' }))
    minuteMock.mockImplementationOnce(async symbol => ({ symbol, date: DATE, rows: [], source: 'live' }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const noneData = await client.fetchQuery(noneOptions)
    const forwardData = await client.fetchQuery(forwardOptions)
    expect(dailyMock).toHaveBeenCalledTimes(2)
    expect(noneData?.rows[0].close).toBe(1)
    expect(forwardData?.rows[0].close).toBe(2)
    expect(client.getQueryData(noneOptions.queryKey)).toEqual(noneData)
    expect(client.getQueryData(forwardOptions.queryKey)).toEqual(forwardData)
    expect(client.getQueryCache().getAll()).toHaveLength(2)

    const noneMinute = klineMinuteQueryOptions(SYMBOL, DATE, false, noneState)
    const forwardMinute = klineMinuteQueryOptions(SYMBOL, DATE, false, forwardState)
    await client.fetchQuery(noneMinute)
    await client.fetchQuery(forwardMinute)
    expect(minuteMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryCache().getAll()).toHaveLength(4)

    // placeholderData 仅允许同 symbol 且同 chart_state 维度占位，none/forward 不串显
    const placeholder = noneOptions.placeholderData as (prev: unknown, prevQuery: { queryKey: readonly unknown[] }) => unknown
    expect(placeholder(noneData, { queryKey: noneOptions.queryKey })).toBe(noneData)
    expect(placeholder(noneData, { queryKey: forwardOptions.queryKey })).toBeUndefined()
  })

  it('既有短前缀失效仍命中带 chart_state 维度的 key；带默认空维度的 4 位 key 不应被当作宽前缀', () => {
    const noneState = parseOk({ adjustment: 'none' })
    const forwardState = parseOk({ adjustment: 'forward' })
    const client = new QueryClient()

    client.setQueryData(QK.kline(SYMBOL, START, END, '', noneState), { id: 'none-daily' })
    client.setQueryData(QK.kline(SYMBOL, START, END, '', forwardState), { id: 'forward-daily' })
    client.setQueryData(QK.klineMinute(SYMBOL, DATE), { id: 'default-minute' })
    client.setQueryData(QK.klineMinute(SYMBOL, DATE, noneState), { id: 'none-minute' })

    expect(client.getQueryCache().findAll({ queryKey: ['kline', SYMBOL] })).toHaveLength(2)
    expect(client.getQueryCache().findAll({ queryKey: ['kline-minute', SYMBOL] })).toHaveLength(2)
    expect(client.getQueryCache().findAll({ queryKey: ['kline-minute', SYMBOL, DATE] })).toHaveLength(2)
    // 说明：失效点应使用前三段前缀，不能拿默认空维度的 QK.klineMinute(symbol,date) 当宽前缀
    expect(client.getQueryCache().findAll({ queryKey: QK.klineMinute(SYMBOL, DATE) })).toHaveLength(1)
  })
})

describe('queryPersist 显式排除 kline 与 kline-minute 族', () => {
  it('任意 chart_state 维度下的 kline / kline-minute 成功查询均不得进入持久化白名单', () => {
    const state = parseOk({ adjustment: 'forward', as_of: '2026-12-30', trade_date: '2026-12-31' })
    const excludedKeys: readonly (readonly unknown[])[] = [
      ['kline', SYMBOL, START, END, ''],
      ['kline-minute', SYMBOL, DATE],
      QK.kline(SYMBOL, START, END, ''),
      QK.kline(SYMBOL, START, END, 'ext', state),
      QK.klineMinute(SYMBOL, DATE),
      QK.klineMinute(SYMBOL, DATE, state),
    ]
    for (const queryKey of excludedKeys) {
      expect(
        shouldPersistQuery({ queryKey, state: { status: 'success' } }),
        `must not persist ${JSON.stringify(queryKey)}`,
      ).toBe(false)
    }
    // 正向对照：白名单族仍可持久化（避免负向断言因白名单整体失效而假通过）
    expect(shouldPersistQuery({ queryKey: QK.watchlist, state: { status: 'success' } })).toBe(true)
    expect(shouldPersistQuery({ queryKey: QK.settings, state: { status: 'success' } })).toBe(true)
  })
})

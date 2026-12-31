// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { KlineDailyLatestResponse, KlineDailyResponse } from '@/lib/api'
import { mergeLatestKlineRow } from './kline'

vi.mock('@/lib/api', () => ({
  api: { klineDailyLatest: vi.fn() },
}))

const D0 = '2026-12-29'
const D1 = '2026-12-30'

function row(date: string, close: number) {
  return { date, open: close, high: close, low: close, close, volume: 1000 }
}

function daily(date: string, close: number): KlineDailyResponse {
  return { symbol: '000001.SZ', name: '平安银行', rows: [row(D0, 10), row(date, close)] }
}

function latest(date: string, close: number, symbol = '000001.SZ'): KlineDailyLatestResponse {
  return { symbol, source: 'live', row: row(date, close) }
}

describe('mergeLatestKlineRow：向后兼容与同日/跨日单调守卫', () => {
  it('不传 guard 保持原有契约：同日覆盖、跨日追加、跨日更早原引用拒写、空行填充、symbol 不匹配拒写', () => {
    const cur = daily(D1, 20)
    // 同日未传 guard 保持向后兼容覆盖
    const replaced = mergeLatestKlineRow(cur, latest(D1, 21.5))
    expect(replaced).not.toBe(cur)
    expect(replaced?.rows.at(-1)?.close).toBe(21.5)
    expect(replaced?.rows).toHaveLength(2)
    // 同日更早版本字段（未传 guard）不自行猜测
    expect(mergeLatestKlineRow(cur, latest(D0, 9.9))?.rows.at(-1)?.close).toBe(20)
    expect(mergeLatestKlineRow(cur, latest(D0, 9.9))).toBe(cur) // 跨日更早日期仍拒写

    // 跨日追加与空 rows 填充
    const appended = mergeLatestKlineRow(cur, latest('2026-12-31', 23))
    expect(appended?.rows.map(r => r.date)).toEqual([D0, D1, '2026-12-31'])
    const empty: KlineDailyResponse = { symbol: cur.symbol, rows: [] }
    expect(mergeLatestKlineRow(empty, latest(D1, 22))?.rows).toEqual([row(D1, 22)])

    // symbol 不匹配 / latest.row 为空原样返回 current 引用
    expect(mergeLatestKlineRow(cur, latest(D1, 99, 'OTHER'))).toBe(cur)
    expect(mergeLatestKlineRow(cur, { symbol: cur.symbol, source: 'none', row: null })).toBe(cur)
    expect(mergeLatestKlineRow(undefined, latest(D1, 22))).toBeUndefined()
  })

  it('同日守卫：version 严格早于 acceptedVersion 时返回 current 原引用，>= 时允许覆盖', () => {
    const cur = daily(D1, 22.22)
    // 同日旧版本拒写：引用完全不变
    const rejected = mergeLatestKlineRow(cur, latest(D1, 11.11), { version: 1000, acceptedVersion: 2000 })
    expect(rejected).toBe(cur)
    expect(rejected?.rows.at(-1)?.close).toBe(22.22)

    // version 非有限数亦拒写（防 NaN 污染同日守卫）
    expect(mergeLatestKlineRow(cur, latest(D1, 11.11), { version: NaN, acceptedVersion: 2000 })).toBe(cur)

    // 等于已接受版本不算「严格早于」，允许更新
    const eq = mergeLatestKlineRow(cur, latest(D1, 23), { version: 2000, acceptedVersion: 2000 })
    expect(eq?.rows.at(-1)?.close).toBe(23)
    // 严格更新版本允许覆盖
    const newer = mergeLatestKlineRow(cur, latest(D1, 24), { version: 3000, acceptedVersion: 2000 })
    expect(newer?.rows.at(-1)?.close).toBe(24)
    // 未提供 acceptedVersion（首次写入）不拦截
    expect(mergeLatestKlineRow(cur, latest(D1, 25), { version: 1 })?.rows.at(-1)?.close).toBe(25)
  })

  it('跨日边界与守卫互不干扰：跨日更早即使 version 更大仍拒写，跨日更新即使同日守卫严格仍追加', () => {
    const cur = daily(D1, 22.22)
    expect(mergeLatestKlineRow(cur, latest(D0, 9.99), { version: 9999, acceptedVersion: 100 })).toBe(cur)
    const nextDay = mergeLatestKlineRow(cur, latest('2026-12-31', 25), { version: 9999, acceptedVersion: 100 })
    expect(nextDay?.rows.at(-1)).toEqual(row('2026-12-31', 25))
  })
})

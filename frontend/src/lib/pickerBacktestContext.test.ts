import { describe, expect, it } from 'vitest'
import {
  buildPickerBacktestSearch,
  isValidIsoDate,
  parsePickerBacktestContext,
} from './pickerBacktestContext'

describe('pickerBacktestContext 纯函数契约', () => {
  it('isValidIsoDate 严格拒绝非日期与不存在的日历日', () => {
    expect(isValidIsoDate('2026-12-30')).toBe(true)
    expect(isValidIsoDate('2024-02-29')).toBe(true)
    expect(isValidIsoDate('2026-02-30')).toBe(false)
    expect(isValidIsoDate('2026-13-01')).toBe(false)
    expect(isValidIsoDate('not-a-date')).toBe(false)
    expect(isValidIsoDate('2026-1-5')).toBe(false)
  })

  it('正常构造只携带真实快照字段，缺失 share_asof_mode / as_of 时不捏造', () => {
    const qs = buildPickerBacktestSearch({
      symbols: ['000001.SZ', '600000.SH'],
      strategy: 'ma_golden_cross',
      asOf: '2026-12-30',
      snapshotVer: '{"sources":[["technical","A"]]}',
    })
    const p = new URLSearchParams(qs)
    expect(p.get('symbols')).toBe('000001.SZ,600000.SH')
    expect(p.get('strategy')).toBe('ma_golden_cross')
    expect(p.get('source')).toBe('stock-picker')
    expect(p.get('as_of')).toBe('2026-12-30')
    expect(p.get('snapshot_ver')).toBe('{"sources":[["technical","A"]]}')
    expect(p.get('share_asof_mode')).toBeNull()

    const parsed = parsePickerBacktestContext(p)
    expect(parsed.warnings).toEqual([])
    expect(parsed.asOf).toBe('2026-12-30')
    expect(parsed.shareAsofMode).toBeNull()
    expect(parsed.symbolCount).toBe(2)
  })

  it('快照 as_of 为 null 或非法时不写入 URL；share_asof_mode 仅白名单写入', () => {
    const p1 = new URLSearchParams(buildPickerBacktestSearch({ symbols: ['A'], asOf: null, shareAsofMode: 'bogus' as never }))
    expect(p1.get('as_of')).toBeNull()
    expect(p1.get('share_asof_mode')).toBeNull()

    const p2 = new URLSearchParams(buildPickerBacktestSearch({ symbols: ['A'], asOf: '2026-02-30', shareAsofMode: 'strict_pit' }))
    expect(p2.get('as_of')).toBeNull()
    expect(p2.get('share_asof_mode')).toBe('strict_pit')
  })

  it('畸形 as_of / 非法 share_asof_mode / 空标的残留上下文均安全降级并产生提示', () => {
    const p = new URLSearchParams('source=stock-picker&as_of=2026-02-30&share_asof_mode=bad-mode&symbols=')
    const parsed = parsePickerBacktestContext(p)
    expect(parsed.hasContext).toBe(true)
    expect(parsed.asOf).toBeNull()
    expect(parsed.shareAsofMode).toBe('display_compat')
    expect(parsed.shareAsofModeInvalid).toBe(true)
    expect(parsed.symbolCount).toBe(0)
    expect(parsed.warnings).toHaveLength(3)
  })

  it('旧式仅 ?symbols=... 链接不触发上下文提示条也不告警', () => {
    const parsed = parsePickerBacktestContext(new URLSearchParams('symbols=000001.SZ'))
    expect(parsed.hasContext).toBe(false)
    expect(parsed.shareAsofMode).toBeNull()
    expect(parsed.warnings).toEqual([])
  })
})

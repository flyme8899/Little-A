/**
 * B-02 6 元组图表定位契约测试：缺项、旧后端无哈希、bar_data_hash 冒充、2026-02-31 非法日历一律 unavailable。
 */
import { describe, expect, it } from 'vitest'
import {
  isIsoDate,
  isValidBarTime,
  resolveChartNavigationTarget,
  type ChartNavigationTarget,
} from './chartNavigationContract'

const VALID: ChartNavigationTarget = {
  symbol: '600000.SH',
  bar_time: '2026-12-31T15:00:00+08:00',
  adjustment: 'none',
  as_of: '2026-12-31',
  source_snapshot_hash: 'snap-real-001',
  rule_version: 'rule_v1',
}

function expectUnavailable(result: ReturnType<typeof resolveChartNavigationTarget>, code: string) {
  expect(result.status).toBe('unavailable')
  if (result.status === 'unavailable') {
    expect(result.reason_code).toBe(code)
    expect(result.target).toBeNull()
    expect(result.message_zh).toMatch(/[\u4e00-\u9fff]/)
    expect(result.message_zh.toLowerCase()).not.toContain('unknown')
  }
}

describe('B-02 6 元组严格定位契约', () => {
  it('完整合法六元组 → ready + 递归冻结 target + symbol 去空', () => {
    const result = resolveChartNavigationTarget({ ...VALID, symbol: '  600000.SH  ' })
    expect(result.status).toBe('ready')
    if (result.status === 'ready') {
      expect(result.target).toEqual(VALID)
      expect(Object.isFrozen(result.target)).toBe(true)
      expect(Object.isFrozen(result)).toBe(true)
      expect(() => { (result.target as any).symbol = '000001.SZ' }).toThrow()
    }
  })

  it('旧后端无哈希 source_snapshot_hash=null → unavailable，0 伪造', () => {
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, source_snapshot_hash: null }), 'missing_field')
  })

  it('bar_data_hash 试图冒充 source_snapshot_hash → unavailable，不得回填（含 null / 空串）', () => {
    const { source_snapshot_hash: _drop, ...withoutHash } = VALID
    expectUnavailable(resolveChartNavigationTarget({ ...withoutHash, bar_data_hash: 'bar-hash' }), 'bar_data_hash_not_accepted')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, source_snapshot_hash: null, bar_data_hash: 'bar-hash' }), 'bar_data_hash_not_accepted')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, source_snapshot_hash: '', bar_data_hash: 'bar-hash' }), 'bar_data_hash_not_accepted')
    expect(resolveChartNavigationTarget({ ...VALID, bar_data_hash: 'bar-hash' }).status).toBe('ready')
  })

  it('as_of 仅严格 YYYY-MM-DD；真实日历循环校验拒绝 2026-02-31', () => {
    expect(isIsoDate('2026-02-31')).toBe(false)
    expect(isIsoDate('2024-02-29')).toBe(true)
    expect(isIsoDate('2026-12-31T15:00:00+08:00')).toBe(false)
    expect(isValidBarTime('2026-12-31T15:00:00+08:00')).toBe(true)
    expect(isValidBarTime('2026-02-31 15:00:00')).toBe(false)
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, as_of: '2026-12-31T15:00:00+08:00' }), 'invalid_as_of')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, as_of: '2026-02-31' }), 'invalid_as_of')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, bar_time: '2026-02-31 15:00:00' }), 'invalid_bar_time')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, bar_time: '2026-12-31T25:00:00+08:00' }), 'invalid_bar_time')
  })

  it('非法 adjustment / 空白哈希 / 缺 rule_version / 非对象输入 → unavailable', () => {
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, adjustment: 'qfq' }), 'invalid_adjustment')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, source_snapshot_hash: '   ' }), 'invalid_source_snapshot_hash')
    const { rule_version: _rv, ...noRule } = VALID
    expectUnavailable(resolveChartNavigationTarget(noRule), 'missing_field')
    expectUnavailable(resolveChartNavigationTarget(null), 'missing_target')
  })

  it('P3-4：symbol/source_snapshot_hash/rule_version 统一 trim；纯空白一律拒绝', () => {
    const result = resolveChartNavigationTarget({
      ...VALID,
      symbol: ' 600000.SH ',
      source_snapshot_hash: ' snap-real-001 ',
      rule_version: ' rule_v1 ',
    })
    expect(result.status).toBe('ready')
    if (result.status === 'ready') {
      expect(result.target.symbol).toBe('600000.SH')
      expect(result.target.source_snapshot_hash).toBe('snap-real-001')
      expect(result.target.rule_version).toBe('rule_v1')
    }
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, source_snapshot_hash: ' \t ' }), 'invalid_source_snapshot_hash')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, rule_version: '   ' }), 'invalid_rule_version')
    expectUnavailable(resolveChartNavigationTarget({ ...VALID, symbol: '   ' }), 'invalid_symbol')
  })
})

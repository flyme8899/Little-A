import { describe, expect, it } from 'vitest'
import {
  EVIDENCE_DRAWER_PARAM_KEYS,
  buildEvidenceDrawerSearch,
  isValidEvidenceRuleId,
  parseEvidenceDrawerParams,
  stripEvidenceDrawerParams,
} from './evidenceLinks'

describe('evidenceLinks 深链纯函数', () => {
  it('合法完整参数解析与缺失字段可选缺省', () => {
    const t = parseEvidenceDrawerParams('?evidence_rule=mr_1.a-b:c&evidence_uid=u-1&evidence_ts=1700000000000&evidence_symbol=600519.SH&evidence_source=signal&evidence_type=signal_demo')
    expect(t).toEqual({
      ruleId: 'mr_1.a-b:c',
      eventUid: 'u-1',
      eventTs: 1700000000000,
      symbol: '600519.SH',
      source: 'signal',
      type: 'signal_demo',
    })
    expect(parseEvidenceDrawerParams('?evidence_rule=mr_1')).toEqual({ ruleId: 'mr_1' })
  })

  it('非法/空 rule、超长或含空格与尖括号一律视为未打开返回 null', () => {
    expect(parseEvidenceDrawerParams('')).toBeNull()
    expect(parseEvidenceDrawerParams('?foo=bar')).toBeNull()
    expect(parseEvidenceDrawerParams('?evidence_rule=')).toBeNull()
    expect(parseEvidenceDrawerParams('?evidence_rule=%20%20')).toBeNull()
    expect(parseEvidenceDrawerParams('?evidence_rule=bad%20id')).toBeNull()
    expect(parseEvidenceDrawerParams('?evidence_rule=<script>')).toBeNull()
    expect(parseEvidenceDrawerParams(`?evidence_rule=${'a'.repeat(129)}`)).toBeNull()
    expect(isValidEvidenceRuleId('a'.repeat(128))).toBe(true)
  })

  it('evidence_ts 仅认正有限毫秒时间戳，负值/0/NaN/Infinity/科学脏串被忽略', () => {
    for (const bad of ['0', '-1', 'NaN', 'Infinity', 'abc', '1e999', '']) {
      const r = parseEvidenceDrawerParams(`?evidence_rule=mr_1&evidence_ts=${encodeURIComponent(bad)}`)
      expect(r).toEqual({ ruleId: 'mr_1' })
    }
    expect(parseEvidenceDrawerParams('?evidence_rule=mr_1&evidence_ts=1700000000000')?.eventTs).toBe(1700000000000)
    // 非法可选字符串参数被忽略，不影响合法 rule 打开
    expect(parseEvidenceDrawerParams('?evidence_rule=mr_1&evidence_uid=<x>&evidence_symbol=bad%20sym')).toEqual({ ruleId: 'mr_1' })
  })

  it('build 覆盖/清理可选字段、保留原 query 包括 evidence_card=1', () => {
    const built = buildEvidenceDrawerSearch('?evidence_card=1&tab=rules&foo=bar', {
      ruleId: 'mr_2', eventUid: 'u2', eventTs: 12345, symbol: '000001.SZ', source: 'signal', type: 'cross',
    })
    const params = new URLSearchParams(built)
    expect(params.get('evidence_card')).toBe('1')
    expect(params.get('tab')).toBe('rules')
    expect(params.get('foo')).toBe('bar')
    expect(parseEvidenceDrawerParams(built)).toEqual({
      ruleId: 'mr_2', eventUid: 'u2', eventTs: 12345, symbol: '000001.SZ', source: 'signal', type: 'cross',
    })

    // 二次 build 未提供可选字段时清理旧可选字段，避免残留串台
    const rebuilt = buildEvidenceDrawerSearch(built, { ruleId: 'mr_3' })
    expect(rebuilt).not.toContain('u2')
    expect(parseEvidenceDrawerParams(rebuilt)).toEqual({ ruleId: 'mr_3' })
  })

  it('strip 仅剥离 6 个 evidence 深链键，完整保留 evidence_card 开关参数和其它业务参数', () => {
    const s = stripEvidenceDrawerParams('?evidence_card=1&evidence_rule=mr_1&evidence_uid=u1&evidence_ts=10&evidence_symbol=6&evidence_source=signal&evidence_type=t&foo=bar')
    expect(s).toBe('?evidence_card=1&foo=bar')
    expect(stripEvidenceDrawerParams('?evidence_rule=mr_1')).toBe('')
    expect(EVIDENCE_DRAWER_PARAM_KEYS).toHaveLength(6)
    expect(EVIDENCE_DRAWER_PARAM_KEYS).not.toContain('evidence_card')
  })
})

describe('R2 P2-3 时间戳安全边界', () => {
  it('parse 拒绝小数、负数、0、9e15 超大数、NaN 与指数串，仅收正安全整数 <= 8.64e15', () => {
    for (const bad of ['1.5', '-5', '0', '9000000000000000', '9e15', 'NaN', '1700000000000.5', '1e12']) {
      expect(parseEvidenceDrawerParams(`?evidence_rule=mr_1&evidence_ts=${bad}`)?.eventTs, bad).toBeUndefined()
    }
    expect(parseEvidenceDrawerParams('?evidence_rule=mr_1&evidence_ts=8640000000000000')?.eventTs).toBe(8.64e15)
    expect(parseEvidenceDrawerParams('?evidence_rule=mr_1&evidence_ts=1700000000000')?.eventTs).toBe(1700000000000)
  })

  it('build 仅在合法正安全整数范围写入 evidence_ts，超界/非整数/NaN 不写入', () => {
    for (const bad of [1.5, -1, 0, 9e15, NaN, Infinity]) {
      expect(buildEvidenceDrawerSearch('', { ruleId: 'mr_1', eventTs: bad })).not.toContain('evidence_ts')
    }
    expect(buildEvidenceDrawerSearch('', { ruleId: 'mr_1', eventTs: 1700000000000 })).toContain('evidence_ts=1700000000000')
  })
})

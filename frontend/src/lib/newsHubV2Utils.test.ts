// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  DEGRADED_STATE_CODES,
  cleanUnknownText,
  classifyHttpErrorState,
  classifyPanelDegradedState,
  countNewItems,
  evaluateFreshness,
  filterCalendarEntries,
  formatAge,
  formatApiErrorZh,
  formatTimestamp,
  getDegradedStateCopy,
  guardHistoricalEntry,
  resolveBrowseUpdate,
  resolveGlobalQuotaUsed,
  resolveToolQuotaUsed,
  summarizeHolidays,
} from './newsHubV2Utils'

describe('newsHubV2Utils formatting and freshness', () => {
  it('formatTimestamp returns 未知 for invalid and normalized YYYY-MM-DD HH:mm for valid', () => {
    expect(formatTimestamp(null)).toBe('未知')
    expect(formatTimestamp(undefined)).toBe('未知')
    expect(formatTimestamp('')).toBe('未知')
    expect(formatTimestamp('unknown')).toBe('未知')
    expect(formatTimestamp('not-a-date')).toBe('未知')
    expect(formatTimestamp('2026-12-31 09:30:00')).toBe('2026-12-31 09:30')
    expect(formatTimestamp('2026-12-31T09:30:15')).toBe('2026-12-31 09:30')
    expect(formatTimestamp(1798584600)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('cleanUnknownText strips English unknown and handles null', () => {
    const s = cleanUnknownText('Data is UNKNOWN or unknown')
    expect(s.toLowerCase()).not.toContain('unknown')
    expect(s).toContain('未知')
    expect(cleanUnknownText(null)).toBe('未知')
  })

  it('formatAge formats boundaries', () => {
    expect(formatAge(null)).toBe('未知')
    expect(formatAge(-5)).toBe('未知')
    expect(formatAge(45)).toBe('45 秒')
    expect(formatAge(600)).toBe('10 分钟')
    expect(formatAge(7200)).toBe('2 小时')
    expect(formatAge(172800)).toBe('2 天')
  })

  it('evaluateFreshness never labels missing timestamps as live', () => {
    const unknown = evaluateFreshness({ freshness_status: 'live', pub_time: null, fetched_at_cst: null, last_success_at: null })
    expect(unknown.level).toBe('unknown')
    expect(unknown.label).toContain('未知')
    expect(unknown.icon).toBe('○')

    const nowMs = Date.parse('2026-12-31T02:00:00Z')
    const at = (secAgo: number) => new Date(nowMs - secAgo * 1000).toISOString()
    expect(evaluateFreshness({ freshness_status: 'live', fetched_at_cst: at(10), nowMs }).level).toBe('live')
    const tenMin = evaluateFreshness({ fetched_at_cst: at(600), nowMs })
    expect(['delayed', 'stale_cache']).toContain(tenMin.level)
    const twoHours = evaluateFreshness({ freshness_status: 'live', fetched_at_cst: at(7200), nowMs })
    expect(twoHours.level).toBe('stale_cache')
    expect(twoHours.ageText).toContain('数据年龄')
    expect(twoHours.label).toBe('缓存陈旧')

    expect(evaluateFreshness({ freshness_status: 'live', fetched_at_cst: at(5), circuitIsOpen: true, nowMs }).level).toBe('circuit_open')
    expect(evaluateFreshness({ freshness_status: 'circuit_open', nowMs }).level).toBe('circuit_open')

    const errFresh = evaluateFreshness({ freshness_status: 'live', last_success_at: at(20), refresh_error: 'upstream failed', nowMs })
    expect(errFresh.level).not.toBe('live')
  })

  it('evaluateFreshness parses CST wall clock strings as +08:00', () => {
    // 2026-12-31 10:00 CST == 02:00Z; 2 hours later == 04:00Z
    const f = evaluateFreshness({
      freshness_status: 'live',
      last_success_at: '2026-12-31 10:00:00',
      nowMs: Date.parse('2026-12-31T04:00:00Z'),
    })
    expect(f.level).toBe('stale_cache')
  })
})

describe('quota usage helpers for nested backend contract', () => {
  it('resolveGlobalQuotaUsed handles nested dict, legacy number and malformed values', () => {
    const nested = { global: { global: 12 }, tool: { get_quote: 8, list_calendar: 2 }, session: { api: 12 } }
    expect(resolveGlobalQuotaUsed(nested)).toBe(12)
    expect(resolveGlobalQuotaUsed(7)).toBe(7)
    for (const bad of [{}, null, undefined, NaN, -1, '', '12', [], { global: { global: 'bad' } }, { global: null }, { global: { global: -2 } }]) {
      expect(resolveGlobalQuotaUsed(bad)).toBe(0)
    }
  })

  it('resolveToolQuotaUsed resolves tool bucket or 0 fallback', () => {
    const nested = { global: { global: 12 }, tool: { get_quote: 8, list_calendar: 2 } }
    expect(resolveToolQuotaUsed(nested, 'get_quote')).toBe(8)
    expect(resolveToolQuotaUsed(nested, 'list_calendar')).toBe(2)
    for (const bad of [{}, null, undefined, NaN, 12, 'x', { tool: [] }, { tool: { get_quote: 'bad' } }, { tool: { get_quote: -1 } }]) {
      expect(resolveToolQuotaUsed(bad, 'missing_or_bad')).toBe(0)
    }
    expect(resolveToolQuotaUsed(nested, 'missing_bucket')).toBe(0)
  })
})

describe('degraded state copy and classification', () => {
  it('all 8 codes have unique Chinese title/description/actionLabel and never fake 暂无数据', () => {
    const copies = DEGRADED_STATE_CODES.map(code => getDegradedStateCopy(code))
    expect(new Set(copies.map(c => c.title)).size).toBe(8)
    for (const c of copies) {
      expect(c.title.length).toBeGreaterThan(3)
      expect(c.description.length).toBeGreaterThan(5)
      expect(c.actionLabel.length).toBeGreaterThan(2)
      expect(JSON.stringify(c)).not.toContain('暂无数据')
    }
    expect(getDegradedStateCopy('STATE_KLINE_EMPTY_24H').actionLabel).toContain('刷新微图')
    expect(getDegradedStateCopy('STATE_CIRCUIT_OPEN', { nextRetryAt: null }).description).toContain('未知')
  })

  it('classifyPanelDegradedState follows documented priority', () => {
    const recent = new Date().toISOString()
    expect(classifyPanelDegradedState({ status: 'disabled', enabled: false }, true)).toBe('STATE_BACKEND_DISABLED')
    expect(classifyPanelDegradedState({ status: 'ok', freshness_status: 'circuit_open' })).toBe('STATE_CIRCUIT_OPEN')
    expect(classifyPanelDegradedState({ status: 'no_cache', freshness_status: null, pub_time: null })).toBe('STATE_NO_CACHE')
    expect(classifyPanelDegradedState({ status: 'ok', freshness_status: 'stale_cache', refresh_error: null, fetched_at_cst: recent }))
      .toBe('STATE_STALE_CACHE')
    expect(classifyPanelDegradedState({ status: 'ok', freshness_status: 'live', fetched_at_cst: null, last_success_at: null, pub_time: null }))
      .toBe('STATE_UNKNOWN_TIMESTAMP')
    expect(classifyPanelDegradedState({ status: 'ok', freshness_status: 'live', fetched_at_cst: recent })).toBeNull()
  })

  it('formatApiErrorZh never echoes secrets or raw message and classifies by status', () => {
    const e422 = Object.assign(new Error('bad secret-token Authorization'), { status: 422 })
    expect(formatApiErrorZh(e422)).not.toContain('secret-token')
    expect(formatApiErrorZh(e422)).not.toContain('Authorization')
    expect(formatApiErrorZh(e422)).toContain('参数')
    expect(classifyHttpErrorState(e422)).toBe('uncovered')

    const e500 = Object.assign(new Error('Bearer xxx token'), { status: 500 })
    expect(formatApiErrorZh(e500)).not.toContain('Bearer')
    expect(formatApiErrorZh(Object.assign(new Error('nope'), { status: 401 }))).toContain('权限')
    expect(formatApiErrorZh(Object.assign(new Error('timeout'), { status: 0 }))).toContain('网络')
    expect(formatApiErrorZh(new TypeError('fetch failed'))).toContain('网络')
  })
})

describe('browse freeze, calendar filter, holidays and guard', () => {
  it('countNewItems and resolveBrowseUpdate preserve reference while frozen', () => {
    const a = [{ id: '1' }, { id: '2' }]
    const b = [{ id: '2' }, { id: '3' }]
    const keyFn = (x: { id: string }) => x.id
    expect(countNewItems(a, b, keyFn)).toBe(1)
    const frozen = resolveBrowseUpdate(a, b, true, keyFn)
    expect(frozen.displayed).toBe(a)
    expect(frozen.pending).toBe(b)
    expect(frozen.newCount).toBe(1)

    const frozenSame = resolveBrowseUpdate(a, [{ id: '1' }], true, keyFn)
    expect(frozenSame).toEqual({ displayed: a, pending: null, newCount: 0 })

    const live = resolveBrowseUpdate(a, b, false, keyFn)
    expect(live).toEqual({ displayed: b, pending: null, newCount: 0 })
  })

  it('filterCalendarEntries filters star, status and keyword without mutating', () => {
    const entries = [
      { title: '美国非农', star: 4, actual: null, revised: null, country: '美国' },
      { title: '中国PMI', star: 2, actual: '50.1', revised: null, country: '中国' },
      { title: '欧元区CPI', star: 3, actual: '2.1', revised: '2.0', country: '欧元区' },
    ]
    expect(filterCalendarEntries(entries, {}).map(e => e.title)).toEqual(['美国非农', '欧元区CPI'])
    expect(filterCalendarEntries(entries, { status: 'pending' }).map(e => e.title)).toEqual(['美国非农'])
    expect(filterCalendarEntries(entries, { status: 'published' }).map(e => e.title)).toEqual(['欧元区CPI'])
    expect(filterCalendarEntries(entries, { status: 'revised' }).map(e => e.title)).toEqual(['欧元区CPI'])
    expect(filterCalendarEntries(entries, { keyword: '美国' }).map(e => e.title)).toEqual(['美国非农'])
    expect(filterCalendarEntries(entries, { minStar: 1, keyword: 'pmi' }).map(e => e.title)).toEqual(['中国PMI'])
  })

  it('summarizeHolidays supports dict values, list values and string values sorted by date', () => {
    const res = summarizeHolidays({
      '2027-01-02': [{ exchange: 'SZSE', reason: '调休休市' }],
      '2027-01-01': { SSE: '元旦休市', SZSE: '元旦休市' },
    })
    expect(res.map(r => r.date)).toEqual(['2027-01-01', '2027-01-02'])
    expect(res[0].label).toBe('2027-01-01：SSE 元旦休市、SZSE 元旦休市')
    expect(res[1].label).toContain('SZSE 调休休市')
    expect(summarizeHolidays({ '2027-01-03': '全员休市' })[0].label).toContain('全员休市')
  })

  it('guardHistoricalEntry masks post-cutoff values and never mutates input', () => {
    const entry = {
      actual: 'FUTURE_ACTUAL_99',
      revised: 'FUTURE_REV_88',
      fetched_at_cst: '2026-12-30T15:00:00+08:00',
      revision_id: 15,
    }
    const guarded = guardHistoricalEntry(entry, '2026-12-30T14:00:00+08:00', 12)
    expect(guarded.actual).toBeNull()
    expect(guarded.revised).toBeNull()
    expect(entry.actual).toBe('FUTURE_ACTUAL_99')

    const ok = guardHistoricalEntry(entry, '2026-12-30T16:00:00+08:00', 20)
    expect(ok.actual).toBe('FUTURE_ACTUAL_99')
  })
})

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { matchDragonTigerItem } from './drawerDataSource'
import {
  createMarketStateEnvelope,
  deriveFactIdsFromEvidenceRefs,
  diffEnvelopeContextFields,
  mapNewsHubFreshnessStatus,
} from '@/lib/marketStateEnvelope'
import {
  buildDrawerEnvelope,
  computeDraftSevenDimsKey,
  DEFAULT_UNAVAILABLE_REDLIST,
  evaluateRedlistGate,
  isValidCheckedAt,
  isReadOnlyDrawerMode,
  normalizeRedlistState,
  type DraftSevenDims,
} from './contract'

describe('UX-2A 契约纯函数（双哈希 / freshness 映射 / fact_ids 派生 / 红榜 / 七维草稿 / CSS）', () => {
  it('#2/#13 MarketStateEnvelope 原地扩展 bar_data_hash：默认严格 null、拒空串、与 source_snapshot_hash 互不回填', () => {
    const base = {
      symbol: '600000.SH',
      interval: 'day' as const,
      as_of: '2026-12-31',
      decision_cutoff: null,
      adjustment: 'none' as const,
      share_asof_mode: 'display_compat' as const,
      source_snapshot_hash: 'sig-abc',
      input_snapshot_hash: null,
      rule_version: null,
      stale: true,
      freshness_status: 'stale' as const,
      event_anchors_sha256: null,
      created_at: '2026-12-31T15:00:00+08:00',
      stale_after: null,
    }
    // 旧调用方未传 bar_data_hash：默认补 null 且既有字段原样保留
    const legacy = createMarketStateEnvelope(base)
    expect(legacy.bar_data_hash).toBeNull()
    expect(legacy.source_snapshot_hash).toBe('sig-abc')
    expect(Object.isFrozen(legacy)).toBe(true)

    // 互不回填
    const onlySource = buildDrawerEnvelope({ symbol: '600000.SH', asOf: '2026-12-31', sourceSnapshotHash: 'sig-only' }).envelope
    expect(onlySource.source_snapshot_hash).toBe('sig-only')
    expect(onlySource.bar_data_hash).toBeNull()
    expect(onlySource.decision_cutoff).toBeNull()

    const onlyBar = buildDrawerEnvelope({ symbol: '600000.SH', asOf: '2026-12-31', barDataHash: 'bar-sha256' }).envelope
    expect(onlyBar.bar_data_hash).toBe('bar-sha256')
    expect(onlyBar.source_snapshot_hash).toBeNull()
    expect(onlyBar.freshness_status).not.toBe('fresh')

    // 空串一律拒绝，绝不接受 "" 冒充 null
    expect(() => createMarketStateEnvelope({ ...base, bar_data_hash: '' })).toThrow()
    expect(() => createMarketStateEnvelope({ ...base, source_snapshot_hash: '' })).toThrow()

    // 独立一致性探针
    expect(diffEnvelopeContextFields(onlySource, {
      as_of: '2026-12-31', decision_cutoff: null, source_snapshot_hash: 'sig-other', bar_data_hash: 'sig-only',
    })).toEqual(['source_snapshot_hash', 'bar_data_hash'])
  })

  it('#14 mapNewsHubFreshnessStatus 显式映射：live/delayed/stale_cache 精确，任意未枚举一律 unavailable 且原值保留', () => {
    expect(mapNewsHubFreshnessStatus('live')).toEqual({ freshness_status: 'fresh', freshness_status_raw: 'live', stale_reason: null })
    expect(mapNewsHubFreshnessStatus('delayed')).toEqual({ freshness_status: 'stale', freshness_status_raw: 'delayed', stale_reason: 'delayed' })
    expect(mapNewsHubFreshnessStatus('stale_cache')).toEqual({ freshness_status: 'stale', freshness_status_raw: 'stale_cache', stale_reason: 'stale_cache' })

    for (const raw of ['circuit_open', 'error', 'reconnecting', 'backfill', 'future_unknown_enum', '', 'LIVE', 'fresh', null, undefined, 123]) {
      const mapped = mapNewsHubFreshnessStatus(raw)
      expect(mapped.freshness_status).toBe('unavailable')
      expect(mapped.freshness_status).not.toBe('fresh')
      expect(mapped.freshness_status).not.toBe('stale')
    }
    expect(mapNewsHubFreshnessStatus('circuit_open').freshness_status_raw).toBe('circuit_open')
    expect(mapNewsHubFreshnessStatus('custom_raw_42').freshness_status_raw).toBe('custom_raw_42')
  })

  it('#13 deriveFactIdsFromEvidenceRefs：仅当前标的+上下文稳定 uid/id 去重保序；缺标识或空则 [] + unavailable', () => {
    const refs = [
      { uid: 'ev-2', symbol: '600000.SH', as_of: '2026-12-31' },
      { id: 'ev-1', symbol: '600000.SH', as_of: '2026-12-31' },
      { uid: 'ev-2', symbol: '600000.SH' }, // 重复 uid 去重
      { uid: 'ev-other-symbol', symbol: '000001.SZ' },
      { uid: 'ev-other-date', symbol: '600000.SH', as_of: '2026-12-30' },
      { id: 'ev-3', symbol: '600000.SH' },
    ]
    const derived = deriveFactIdsFromEvidenceRefs(refs, { symbol: '600000.SH', as_of: '2026-12-31' })
    expect(derived.fact_ids).toEqual(['ev-2', 'ev-1', 'ev-3'])
    expect(derived.evidence_status).toBe('available')
    expect(Object.isFrozen(derived)).toBe(true)

    // 缺稳定标识元素 → 固定 [] + unavailable（绝不生成序号或哈希）
    expect(deriveFactIdsFromEvidenceRefs([{ uid: 'ok' }, { title: '无标识' }], { symbol: '600000.SH' }))
      .toEqual({ fact_ids: [], evidence_status: 'unavailable' })
    expect(deriveFactIdsFromEvidenceRefs([], { symbol: '600000.SH' }))
      .toEqual({ fact_ids: [], evidence_status: 'unavailable' })
    expect(deriveFactIdsFromEvidenceRefs(null, { symbol: '600000.SH' }))
      .toEqual({ fact_ids: [], evidence_status: 'unavailable' })
    expect(deriveFactIdsFromEvidenceRefs([{ uid: '' }, { id: '  ' }], { symbol: '600000.SH' }).fact_ids).toEqual([])
  })

  it('#4/#5 红榜三态与独立 redlist_stale：默认 unavailable 锁定、缺快照降级、stale 全态阻断并透传原因', () => {
    // 默认无源
    const def = normalizeRedlistState(undefined)
    expect(def).toMatchObject({ redlist_status: 'redlist_unavailable', redlist_version: null, redlist_stale: false })
    expect(evaluateRedlistGate(undefined).executable).toBe(false)

    // 非法枚举或空状态绝不混淆为 not_on_redlist
    for (const bad of [{ redlist_status: '' }, { redlist_status: null }, { redlist_status: 'off_list' }, 'not_on_redlist', 0]) {
      expect(normalizeRedlistState(bad).redlist_status).toBe('redlist_unavailable')
    }

    // not_on_redlist 缺有效查询快照或核对时间 → 自动降级 unavailable
    for (const partial of [
      { redlist_status: 'not_on_redlist', query_snapshot_id: null, checked_at: '2027-01-01T09:30:00+08:00' },
      { redlist_status: 'not_on_redlist', query_snapshot_id: 'qs-1', checked_at: '' },
      { redlist_status: 'not_on_redlist' },
    ]) {
      const norm = normalizeRedlistState(partial)
      expect(norm.redlist_status).toBe('redlist_unavailable')
      expect(norm.redlist_version).toBeNull()
      expect(evaluateRedlistGate(partial).executable).toBe(false)
    }

    // not_on_redlist 有有效快照时 version 仍固定 null；fresh 时可执行
    const validNotOn = normalizeRedlistState({
      redlist_status: 'not_on_redlist',
      redlist_version: 'should-be-null',
      redlist_stale: false,
      query_snapshot_id: 'qs-1',
      checked_at: '2027-01-01T09:30:00+08:00',
    })
    expect(validNotOn.redlist_version).toBeNull()
    expect(evaluateRedlistGate(validNotOn).executable).toBe(true)

    // on_redlist version 保留且 stale=false 可执行
    const validOn = normalizeRedlistState({ redlist_status: 'on_redlist', redlist_version: 'rl-v9', redlist_stale: false })
    expect(validOn).toMatchObject({ redlist_status: 'on_redlist', redlist_version: 'rl-v9', redlist_stale: false })
    expect(evaluateRedlistGate(validOn).executable).toBe(true)

    // #4 redlist_stale=true 在 on_redlist / not_on_redlist 上均显式阻断且展示原始原因
    for (const st of ['on_redlist', 'not_on_redlist']) {
      const gate = evaluateRedlistGate({
        redlist_status: st,
        redlist_version: st === 'on_redlist' ? 'rl-v9' : null,
        redlist_stale: true,
        redlist_stale_reason: 'cross_day_expired',
        query_snapshot_id: 'qs-1',
        checked_at: '2026-12-31T15:00:00+08:00',
      })
      expect(gate.executable).toBe(false)
      expect(gate.reasons.join(' ')).toContain('cross_day_expired')
    }

    // 4 项核对不一致阻断（含双哈希各自独立比对）；正例须完整携带 4 项匹配字段
    const baseCtx = { symbol: '600000.SH', as_of: '2027-01-01', source_snapshot_hash: 's1', bar_data_hash: 'b1' }
    const fullMatch = { ...validNotOn, ...baseCtx }
    expect(evaluateRedlistGate(fullMatch, baseCtx).executable).toBe(true)
    expect(evaluateRedlistGate({ ...fullMatch, bar_data_hash: 'b-other' }, baseCtx).executable).toBe(false)
    expect(evaluateRedlistGate({ ...fullMatch, source_snapshot_hash: 's-other' }, baseCtx).executable).toBe(false)

    // 新增回归：4 项任一缺失或任一方为 null 而另一方非空均阻断步 3（含 as_of/ctx 为 null 的不对称）
    for (const partial of [
      { ...fullMatch, symbol: null },
      { ...fullMatch, symbol: undefined },
      { ...fullMatch, as_of: null },
      { ...fullMatch, source_snapshot_hash: null },
      { ...fullMatch, bar_data_hash: null },
    ]) {
      expect(evaluateRedlistGate(partial, baseCtx).executable).toBe(false)
    }
    expect(evaluateRedlistGate(fullMatch, { ...baseCtx, bar_data_hash: null }).executable).toBe(false)
    expect(evaluateRedlistGate({ ...fullMatch, bar_data_hash: null }, { ...baseCtx, bar_data_hash: null }).executable).toBe(true)

    // 新增回归：on_redlist 缺 redlist_version 自动降级 redlist_unavailable
    for (const badVersion of [undefined, null, '', '   ']) {
      const degraded = normalizeRedlistState({
        redlist_status: 'on_redlist', redlist_version: badVersion, redlist_stale: false, ...baseCtx,
      })
      expect(degraded.redlist_status).toBe('redlist_unavailable')
      expect(degraded.redlist_version).toBeNull()
      expect(evaluateRedlistGate(degraded, baseCtx).executable).toBe(false)
    }
    expect(evaluateRedlistGate({ ...fullMatch, redlist_status: 'on_redlist', redlist_version: 'rl-ok' }, baseCtx).executable).toBe(true)
    expect(DEFAULT_UNAVAILABLE_REDLIST.redlist_stale).toBe(false)
  })

  it('#6 七维草稿 key：七个维度逐一变化均产生不同 key，null 保持 null 绝不转空串', () => {
    const baseDims: DraftSevenDims = {
      symbol: '600000.SH',
      as_of: '2027-01-01',
      decision_cutoff: null,
      source_snapshot_hash: 's1',
      bar_data_hash: 'b1',
      plan_id: 'p1',
      plan_version: 1,
    }
    const baseKey = computeDraftSevenDimsKey(baseDims)
    const variants: DraftSevenDims[] = [
      { ...baseDims, symbol: '000001.SZ' },
      { ...baseDims, as_of: '2026-12-31' },
      { ...baseDims, decision_cutoff: '2027-01-01T09:35:00+08:00' },
      { ...baseDims, source_snapshot_hash: 's2' },
      { ...baseDims, bar_data_hash: 'b2' },
      { ...baseDims, plan_id: 'p2' },
      { ...baseDims, plan_version: 2 },
      { ...baseDims, plan_version: null },
    ]
    const keys = new Set(variants.map(computeDraftSevenDimsKey))
    expect(keys.size).toBe(variants.length)
    for (const k of keys) expect(k).not.toBe(baseKey)
    const nullDims: DraftSevenDims = {
      symbol: null, as_of: null, decision_cutoff: null, source_snapshot_hash: null, bar_data_hash: null, plan_id: null, plan_version: null,
    }
    expect(computeDraftSevenDimsKey(nullDims)).toBe('[null,null,null,null,null,null,null]')
  })

  it('#3/#10 历史与 strict_pit 判定、scoped CSS 0 根选择器 / 0 100vh / 16px 输入 / contain 滚锁', () => {
    const now = new Date('2027-01-01T12:00:00+08:00')
    const historical = buildDrawerEnvelope({ symbol: '600000.SH', asOf: '2026-12-31' }).envelope
    expect(isReadOnlyDrawerMode(historical, false, now)).toBe(true)
    const strictPitToday = buildDrawerEnvelope({ symbol: '600000.SH', asOf: '2027-01-01', shareAsofMode: 'strict_pit' }).envelope
    expect(isReadOnlyDrawerMode(strictPitToday, false, now)).toBe(true)
    const normalToday = buildDrawerEnvelope({ symbol: '600000.SH', asOf: '2027-01-01', shareAsofMode: 'display_compat' }).envelope
    expect(isReadOnlyDrawerMode(normalToday, false, now)).toBe(false)
    expect(isReadOnlyDrawerMode(normalToday, true, now)).toBe(true)

    const css = readFileSync(resolve(process.cwd(), 'src/components/ux/decisionDrawer/decisionDrawer.css'), 'utf8')
    expect(css).not.toContain(':root')
    expect(css).not.toContain('100vh')
    expect(css).toContain('100dvh')
    expect(css).toContain('overscroll-behavior: contain')
    expect(css).toMatch(/input,\s*\[data-la-drawer-scope\] select,\s*\[data-la-drawer-scope\] textarea \{\s*font-size: 16px;/)
    expect(css).toContain('env(safe-area-inset-bottom')
    // 所有规则选择器必须以 [data-la-drawer-scope] 开头（逐条检查 `{` 前的选择器文本）
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
    const selectorLines = stripped.split('\n').filter(l => l.includes('{') && !l.trim().startsWith('@') && !l.trim().startsWith('}'))
    expect(selectorLines.length).toBeGreaterThan(20)
    for (const line of selectorLines) {
      const sel = line.split('{')[0].trim()
      if (sel.startsWith('from') || sel.startsWith('to') || /^\d+%$/.test(sel)) continue
      expect(sel.startsWith('[data-la-drawer-scope]')).toBe(true)
    }
  })
})


describe('R2 预检反例纯函数回归（P2-1 匹配 / P3-5 fail-closed 三类反例）', () => {
  it('P2-1 matchDragonTigerItem：thscode 优先精确去空忽略大小写，缺 thscode 回退 ticker，兼容 symbol/code', () => {
    expect(matchDragonTigerItem({ thscode: ' 600519.sh ' }, '600519.SH', '600519')).toBe(true)
    expect(matchDragonTigerItem({ ticker: '600519' }, '600519.SH', '600519')).toBe(true)
    expect(matchDragonTigerItem({ ticker: '600520' }, '600519.SH', '600519')).toBe(false)
    expect(matchDragonTigerItem({ thscode: '600520.SH', ticker: '600519' }, '600519.SH', '600519')).toBe(false)
    expect(matchDragonTigerItem({ code: '600519' }, '600519.SH', '600519')).toBe(true)
    expect(matchDragonTigerItem({ symbol: '600519.SH' }, '600519.SH', '600519')).toBe(true)
    expect(matchDragonTigerItem({}, '600519.SH', '600519')).toBe(false)
  })

  it('P3-5 fail-closed：空串哈希/缺键 vs ctx null、redlist_stale 缺失或非布尔、非法 checked_at 全部阻断', () => {
    const ctx = { symbol: '600000.SH', as_of: '2027-01-01', source_snapshot_hash: null, bar_data_hash: null }
    const good = {
      redlist_status: 'not_on_redlist' as const,
      redlist_version: null,
      redlist_stale: false,
      redlist_stale_reason: null,
      query_snapshot_id: 'qs-1',
      checked_at: '2027-01-01 10:05:30',
      symbol: '600000.SH',
      as_of: '2027-01-01',
      source_snapshot_hash: null,
      bar_data_hash: null,
    }
    expect(isValidCheckedAt(good.checked_at)).toBe(true)
    expect(evaluateRedlistGate(good, ctx).executable).toBe(true)

    // 1) 空串 / 纯空白 / 非字符串 哈希，即使 ctx 对应哈希为 null 也绝不放行
    for (const badHash of ['', '   ', 0, false, undefined]) {
      expect(evaluateRedlistGate({ ...good, bar_data_hash: badHash }, ctx).executable).toBe(false)
      expect(evaluateRedlistGate({ ...good, source_snapshot_hash: badHash }, ctx).executable).toBe(false)
    }
    // 直接缺键（hasOwnProperty 为 false）
    const { bar_data_hash: _omitBar, ...noBarKey } = good
    void _omitBar
    expect('bar_data_hash' in noBarKey).toBe(false)
    expect(evaluateRedlistGate(noBarKey, ctx).executable).toBe(false)
    const { source_snapshot_hash: _omitSrc, ...noSrcKey } = good
    void _omitSrc
    expect(evaluateRedlistGate(noSrcKey, ctx).executable).toBe(false)
    // symbol / as_of 缺键同样阻断
    const { symbol: _omitSym, ...noSym } = good
    void _omitSym
    expect(evaluateRedlistGate(noSym, ctx).executable).toBe(false)

    // 2) redlist_stale 缺失 / 字符串 'true' / 数字 / null 一律 fail-closed
    for (const badStale of [undefined, null, 'true', 'false', 1, 0]) {
      const r = { ...good, redlist_stale: badStale } as Record<string, unknown>
      if (badStale === undefined) delete r.redlist_stale
      const gate = evaluateRedlistGate(r, ctx)
      expect(gate.executable).toBe(false)
      expect(gate.reasons.join(' ')).toContain('redlist_stale')
    }
    // on_redlist 缺 redlist_stale 也阻断
    const { redlist_stale: _omitSt, ...onNoStale } = { ...good, redlist_status: 'on_redlist', redlist_version: 'v1' }
    void _omitSt
    expect(evaluateRedlistGate(onNoStale, ctx).executable).toBe(false)

    // 3) checked_at 非有效日期时间（not-a-date / 2月31日 / 纯日期无时间）
    for (const badDate of ['not-a-date', '2026-02-31T10:00:00+08:00', '2027-02-29T10:00:00Z', '2027-01-01', '2027-01-01 25:00:00', '']) {
      expect(isValidCheckedAt(badDate)).toBe(false)
      const gate = evaluateRedlistGate({ ...good, checked_at: badDate }, ctx)
      expect(gate.state.redlist_status).toBe('redlist_unavailable')
      expect(gate.executable).toBe(false)
    }
    // 合法闰日与带时区 ISO8601 正例
    expect(isValidCheckedAt('2028-02-29T23:59:59+08:00')).toBe(true)
  })
})


describe('R3 P3-N1 首尾空白逐字严格相等阻断（禁 trim 放宽）', () => {
  it('symbol / as_of / source_snapshot_hash / bar_data_hash 任一项首尾空格及 checked_at 首尾空格均阻断步 3', () => {
    const ctx = { symbol: '600000.SH', as_of: '2027-01-01', source_snapshot_hash: 'sig', bar_data_hash: 'b1' }
    const good = {
      redlist_status: 'not_on_redlist' as const,
      redlist_version: null,
      redlist_stale: false,
      redlist_stale_reason: null,
      query_snapshot_id: 'qs-r3',
      checked_at: '2027-01-01 10:05:30',
      symbol: '600000.SH',
      as_of: '2027-01-01',
      source_snapshot_hash: 'sig',
      bar_data_hash: 'b1',
    }
    expect(evaluateRedlistGate(good, ctx).executable).toBe(true)

    const paddedCases: Array<Record<string, unknown>> = [
      { ...good, symbol: ' 600000.SH ' },
      { ...good, symbol: '600000.SH ' },
      { ...good, as_of: ' 2027-01-01 ' },
      { ...good, as_of: ' 2027-01-01' },
      { ...good, source_snapshot_hash: ' sig ' },
      { ...good, source_snapshot_hash: 'sig ' },
      { ...good, bar_data_hash: ' b1 ' },
      { ...good, bar_data_hash: ' b1' },
      { ...good, checked_at: ' 2027-01-01 10:05:30 ' },
      { ...good, checked_at: ' 2027-01-01 10:05:30' },
      { ...good, checked_at: '2027-01-01T10:05:30+08:00 ' },
    ]
    for (const input of paddedCases) {
      const gate = evaluateRedlistGate(input, ctx)
      expect(gate.executable, JSON.stringify(input)).toBe(false)
    }
    expect(isValidCheckedAt(' 2027-01-01 10:05:30 ')).toBe(false)
    expect(isValidCheckedAt('2027-01-01T10:05:30+08:00 ')).toBe(false)
  })
})

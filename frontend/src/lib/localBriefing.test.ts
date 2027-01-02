import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/core'
import { evaluateRedlistGate } from '@/components/ux/decisionDrawer/contract'
import {
  adaptUx3RedlistForDrawer,
  buildDrawerRedlistContextFromInput,
  classifyLocalBriefingError,
  CN_WEEKDAY_HOLIDAYS,
  evaluateUx3RedlistSameSourceGate,
  fetchLocalBriefingDaily,
  fetchLocalBriefingRedlist,
  fetchLocalBriefingStatus,
  isCnTradingDayOffline,
  isStrictIsoDate,
  resolveUx3MarketPeriod,
  UX3_SAME_SOURCE_FAIL_TEXT,
  validSourceSnapshotHash,
  type Ux3DrawerRedlistContext,
} from './localBriefing'
import { request } from '@/lib/api/core'
import { announcementLayerTag, filterBriefingRisks } from '@/components/ux/ux3/ReviewBriefingPanel'

vi.mock('@/lib/api/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api/core')>()
  return { ...actual, request: vi.fn() }
})

const requestMock = vi.mocked(request)
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const ISO_CUTOFF = '2027-01-04T15:00:00+08:00'
const CHECKED_AT = '2027-01-04T16:00:00+08:00'

function goodRedlist(extra: Record<string, unknown> = {}) {
  return {
    redlist_status: 'on_redlist',
    redlist_version: 'rl_20270104_v1',
    redlist_stale: false,
    redlist_stale_reason: null,
    as_of: '2027-01-04',
    checked_at: CHECKED_AT,
    query_snapshot_id: 'qs_red_001',
    symbol: '600519.SH',
    decision_cutoff: ISO_CUTOFF,
    data_status: 'ok',
    source_snapshot_hash: HASH_A,
    bar_data_hash: null,
    ...extra,
  }
}

function goodDrawer(extra: Partial<Ux3DrawerRedlistContext> = {}): Ux3DrawerRedlistContext {
  return {
    symbol: '600519.SH',
    as_of: '2027-01-04',
    decision_cutoff: ISO_CUTOFF,
    data_status: 'ok',
    source_snapshot_hash: HASH_A,
    bar_data_hash: null,
    ...extra,
  }
}

beforeEach(() => {
  requestMock.mockReset()
})

describe('只读桥接客户端：精确 3 个 GET 端点与错误分类', () => {
  it('status / daily / redlist URL 与 GET + quiet + signal 精确对齐后端契约', async () => {
    requestMock.mockResolvedValue({})
    const ctl = new AbortController()
    await fetchLocalBriefingStatus(ctl.signal)
    expect(requestMock).toHaveBeenLastCalledWith('/api/local-briefing/status', { method: 'GET', signal: ctl.signal, quiet: true })

    await fetchLocalBriefingDaily(null, ctl.signal)
    expect(requestMock).toHaveBeenLastCalledWith('/api/local-briefing/daily', { method: 'GET', signal: ctl.signal, quiet: true })
    await fetchLocalBriefingDaily('2027-01-04', ctl.signal)
    expect(requestMock).toHaveBeenLastCalledWith('/api/local-briefing/daily?date=2027-01-04', { method: 'GET', signal: ctl.signal, quiet: true })

    await fetchLocalBriefingRedlist('600519.SH', '2027-01-04', ctl.signal)
    expect(requestMock).toHaveBeenLastCalledWith('/api/local-briefing/redlist?symbol=600519.SH&date=2027-01-04', { method: 'GET', signal: ctl.signal, quiet: true })
  })

  it('404 / 401 / 403 / 断网 / 500 分类不映射 fresh', () => {
    expect(classifyLocalBriefingError(new ApiError('nf', 404))).toBe('disabled')
    expect(classifyLocalBriefingError(new ApiError('unauth', 401))).toBe('forbidden')
    expect(classifyLocalBriefingError(new ApiError('forbid', 403))).toBe('forbidden')
    expect(classifyLocalBriefingError(new ApiError('timeout', 0))).toBe('offline')
    expect(classifyLocalBriefingError(new TypeError('Failed to fetch'))).toBe('offline')
    expect(classifyLocalBriefingError(new ApiError('err', 500))).toBe('unavailable')
  })
})

describe('Asia/Shanghai 2026–2027 交易日历四时段', () => {
  it('休市表与后端官方表一致（2026=19 天、2027=18 天工作日）', () => {
    expect(CN_WEEKDAY_HOLIDAYS).toHaveLength(37)
    expect(CN_WEEKDAY_HOLIDAYS.filter(d => d.startsWith('2026-'))).toHaveLength(19)
    expect(CN_WEEKDAY_HOLIDAYS.filter(d => d.startsWith('2027-'))).toHaveLength(18)
    expect(isCnTradingDayOffline('2027-02-15')).toBe(true) // 春节后周一开市
    expect(isCnTradingDayOffline('2027-01-04')).toBe(true)
    expect(isCnTradingDayOffline('2027-01-03')).toBe(false) // 周日
    expect(isCnTradingDayOffline('2027-02-15T00:00:00Z')).toBeNull()
    expect(isCnTradingDayOffline('2028-01-03')).toBeNull() // 窗外 fail-closed
    expect(isStrictIsoDate('2026-02-31')).toBe(false)
  })

  it('周末与法定节假日无论几点均判 deep_review（10:00 绝不判盘中）', () => {
    const nonTradingTimes = [
      '2026-12-26T10:00:00+08:00', // 周六 10:00
      '2026-12-27T10:00:00+08:00', // 周日 10:00
      '2027-01-01T10:00:00+08:00', // 元旦
      '2027-01-01T11:00:00+08:00', // 元旦盘中时段
      '2026-10-01T10:00:00+08:00', // 国庆
      '2026-09-25T10:00:00+08:00', // 中秋
      '2027-02-09T10:00:00+08:00', // 2027 春节
      '2028-01-03T10:00:00+08:00', // 日历窗外工作日保守 deep_review
    ]
    for (const iso of nonTradingTimes) {
      expect(resolveUx3MarketPeriod(new Date(iso)), iso).toBe('deep_review')
    }
  })

  it('交易日 CST 精确非重叠半开区间边界（含时区跨零点等价）', () => {
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T08:29:59+08:00'))).toBe('deep_review')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T08:30:00+08:00'))).toBe('pre_market')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T09:29:59+08:00'))).toBe('pre_market')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T09:30:00+08:00'))).toBe('intraday')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T01:30:00Z'))).toBe('intraday') // UTC 01:30 = CST 09:30
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T14:59:59+08:00'))).toBe('intraday')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T15:00:00+08:00'))).toBe('post_market')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T18:29:59+08:00'))).toBe('post_market')
    expect(resolveUx3MarketPeriod(new Date('2027-01-04T18:30:00+08:00'))).toBe('deep_review')
  })
})

describe('§3.2 强同源红榜闸门全矩阵（0 例外）', () => {
  it('双边非空相等哈希 + 全字段一致 + 当日非过期 → 放行步 3，且 UX-2 原生门同样放行', () => {
    const r = evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist())
    expect(r.allowed).toBe(true)
    expect(r.code).toBe('ok')

    const adapted = adaptUx3RedlistForDrawer(goodDrawer(), goodRedlist())
    const ux2 = evaluateRedlistGate(adapted.state, {
      symbol: '600519.SH', as_of: '2027-01-04', source_snapshot_hash: HASH_A, bar_data_hash: null,
    })
    expect(ux2.executable).toBe(true)

    const notOn = goodRedlist({ redlist_status: 'not_on_redlist', redlist_version: null })
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), notOn).allowed).toBe(true)
  })

  it('双边 source_snapshot_hash 均为 null：判 source_mismatch_or_missing 并阻断、UI 原因含「无法完成同源核验」', () => {
    const r = evaluateUx3RedlistSameSourceGate(goodDrawer({ source_snapshot_hash: null }), goodRedlist({ source_snapshot_hash: null }))
    expect(r.allowed).toBe(false)
    expect(r.code).toBe('source_mismatch_or_missing')
    expect(r.message).toContain(UX3_SAME_SOURCE_FAIL_TEXT)

    const adapted = adaptUx3RedlistForDrawer(goodDrawer({ source_snapshot_hash: null }), goodRedlist({ source_snapshot_hash: null }))
    expect(adapted.state.redlist_status).toBe('redlist_unavailable')
    expect(adapted.state.redlist_stale_reason).toContain(UX3_SAME_SOURCE_FAIL_TEXT)
    expect(evaluateRedlistGate(adapted.state).executable).toBe(false)
  })

  it.each([
    ['单边 null', goodDrawer({ source_snapshot_hash: null }), goodRedlist()],
    ['红榜单边 null', goodDrawer(), goodRedlist({ source_snapshot_hash: null })],
    ['空串', goodDrawer({ source_snapshot_hash: '' }), goodRedlist({ source_snapshot_hash: '' })],
    ['纯空白', goodDrawer({ source_snapshot_hash: '   ' }), goodRedlist({ source_snapshot_hash: '   ' })],
    ['格式非法短哈希', goodDrawer({ source_snapshot_hash: 'abc123' }), goodRedlist({ source_snapshot_hash: 'abc123' })],
    ['不等哈希', goodDrawer({ source_snapshot_hash: HASH_A }), goodRedlist({ source_snapshot_hash: HASH_B })],
    ['大小写字节不等', goodDrawer({ source_snapshot_hash: 'A'.repeat(64) }), goodRedlist({ source_snapshot_hash: HASH_A })],
    ['抽屉侧哈希带前导空白（双边同空白也拒）', goodDrawer({ source_snapshot_hash: ` ${HASH_A}` }), goodRedlist({ source_snapshot_hash: ` ${HASH_A}` })],
    ['红榜侧哈希带尾随空白', goodDrawer(), goodRedlist({ source_snapshot_hash: `${HASH_A} ` })],
    ['decision_cutoff 垃圾串双边相同', goodDrawer({ decision_cutoff: 'not-a-timestamp' }), goodRedlist({ decision_cutoff: 'not-a-timestamp' })],
    ['decision_cutoff 为 Z 时区双边相同', goodDrawer({ decision_cutoff: '2027-01-04T15:00:00Z' }), goodRedlist({ decision_cutoff: '2027-01-04T15:00:00Z' })],
    ['decision_cutoff 为 +00:00 时区双边相同', goodDrawer({ decision_cutoff: '2027-01-04T15:00:00+00:00' }), goodRedlist({ decision_cutoff: '2027-01-04T15:00:00+00:00' })],
    ['bar_data_hash 冒充替代抽屉侧', goodDrawer({ source_snapshot_hash: null, bar_data_hash: HASH_A }), goodRedlist()],
    ['bar_data_hash 冒充替代红榜侧', goodDrawer(), goodRedlist({ source_snapshot_hash: null, bar_data_hash: HASH_A })],
    ['as_of 不等', goodDrawer(), goodRedlist({ as_of: '2027-01-01' })],
    ['as_of null', goodDrawer({ as_of: null }), goodRedlist({ as_of: null })],
    ['symbol 不等', goodDrawer(), goodRedlist({ symbol: '000001.SZ' })],
    ['symbol null', goodDrawer({ symbol: null }), goodRedlist({ symbol: null })],
    ['decision_cutoff 双边 null', goodDrawer({ decision_cutoff: null }), goodRedlist({ decision_cutoff: null })],
    ['decision_cutoff 单边缺失', goodDrawer({ decision_cutoff: null }), goodRedlist()],
    ['decision_cutoff 不一致', goodDrawer({ decision_cutoff: '2027-01-04T14:00:00+08:00' }), goodRedlist()],
    ['data_status 无效 unavailable', goodDrawer({ data_status: 'unavailable' }), goodRedlist({ data_status: 'unavailable' })],
    ['data_status 两边不一致', goodDrawer({ data_status: 'ok' }), goodRedlist({ data_status: 'fresh' })],
    ['redlist_stale 字段缺失', goodDrawer(), (() => { const x = goodRedlist() as Record<string, unknown>; delete x.redlist_stale; return x })()],
    ['not_on_redlist 缺 query_snapshot_id', goodDrawer(), goodRedlist({ redlist_status: 'not_on_redlist', redlist_version: null, query_snapshot_id: null })],
    ['not_on_redlist 非法 checked_at', goodDrawer(), goodRedlist({ redlist_status: 'not_on_redlist', redlist_version: null, checked_at: '垃圾时间' })],
    ['on_redlist 缺 redlist_version', goodDrawer(), goodRedlist({ redlist_version: null })],
  ])('必阻断：%s', (_label, d, r) => {
    const gate = evaluateUx3RedlistSameSourceGate(d, r)
    expect(gate.allowed).toBe(false)
    expect(gate.code).toBe('source_mismatch_or_missing')
    const adapted = adaptUx3RedlistForDrawer(d, r)
    expect(evaluateRedlistGate(adapted.state).executable).toBe(false)
  })

  it('redlist_stale=true / cross_day_expired 必阻断且归 source_mismatch_or_missing', () => {
    const r = goodRedlist({ redlist_stale: true, redlist_stale_reason: 'cross_day_expired', as_of: '2026-12-31' })
    const gate = evaluateUx3RedlistSameSourceGate(goodDrawer({ as_of: '2026-12-31' }), r)
    expect(gate.allowed).toBe(false)
    expect(gate.code).toBe('source_mismatch_or_missing')
  })

  it('redlist_unavailable 必阻断且归 redlist_unavailable', () => {
    const r = goodRedlist({ redlist_status: 'redlist_unavailable', redlist_version: null, data_status: 'unavailable' })
    const gate = evaluateUx3RedlistSameSourceGate(goodDrawer({ data_status: 'unavailable' }), r)
    expect(gate.allowed).toBe(false)
    expect(gate.code).toBe('redlist_unavailable')
  })

  it('P3-1 同源字段严格拒首尾空白且通过时原样输出，M05 非法 redlist_status 枚举必阻断', () => {
    // 含首尾空白的 symbol / as_of / data_status / query_snapshot_id / redlist_version 一律拒
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ symbol: ' 600519.SH' })).allowed).toBe(false)
    const spSym = evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ symbol: '600519.SH ' }))
    expect(spSym.allowed).toBe(false)
    expect(spSym.code).toBe('source_mismatch_or_missing')
    const spAsOf = evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ as_of: ' 2027-01-04 ' }))
    expect(spAsOf.allowed).toBe(false)
    expect(spAsOf.code).toBe('source_mismatch_or_missing')
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ as_of: '2027-01-04 ' })).code).toBe('source_mismatch_or_missing')
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ data_status: ' ok' })).allowed).toBe(false)
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ redlist_version: 'rl_1 ' })).allowed).toBe(false)
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist({ redlist_status: 'not_on_redlist', redlist_version: null, query_snapshot_id: ' qs1' })).allowed).toBe(false)

    // 通过后 state 原样输出未篡改字符串
    const okAdapted = adaptUx3RedlistForDrawer(goodDrawer(), goodRedlist())
    expect(okAdapted.gate.allowed).toBe(true)
    expect(okAdapted.state.symbol).toBe('600519.SH')
    expect(okAdapted.state.as_of).toBe('2027-01-04')
    expect(okAdapted.state.redlist_version).toBe('rl_20270104_v1')

    // 击杀 M05：其余字段全合法但 redlist_status 非法枚举
    for (const bad of ['bogus_status', '', null]) {
      const r = goodRedlist({ redlist_status: bad })
      const gate = evaluateUx3RedlistSameSourceGate(goodDrawer(), r)
      expect(gate.allowed, String(bad)).toBe(false)
      expect(gate.code, String(bad)).toBe('source_mismatch_or_missing')
    }
  })

  it('validSourceSnapshotHash 严格原始 64-hex 拒首尾空白', () => {
    expect(validSourceSnapshotHash(` ${HASH_A}`)).toBeNull()
    expect(validSourceSnapshotHash(`${HASH_A}\n`)).toBeNull()
    expect(validSourceSnapshotHash(HASH_A)).toBe(HASH_A)
  })

  it('adaptUx3RedlistForDrawer 绝不把 drawer.bar_data_hash 抄写进 RedlistState.bar_data_hash', () => {
    const adapted = adaptUx3RedlistForDrawer(goodDrawer({ bar_data_hash: HASH_B }), goodRedlist())
    expect(adapted.state.bar_data_hash).toBeNull()
    expect(evaluateRedlistGate(adapted.state, {
      symbol: '600519.SH', as_of: '2027-01-04', source_snapshot_hash: HASH_A, bar_data_hash: HASH_B,
    }).executable).toBe(false)
  })

  it('buildDrawerRedlistContextFromInput 不编造 decision_cutoff / data_status', () => {
    const ctx = buildDrawerRedlistContextFromInput({ symbol: '600519.SH', asOf: '2027-01-04', sourceSnapshotHash: HASH_A })
    expect(ctx.decision_cutoff).toBeNull()
    expect(ctx.data_status).toBeNull()
    expect(evaluateUx3RedlistSameSourceGate(ctx, goodRedlist()).allowed).toBe(false)
  })
})

// ===== PR-UX4-2：Grok 历史 5 项观察清零 · 3 条变异回归单测 =====
describe('PR-UX4-2 变异回归：抽屉 symbol 严格原样比对 + 高危公告归类', () => {
  it('抽屉侧 symbol 带首尾空白：即使双边逐字节相同也严格拒绝（绝不去空白后比对）', () => {
    // 变异体若对 symbol 做 trim 再比对，本条会误放行 → 必须红
    const gate = evaluateUx3RedlistSameSourceGate(
      goodDrawer({ symbol: ' 600519.SH ' }),
      goodRedlist({ symbol: ' 600519.SH ' }),
    )
    expect(gate.allowed).toBe(false)
    expect(gate.code).toBe('source_mismatch_or_missing')
    expect(gate.reasons.some(reason => reason.includes('symbol'))).toBe(true)
    const adapted = adaptUx3RedlistForDrawer(
      goodDrawer({ symbol: ' 600519.SH ' }),
      goodRedlist({ symbol: ' 600519.SH ' }),
    )
    expect(evaluateRedlistGate(adapted.state).executable).toBe(false)
    // 正对照：无空白同值正常放行（证明夹具非空转）
    expect(evaluateUx3RedlistSameSourceGate(goodDrawer(), goodRedlist()).allowed).toBe(true)
  })

  it('severity=critical 归类为高危公告（不是普通公告）', () => {
    const item = {
      symbol: '600519.SH',
      name: '贵州茅台',
      severity: 'critical',
      status: 'active',
      trigger: '业绩预告下修',
      event_time: null,
      as_of: '2027-01-04',
      evidence_ref: null,
    }
    expect(announcementLayerTag(item)).toBe('高危公告')
    const filtered = filterBriefingRisks(
      { risk_announcement_regulatory: [item], risk_market_anomaly: [] },
      'announcement_high',
    )
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.layerTag).toBe('高危公告')
  })

  it('severity=中文「高危」归类为高危公告（不是普通公告）', () => {
    const item = {
      symbol: '000001.SZ',
      name: '平安银行',
      severity: ' 高危 ',
      status: 'active',
      trigger: '业绩预警下修公告',
      event_time: null,
      as_of: '2027-01-04',
      evidence_ref: null,
    }
    expect(announcementLayerTag(item)).toBe('高危公告')
    const filtered = filterBriefingRisks(
      { risk_announcement_regulatory: [item], risk_market_anomaly: [] },
      'announcement_high',
    )
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.layerTag).toBe('高危公告')
    // 普通 medium 公告不混入高危筛选
    const normal = { ...item, severity: 'medium', status: 'active', trigger: '股东减持公告' }
    expect(announcementLayerTag(normal)).toBe('公告')
    expect(filterBriefingRisks(
      { risk_announcement_regulatory: [normal], risk_market_anomaly: [] },
      'announcement_high',
    )).toHaveLength(0)
  })
})

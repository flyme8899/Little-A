// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { ApiError } from '@/lib/api/core'

const requestMock = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('@/lib/api/core', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/core')>('@/lib/api/core')
  return { ...actual, request: requestMock.fn }
})

import {
  assertKlinePitAdjustment,
  buildKlinePitQueryTail,
  buildKlineQueryKey,
  buildKlineRollupQueryKey,
  createKlineAbortSequence,
  createMonotonicRequestGuard,
  fetchKlineDailyPit,
  fetchKlineRollup,
  isKlineContextVerified,
  type FetchKlineRollupParams,
} from './kline'
import { klineDailyQueryOptions } from '@/lib/kline'
import { shouldPersistQuery } from '@/lib/queryPersist'
import { QK } from '@/lib/queryKeys'

const VALID: FetchKlineRollupParams = {
  period: 'month',
  adjustment: 'none',
  as_of: '2026-12-31',
  exclude_provisional: true,
}

const REAL_ROLLUP_PAYLOAD = {
  symbol: '600000.SH',
  period: 'month',
  adjustment: 'none',
  timezone: 'Asia/Shanghai',
  as_of: '2026-12-31',
  data_synced_as_of: '2026-12-31',
  source_snapshot_hash: 'bars-sha256-999',
  has_provisional_bar: false,
  provisional_notice: null,
  exclude_provisional: true,
  excluded_provisional_bars: 0,
  dropped_invalid_rows: 0,
  bars: [{
    period_start: '2026-12-01',
    period_end: '2026-12-31',
    first_bar_time: '2026-12-01',
    last_bar_time: '2026-12-31',
    bar_count: 23,
    expected_trading_days: 23,
    is_closed: true,
    coverage: 'full',
  }],
}

const persistFalse = (queryKey: readonly unknown[]) =>
  expect(shouldPersistQuery({ queryKey, state: { status: 'success' } })).toBe(false)

beforeEach(() => { requestMock.fn.mockReset() })
afterEach(() => { vi.unstubAllGlobals() })

describe('P2-1 全上下文透传与诚实缺值', () => {
  it('真实 PR #351 /rollup 契约：period/adjustment/as_of/exclude_provisional 与 per-bar 字段完整透出，bar 哈希映射为 bar_data_hash 且 source_snapshot_hash 严格 null', async () => {
    requestMock.fn.mockResolvedValue(REAL_ROLLUP_PAYLOAD)
    const res = await fetchKlineRollup('600000.SH', VALID)
    expect(res.period).toBe('month')
    expect(res.timezone).toBe('Asia/Shanghai')
    expect(res.as_of).toBe('2026-12-31')
    expect(res.data_synced_as_of).toBe('2026-12-31')
    expect(res.has_provisional_bar).toBe(false)
    expect(res.provisional_notice).toBeNull()
    expect(res.exclude_provisional).toBe(true)
    expect(res.excluded_provisional_bars).toBe(0)
    expect(res.dropped_invalid_rows).toBe(0)
    expect(res.bar_data_hash).toBe('bars-sha256-999')
    expect(res.source_snapshot_hash).toBeNull()
    expect(res.context_status).toBe('unavailable')
    expect(res.bars).toHaveLength(1)
    expect(res.bars[0].period_start).toBe('2026-12-01')
    expect(res.bars[0].period_end).toBe('2026-12-31')
    expect(res.bars[0].first_bar_time).toBe('2026-12-01')
    expect(res.bars[0].last_bar_time).toBe('2026-12-31')
    expect(res.bars[0].bar_count).toBe(23)
    expect(res.bars[0].expected_trading_days).toBe(23)
    expect(res.bars[0].is_closed).toBe(true)
    expect(res.bars[0].coverage).toBe('full')
    const [url, init] = requestMock.fn.mock.calls[0]
    expect(url).toContain('/api/kline/600000.SH/rollup?')
    expect(url).toContain('period=month')
    expect(url).not.toContain('interval=')
    expect(url).toContain('adjustment=none')
    expect(url).toContain('as_of=2026-12-31')
    expect(url).toContain('exclude_provisional=true')
    expect(url).not.toContain('limit=')
    expect(init.signal).toBeUndefined()
  })

  it('period 非法同步拒绝；HTTP 422 原样抛出且不重发', async () => {
    expect(() => buildKlineRollupQueryKey('600000.SH', 'day' as any)).toThrow(ApiError)
    await expect(fetchKlineRollup('600000.SH', { ...VALID, period: 'day' as any })).rejects.toMatchObject({ status: 422 })
    expect(requestMock.fn).toHaveBeenCalledTimes(0)
    requestMock.fn.mockRejectedValueOnce(new ApiError('口径不支持', 422))
    await expect(fetchKlineRollup('600000.SH', VALID)).rejects.toMatchObject({ status: 422 })
    expect(requestMock.fn).toHaveBeenCalledTimes(1)
  })

  it('完整回显上下文 → verified 且 source_snapshot_hash 原样保留', async () => {
    requestMock.fn.mockResolvedValue({
      symbol: '600000.SH',
      rows: [{ date: '2026-12-31' }],
      adjustment: 'none',
      share_asof_mode: 'strict_pit',
      as_of: '2026-12-31',
      source_snapshot_hash: 'snap-abc123',
    })
    const res = await fetchKlineDailyPit('600000.SH', {
      adjustment: 'none',
      as_of: '2026-12-31',
      share_asof_mode: 'strict_pit',
      source_snapshot_hash: 'snap-abc123',
    })
    expect(res.context_status).toBe('verified')
    expect(res.source_snapshot_hash).toBe('snap-abc123')
    expect(isKlineContextVerified(res)).toBe(true)
  })

  it('显式 PIT 上下文回显 as_of / share_asof_mode / hash / adjustment 任一不一致均 unavailable + 严格 null', async () => {
    const base = {
      symbol: '600000.SH', rows: [], adjustment: 'none',
      share_asof_mode: 'strict_pit', as_of: '2026-12-31',
      source_snapshot_hash: 'snap-A',
    }
    const expected = {
      adjustment: 'none' as const,
      as_of: '2026-12-31',
      share_asof_mode: 'strict_pit' as const,
      source_snapshot_hash: 'snap-A',
    }
    for (const mismatch of [
      { ...base, as_of: '2026-12-30' },
      { ...base, share_asof_mode: 'display_compat' },
      { ...base, source_snapshot_hash: 'snap-B' },
      { ...base, adjustment: 'forward' },
      { ...base, source_snapshot_hash: undefined },
    ]) {
      requestMock.fn.mockResolvedValueOnce(mismatch)
      const res = await fetchKlineDailyPit('600000.SH', expected)
      expect(res.context_status).toBe('unavailable')
      expect(res.source_snapshot_hash).toBeNull()
    }
  })

  it('旧后端无哈希 / 不回显 adjustment → context_status=unavailable + 严格 null，bar_data_hash 不冒充', async () => {
    requestMock.fn.mockResolvedValue({
      symbol: '600000.SH',
      rows: [{ date: '2026-12-31' }],
      bar_data_hash: 'bar-only-hash',
      snapshot_version: 'alias-must-not-fill',
    })
    const res = await fetchKlineDailyPit('600000.SH', {
      adjustment: 'forward',
      as_of: '2026-12-31',
      share_asof_mode: 'display_compat',
      source_snapshot_hash: 'snap-abc123',
    })
    expect(res.context_status).toBe('unavailable')
    expect(res.source_snapshot_hash).toBeNull()
    expect(res.bar_data_hash).toBe('bar-only-hash')
    expect(isKlineContextVerified(res)).toBe(false)
  })

  it('P2(a)：未传 expected.adjustment 且后端未回显 adjustment → unavailable + null（即使回显 hash）；回显合法 adjustment 后恢复 verified', async () => {
    requestMock.fn.mockResolvedValue({ symbol: '600000.SH', rows: [], source_snapshot_hash: 'snap-A' })
    const res = await fetchKlineDailyPit('600000.SH', { source_snapshot_hash: 'snap-A' })
    expect(res.context_status).toBe('unavailable')
    expect(res.source_snapshot_hash).toBeNull()
    expect(res.adjustment).toBeNull()
    requestMock.fn.mockResolvedValue({ symbol: '600000.SH', rows: [], source_snapshot_hash: 'snap-A', adjustment: 'none' })
    const res2 = await fetchKlineDailyPit('600000.SH', { source_snapshot_hash: 'snap-A' })
    expect(res2.context_status).toBe('verified')
    expect(res2.adjustment).toBe('none')
    expect(res2.source_snapshot_hash).toBe('snap-A')
  })

  it('P2(b)：exclude_provisional 优先读后端真实回显，缺省回退请求参数', async () => {
    requestMock.fn.mockResolvedValue({ ...REAL_ROLLUP_PAYLOAD, exclude_provisional: false })
    const res = await fetchKlineRollup('600000.SH', VALID)
    expect(res.exclude_provisional).toBe(false)
    const { exclude_provisional: _echo, ...noEcho } = REAL_ROLLUP_PAYLOAD
    requestMock.fn.mockResolvedValue(noEcho)
    const res2 = await fetchKlineRollup('600000.SH', VALID)
    expect(res2.exclude_provisional).toBe(true)
  })

  it('非法 adjustment 同步前置抛错；dateRange 与 as_of 非法日历 2026-02-31 拒收', async () => {
    for (const bad of ['raw', 'qfq', 'hfq', '']) {
      expect(() => assertKlinePitAdjustment(bad)).toThrow(ApiError)
    }
    expect(() => buildKlinePitQueryTail({ as_of: '2026-02-31', adjustment: 'none' })).toThrow(ApiError)
    await expect(fetchKlineDailyPit('600000.SH', {
      adjustment: 'none', dateRange: { start: '2026-02-31', end: '2026-12-31' },
    })).rejects.toMatchObject({ status: 422 })
    expect(requestMock.fn).toHaveBeenCalledTimes(0)
  })

  it('klineDailyQueryOptions 显式 pitContext 时 queryFn 透传 PIT 参数与 signal；OFF 时保持原调用', async () => {
    requestMock.fn.mockResolvedValue({ symbol: '600000.SH', rows: [] })
    const controller = new AbortController()
    const pitOpts = klineDailyQueryOptions(
      '600000.SH', { start: '2026-12-01', end: '2026-12-31' }, '', null,
      { as_of: '2026-12-31', share_asof_mode: 'strict_pit', adjustment: 'forward', source_snapshot_hash: 'snap-A' },
    )
    await pitOpts.queryFn({ signal: controller.signal })
    const [url, init] = requestMock.fn.mock.calls[0]
    expect(url).toContain('as_of=2026-12-31')
    expect(url).toContain('share_asof_mode=strict_pit')
    expect(url).toContain('adjustment=forward')
    expect(url).toContain('source_snapshot_hash=snap-A')
    expect(init.signal).toBe(controller.signal)
  })
})

describe('queryKey 铁律：四维尾追加、latest_bar_time 禁入、queryPersist 零持久化', () => {
  it('切换 as_of 命中独立尾部维度，且 queryKey 末尾四维不含 latest_bar_time', () => {
    const base = QK.kline('600000.SH', '2026-12-01', '2026-12-31', '', null)
    const a = buildKlineQueryKey('600000.SH', '2026-12-01', '2026-12-31', '', null, {
      as_of: '2026-12-30', share_asof_mode: 'strict_pit', adjustment: 'none', source_snapshot_hash: 'snap-a',
    })
    const b = buildKlineQueryKey('600000.SH', '2026-12-01', '2026-12-31', '', null, {
      as_of: '2026-12-31', share_asof_mode: 'strict_pit', adjustment: 'none', source_snapshot_hash: 'snap-a',
    })
    expect(a.slice(0, base.length)).toEqual(base)
    expect(a.slice(base.length)).toEqual(['2026-12-30', 'strict_pit', 'none', 'snap-a'])
    expect(b.slice(base.length)).toEqual(['2026-12-31', 'strict_pit', 'none', 'snap-a'])
    expect(a).not.toEqual(b)
    expect(JSON.stringify(a)).not.toContain('latest_bar_time')
    persistFalse(a)
    persistFalse(b)
    const rA = buildKlineRollupQueryKey('600000.SH', 'week', { period: 'week', adjustment: 'none', as_of: '2026-12-31' })
    const rB = buildKlineRollupQueryKey('600000.SH', 'week', { period: 'week', adjustment: 'none', as_of: '2026-12-30' })
    expect(rA.slice(-4)).toEqual(['2026-12-31', null, 'none', null])
    expect(rA).not.toEqual(rB)
    expect(JSON.stringify(rA)).not.toContain('latest_bar_time')
    persistFalse(rA)
    persistFalse(rB)
  })
})

describe('快切 10 票 + 延迟第 1 票晚返回', () => {
  it('AbortController 取消旧请求 + 单调序号保证第 10 票不被第 1 票覆盖', async () => {
    const seq = createKlineAbortSequence()
    let latestApplied = ''
    const aborted: string[] = []
    const pending: { symbol: string; signal: AbortSignal; commit: () => void }[] = []
    for (let i = 1; i <= 10; i += 1) {
      const symbol = `00000${i}.SZ`
      const { seq: n, signal } = seq.begin()
      signal.addEventListener('abort', () => aborted.push(symbol))
      pending.push({
        symbol,
        signal,
        commit: () => { if (seq.isCurrent(n)) latestApplied = symbol },
      })
    }
    expect(aborted).toHaveLength(9)
    expect(pending[0].signal.aborted).toBe(true)
    expect(pending[9].signal.aborted).toBe(false)
    pending[9].commit()
    expect(latestApplied).toBe('0000010.SZ')
    pending[0].commit()
    expect(latestApplied).toBe('0000010.SZ')
  })

  it('单调请求守卫 commit 拒绝过期序号', () => {
    const guard = createMonotonicRequestGuard()
    const s1 = guard.next()
    const s10 = guard.next()
    let value = 0
    expect(guard.commit(s10, () => { value = 10 })).toBe(true)
    expect(guard.commit(s1, () => { value = 1 })).toBe(false)
    expect(value).toBe(10)
  })
})

describe('Grok R1 五项 P3 加固', () => {
  it('P3-3：rollup 计数字段缺失或 NaN 一律严格 null（零伪造 0）', async () => {
    const bar0 = REAL_ROLLUP_PAYLOAD.bars[0] as Record<string, unknown>
    const { bar_count: _bc, expected_trading_days: _etd, ...barNoCounts } = bar0
    const { excluded_provisional_bars: _epb, dropped_invalid_rows: _dir, ...payloadNoCounts } = REAL_ROLLUP_PAYLOAD
    requestMock.fn.mockResolvedValue({
      ...payloadNoCounts,
      bars: [{ ...barNoCounts, bar_count: Number.NaN, expected_trading_days: 'x' }],
    })
    const res = await fetchKlineRollup('600000.SH', VALID)
    expect(res.bars[0].bar_count).toBeNull()
    expect(res.bars[0].expected_trading_days).toBeNull()
    expect(res.excluded_provisional_bars).toBeNull()
    expect(res.dropped_invalid_rows).toBeNull()
  })

  it('P3-5：dateRange 空串/纯空白 与非法 days 均 reject 422 且 0 发请求', async () => {
    for (const range of [
      { start: '', end: '2026-12-31' },
      { start: '2026-12-01', end: '' },
      { start: '  ', end: '2026-12-31' },
    ]) {
      await expect(fetchKlineDailyPit('600000.SH', { adjustment: 'none', dateRange: range }))
        .rejects.toMatchObject({ status: 422 })
    }
    for (const badDays of [0, -1, 1.5, Number.NaN]) {
      await expect(fetchKlineDailyPit('600000.SH', { adjustment: 'none', days: badDays }))
        .rejects.toMatchObject({ status: 422 })
    }
    expect(requestMock.fn).toHaveBeenCalledTimes(0)
  })

  it('P3-5：非法 pitContext 构造 queryKey 不抛错、shouldPersistQuery 恒 false，queryFn 执行时 reject 422 且 0 请求', async () => {
    const opts = klineDailyQueryOptions(
      '600000.SH', { start: '2026-12-01', end: '2026-12-31' }, '', null,
      { as_of: '2026-02-31', share_asof_mode: 'strict_pit', adjustment: 'none' },
    )
    expect(opts.queryKey[6]).toBe('__invalid_pit__')
    persistFalse(opts.queryKey)
    expect(JSON.stringify(opts.queryKey)).not.toContain('latest_bar_time')
    await expect(opts.queryFn({})).rejects.toMatchObject({ status: 422 })
    expect(requestMock.fn).toHaveBeenCalledTimes(0)
  })

  it('P3-1/M8：placeholderData 对 PIT 尾四维逐一严格比对（变异锁定）', () => {
    const base = QK.kline('600000.SH', '2026-12-01', '2026-12-31', '', null)
    const opts = klineDailyQueryOptions(
      '600000.SH', { start: '2026-12-01', end: '2026-12-31' }, '', null,
      { as_of: '2026-12-31', share_asof_mode: 'strict_pit', adjustment: 'none', source_snapshot_hash: 'snap-A' },
    )
    const prev = { rows: [] }
    const prevQuery = (tail: unknown[]) => ({ queryKey: [...base, ...tail] })
    expect(opts.placeholderData(prev, prevQuery(['2026-12-31', 'strict_pit', 'none', 'snap-A']))).toBe(prev)
    // 删除 prevKey[6] 比较（M8）时 as_of 不同仍返回 prev → 红灯
    expect(opts.placeholderData(prev, prevQuery(['2026-12-30', 'strict_pit', 'none', 'snap-A']))).toBeUndefined()
    expect(opts.placeholderData(prev, prevQuery(['2026-12-31', 'display_compat', 'none', 'snap-A']))).toBeUndefined()
    expect(opts.placeholderData(prev, prevQuery(['2026-12-31', 'strict_pit', 'forward', 'snap-A']))).toBeUndefined()
    expect(opts.placeholderData(prev, prevQuery(['2026-12-31', 'strict_pit', 'none', 'snap-B']))).toBeUndefined()
    expect(opts.placeholderData(prev, { queryKey: base })).toBeUndefined()
  })
})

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
import { QK } from '@/lib/queryKeys'

const VALID: FetchKlineRollupParams = {
  interval: 'week',
  adjustment: 'none',
  share_asof_mode: 'strict_pit',
  as_of: '2026-12-31',
  source_snapshot_hash: 'snap-abc123',
  limit: 20,
}

beforeEach(() => { requestMock.fn.mockReset() })
afterEach(() => { vi.unstubAllGlobals() })

describe('P2-1 全上下文透传与诚实缺值', () => {
  it('完整回显上下文 → verified 且 source_snapshot_hash 原样保留', async () => {
    requestMock.fn.mockResolvedValue({
      symbol: '600000.SH',
      interval: 'week',
      is_closed: true,
      data_synced_as_of: '2026-12-31',
      period_start: '2026-12-28',
      period_end: '2026-12-31',
      coverage: 'full',
      bars: [{ period_end: '2026-12-31' }],
      adjustment: 'none',
      share_asof_mode: 'strict_pit',
      as_of: '2026-12-31',
      source_snapshot_hash: 'snap-abc123',
      bar_data_hash: 'bar-hash-999',
    })
    const res = await fetchKlineRollup('600000.SH', VALID)
    expect(res.context_status).toBe('verified')
    expect(res.source_snapshot_hash).toBe('snap-abc123')
    expect(res.bar_data_hash).toBe('bar-hash-999')
    expect(res.is_closed).toBe(true)
    expect(res.data_synced_as_of).toBe('2026-12-31')
    expect(res.period_start).toBe('2026-12-28')
    expect(res.period_end).toBe('2026-12-31')
    expect(res.coverage).toBe('full')
    expect(res.bars).toHaveLength(1)
    const [url, init] = requestMock.fn.mock.calls[0]
    expect(url).toContain('/api/kline/600000.SH/rollup?')
    expect(url).toContain('interval=week')
    expect(url).toContain('adjustment=none')
    expect(url).toContain('as_of=2026-12-31')
    expect(url).toContain('share_asof_mode=strict_pit')
    expect(url).toContain('source_snapshot_hash=snap-abc123')
    expect(url).toContain('limit=20')
    expect(init.signal).toBeUndefined()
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
    const url = requestMock.fn.mock.calls[0][0] as string
    expect(url).toContain('adjustment=forward')
    expect(url).toContain('source_snapshot_hash=snap-abc123')
  })

  it('非法 adjustment 同步前置抛错，HTTP 422 原样抛出且不重发', async () => {
    for (const bad of ['raw', 'qfq', 'hfq', '']) {
      expect(() => assertKlinePitAdjustment(bad)).toThrow(ApiError)
    }
    expect(() => assertKlinePitAdjustment('none')).not.toThrow()
    expect(() => assertKlinePitAdjustment('forward')).not.toThrow()
    requestMock.fn.mockRejectedValueOnce(new ApiError('口径不支持', 422))
    await expect(fetchKlineRollup('600000.SH', VALID)).rejects.toMatchObject({ status: 422 })
    expect(requestMock.fn).toHaveBeenCalledTimes(1)
  })

  it('非法日历日期 2026-02-31 拒收', () => {
    expect(() => buildKlinePitQueryTail({ as_of: '2026-02-31', adjustment: 'none' })).toThrow(ApiError)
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
    const rA = buildKlineRollupQueryKey('600000.SH', 'week', VALID)
    const rB = buildKlineRollupQueryKey('600000.SH', 'week', { ...VALID, as_of: '2026-12-30' })
    expect(rA.slice(-4)).toEqual(['2026-12-31', 'strict_pit', 'none', 'snap-abc123'])
    expect(rA).not.toEqual(rB)
    expect(JSON.stringify(rA)).not.toContain('latest_bar_time')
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
        commit: () => {
          if (seq.isCurrent(n)) latestApplied = symbol
        },
      })
    }
    expect(aborted).toHaveLength(9)
    expect(pending[0].signal.aborted).toBe(true)
    expect(pending[9].signal.aborted).toBe(false)
    pending[9].commit()
    expect(latestApplied).toBe('0000010.SZ')
    pending[0].commit() // 第 1 票迟到，序号已过期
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

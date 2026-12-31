// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { request } from './core'
import { newsHubV2Api } from './newsHubV2'

vi.mock('./core', () => ({
  request: vi.fn(),
}))

const requestMock = vi.mocked(request)
let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  requestMock.mockReset()
  requestMock.mockResolvedValue({ status: 'ok' } as never)
  fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('newsHubV2Api', () => {
  it('health calls /api/news-hub-v2/health with signal and quiet', async () => {
    const ctrl = new AbortController()
    await newsHubV2Api.health({ signal: ctrl.signal })
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock.mock.calls[0][0]).toBe('/api/news-hub-v2/health')
    expect(requestMock.mock.calls[0][1]?.signal).toBe(ctrl.signal)
    expect(requestMock.mock.calls[0][1]?.quiet).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('quotes omits codes by default and only uses locked codes when provided', async () => {
    const ctrl = new AbortController()
    await newsHubV2Api.quotes({ refresh: false, signal: ctrl.signal })
    const [u1, init1] = requestMock.mock.calls[0]
    expect(u1.startsWith('/api/news-hub-v2/quotes?')).toBe(true)
    const p1 = new URL(u1, 'http://localhost').searchParams
    expect(p1.get('refresh')).toBe('false')
    expect(p1.has('codes')).toBe(false)
    expect(u1).not.toContain('000001')
    expect(init1?.signal).toBe(ctrl.signal)
    expect(init1?.quiet).toBe(true)

    await newsHubV2Api.quotes({ codes: ['USDCNH', 'XAUUSD'], refresh: true })
    const u2 = requestMock.mock.calls[1][0]
    const p2 = new URL(u2, 'http://localhost').searchParams
    expect(u2).toContain('codes=USDCNH%2CXAUUSD')
    expect(p2.get('codes')?.split(',')).toEqual(['USDCNH', 'XAUUSD'])
    expect(p2.get('refresh')).toBe('true')
  })

  it('calendar passes as_of_cst, revision_id and refresh', async () => {
    await newsHubV2Api.calendar({ asOfCst: '2026-12-30T14:00:00+08:00', refresh: false })
    const p1 = new URL(requestMock.mock.calls[0][0], 'http://localhost').searchParams
    expect(p1.get('as_of_cst')).toBe('2026-12-30T14:00:00+08:00')
    expect(p1.get('refresh')).toBe('false')

    await newsHubV2Api.calendar({ revisionId: 12, refresh: false })
    const p2 = new URL(requestMock.mock.calls[1][0], 'http://localhost').searchParams
    expect(p2.get('revision_id')).toBe('12')
    expect(p2.get('refresh')).toBe('false')
  })

  it('clusters passes limit and never passes refresh', async () => {
    await newsHubV2Api.clusters({ limit: 100 })
    const [url, init] = requestMock.mock.calls[0]
    const p = new URL(url, 'http://localhost').searchParams
    expect(url.startsWith('/api/news-hub-v2/clusters?')).toBe(true)
    expect(p.get('limit')).toBe('100')
    expect(p.has('refresh')).toBe(false)
    expect(init?.quiet).toBe(true)
  })

  it('flash clamps limit to 50/100/200 and passes refresh', async () => {
    await newsHubV2Api.flash({ limit: 50, refresh: true })
    expect(requestMock.mock.calls[0][0]).toContain('/api/news-hub-v2/flash?refresh=true&limit=50')

    await newsHubV2Api.flash({ limit: 999, refresh: false })
    expect(new URL(requestMock.mock.calls[1][0], 'http://localhost').searchParams.get('limit')).toBe('50')
  })

  it('kline passes code, count, refresh and signal', async () => {
    const ctrl = new AbortController()
    await newsHubV2Api.kline({ code: 'XAUUSD', count: 100, refresh: false, signal: ctrl.signal })
    const [url, init] = requestMock.mock.calls[0]
    const p = new URL(url, 'http://localhost').searchParams
    expect(p.get('code')).toBe('XAUUSD')
    expect(p.get('count')).toBe('100')
    expect(p.get('refresh')).toBe('false')
    expect(init?.signal).toBe(ctrl.signal)
    expect(init?.quiet).toBe(true)
  })

  it('kline accepts numeric anchorTime and passes anchor_time', async () => {
    await newsHubV2Api.kline({ code: 'XAUUSD', anchorTime: 1798584600, refresh: false })
    const p = new URL(requestMock.mock.calls[0][0], 'http://localhost').searchParams
    expect(p.get('anchor_time')).toBe('1798584600')
    expect(p.get('refresh')).toBe('false')
  })

  it('search passes encoded keyword, scope, refresh', async () => {
    await newsHubV2Api.search({ keyword: '黄金', scope: 'all', refresh: false })
    const [url, init] = requestMock.mock.calls[0]
    const p = new URL(url, 'http://localhost').searchParams
    expect(p.get('keyword')).toBe('黄金')
    expect(p.get('scope')).toBe('all')
    expect(p.get('refresh')).toBe('false')
    expect(init?.quiet).toBe(true)
  })

  it('article encodes articleId and passes refresh and signal', async () => {
    const ctrl = new AbortController()
    await newsHubV2Api.article('abc_123', { refresh: false, signal: ctrl.signal })
    const [url, init] = requestMock.mock.calls[0]
    expect(url.split('?')[0]).toBe('/api/news-hub-v2/news/abc_123')
    expect(new URL(url, 'http://localhost').searchParams.get('refresh')).toBe('false')
    expect(init?.signal).toBe(ctrl.signal)
    expect(init?.quiet).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

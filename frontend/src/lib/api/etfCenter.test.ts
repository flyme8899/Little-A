// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { etfCenterApi } from './etfCenter'

vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('4 个端点全部 GET、透传 signal 且 quiet:true（404 不弹全局 toast），绝不预触发 etf-rotation 作业', async () => {
  const ok = { schema_version: 'etf_center_v1', items: [] }
  const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(ok), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)

  const ctl = new AbortController()
  await etfCenterApi.ranking({ sort_by: 'change_5d', order: 'desc', category: '沪深300', q: '510', limit: 20, offset: 40, signal: ctl.signal })
  await etfCenterApi.hot({ window_days: 10, limit: 20, signal: ctl.signal })
  await etfCenterApi.compare({ symbols: ['510300', '159915'], weights: [2, 1], days: 60, signal: ctl.signal })
  await etfCenterApi.compare({ symbols: ['510300', '159915'], days: 20, signal: ctl.signal })
  await etfCenterApi.coverage({ days: 60, signal: ctl.signal })

  expect(fetchMock).toHaveBeenCalledTimes(5)
  const urls = fetchMock.mock.calls.map(c => String(c[0]))
  expect(urls[0]).toContain('/api/etf-center/ranking?')
  expect(urls[0]).toContain('sort_by=change_5d')
  expect(urls[0]).toContain('limit=20')
  expect(urls[0]).toContain('offset=40')
  expect(urls[0]).toContain('category=%E6%B2%AA%E6%B7%B1300')
  expect(urls[1]).toContain('/api/etf-center/hot?window_days=10')
  expect(urls[2]).toContain('/api/etf-center/compare?')
  expect(urls[2]).toContain('symbols=510300%2C159915')
  expect(urls[2]).toContain('weights=2%2C1')
  expect(urls[3]).not.toContain('weights=')
  expect(urls[4]).toBe('/api/etf-center/coverage?days=60')
  for (const call of fetchMock.mock.calls) {
    expect(call[1]?.method ?? 'GET').toBe('GET')
    expect(call[1]?.signal).toBe(ctl.signal)
    expect(String(call[0])).not.toContain('etf-rotation')
    expect(String(call[0])).not.toContain('/api/jobs')
  }

  // 404 测试 quiet: true 生效
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } }))
  await expect(etfCenterApi.coverage()).rejects.toMatchObject({ status: 404 })
  expect(toast).not.toHaveBeenCalled()
})

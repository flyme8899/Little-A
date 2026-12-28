// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { monitorAlertsApi } from './monitor'
import { toast } from '@/components/Toast'

vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))

function jsonResponse(body: unknown = { ok: true }) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('alertDelete 优先传 uid, 兼容旧数字 ts, 并做 URL 编码', async () => {
  const fetchMock = vi.fn().mockImplementation(async () => jsonResponse())
  vi.stubGlobal('fetch', fetchMock)

  await monitorAlertsApi.alertDelete('1700000000000-2')
  await monitorAlertsApi.alertDelete(1700000000000)
  await monitorAlertsApi.alertDelete('a b/c')

  const urls = fetchMock.mock.calls.map((c) => c[0])
  expect(urls).toEqual([
    '/api/alerts/1700000000000-2',
    '/api/alerts/1700000000000',
    '/api/alerts/a%20b%2Fc',
  ])
  expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('DELETE')
})

it('monitorEvidenceCard 传 quiet: true：404/500 时不弹全局错误 toast（P3-1），AbortSignal 透传', async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'not found' }), {
    status: 404, headers: { 'Content-Type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  const ctl = new AbortController()
  const { api } = await import('./index')
  await expect(api.monitorEvidenceCard({ ruleId: 'mr_1', signal: ctl.signal })).rejects.toMatchObject({ status: 404 })
  expect(toast).not.toHaveBeenCalled()
  expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBe(ctl.signal)
})

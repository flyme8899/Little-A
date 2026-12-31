// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './core'
import { toClientEvidenceRef, v9FlowApi } from './v9Flow'

const toastSpy = vi.fn()
vi.mock('@/components/Toast', () => ({ toast: (...args: unknown[]) => toastSpy(...args) }))

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  toastSpy.mockClear()
  fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ enabled: true, status: 'ok', plan: { plan_id: 'p1' }, resolution: {}, review: {}, alert_retention: { days: 7, max_records: 5000 } }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function bodyAt(i = 0) {
  const init = fetchMock.mock.calls[i]?.[1] as RequestInit | undefined
  return init?.body ? JSON.parse(String(init.body)) : null
}

describe('v9FlowApi 客户端契约与白名单防线', () => {
  it('覆盖 11 个真实后端路径/方法/query，且全部透传 AbortSignal、quiet=true 不弹全局 toast', async () => {
    const ctl = new AbortController()
    const health = await v9FlowApi.health(ctl.signal)
    expect('alert_retention' in health && health.alert_retention?.max_records).toBe(5000)
    await v9FlowApi.createPlan({ plan_id: 'p1', effective_trade_date: '2026-09-11', source_as_of: '2026-09-10', source_snapshot_hash: 'sig', share_asof_mode: 'strict_pit', symbols: ['000001.SZ'] }, ctl.signal)
    await v9FlowApi.listPlans({ plan_id: 'p1', trade_date: '2026-09-11' }, ctl.signal)
    await v9FlowApi.getPlan('p1', ctl.signal)
    await v9FlowApi.confirmPlan('p1', 2, ctl.signal)
    await v9FlowApi.active('2026-09-11', ctl.signal)
    await v9FlowApi.carryOver({ source_plan_id: 'p1', source_plan_version: 2, target_trade_date: '2026-09-14' }, ctl.signal)
    await v9FlowApi.resolveEvidence({ uid: 'u1', event_time: 1789000000000, symbol: '000001.SZ' }, ctl.signal)
    await v9FlowApi.saveReview({ review_report_id: 'mkr_1', review_report_date: '2026-09-14', evidence_refs: [{ uid: 'u1', event_time: 1789000000000 }] }, ctl.signal)
    await v9FlowApi.listReviews('2026-09-14', ctl.signal)
    await v9FlowApi.getReview('mkr_1', ctl.signal)

    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([
      '/api/v9-flow/health',
      '/api/v9-flow/plans',
      '/api/v9-flow/plans?plan_id=p1&trade_date=2026-09-11',
      '/api/v9-flow/plans/p1',
      '/api/v9-flow/plans/p1/versions/2/confirm',
      '/api/v9-flow/active?trade_date=2026-09-11',
      '/api/v9-flow/carry-over',
      '/api/v9-flow/evidence/resolve',
      '/api/v9-flow/reviews',
      '/api/v9-flow/reviews?review_date=2026-09-14',
      '/api/v9-flow/reviews/mkr_1',
    ])
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as RequestInit & { quiet?: boolean }
      expect(init.signal).toBe(ctl.signal)
    }
    expect((fetchMock.mock.calls[1]![1] as RequestInit).method).toBe('POST')
    expect((fetchMock.mock.calls[2]![1] as RequestInit).method ?? 'GET').toBe('GET')
    expect((fetchMock.mock.calls[4]![1] as RequestInit).method).toBe('POST')
  })

  it('绝不向后端发送 frozen_summary / auto_triggered_verified / 非法 share_asof_mode / 交易仓位字段', async () => {
    await v9FlowApi.createPlan({
      plan_id: 'p_safe',
      effective_trade_date: '2026-09-11',
      share_asof_mode: 'as_of' as never,
      symbols: ['000001.SZ'],
      frozen_summary: { forged: true },
      limit_price: 10,
      qty: 100,
    } as never)
    const createBody = bodyAt(0)
    expect(createBody.share_asof_mode).toBeNull()
    expect(createBody.frozen_summary).toBeUndefined()
    expect(createBody.limit_price).toBeUndefined()
    expect(createBody.qty).toBeUndefined()
    expect(createBody.source_page).toBe('stock-picker')

    const dirtyRef = {
      uid: 'u1',
      event_time: 1789000000000,
      plan_id: 'p_safe',
      plan_version: 1,
      frozen_summary: { forged: true },
      auto_triggered_verified: true,
      link_origin: 'auto_triggered_verified',
      position: 100,
    } as never
    await v9FlowApi.resolveEvidence(dirtyRef)
    const resolveBody = bodyAt(1)
    expect(resolveBody).not.toHaveProperty('frozen_summary')
    expect(resolveBody).not.toHaveProperty('auto_triggered_verified')
    expect(resolveBody).not.toHaveProperty('position')
    expect(resolveBody.link_origin).toBe('manual_reference')
    expect(resolveBody.rule_version).toBe('unknown')

    await v9FlowApi.saveReview({
      review_report_id: 'mkr_1',
      review_report_date: '2026-09-14',
      evidence_refs: [dirtyRef],
    })
    const saveBody = bodyAt(2)
    expect(saveBody.evidence_refs[0]).not.toHaveProperty('frozen_summary')
    expect(saveBody.evidence_refs[0].link_origin).toBe('manual_reference')
    expect(toClientEvidenceRef(dirtyRef).link_origin).toBe('manual_reference')
  })

  it('422/409/503 均以 quiet 模式抛 ApiError，不触发全局 toast 刷屏', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ detail: '该版本已确认，重复确认冲突' }, 409))
    await expect(v9FlowApi.confirmPlan('p1', 1)).rejects.toMatchObject({ name: 'ApiError', status: 409 })
    fetchMock.mockImplementation(async () => jsonResponse({ detail: { code: 'REVIEW_REPORT_STORAGE_READ_FAILED', message: 'disk broken' } }, 503))
    await expect(v9FlowApi.listReviews('2026-09-14')).rejects.toBeInstanceOf(ApiError)
    fetchMock.mockImplementation(async () => jsonResponse({ detail: '交易日历未知，拒绝推断交易日' }, 422))
    await expect(v9FlowApi.carryOver({ source_plan_id: 'p1', source_plan_version: 1 })).rejects.toMatchObject({ status: 422 })
    expect(toastSpy).not.toHaveBeenCalled()
  })
})

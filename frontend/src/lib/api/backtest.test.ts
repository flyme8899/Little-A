// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { strategyBacktestApi } from './backtest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('strategyBacktestRun（POST /api/backtest/strategy/run）支持 share_asof_mode 透传', async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(JSON.stringify({ run_id: 'r1', result: null }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)

  await strategyBacktestApi.strategyBacktestRun({ strategy_id: 's1', share_asof_mode: 'strict_pit' })
  const [url, init] = fetchMock.mock.calls[0]
  expect(String(url)).toContain('/api/backtest/strategy/run')
  expect(init?.method).toBe('POST')
  expect(JSON.parse(String(init?.body))).toEqual({ strategy_id: 's1', share_asof_mode: 'strict_pit' })

  await strategyBacktestApi.strategyBacktestRun({ strategy_id: 's1', share_asof_mode: 'display_compat' })
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ strategy_id: 's1', share_asof_mode: 'display_compat' })

  // 未传时向后兼容不带该键（后端默认 display_compat）
  await strategyBacktestApi.strategyBacktestRun({ strategy_id: 's1' })
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({ strategy_id: 's1' })
})

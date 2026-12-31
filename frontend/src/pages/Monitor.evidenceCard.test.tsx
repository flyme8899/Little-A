// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, type AlertEvent } from '@/lib/api'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import { AlertsList } from './Monitor'

vi.mock('@/lib/useCustomSignalNames', () => ({
  useCustomSignalNames: () => ({}),
}))
vi.mock('@/components/StockPreviewDialog', () => ({
  StockPreviewDialog: () => null,
}))
vi.mock('@/components/DimensionMembersDialog', () => ({
  DimensionMembersDialog: () => null,
}))

const sampleAlerts: AlertEvent[] = [
  {
    uid: 'u-1',
    ts: 1_700_000_000_000,
    rule_id: 'mr_1',
    rule_name: '演示规则',
    source: 'signal',
    type: 'signal_demo',
    symbol: '000001.SH',
    name: '平安银行',
    message: '命中 signal_demo',
    severity: 'info',
  },
]

const CARD: EvidenceCardV1 = {
  schema_version: 'evidence_card_v1',
  read_only: true,
  rule_id: 'mr_1',
  rule_version: 'rv1:0123456789abcdef',
  market_asof_ts: 1_700_000_000_000,
  observation_mode: 'intraday_forming',
  evidence_schema_version: 'evidence_snapshot_v1',
  sample_purpose: 'unknown',
  pool: 'unknown',
  time_window: 'unknown',
  executable_at: 'unknown',
  blocks_and_missing: { blocks: [], missing: ['sample_purpose'] },
  cost_assumption: 'unknown',
  benchmark_comparison: 'unknown',
  status: 'INDETERMINATE',
  expires_at: 1_700_000_900_000,
  validation_status: 'unknown',
  validation_note: 'unknown',
  episode: 1,
  episode_id: 'mr_1:000001.SH:signal_demo:e1',
  event_ts: 1_700_000_000_000,
  stale: false,
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

async function renderList(evidenceCardEnabled: boolean) {
  lastKnownLocation = ''
  await renderListWithUrl(evidenceCardEnabled, '/monitor')
}

let lastKnownLocation = ''
function LocationProbe() {
  const loc = useLocation()
  lastKnownLocation = `${loc.pathname}${loc.search}${loc.hash}`
  return null
}

async function renderListWithUrl(evidenceCardEnabled: boolean, entry: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const alertsQuery = {
    data: { alerts: sampleAlerts, total: sampleAlerts.length },
    isLoading: false,
    isError: false,
  } as never
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[entry]}>
          <LocationProbe />
          <AlertsList
            alertsQuery={alertsQuery}
            confirmClear={false}
            setConfirmClear={() => {}}
            total={sampleAlerts.length}
            enterTs={0}
            monitorExtFields={{ concept: null, industry: null }}
            evidenceCardEnabled={evidenceCardEnabled}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

it('flag OFF: 不渲染证据卡入口, 不发起证据卡请求', async () => {
  const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
  await renderList(false)
  expect(host.textContent ?? '').not.toContain('查看证据卡')
  expect(host.querySelector('[data-testid="signal-evidence-card"]')).toBeNull()
  expect(spy).not.toHaveBeenCalled()
})

it('flag ON: 点击展开后才请求并渲染只读证据卡', async () => {
  const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
  await renderList(true)
  expect(spy).not.toHaveBeenCalled()

  const btn = Array.from(host.querySelectorAll('button')).find(b => (b.textContent ?? '').includes('查看证据卡'))
  expect(btn).toBeTruthy()
  await act(async () => { btn!.click() })
  // 请求参数只带当前事件标识
  expect(spy).toHaveBeenCalledTimes(1)
  expect(spy.mock.calls[0][0]).toMatchObject({ ruleId: 'mr_1', eventUid: 'u-1', symbol: '000001.SH' })
  // P2-1: queryFn 的 AbortSignal 必须透传给 monitorEvidenceCard
  expect(spy.mock.calls[0][0].signal).toBeDefined()

  // 确定性等待异步查询 resolve 与 React 提交，不赌单次微任务时序
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="signal-evidence-card"]')).not.toBeNull()
  })
  const cardEl = host.querySelector('[data-testid="signal-evidence-card"]')
  expect(cardEl).not.toBeNull()
  expect(cardEl!.getAttribute('data-status')).toBe('INDETERMINATE')
  expect(cardEl!.textContent ?? '').toContain('缺·样本用途')
})

it('P2-1: 关闭开关清空展开行, 再开启不复活旧卡也不自动请求', async () => {
  const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
  await renderList(true)
  const btn = Array.from(host.querySelectorAll('button')).find(b =>
    (b.textContent ?? '').includes('查看证据卡'),
  )
  expect(btn).toBeTruthy()
  await act(async () => { btn!.click() })
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="signal-evidence-card"]')).not.toBeNull()
  })
  expect(spy).toHaveBeenCalledTimes(1)

  // flag 关闭 → 入口消失, 展开行状态被清空
  await renderList(false)
  expect(host.querySelector('[data-testid="signal-evidence-card"]')).toBeNull()
  expect(host.textContent ?? '').not.toContain('查看证据卡')

  // flag 再开 → 旧卡不自动复活、不产生新的自动请求
  await renderList(true)
  expect(host.querySelector('[data-testid="signal-evidence-card"]')).toBeNull()
  expect(spy).toHaveBeenCalledTimes(1)
  // 只有用户再次点击才请求
  const btn2 = Array.from(host.querySelectorAll('button')).find(b =>
    (b.textContent ?? '').includes('查看证据卡'),
  )
  expect(btn2).toBeTruthy()
})

it('V9-S2 抽屉入口：flag OFF 零「抽屉详情」按钮；flag ON 点击「抽屉详情」写入深链 URL 且保留其它 query', async () => {
  const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
  await renderList(false)
  expect(host.querySelector('[data-testid="open-evidence-drawer"]')).toBeNull()
  expect(host.textContent ?? '').not.toContain('抽屉详情')
  expect(spy).not.toHaveBeenCalled()

  // 重挂载新 MemoryRouter 以真正切换 initialEntries
  act(() => root.unmount())
  root = createRoot(host)
  lastKnownLocation = ''
  await renderListWithUrl(true, '/monitor?foo=bar#sec')
  expect(host.textContent ?? '').toContain('查看证据卡')
  const drawerBtn = host.querySelector('[data-testid="open-evidence-drawer"]') as HTMLButtonElement
  expect(drawerBtn).toBeTruthy()
  expect(drawerBtn.textContent).toContain('抽屉详情')

  await act(async () => { drawerBtn.click() })
  for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  const locText = lastKnownLocation || ''
  expect(locText).toContain('foo=bar')
  expect(locText).toContain('evidence_rule=mr_1')
  expect(locText).toContain('evidence_uid=u-1')
  expect(locText).toContain('evidence_symbol=000001.SH')
  expect(locText).toContain('evidence_source=signal')
  expect(locText).toContain('evidence_type=signal_demo')
  expect(locText.endsWith('#sec')).toBe(true)
  // 仅跳转深链 URL，不自动触发行内证据卡请求
  expect(spy).not.toHaveBeenCalled()
})

// @vitest-environment jsdom
/**
 * PriceAlertDialog 启停/删除规则后证据卡缓存失效回归契约（Item 167 R2 Grok P2-1）。
 *
 * 验证：关闭抽屉、缓存仍驻留（gcTime: Infinity）且 30s/60s staleTime 内，经点位提醒弹窗新建、启停或删除规则后，
 * ['evidence-drawer'] 与 ['monitor','evidence-card'] 两个前缀缓存均被标脏且关闭态 0 后台重拉，
 * 重新打开抽屉时自动重拉并渲染新证据，绝不复活旧证据。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { api, type MonitorRule } from '@/lib/api'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import { EvidenceCardDrawerHost } from '@/components/evidence/EvidenceCardDrawer'
import { createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'
import { PriceAlertDialog } from './PriceAlertDialog'

vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))
vi.mock('./AnalysisKChart', () => ({ LEVEL_GROUPS: [] }))
vi.mock('@/lib/useSharedQueries', () => ({ usePreferences: () => ({ data: undefined }) }))

const TS = 1_700_000_000_000
const SYM = '600519.SH'
const DEEP_LINK = `/stock?evidence_card=1&evidence_rule=mr_pa1&evidence_uid=uid-pa1`
const INLINE_KEY = ['monitor', 'evidence-card', 'mr_pa1', 'uid-pa1']

const pointRule: MonitorRule = {
  id: 'mr_pa1', name: '点位提醒 · 贵州茅台 · 涨至1600.00', enabled: true, type: 'price',
  asset_type: 'stock', scope: 'symbols', symbols: [SYM],
  direction: 'entry', conditions: [{ field: 'close', op: '>=', value: 1600 }],
  logic: 'and', cooldown_seconds: 3600, severity: 'warn', message: '',
}

function makeCard(pool: string, ruleVersion: string): EvidenceCardV1 {
  return {
    schema_version: 'evidence_card_v1', read_only: true, rule_id: 'mr_pa1', rule_version: ruleVersion,
    market_asof_ts: TS, observation_mode: 'intraday_forming', evidence_schema_version: 'evidence_snapshot_v1',
    sample_purpose: '样本内观察', pool, time_window: '最近 20 个交易日', executable_at: '信号次日开盘',
    blocks_and_missing: { blocks: [], missing: [] }, cost_assumption: '双边 0.2%',
    benchmark_comparison: '相对沪深300', status: 'PASS', expires_at: TS + 900_000,
    validation_status: 'reference_only', validation_note: '仅供参考', episode: 1,
    episode_id: 'mr_pa1:uid-pa1:e1', event_ts: TS, stale: false,
  }
}

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  return {
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = v },
  }
}

async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
  }
}

describe('PriceAlertDialog 写规则后证据卡缓存失效', () => {
  let host: HTMLDivElement
  let root: Root
  let client: QueryClient
  let guard: ReturnType<typeof createNetworkDenyGuard>
  let navTo: ((to: string) => void) | null = null

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    guard = createNetworkDenyGuard()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: 30_000 } } })
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    client.clear()
    host.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    expect(guard.blocked).toEqual([])
  })

  it('PriceAlertDialog 启停与删除规则后，关闭的抽屉与内联证据卡缓存均标脏，重开抽屉重拉新证据', async () => {
    vi.spyOn(api, 'stockAnalysisLevels').mockResolvedValue({ close: 1500, levels: {} } as never)
    vi.spyOn(api, 'monitorRulesList').mockResolvedValue({ rules: [pointRule] } as never)
    const saveSpy = vi.spyOn(api, 'monitorRuleSave').mockImplementation(async r => ({ ok: true, rule: r } as never))
    const delSpy = vi.spyOn(api, 'monitorRuleDelete').mockResolvedValue({ ok: true } as never)

    let drawerPool = '抽屉初始证据池'
    let drawerVer = 'rv:init'
    const evidenceSpy = vi.spyOn(api, 'monitorEvidenceCard').mockImplementation(async () =>
      makeCard(drawerPool, drawerVer))

    function Bridge() {
      const nav = useNavigate()
      navTo = to => { void nav(to) }
      return null
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[DEEP_LINK]}>
            <Bridge />
            <EvidenceCardDrawerHost localStore={makeMemStore({ 'tf-ui-v9-evidence-card': '1' })} />
            <PriceAlertDialog symbol={SYM} name="贵州茅台" onClose={() => {}} initialCurrentPrice={1500} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(8)

    // 抽屉初始请求完成；再写入一条内联证据卡缓存，二者此刻都处于新鲜未失效态
    expect(evidenceSpy).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('抽屉初始证据池')
    client.setQueryData(INLINE_KEY, makeCard('内联旧证据池', 'rv:inline-old'))
    const drawerFound = client.getQueryCache().getAll().find(q => Array.isArray(q.queryKey) && q.queryKey[0] === 'evidence-drawer')
    expect(drawerFound).toBeTruthy()
    const drawerKey = drawerFound!.queryKey
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(INLINE_KEY)?.isInvalidated).toBe(false)

    const closeDrawer = async () => {
      await act(async () => { navTo!('/stock?evidence_card=1') })
      await flush(3)
      expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    }
    const reopenDrawer = async () => {
      const before = evidenceSpy.mock.calls.length
      await act(async () => { navTo!(DEEP_LINK) })
      await flush(8)
      expect(evidenceSpy.mock.calls.length).toBeGreaterThan(before) // staleTime 内重开仍重拉
    }

    // ── 1) 启停（role=switch，title=停用）──
    await closeDrawer()
    // 切到「已有提醒」tab 露出启停开关
    const existingTab = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.startsWith('已有提醒')) as HTMLButtonElement
    await act(async () => { existingTab.click() })
    await flush(4)

    drawerPool = '启停后抽屉新证据'
    drawerVer = 'rv:toggle'
    const callsBeforeToggle = evidenceSpy.mock.calls.length
    const toggleBtn = host.querySelector('[role="switch"]') as HTMLButtonElement
    expect(toggleBtn).toBeTruthy()
    await act(async () => { toggleBtn.click() })
    await flush(8)

    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(saveSpy.mock.calls[0]![0]).toMatchObject({ id: 'mr_pa1', enabled: false })
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(INLINE_KEY)?.isInvalidated).toBe(true)
    expect(evidenceSpy.mock.calls.length).toBe(callsBeforeToggle) // 抽屉关闭态 0 后台重拉

    await reopenDrawer()
    expect(host.textContent).toContain('启停后抽屉新证据')
    expect(host.textContent).toContain('rv:toggle')
    expect(host.textContent).not.toContain('抽屉初始证据池')

    // ── 2) 删除（title=删除 → 确认）──
    await closeDrawer()
    client.setQueryData(INLINE_KEY, makeCard('内联启停后旧证据', 'rv:inline-toggle'))
    expect(client.getQueryState(INLINE_KEY)?.isInvalidated).toBe(false)

    drawerPool = '删除后抽屉新证据'
    drawerVer = 'rv:deleted'
    const callsBeforeDelete = evidenceSpy.mock.calls.length
    const delBtn = Array.from(host.querySelectorAll('button')).find(b => b.title === '删除') as HTMLButtonElement
    await act(async () => { delBtn.click() })
    const confirmBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '确认') as HTMLButtonElement
    await act(async () => { confirmBtn.click() })
    await flush(8)

    expect(delSpy).toHaveBeenCalledTimes(1)
    expect(delSpy.mock.calls[0]![0]).toBe('mr_pa1')
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(INLINE_KEY)?.isInvalidated).toBe(true)
    expect(evidenceSpy.mock.calls.length).toBe(callsBeforeDelete) // 删除段：抽屉关闭态 0 后台重拉

    await reopenDrawer()
    expect(host.textContent).toContain('删除后抽屉新证据')
    expect(host.textContent).toContain('rv:deleted')
    expect(host.textContent).not.toContain('启停后抽屉新证据')
    expect(toast).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('PriceAlertDialog 新建规则保存后，关闭的抽屉与内联证据卡缓存均标脏，重开抽屉重拉新证据', async () => {
    vi.spyOn(api, 'stockAnalysisLevels').mockResolvedValue({ close: 1500, levels: {} } as never)
    vi.spyOn(api, 'monitorRulesList').mockResolvedValue({ rules: [pointRule] } as never)
    const saveSpy = vi.spyOn(api, 'monitorRuleSave').mockImplementation(async r => ({ ok: true, rule: r } as never))

    let drawerPool = '抽屉新建前旧证据'
    let drawerVer = 'rv:before-create'
    const evidenceSpy = vi.spyOn(api, 'monitorEvidenceCard').mockImplementation(async () =>
      makeCard(drawerPool, drawerVer))

    function Bridge() {
      const nav = useNavigate()
      navTo = to => { void nav(to) }
      return null
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[DEEP_LINK]}>
            <Bridge />
            <EvidenceCardDrawerHost localStore={makeMemStore({ 'tf-ui-v9-evidence-card': '1' })} />
            <PriceAlertDialog symbol={SYM} name="贵州茅台" onClose={() => {}} initialCurrentPrice={1500} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(8)
    expect(evidenceSpy).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('抽屉新建前旧证据')

    // 抽屉缓存保持驻留并关闭，同时预置内联证据卡缓存，二者此刻均未失效
    await act(async () => { navTo!('/stock?evidence_card=1') })
    await flush(3)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    const drawerFound = client.getQueryCache().getAll().find(q => Array.isArray(q.queryKey) && q.queryKey[0] === 'evidence-drawer')
    expect(drawerFound).toBeTruthy()
    const drawerKey = drawerFound!.queryKey
    client.setQueryData(INLINE_KEY, makeCard('内联新建前旧证据', 'rv:inline-before-create'))
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(INLINE_KEY)?.isInvalidated).toBe(false)

    // 默认即「新建提醒」tab：填目标价 1700（高于现价 1500 避免 alreadyReached，且不同于已有 1600 避免 duplicate）
    const targetInput = host.querySelector('input[type="number"]') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(targetInput, '1700')
      targetInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const createBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '创建提醒') as HTMLButtonElement
    expect(createBtn).toBeTruthy()
    expect(createBtn.disabled).toBe(false)

    drawerPool = '新建规则后抽屉新证据'
    drawerVer = 'rv:created'
    const callsBeforeCreate = evidenceSpy.mock.calls.length
    await act(async () => { createBtn.click() })
    await flush(8)

    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(saveSpy.mock.calls[0]![0]).toMatchObject({
      type: 'price', scope: 'symbols', symbols: [SYM],
      conditions: [{ field: 'close', op: '>=', value: 1700 }],
    })
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(INLINE_KEY)?.isInvalidated).toBe(true)
    expect(evidenceSpy.mock.calls.length).toBe(callsBeforeCreate) // 新建段：抽屉关闭态 0 后台重拉

    // staleTime 内重开抽屉立即重拉新证据，不再显示旧证据
    const callsBeforeReopen = evidenceSpy.mock.calls.length
    await act(async () => { navTo!(DEEP_LINK) })
    await flush(8)
    expect(evidenceSpy.mock.calls.length).toBe(callsBeforeReopen + 1)
    expect(host.textContent).toContain('新建规则后抽屉新证据')
    expect(host.textContent).toContain('rv:created')
    expect(host.textContent).not.toContain('抽屉新建前旧证据')
    expect(toast).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })
})

// @vitest-environment jsdom
/**
 * Item 164 B3 监控规则与只读证据卡契约离线补测（纯测试，0 业务源码改动）。
 *
 * 正契约：未知字段/未知码中文兜底不合成假证据、真实 fetch 下 404 静默专属文案无重试与 500 手动重试不双弹 toast、
 * 内联证据卡与深链抽屉在切换标的/关闭开关/切换深链目标时取消在途 AbortSignal 且迟到旧包不污染当前视图、
 * rule_version_mismatch 显式「规则参数已变更」。
 *
 * KNOWN_PRODUCT_GAP_*：
 * - SignalEvidenceCard 自有 evidenceText/formatTs 未做内嵌 unknown 清洗与超大时间戳防御（Drawer 已修而它未同步）；
 * 规则改参保存/启停/删除后统一失效内联与抽屉证据卡缓存（原第二项 KNOWN_PRODUCT_GAP 已修复翻转）。
 */
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { api, type AlertEvent, type MonitorRule } from '@/lib/api'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import {
  alertBarStateLabel,
  alertEvidenceClassLabel,
  evidenceCardMissingLabel,
  evidenceObservationModeLabel,
  monitorBadgeText,
  validationStatusLabel,
} from '@/lib/monitorLabels'
import { EvidenceCardDrawer, EvidenceCardDrawerHost } from '@/components/evidence/EvidenceCardDrawer'
import { SignalEvidenceCard } from '@/components/evidence/SignalEvidenceCard'
import { SYMBOL_A, SYMBOL_B, deferred, createNetworkDenyGuard } from '@/test/item153SyntheticTestKit'
import { RuleEditor } from '@/components/monitor/RuleEditor'
import { AlertsList, RulesList } from './Monitor'

vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))
vi.mock('@/lib/useSharedQueries', () => ({
  usePreferences: () => ({ data: undefined }),
  useQuoteStatus: () => ({ data: undefined }),
}))
vi.mock('@/components/screener/SignalPicker', () => ({ SignalPicker: () => null }))
vi.mock('@/lib/useCustomSignalNames', () => ({ useCustomSignalNames: () => ({}) }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))

const TS = 1_700_000_000_000
const noop = () => {}

function makeCard(over: Partial<EvidenceCardV1> = {}): EvidenceCardV1 {
  return {
    schema_version: 'evidence_card_v1',
    read_only: true,
    rule_id: 'mr_1',
    rule_version: 'rv1:0123456789abcdef',
    market_asof_ts: TS,
    observation_mode: 'intraday_forming',
    evidence_schema_version: 'evidence_snapshot_v1',
    sample_purpose: '样本内观察',
    pool: '全A流动性池',
    time_window: '最近 20 个交易日',
    executable_at: '信号次日开盘',
    blocks_and_missing: { blocks: [], missing: [] },
    cost_assumption: '双边 0.2%',
    benchmark_comparison: '相对沪深300',
    status: 'INDETERMINATE',
    expires_at: TS + 900_000,
    validation_status: 'reference_only',
    validation_note: '历史未证实，仅供参考',
    episode: 1,
    episode_id: 'mr_1:u-1:e1',
    event_ts: TS,
    stale: false,
    ...over,
  }
}

const sampleAlerts: AlertEvent[] = [
  {
    uid: 'u-a', ts: TS, rule_id: 'mr_1', rule_name: '规则甲', source: 'signal', type: 'signal_demo',
    symbol: SYMBOL_A, name: '标的甲', message: '标的甲命中', severity: 'info', bar_state: 'n/a',
  },
  {
    uid: 'u-b', ts: TS + 1000, rule_id: 'mr_2', rule_name: '规则乙', source: 'signal', type: 'signal_demo',
    symbol: SYMBOL_B, name: '标的乙', message: '标的乙命中', severity: 'info',
  },
]

let host: HTMLDivElement
let root: Root
let client: QueryClient
let guard: ReturnType<typeof createNetworkDenyGuard>

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
  }
}

function renderRoot(node: React.ReactNode, qc: QueryClient = client) {
  act(() => {
    root.render(node)
  })
  void qc
}

async function renderAlerts(evidenceCardEnabled: boolean, qc: QueryClient = client, alerts = sampleAlerts) {
  const alertsQuery = {
    data: { alerts, total: alerts.length },
    isLoading: false,
    isError: false,
  } as never
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/monitor']}>
          <AlertsList
            alertsQuery={alertsQuery}
            confirmClear={false}
            setConfirmClear={noop}
            total={alerts.length}
            enterTs={0}
            monitorExtFields={{ concept: null, industry: null }}
            evidenceCardEnabled={evidenceCardEnabled}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await flush(4)
}

function memStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  return {
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = v },
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  guard = createNetworkDenyGuard()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  client.clear()
  host.remove()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  expect(guard.blocked).toEqual([])
})

describe('Item 164 B3 证据卡与监控规则契约', () => {
  it('B3 正契约：Drawer 对未知状态/内嵌 unknown/非法时间/未知码全中文兜底，绝不合成 0 或 PASS', () => {
    const bad = makeCard({
      status: 'SOMETHING_NEW' as EvidenceCardV1['status'],
      rule_version: 'unknown',
      episode: 'unknown' as unknown as number,
      observation_mode: 'mystery_mode' as EvidenceCardV1['observation_mode'],
      validation_status: 'draft_review',
      sample_purpose: '核心池 UNKNOWN 样本',
      pool: null,
      time_window: '   ',
      executable_at: ['unknown', '次日开盘'],
      cost_assumption: undefined as unknown as string,
      benchmark_comparison: '相对基准 unknown 波动',
      event_ts: 1e20,
      market_asof_ts: Number.NaN,
      expires_at: -5,
      blocks_and_missing: { blocks: ['mystery_block', 'evidence_expired'], missing: ['mystery_missing', 'rule_version_mismatch'] },
    })
    renderRoot(<EvidenceCardDrawer card={bad} onClose={noop} />)
    const text = host.textContent ?? ''
    const lower = text.toLowerCase()
    expect(lower).not.toContain('unknown')
    expect(text).not.toContain('Invalid Date')
    expect(text).not.toContain('NaN')
    expect(text).not.toContain('SOMETHING_NEW')
    expect(text).not.toContain('mystery_mode')
    expect(text).not.toContain('draft_review')
    expect(text).not.toContain('mystery_block')
    expect(text).not.toContain('mystery_missing')
    expect(text).toContain('核心池 未知 样本')
    expect(text).toContain('未知、次日开盘')
    expect(text).toContain('阻断：其他')
    expect(text).toContain('阻断：证据已过期')
    expect(text).toContain('缺失：其他')
    expect(text).toContain('缺失：规则参数已变更')
    expect(text).toContain('规则参数已变更')
    expect(text).not.toContain('通过')
    // 六维字段 dd 无一被伪造成 '0'
    const dds = Array.from(host.querySelectorAll('dl dd')).map(d => d.textContent?.trim())
    expect(dds).toHaveLength(6)
    for (const v of dds) expect(v).not.toBe('0')
  })

  it('B3 正契约：中文标签纯函数边界（规则提醒、n/a 不显示 K 线状态、非字符串安全兜底）', () => {
    expect(alertEvidenceClassLabel('alert_only', 'date')).toBe('规则提醒')
    expect(alertEvidenceClassLabel('alert_only', 'signal')).toBe('盘中告警')
    expect(alertEvidenceClassLabel('backtestable_signal', 'strategy')).toBe('可回测信号')
    expect(alertEvidenceClassLabel('unexpected_enum')).toBe('其他')
    expect(alertEvidenceClassLabel(42)).toBe('')
    expect(alertBarStateLabel('n/a')).toBe('')
    expect(alertBarStateLabel(null)).toBe('')
    expect(validationStatusLabel('unknown')).toBe('未知')
    expect(validationStatusLabel('never_seen')).toBe('未知')
    expect(evidenceObservationModeLabel('never_seen')).toBe('未知')
    expect(evidenceCardMissingLabel('')).toBe('其他')
    expect(monitorBadgeText('   ', 'price')).toBe('价格')
    expect(monitorBadgeText('间隔 3s', 'signal')).toBe('间隔 3秒')
  })

  it('B3 正契约：rule_version_mismatch 在两个证据组件均显式中文「规则参数已变更」不外露内部码', () => {
    const card = makeCard({ blocks_and_missing: { blocks: [], missing: ['rule_version_mismatch', 'validation_status_unknown'] } })
    renderRoot(
      <div>
        <SignalEvidenceCard card={card} />
        <EvidenceCardDrawer card={card} onClose={noop} />
      </div>,
    )
    const text = host.textContent ?? ''
    expect(text).toContain('缺·规则参数已变更')
    expect(text).toContain('缺失：规则参数已变更')
    expect(text).toContain('缺·验证状态未知')
    expect(text).not.toContain('rule_version_mismatch')
    expect(text).not.toContain('validation_status_unknown')
  })

  it('KNOWN_PRODUCT_GAP_B3_SignalEvidenceCard_内嵌unknown对象JSON与超大时间戳泄露英文而Drawer已清洗', () => {
    const dirty = makeCard({
      sample_purpose: '高流动核心池 unknown 样本',
      pool: '沪深300 UNKNOWN 池',
      time_window: { start: '2020-01-01', tag: 'unknown' } as unknown as string,
      market_asof_ts: 1e20, // 有限数但超出 Date 可表示范围（8.64e15）
    })

    // 抽屉版已修复：内嵌 unknown 词边界替换 + isValidEvidenceTs 上限校验
    renderRoot(<EvidenceCardDrawer card={dirty} onClose={noop} />)
    const drawerText = host.textContent ?? ''
    const drawerClean = !drawerText.toLowerCase().includes('unknown') && !drawerText.includes('Invalid Date')
    expect(drawerClean).toBe(true)

    // 行内 SignalEvidenceCard 仍用旧版 evidenceText / formatTs（SignalEvidenceCard.tsx:38-56）
    act(() => root.unmount())
    root = createRoot(host)
    renderRoot(<SignalEvidenceCard card={dirty} />)
    const inlineText = host.textContent ?? ''
    const inlineClean = !inlineText.toLowerCase().includes('unknown') && !inlineText.includes('Invalid Date')
    expect(inlineClean).toBe(false) // 期望 true（与 Drawer 同一清洗标准）
    expect(inlineText.toLowerCase()).toContain('unknown') // 缺陷事实：内嵌 unknown / 对象 JSON 原样外显
    expect(inlineText).toContain('"tag"') // 对象字段直接 JSON.stringify 展示给用户
    expect(inlineText).toContain('Invalid Date') // 1e20 通过 Number.isFinite 检查产生 Invalid Date
    expect(host.querySelector('[data-testid="signal-evidence-card"]')?.getAttribute('data-status')).toBe('INDETERMINATE')
  })

  it('B3 正契约：真实 fetch 下证据抽屉 404 专属文案无重试按钮，500 可手动重试成功，全程 toast 0 次且不自动重试', async () => {
    let mode: '404' | '500' = '404'
    const inits: RequestInit[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: unknown, init?: RequestInit) => {
      inits.push(init ?? {})
      if (mode === '404') {
        return new Response(JSON.stringify({ detail: 'evidence missing' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
      }
      if (inits.length === 1) {
        return new Response(JSON.stringify({ detail: 'synthetic evidence 500' }), { status: 500, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify(makeCard({ pool: '手动重试恢复证据池' })), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = memStore({ 'tf-ui-v9-evidence-card': '1' })

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/paper?evidence_card=1&evidence_rule=mr_1&evidence_uid=u-1&foo=bar']}>
            <EvidenceCardDrawerHost localStore={store} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(10)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(inits[0].signal).toBeInstanceOf(AbortSignal)
    expect(host.querySelector('[data-testid="evidence-drawer-error"]')?.textContent).toContain('未找到该规则或事件的只读证据记录')
    expect(host.querySelector('[data-testid="evidence-drawer-retry"]')).toBeNull()
    expect(toast).not.toHaveBeenCalled()

    // 切 500 场景（全新 root/client 不复用 404 缓存）
    mode = '500'
    inits.length = 0
    await act(async () => { root.unmount() })
    root = createRoot(host)
    client.clear()
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/paper?evidence_card=1&evidence_rule=mr_1&evidence_uid=u-1']}>
            <EvidenceCardDrawerHost localStore={memStore({ 'tf-ui-v9-evidence-card': '1' })} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(10)
    expect(fetchMock).toHaveBeenCalledTimes(2) // 全局总次数：404 1 次 + 500 1 次（未自动重试）
    expect(host.querySelector('[data-testid="evidence-drawer-error"]')?.textContent).toContain('证据卡加载失败（网络或服务异常）')
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="evidence-drawer-retry"]')
    expect(retryBtn).not.toBeNull()

    await act(async () => { retryBtn!.click() })
    await flush(10)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(host.querySelector('[data-testid="evidence-drawer-error"]')).toBeNull()
    expect(host.textContent).toContain('手动重试恢复证据池')
    expect(toast).not.toHaveBeenCalled() // 404/500 全程 quiet:true 无全局 toast 双弹
  })

  it('B3 正契约：AlertsList 内联证据卡切换标的取消旧在途 AbortSignal，旧 A 迟到包不渲染，开关 OFF 零挂载零新请求', async () => {
    const dA = deferred<EvidenceCardV1>()
    const dB = deferred<EvidenceCardV1>()
    const spy = vi.spyOn(api, 'monitorEvidenceCard')
      .mockImplementationOnce(() => dA.promise)
      .mockImplementationOnce(() => dB.promise)
      .mockImplementation(() => new Promise<EvidenceCardV1>(() => {}))

    await renderAlerts(true)
    expect(spy).not.toHaveBeenCalled()
    expect(host.textContent).not.toContain('K线已闭合') // bar_state='n/a' 不伪造 K 线状态

    const viewBtns = () => Array.from(host.querySelectorAll('button')).filter(b => b.textContent === '查看证据卡')
    expect(viewBtns()).toHaveLength(2)

    await act(async () => { viewBtns()[0].click() })
    await flush(3)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0].eventUid).toBe('u-a')
    const sigA = spy.mock.calls[0][0].signal!
    expect(sigA).toBeInstanceOf(AbortSignal)

    // 点击标的 B 的「查看证据卡」：A 面板卸载，A 的在途 signal 被中止
    await act(async () => { viewBtns()[0].click() })
    await flush(3)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[1][0].eventUid).toBe('u-b')
    expect(spy.mock.calls[1][0].symbol).toBe(SYMBOL_B)
    const sigB = spy.mock.calls[1][0].signal!
    expect(sigA.aborted).toBe(true)
    expect(sigB.aborted).toBe(false)

    // A 迟到回包携带哨兵内容，不得覆盖 B 的卡片
    await act(async () => {
      dA.resolve(makeCard({ pool: '旧标的A迟到证据77.77', rule_version: 'STALE-A' }))
      dB.resolve(makeCard({ pool: '标的B专属证据池', rule_version: 'rvB:1' }))
    })
    await flush(6)
    expect(host.querySelector('[data-testid="signal-evidence-card"]')).not.toBeNull()
    expect(host.textContent).toContain('标的B专属证据池')
    expect(host.textContent).not.toContain('77.77')
    expect(host.textContent).not.toContain('旧标的A迟到证据')

    // 切换 A 展开（第 3 次请求挂起），随后开关 ON→OFF：在途中止且不发起新请求
    const aViewAgain = viewBtns()[0]
    await act(async () => { aViewAgain.click() })
    await flush(3)
    expect(spy).toHaveBeenCalledTimes(3)
    const sigA2 = spy.mock.calls[2][0].signal!
    expect(sigA2.aborted).toBe(false)

    await renderAlerts(false)
    expect(sigA2.aborted).toBe(true)
    expect(host.querySelector('[data-testid="signal-evidence-card"]')).toBeNull()
    expect(host.textContent).not.toContain('查看证据卡')
    expect(spy).toHaveBeenCalledTimes(3)
    expect(toast).not.toHaveBeenCalled()
  })

  it('B3 正契约：EvidenceCardDrawerHost 深链切换标的/uid 中止旧在途请求，迟到 A 包不污染新目标抽屉', async () => {
    const d1 = deferred<EvidenceCardV1>()
    const d2 = deferred<EvidenceCardV1>()
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockImplementationOnce(() => d1.promise).mockImplementationOnce(() => d2.promise)
    let navTo: ((to: string) => void) | null = null
    function Bridge() {
      const nav = useNavigate()
      const loc = useLocation()
      navTo = to => { void nav(to) }
      return <output data-testid="loc-out">{loc.pathname + loc.search}</output>
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[`/paper?evidence_card=1&evidence_rule=mr_1&evidence_uid=u-1&evidence_symbol=${SYMBOL_A}&foo=bar`]}>
            <Bridge />
            <EvidenceCardDrawerHost localStore={memStore({ 'tf-ui-v9-evidence-card': '1' })} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(4)
    expect(spy).toHaveBeenCalledTimes(1)
    const sig1 = spy.mock.calls[0][0].signal!
    expect(spy.mock.calls[0][0].symbol).toBe(SYMBOL_A)

    await act(async () => {
      navTo!(`/paper?evidence_card=1&evidence_rule=mr_1&evidence_uid=u-2&evidence_symbol=${SYMBOL_B}&foo=bar`)
    })
    await flush(4)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(sig1.aborted).toBe(true)
    const sig2 = spy.mock.calls[1][0].signal!
    expect(sig2.aborted).toBe(false)

    await act(async () => { d2.resolve(makeCard({ pool: '新目标B证据池' })) })
    await flush(4)
    await act(async () => { d1.resolve(makeCard({ pool: '旧目标A迟到77.77' })) })
    await flush(4)
    expect(host.textContent).toContain('新目标B证据池')
    expect(host.textContent).not.toContain('旧目标A迟到')
    expect(host.textContent).not.toContain('77.77')
    expect(host.querySelector('[data-testid="loc-out"]')?.textContent).toContain('evidence_uid=u-2')
    expect(host.querySelector('[data-testid="loc-out"]')?.textContent).toContain('foo=bar')
    expect(toast).not.toHaveBeenCalled()
  })

  it('B3 回归契约：规则编辑保存/启停切换/删除均失效内联与抽屉证据卡缓存，60s staleTime 内重开仍重拉新证据', async () => {
    const rule: MonitorRule = {
      id: 'mr_1', name: '规则甲', enabled: true, type: 'price', scope: 'symbols',
      symbols: ['600519.SH'], direction: 'up',
      conditions: [{ field: 'price', op: '>=', value: 10 } as never],
      logic: 'and', cooldown_seconds: 300, severity: 'info', message: '价格突破',
    }

    let stageVersion = 'rv1:old-param'
    let stagePool = '旧参数样本池'
    let stageMismatch = false
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockImplementation(async () => makeCard({
      rule_version: stageVersion,
      pool: stagePool,
      blocks_and_missing: { blocks: [], missing: stageMismatch ? ['rule_version_mismatch'] : [] },
    }))

    vi.spyOn(api, 'monitorRuleOptions').mockResolvedValue({} as never)
    vi.spyOn(api, 'screenerStrategies').mockResolvedValue({ presets: [] } as never)
    vi.spyOn(api, 'instrumentNames').mockResolvedValue({ names: {} } as never)
    const saveSpy = vi.spyOn(api, 'monitorRuleSave').mockImplementation(async r => ({ ok: true, rule: r } as never))
    const delSpy = vi.spyOn(api, 'monitorRuleDelete').mockResolvedValue({ ok: true } as never)

    function Harness() {
      const [editing, setEditing] = useState<MonitorRule | null>(null)
      const alertsQuery = {
        data: { alerts: sampleAlerts, total: sampleAlerts.length }, isLoading: false, isError: false,
      } as never
      return (
        <>
          <AlertsList
            alertsQuery={alertsQuery}
            confirmClear={false}
            setConfirmClear={noop}
            total={sampleAlerts.length}
            enterTs={0}
            monitorExtFields={{ concept: null, industry: null }}
            evidenceCardEnabled
          />
          <div data-testid="rules-list-wrap">
            <RulesList
              rulesQuery={{ data: { rules: [rule] }, isLoading: false, isError: false } as never}
              onEdit={r => setEditing(r)}
            />
          </div>
          {editing && <RuleEditor rule={editing} onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />}
        </>
      )
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/monitor']}>
            <Harness />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush(4)

    // 预置全局深链抽屉缓存（queryKey=['evidence-drawer', target]），验证前缀失效同时覆盖抽屉
    const drawerKey = ['evidence-drawer', { ruleId: 'mr_1', eventUid: 'u-a' }]
    const seedDrawer = () => client.setQueryData(drawerKey, makeCard({ pool: '抽屉旧证据' }))
    seedDrawer()
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(false)

    const rulesWrap = () => host.querySelector('[data-testid="rules-list-wrap"]') as HTMLElement
    const findBtn = (text: string, title?: string) => {
      const btn = Array.from(host.querySelectorAll('button')).find(b =>
        title !== undefined ? b.title === title : b.textContent?.trim() === text)
      expect(btn, `button text=${text} title=${title}`).toBeTruthy()
      return btn as HTMLButtonElement
    }
    const clickAndFlush = async (btn: HTMLButtonElement, times = 8) => {
      await act(async () => { btn.click() })
      await flush(times)
    }
    const expandAndVerifyFresh = async (expectPool: string, expectVersion: string, forbidPool: string, expectNewFetch = true) => {
      const before = spy.mock.calls.length
      await clickAndFlush(findBtn('查看证据卡'))
      // 未展开时被标脏（未重拉过）的证据卡，staleTime=60s 内重开仍必须重新请求
      if (expectNewFetch) expect(spy.mock.calls.length).toBeGreaterThan(before)
      expect(host.textContent).toContain(expectVersion)
      expect(host.textContent).toContain(expectPool)
      expect(host.textContent).not.toContain(forbidPool)
    }
    const collapse = async () => {
      await clickAndFlush(findBtn('收起证据卡'), 2)
    }

    // 初始展开拉取旧参数证据
    await clickAndFlush(findBtn('查看证据卡'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('旧参数样本池')

    // 1) 真实 RuleEditor 保存改参 → 证据卡缓存被失效（当前展开态立即重拉 + 抽屉缓存标脏）
    stageVersion = 'rv2:new-param'
    stagePool = '新参数样本池'
    stageMismatch = true
    seedDrawer()
    await clickAndFlush(rulesWrap().querySelector('button[title="编辑"]') as HTMLButtonElement, 6)
    await clickAndFlush(findBtn('保存'))
    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    expect(spy.mock.calls.length).toBeGreaterThan(1) // 激活中的旧证据卡也立即重拉
    await collapse()
    await expandAndVerifyFresh('新参数样本池', 'rv2:new-param', '旧参数样本池', false)
    expect(host.textContent).toContain('规则参数已变更')
    expect(host.textContent).not.toContain('rv1:old-param')

    // 2) RulesList 启停切换 → 证据卡缓存失效，重开拉取启停后新证据
    await collapse()
    seedDrawer()
    stageVersion = 'rv3:toggle-off'
    stagePool = '启停后新样本池'
    stageMismatch = false
    await clickAndFlush(rulesWrap().querySelector('button[title="停用"]') as HTMLButtonElement)
    expect(saveSpy).toHaveBeenCalledTimes(2)
    expect(saveSpy.mock.calls[1]![0]).toMatchObject({ id: 'mr_1', enabled: false })
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    await expandAndVerifyFresh('启停后新样本池', 'rv3:toggle-off', '新参数样本池')

    // 3) RulesList 二次确认删除 → 证据卡缓存失效，重开不复用删除前缓存
    await collapse()
    seedDrawer()
    stageVersion = 'rv4:after-delete'
    stagePool = '删除后服务端证据'
    await clickAndFlush(rulesWrap().querySelector('button[title="删除"]') as HTMLButtonElement, 3)
    await clickAndFlush(findBtn('确认', '再次点击确认删除'))
    expect(delSpy).toHaveBeenCalledTimes(1)
    expect(delSpy.mock.calls[0]![0]).toBe('mr_1')
    expect(client.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    await expandAndVerifyFresh('删除后服务端证据', 'rv4:after-delete', '启停后新样本池')

    expect(toast).not.toHaveBeenCalled()
  })
})

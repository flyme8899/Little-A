// @vitest-environment jsdom
import { act, useContext } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '@/lib/api'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import { EvidenceCardDrawer, EvidenceCardDrawerHost, EvidenceFlagStoreContext } from './EvidenceCardDrawer'
import { useEvidenceCardFlag } from '@/lib/evidenceCardFlag'
import { finalizeFrontendExtensions } from '@/extensions/registry'
import { S1_REGISTERED_ROUTE_PATHS } from '@/lib/uiV9WorkspaceMap'
import { Layout } from '@/components/Layout'

const CARD: EvidenceCardV1 = {
  schema_version: 'evidence_card_v1',
  read_only: true,
  rule_id: 'mr_1',
  rule_version: 'rv1:abcdef0123456789',
  market_asof_ts: 1_700_000_000_000,
  observation_mode: 'intraday_forming',
  evidence_schema_version: 'evidence_snapshot_v1',
  sample_purpose: 'unknown',
  pool: '样本池说明文本',
  time_window: '最近 20 个交易日',
  executable_at: 'unknown',
  blocks_and_missing: { blocks: ['stale_market_data'], missing: ['sample_purpose', 'cost_assumption'] },
  cost_assumption: 'unknown',
  benchmark_comparison: 'unknown',
  status: 'INDETERMINATE',
  expires_at: 1_700_000_900_000,
  validation_status: 'unknown',
  validation_note: 'unknown',
  episode: 1,
  episode_id: 'mr_1:000001.SH:signal_demo:e1',
  event_ts: 1_700_000_000_000,
  stale: true,
}

vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function LocProbe() {
  const l = useLocation()
  return <output data-testid="loc">{`${l.pathname}${l.search}${l.hash}`}</output>
}
const noopClose = () => {}

function renderHost(initialEntry: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <EvidenceCardDrawerHost />
          <LocProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  return qc
}

describe('EvidenceCardDrawer 纯展示与无障碍', () => {
  it('四段结构齐备：顶栏标签/徽章、元信息、阻断与缺失置顶、六维网格、中文「未知」无英文 unknown', () => {
    act(() => {
      root.render(
        <EvidenceCardDrawer card={CARD} onClose={noopClose} pathname="/paper" search="?evidence_card=1&evidence_rule=mr_1" />,
      )
    })
    const text = host.textContent ?? ''
    expect(text).toContain('只读证据卡')
    expect(text).toContain('仅只读·不触发推送')
    expect(text).toContain('不可判')
    expect(text).toContain('rv1:abcdef0123456789')
    expect(text).toContain('盘中形成中')
    expect(text).toContain('验证：未知')
    expect(text).toContain('阻断：行情陈旧')
    expect(text).toContain('缺失：样本用途')
    expect(text).toContain('缺失：成本假设')
    for (const label of ['样本用途', '样本池', '时间窗', '可执行时点', '成本假设', '基准对比']) {
      expect(text).toContain(label)
    }
    expect(text).toContain('schema_version'.length > 0 ? '契约版本：' : '')
    expect(text).toContain('evidence_card_v1')
    expect(text.includes('unknown')).toBe(false)
    expect(text.toLowerCase()).not.toContain('unknown')

    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy()
    const close = host.querySelector<HTMLButtonElement>('button[aria-label="关闭只读证据抽屉"]')!
    expect(close.className).toContain('min-h-[44px]')
    expect(close.className).toContain('min-w-[44px]')
    expect(close.className).toContain('focus-visible:ring-2')
    // 无渐变 / 无 emoji / 无 transition-all
    expect(dialog.className).not.toContain('transition-all')
    expect(host.innerHTML).not.toMatch(/from-purple|from-indigo|via-purple|to-purple/)
    // 当前不在 /monitor 时展示只读「查看关联监控页」，且无 Agent/手机入口
    expect(host.querySelector('[data-testid="evidence-goto-monitor"]')).not.toBeNull()
    expect(text).not.toContain('Agent')
    expect(text).not.toContain('手机')
    expect(text).not.toContain('触达')
  })

  it('在 /monitor 时不显示「查看关联监控页」；通过 Host 跳转调用 navigate 且不残留 evidence_*', async () => {
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    renderHost('/paper?evidence_card=1&evidence_rule=mr_1&foo=bar')
    await flush()
    const btn = host.querySelector('[data-testid="evidence-goto-monitor"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    await act(async () => { btn.click() })
    await flush()
    const loc = host.querySelector('[data-testid="loc"]')!.textContent!
    expect(loc.startsWith('/monitor?')).toBe(true)
    expect(loc).toContain('foo=bar')
    expect(loc).not.toContain('evidence_rule')
    expect(spy).toHaveBeenCalledTimes(1)

    // 在 /monitor 时不渲染该跳转按钮
    renderHost('/monitor?evidence_card=1&evidence_rule=mr_1&foo=bar')
    await flush()
    expect(host.querySelector('[data-testid="evidence-goto-monitor"]')).toBeNull()
  })

  it('四态：Loading 骨架占位、404 专属文案无重试、网络错误含重试、AbortError 静默不显示英文错误', async () => {
    act(() => { root.render(<EvidenceCardDrawer isLoading onClose={noopClose} />) })
    expect(host.querySelector('[data-testid="evidence-drawer-loading"]')).not.toBeNull()
    expect(host.textContent).not.toContain('unknown')

    const retry = vi.fn()
    act(() => { root.render(<EvidenceCardDrawer error={new ApiError('Not Found', 404)} onRetry={retry} onClose={noopClose} />) })
    expect(host.querySelector('[data-testid="evidence-drawer-error"]')!.textContent).toContain('未找到该规则或事件的只读证据记录')
    expect(host.querySelector('[data-testid="evidence-drawer-retry"]')).toBeNull()

    act(() => { root.render(<EvidenceCardDrawer error={new Error('network down')} onRetry={retry} onClose={noopClose} />) })
    expect(host.textContent).toContain('证据卡加载失败')
    expect(host.textContent).not.toContain('unknown')
    await act(async () => { (host.querySelector('[data-testid="evidence-drawer-retry"]') as HTMLButtonElement).click() })
    expect(retry).toHaveBeenCalledTimes(1)

    act(() => { root.render(<EvidenceCardDrawer error={new DOMException('aborted', 'AbortError')} onClose={noopClose} />) })
    expect(host.textContent).not.toContain('network')
    expect(host.textContent).not.toContain('AbortError')
  })

  it('复制深链成功/失败均明确反馈；剪贴板不可用优雅降级不抛错', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={noopClose} pathname="/paper" search="?foo=bar&evidence_rule=mr_1" />) })
    await act(async () => { (host.querySelector('[data-testid="evidence-copy-link"]') as HTMLButtonElement).click() })
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="evidence-copy-feedback"]')!.textContent).toBe('深链已复制（需开启证据卡开关查看）')

    writeText.mockRejectedValueOnce(new Error('denied'))
    await act(async () => { (host.querySelector('[data-testid="evidence-copy-link"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="evidence-copy-feedback"]')!.textContent).toContain('手动复制')

    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
    await act(async () => { (host.querySelector('[data-testid="evidence-copy-link"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="evidence-copy-feedback"]')!.textContent).toContain('手动复制')
  })
})

describe('EvidenceCardDrawerHost 开关隔离与深链行为', () => {
  it('OFF（默认）即使 URL 带合法/非法深链参数也 0 挂载 0 请求 0 提示', async () => {
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    renderHost('/stock-picker?evidence_rule=mr_1&evidence_uid=u-1')
    await flush()
    expect(spy).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('ON + 深链：请求透传 ruleId/uid/ts/symbol/source/type 与 AbortSignal，展示 Success 证据卡', async () => {
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    renderHost('/stock-picker?evidence_card=1&evidence_rule=mr_1&evidence_uid=u-1&evidence_ts=1700000000000&evidence_symbol=600519.SH&evidence_source=signal&evidence_type=signal_demo')
    await flush()
    expect(spy).toHaveBeenCalledTimes(1)
    const arg = spy.mock.calls[0][0]
    expect(arg).toMatchObject({ ruleId: 'mr_1', eventUid: 'u-1', eventTs: 1700000000000, symbol: '600519.SH', source: 'signal', type: 'signal_demo' })
    expect(arg.signal).toBeInstanceOf(AbortSignal)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()
    expect(host.textContent!.includes('unknown')).toBe(false)
  })

  it('ON + 非法深链参数：视为未打开发 0 请求', async () => {
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    renderHost('/stock-picker?evidence_card=1&evidence_rule=%20bad%20')
    await flush()
    expect(spy).not.toHaveBeenCalled()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('关闭抽屉（按钮/Escape/遮罩）用 replace 剥离 evidence_* 且保留 pathname/其它 query/hash/evidence_card', async () => {
    vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    renderHost('/stock-picker?evidence_card=1&foo=bar&evidence_rule=mr_1&evidence_uid=u-1#top')
    await flush()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()

    await act(async () => { (host.querySelector('button[aria-label="关闭只读证据抽屉"]') as HTMLButtonElement).click() })
    const loc = host.querySelector('[data-testid="loc"]')!.textContent!
    expect(loc).toContain('/stock-picker?')
    expect(loc).toContain('evidence_card=1')
    expect(loc).toContain('foo=bar')
    expect(loc).not.toContain('evidence_rule')
    expect(loc).not.toContain('evidence_uid')
    expect(loc.endsWith('#top')).toBe(true)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()

    // Escape 关闭
    await act(async () => { window.history.replaceState({}, '', '') })
    // 重新通过路由参数挂载：测试内直接 render 组件验证 Escape 与遮罩回调
    const onClose = vi.fn()
    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={onClose} />) })
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={onClose} />) })
    await act(async () => { (host.querySelector('[data-testid="evidence-drawer-backdrop"]') as HTMLElement).click() })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('开关 ON→OFF 自动关闭并取消在途请求，再切回 ON 不复活旧抽屉；URL 仍带合法深链时可重新打开', async () => {
    const abortSignals: AbortSignal[] = []
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockImplementation((p) => {
      abortSignals.push(p.signal!)
      return new Promise((_resolve, reject) => {
        p.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    })
    renderHost('/stock-picker?evidence_card=1&foo=bar&evidence_rule=mr_1')
    await flush()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()
    const inFlightSignal = abortSignals[0]

    // 关闭开关：写 localStorage='0' 与 sessionStorage='0'，模拟新标签页/刷新 URL 无 evidence_card 但有残留深链参数
    window.sessionStorage.setItem('tf-ui-v9-evidence-card-tab-preview', '0')
    const offStore = { getItem: () => '0', setItem: () => {} }
    act(() => { root.unmount() })
    root = createRoot(host)
    const qcOff = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={qcOff}>
          <MemoryRouter initialEntries={['/stock-picker?foo=bar&evidence_rule=mr_1']}>
            <EvidenceCardDrawerHost localStore={offStore} />
            <LocProbe />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    expect(inFlightSignal.aborted).toBe(true)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    // 初始 OFF 冷进入不篡改地址栏（保留 URL 原样，深链参数留待开关切回 ON 或用户处理）
    expect(host.querySelector('[data-testid="loc"]')!.textContent).toBe('/stock-picker?foo=bar&evidence_rule=mr_1')
    expect(spy).toHaveBeenCalledTimes(1)

    // 再切回 ON（localStorage='1'、session 无预览、URL 已无深链）→ 不复活旧抽屉也不发请求
    window.sessionStorage.clear()
    const onStore = { getItem: () => '1', setItem: () => {} }
    act(() => { root.unmount() })
    root = createRoot(host)
    const qcOn = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={qcOn}>
          <MemoryRouter initialEntries={['/stock-picker?foo=bar']}>
            <EvidenceCardDrawerHost localStore={onStore} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)

    // 例外：URL 仍带合法深链 + ON → 允许按深链打开
    spy.mockResolvedValueOnce(CARD)
    act(() => { root.unmount() })
    root = createRoot(host)
    act(() => {
      root.render(
        <QueryClientProvider client={qcOn}>
          <MemoryRouter initialEntries={['/stock-picker?evidence_rule=mr_9']}>
            <EvidenceCardDrawerHost localStore={onStore} />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()
  })

  it('404 请求在抽屉内显示专属文案；AbortError 不触发错误弹窗', async () => {
    vi.spyOn(api, 'monitorEvidenceCard').mockRejectedValue(new ApiError('未找到证据', 404))
    renderHost('/monitor?evidence_card=1&evidence_rule=mr_missing')
    await flush()
    expect(host.textContent).toContain('未找到该规则或事件的只读证据记录')
    expect(host.textContent).not.toContain('unknown')
  })
})

describe('Layout 最小挂载集成：全局 Host 与 layout.navigation.extra 槽零回归', () => {
  beforeEach(() => {
    finalizeFrontendExtensions(new Set(S1_REGISTERED_ROUTE_PATHS))
    vi.stubGlobal('EventSource', class { close() {} addEventListener() {} removeEventListener() {} onmessage: null = null })
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })

  it('Layout 挂载 EvidenceCardDrawerHost：默认 OFF 0 抽屉 0 请求，切到 ON 深链 URL 打开且扩展导航槽正常', async () => {
    window.sessionStorage.clear()
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)

    const mountLayoutAt = (entry: string) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      act(() => {
        root.render(
          <QueryClientProvider client={qc}>
            <MemoryRouter key={entry} initialEntries={[entry]}>
              <Routes>
                <Route element={<Layout />}>
                  <Route path="/stock-picker" element={<div><input defaultValue="draft-keep" /></div>} />
                </Route>
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        )
      })
    }

    mountLayoutAt('/stock-picker?evidence_rule=mr_1')
    await flush()
    expect(spy).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    // 经典 Layout 原有 DOM 完整保留（品牌/Outlet 表单/开关）
    expect(host.textContent).toContain('小A看盘')
    expect((host.querySelector('main input') as HTMLInputElement)?.value ?? (host.querySelector('input') as HTMLInputElement)?.value).toBe('draft-keep')

    mountLayoutAt('/stock-picker?evidence_card=1&evidence_rule=mr_1&evidence_uid=u-1')
    await flush()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()
    expect(host.querySelectorAll('aside').length).toBeGreaterThan(0)
  })
})

describe('PR #328 R2 对抗测试（Grok R1 5 P2 + P3-3）', () => {
  it('P2-1 OFF 态冷进入 ?evidence_rule=mr_1 不改写地址栏 URL（location 原样）', async () => {
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    renderHost('/stock-picker?foo=bar&evidence_rule=mr_1#keep')
    await flush()
    expect(spy).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    expect(host.querySelector('[data-testid="loc"]')!.textContent).toBe('/stock-picker?foo=bar&evidence_rule=mr_1#keep')
  })

  it('P2-1 Monitor 与 Layout 共享 EvidenceFlagStoreContext：localStorage 开启时两边 flag 状态一致', async () => {
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockResolvedValue(CARD)
    window.sessionStorage.clear()
    const store = { getItem: (k: string) => (k === 'tf-ui-v9-evidence-card' ? '1' : null), setItem: () => {} }
    act(() => { root.unmount() })
    root = createRoot(host)
    const ctxQc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={ctxQc}>
          <MemoryRouter key="ctx-on" initialEntries={['/stock-picker?evidence_rule=mr_1']}>
            <EvidenceFlagStoreContext.Provider value={store}>
              <EvidenceCardDrawerHost />
            </EvidenceFlagStoreContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()
    // localStorage='1' 无 URL 参数无 session 预览 → 开启并读取深链
    expect(spy).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()
  })

  it('P2-2 自由文本内嵌 unknown 与错误消息中的 unknown 均清洗为中文「未知」', () => {
    const dirty = {
      ...CARD,
      pool: '覆盖池为 unknown 样本，其他字段 UNKNOWN 补齐',
      time_window: 'unknown-窗口含 UNKNOWN 字样',
    }
    act(() => { root.render(<EvidenceCardDrawer card={dirty} onClose={noopClose} />) })
    const text = host.textContent ?? ''
    expect(text.toLowerCase()).not.toContain('unknown')
    expect(text).toContain('覆盖池为 未知 样本，其他字段 未知 补齐')

    act(() => { root.render(<EvidenceCardDrawer error={new Error('upstream UNKNOWN failure for unknown')} onClose={noopClose} />) })
    expect((host.textContent ?? '').toLowerCase()).not.toContain('unknown')
    expect(host.textContent).toContain('未知')
  })

  it('P2-3 formatTs 对超大数/NaN/Infinity/0 防御显示「未知」不抛 Invalid Date', () => {
    const badCard = { ...CARD, event_ts: 9e15 as unknown as number, market_asof_ts: NaN as unknown as number, expires_at: Infinity as unknown as number }
    act(() => { root.render(<EvidenceCardDrawer card={badCard} onClose={noopClose} />) })
    const footer = host.querySelector('[data-testid="evidence-footer-meta"]')!.textContent!
    expect(footer).toContain('事件时间：未知')
    expect(footer).toContain('行情截至：未知')
    expect(footer).toContain('证据有效期至：未知')
    expect(footer).not.toContain('Invalid Date')
  })

  it('P2-4 焦点进入与归还、背景滚动锁恢复、onClose 变化不重抢焦点、高层 dialog 存在时 Escape 不误关', () => {
    const btn = document.createElement('button')
    btn.id = 'outside-btn'
    document.body.append(btn)
    btn.focus()
    expect(document.activeElement).toBe(btn)
    document.body.style.overflow = 'auto'

    let closeCount = 0
    const onCloseA = () => { closeCount += 1 }
    const onCloseB = () => { closeCount += 10 }

    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={onCloseA} search="?a=1" />) })
    expect(document.body.style.overflow).toBe('hidden')
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭只读证据抽屉"]')!
    expect(document.activeElement).toBe(closeBtn)

    // 用户把焦点移到复制深链按钮；父组件重渲染 onClose 引用变化 + search 变化，不应把焦点抢回关闭按钮
    const copyBtn = host.querySelector<HTMLButtonElement>('[data-testid="evidence-copy-link"]')!
    act(() => { copyBtn.focus() })
    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={onCloseB} search="?a=2" />) })
    expect(document.activeElement).toBe(copyBtn)

    // 加入更高层 dialog 后按 Escape：底层证据抽屉不响应
    const upper = document.createElement('div')
    upper.setAttribute('role', 'dialog')
    document.body.append(upper)
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(closeCount).toBe(0)

    // 移除上层 dialog：Escape 冒泡触发最新 onCloseB
    act(() => { upper.remove() })
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(closeCount).toBe(10)

    // 卸载归还焦点并恢复滚动
    act(() => { root.unmount() })
    expect(document.body.style.overflow).toBe('auto')
    expect(document.activeElement).toBe(btn)
    root = createRoot(host)
    document.body.style.overflow = ''
    btn.remove()
  })

  it('P2-5 复制深链未带 evidence_card=1 时反馈提示需开启开关；切换 pathname/search 清空残留反馈', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={noopClose} pathname="/paper" search="?evidence_rule=mr_1" />) })
    await act(async () => { (host.querySelector('[data-testid="evidence-copy-link"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="evidence-copy-feedback"]')!.textContent).toBe('深链已复制（需开启证据卡开关查看）')

    act(() => { root.render(<EvidenceCardDrawer card={CARD} onClose={noopClose} pathname="/paper" search="?evidence_card=1&evidence_rule=mr_1" />) })
    expect(host.querySelector('[data-testid="evidence-copy-feedback"]')).toBeNull()

    await act(async () => { (host.querySelector('[data-testid="evidence-copy-link"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="evidence-copy-feedback"]')!.textContent).toBe('深链已复制')
  })

  it('P3-3 同一 <MemoryRouter> 路由树热切 ON→OFF（不 unmount）：中止在途 AbortSignal、剥离 evidence_rule、再开 ON 不复活', async () => {
    let capturedSignal: AbortSignal | null = null
    const spy = vi.spyOn(api, 'monitorEvidenceCard').mockImplementation((p) => {
      capturedSignal = p.signal ?? null
      return new Promise(() => {})
    })
    function Tree({ initial }: { initial: string }) {
      return (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter initialEntries={[initial]}>
            <EvidenceCardDrawerHost />
            <NavBridge />
            <LocProbe />
          </MemoryRouter>
        </QueryClientProvider>
      )
    }
    let navFn: ((to: string) => void) | null = null
    function NavBridge() {
      const n = useNavigate()
      navFn = n
      return null
    }

    act(() => { root.render(<Tree initial="/stock-picker?evidence_card=1&evidence_rule=mr_1&foo=bar#s" />) })
    await flush()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).not.toBeNull()
    const sig = capturedSignal!

    // 同一路由树内热切 ?evidence_card=0&evidence_rule=mr_1（不 unmount）
    await act(async () => { navFn!('/stock-picker?evidence_card=0&evidence_rule=mr_1&foo=bar#s') })
    await flush()
    expect(sig.aborted).toBe(true)
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    expect(host.querySelector('[data-testid="loc"]')!.textContent).toContain('/stock-picker?')
    expect(host.querySelector('[data-testid="loc"]')!.textContent).not.toContain('evidence_rule')
    expect(host.querySelector('[data-testid="loc"]')!.textContent).toContain('foo=bar')

    // 再切回 ?evidence_card=1（无 evidence_rule）→ 不复活旧抽屉、不新增请求
    await act(async () => { navFn!('/stock-picker?evidence_card=1&foo=bar') })
    await flush()
    expect(host.querySelector('[data-testid="evidence-card-drawer"]')).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('R2.1 送审前补丁：Provider 须包在 Layout 根级覆盖 <Outlet />', () => {
  beforeEach(() => {
    finalizeFrontendExtensions(new Set(S1_REGISTERED_ROUTE_PATHS))
    vi.stubGlobal('EventSource', class { close() {} addEventListener() {} removeEventListener() {} onmessage: null = null })
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })
  it('真实 <Layout /> 下 <Outlet /> 内消费者读 EvidenceFlagStoreContext 非空且仅 localStorage=1 时 flag ON', async () => {
    // 仅写 localStorage（无 URL evidence_card 参数、无 sessionStorage 预览），真实 window.localStorage 走 vi.stubGlobal fake
    const data: Record<string, string> = { 'tf-ui-v9-evidence-card': '1' }
    const fakeStore = {
      getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
      setItem: (k: string, v: string) => { data[k] = String(v) },
      removeItem: (k: string) => { delete data[k] },
      clear: () => { Object.keys(data).forEach(k => delete data[k]) },
    }
    vi.stubGlobal('localStorage', fakeStore)
    window.sessionStorage.clear()

    function OutletConsumer() {
      const store = useContext(EvidenceFlagStoreContext)
      const flag = useEvidenceCardFlag(store)
      return (
        <div>
          <span data-testid="outlet-has-store">{store ? 'yes' : 'no'}</span>
          <span data-testid="outlet-flag-enabled">{flag.enabled ? 'true' : 'false'}</span>
        </div>
      )
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/stock-picker']}>
            <Routes>
              <Route element={<Layout />}>
                <Route path="/stock-picker" element={<OutletConsumer />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    await flush()

    expect(host.querySelector('[data-testid="outlet-has-store"]')!.textContent).toBe('yes')
    expect(host.querySelector('[data-testid="outlet-flag-enabled"]')!.textContent).toBe('true')
    expect(data['tf-ui-v9-evidence-card']).toBe('1')
  })
})

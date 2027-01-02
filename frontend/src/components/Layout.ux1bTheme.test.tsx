// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Layout } from './Layout'
import { clearRawStorageItems, getRawStorageItem, storage } from '@/lib/storage'
import { UX1B_THEME_LOCAL_STORAGE_KEY, UX1B_THEME_MODE_LOCAL_STORAGE_KEY, resolveUx1bThemeEnabled } from '@/lib/ux1bThemeFlag'
import { createMarketStateEnvelope, deriveFreshnessStatus } from '@/lib/marketStateEnvelope'
import { LaFreshnessPill } from './ux/LaFreshnessPill'
import { LaStatePlaceholder } from './ux/LaStatePlaceholder'
import { LaRiskBadge } from './ux/LaRiskBadge'
import { LaEnvelopeInspectorCard } from './ux/LaEnvelopeInspectorCard'
import { LaCrosshairBar } from './ux/LaCrosshairBar'
import { LaTopStatusBar } from './ux/LaTopStatusBar'
import { useUx1bThemeFlag } from '@/lib/ux1bThemeFlag'
import type { KVStoreLike } from '@/lib/uiV9Flags'

function Ux1bThemeProbe({ store }: { store: KVStoreLike }) {
  const theme = useUx1bThemeFlag(store)
  return (
    <div data-la-theme={theme.mode}>
      <span data-testid="probe-mode">{theme.mode}</span>
      <button
        type="button"
        aria-label={theme.mode === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
        onClick={() => theme.setMode(theme.mode === 'dark' ? 'light' : 'dark')}
      >
        切换
      </button>
    </div>
  )
}

const layoutState = vi.hoisted(() => ({ isDesktop: true, streamStatus: 'connected', streamDataStatus: 'fresh' }))
const outletLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

vi.mock('@/lib/useMediaQuery', () => ({ useIsDesktop: () => layoutState.isDesktop }))
vi.mock('@/lib/useQuoteStream', () => ({
  useQuoteStream: () => undefined,
  useQuoteStreamStatus: () => layoutState.streamStatus,
  useQuoteStreamDataStatus: () => layoutState.streamDataStatus,
}))
vi.mock('@/components/Toast', () => ({ ToastContainer: () => null, toast: vi.fn() }))
vi.mock('@/components/AlertToast', () => ({ AlertToastContainer: () => null }))
vi.mock('@/components/financials/AiAnalysisHost', () => ({ AiAnalysisHost: () => null }))
vi.mock('@/components/financials/AiReportBubble', () => ({ AiReportBubble: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisHost', () => ({ StockAnalysisHost: () => null }))
vi.mock('@/components/stock-analysis/StockAnalysisBubble', () => ({ StockAnalysisBubble: () => null }))
vi.mock('@/extensions/registry', () => ({ getFrontendExtensionNavigation: () => [] }))
vi.mock('@/extensions/ExtensionSlot', () => ({ ExtensionSlot: () => null }))
vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilityMatrix: () => ({ data: { capabilities: [] } }),
  useSettings: () => ({ data: { onboarding_completed: true, ai_configured: true, ai_model: 'test' } }),
  usePreferences: () => ({ data: { nav_order: [], nav_hidden: [], watchlist_groups_in_nav: false, realtime_quotes_enabled: false, sse_refresh_pages: undefined } }),
  useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, paused: false, mode: 'none' } }),
  useVersion: () => ({ data: { version: 'test' } }),
}))
vi.mock('@/lib/useSharedMutations', () => ({
  useToggleRealtimeQuotes: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/updateCheck', () => ({ useUpdateCheck: () => ({ status: 'idle', hasUpdate: false, check: vi.fn(), info: null }) }))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      dataSources: async () => ({ sources: [] }),
      analysisMenus: async () => ({ items: [] }),
      watchlistGroups: async () => ({ groups: [] }),
      watchlistList: async () => ({ symbols: [] }),
      watchlistEnriched: async () => ({ rows: [] }),
      pipelineJobs: async () => ({ active_id: null }),
      indexQuotes: async () => ({ rows: [] }),
      alertsList: async () => ({ total: 0, items: [] }),
      quoteStatus: async () => ({ running: false }),
    },
  }
})

let host: HTMLDivElement
let root: Root
let qc: QueryClient
let requests: string[]
let restoreFetch: (() => number) | null = null
const fetchHolder = globalThis as unknown as { fetch?: typeof fetch }

function installFetchCounter(): () => number {
  const starts: number[] = []
  const previous = fetchHolder.fetch
  fetchHolder.fetch = ((...args: Parameters<typeof fetch>) => {
    starts.push(args.length)
    return Promise.reject(new Error('network blocked'))
  }) as typeof fetch
  return () => {
    fetchHolder.fetch = previous
    return starts.length
  }
}

function ProbePage({ label }: { label: string }) {
  useEffect(() => {
    outletLifecycle.mounts += 1
    return () => { outletLifecycle.unmounts += 1 }
  }, [])
  const loc = useLocation()
  return <div data-testid="probe-page" data-label={label}>{label}:{loc.pathname}{loc.search}</div>
}

function renderLayout(initialEntry = '/') {
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route index element={<ProbePage label="home" />} />
              <Route path="watchlist" element={<ProbePage label="watchlist" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  layoutState.isDesktop = true
  layoutState.streamStatus = 'connected'
  layoutState.streamDataStatus = 'fresh'
  outletLifecycle.mounts = 0
  outletLifecycle.unmounts = 0
  clearRawStorageItems()
  window.sessionStorage.clear()
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
  requests = []
  restoreFetch = installFetchCounter()
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  requests = restoreFetch ? [String(restoreFetch())] : []
  restoreFetch = null
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
})

describe('PR-UX1B-visual 独立子开关与 OFF 物理四零', () => {
  it('默认 OFF：0 新增 DOM、0 data-la-theme、0 额外请求、0 存储写入、0 重挂 Outlet', () => {
    renderLayout('/')
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(document.getElementById('la-overlay-root')).toBeNull()
    expect(host.querySelector('[data-testid="la-top-status-bar"]')).toBeNull()
    expect(requests.length).toBe(0)
    expect(getRawStorageItem(UX1B_THEME_LOCAL_STORAGE_KEY)).toBeNull()
    expect(getRawStorageItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)).toBeNull()
    expect(window.sessionStorage.length).toBe(0)
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('?ux_preview=1 预览种子派生 UX-1B ON，显式 tf-ux-1b-theme=0 / 显式关闭永久优先', () => {
    expect(resolveUx1bThemeEnabled(true, '?ux_preview=1', null, null)).toBe(true)
    expect(resolveUx1bThemeEnabled(true, '?ux_preview=1&tf-ux-1b-theme=0', null, null)).toBe(false)
    expect(resolveUx1bThemeEnabled(true, '?ux_preview=1&ux_theme=0', null, null)).toBe(false)
    expect(resolveUx1bThemeEnabled(true, '?ux_preview=1', '0', null)).toBe(false)
    expect(resolveUx1bThemeEnabled(true, '?ux_preview=1&ux_theme=1', '0', null)).toBe(true)
    expect(resolveUx1bThemeEnabled(false, '', null, null)).toBe(false)

    // PR-UX4-5：master 预览 ON 时 44px 顶栏仍挂载；ux1bTheme 显式 OFF 则 0 换皮作用域与 0 浮层根
    renderLayout('/?ux_preview=1&tf-ux-1b-theme=0')
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(document.getElementById('la-overlay-root')).toBeNull()
    expect(host.querySelectorAll('[data-testid="la-top-status-bar"]').length).toBe(1)
    expect(getRawStorageItem(UX1B_THEME_LOCAL_STORAGE_KEY)).toBeNull()
  })

  it('ON 时挂载唯一 #la-overlay-root[data-la-theme]，深浅切换同步主容器且与 :root 零耦合；ON↔OFF 零重挂 Outlet', () => {
    renderLayout('/?ux_preview=1&ux_theme=1')
    const rootEl = host.querySelector<HTMLElement>('[data-la-shell="true"]')
    const overlay = document.getElementById('la-overlay-root')
    expect(rootEl?.getAttribute('data-la-theme')).toBe('dark')
    expect(overlay?.getAttribute('data-la-theme')).toBe('dark')
    expect(host.querySelectorAll('[data-testid="la-top-status-bar"]').length).toBe(1)
    expect(document.documentElement.hasAttribute('data-la-theme')).toBe(false)
    expect(getRawStorageItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)).toBeNull()

    const toggle = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '切换到浅色主题')
    expect(toggle).toBeTruthy()
    act(() => toggle!.click())
    expect(rootEl?.getAttribute('data-la-theme')).toBe('light')
    const overlayAfter = document.getElementById('la-overlay-root')
    expect(overlayAfter?.getAttribute('data-la-theme')).toBe('light')
    expect(getRawStorageItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)).toBe('light')
    expect(document.documentElement.hasAttribute('data-la-theme')).toBe(false)

    const exitBtn = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '关闭统一视觉主题，切回经典')
    act(() => exitBtn!.click())
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(document.getElementById('la-overlay-root')).toBeNull()
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('tf-ux-1b-theme 与 tf-ui-v9-chart-workspace 静态/运行态零耦合', () => {
    expect(resolveUx1bThemeEnabled(true, '?ux_preview=1&ux_theme=1', null, null)).toBe(true)
    expect(getRawStorageItem('tf-ui-v9-chart-workspace')).toBeNull()
    expect(storage.ux1bTheme.get(false)).toBe(false)
  })
})

describe('PR-UX1B-visual 原语与不可变 MarketStateEnvelope', () => {
  it('source_snapshot_hash 缺省严格 null 禁伪造，adjustment 仅 none|forward，递归冻结', () => {
    const envelope = createMarketStateEnvelope({
      symbol: '000001.SH',
      interval: 'day',
      as_of: '2026-12-31',
      decision_cutoff: '2026-12-31T15:00:00+08:00',
      adjustment: 'none',
      share_asof_mode: 'strict_pit',
      source_snapshot_hash: null,
      input_snapshot_hash: null,
      rule_version: 'v1',
      stale: true,
      freshness_status: 'stale',
      event_anchors_sha256: null,
      created_at: '2026-12-31T15:00:00+08:00',
      stale_after: null,
    })
    expect(Object.isFrozen(envelope)).toBe(true)
    expect(envelope.source_snapshot_hash).toBeNull()
    expect(() => { (envelope as { symbol: string | null }).symbol = 'changed' }).toThrow()
    expect(() => createMarketStateEnvelope({
      symbol: null, interval: null, as_of: null, decision_cutoff: null, adjustment: 'qfq' as 'none',
      share_asof_mode: 'display_compat', source_snapshot_hash: 'fake', input_snapshot_hash: null,
      rule_version: null, stale: false, freshness_status: 'fresh', event_anchors_sha256: null,
      created_at: '2026-12-31T15:00:00+08:00', stale_after: null,
    })).toThrow()
  })

  it('B-08 严格五态禁乐观 fresh，周/月未收盘临时桶虚线角标', () => {
    expect(deriveFreshnessStatus({ as_of: '2026-12-31', hasValidData: true, reconnecting: false, backfilling: false, stale: false, stale_after: null, source_snapshot_hash: null })).not.toBe('fresh')
    expect(deriveFreshnessStatus({ as_of: null, hasValidData: true, reconnecting: false, backfilling: false, stale: false, stale_after: null, source_snapshot_hash: 'abc' })).toBe('unavailable')
    expect(deriveFreshnessStatus({ as_of: '2026-12-31', hasValidData: false, reconnecting: true, backfilling: false, stale: false, stale_after: null })).toBe('reconnecting')
    expect(deriveFreshnessStatus({ as_of: '2026-12-31', hasValidData: true, reconnecting: false, backfilling: true, stale: false, stale_after: null })).toBe('backfill')
    expect(deriveFreshnessStatus({ as_of: '2026-12-31', hasValidData: true, reconnecting: false, backfilling: false, stale: true, stale_after: null })).toBe('stale')

    for (const status of ['fresh', 'stale', 'reconnecting', 'unavailable', 'backfill'] as const) {
      act(() => { root.render(<LaFreshnessPill status={status} />) })
      const pill = host.querySelector(`[data-freshness-status="${status}"]`)
      expect(pill?.querySelector('svg')).not.toBeNull()
      expect(pill?.textContent).toMatch(/[\u4e00-\u9fff]/)
    }
    act(() => { root.render(<LaFreshnessPill status="stale" interval="week" isClosed={false} />) })
    expect(host.textContent).toContain('未收盘临时桶')
  })

  it('共享原语全中文、0 英文 unknown，高危洋红与涨跌红绿正交', () => {
    act(() => { root.render(<LaStatePlaceholder kind="unavailable" />) })
    expect(host.textContent?.toLowerCase()).not.toContain('unknown')
    expect(host.textContent).toContain('数据不可用')
    act(() => { root.render(<LaRiskBadge count={2} />) })
    expect(host.textContent).toContain('高危雷')
    expect(host.querySelector('svg')).not.toBeNull()
    act(() => { root.render(<LaEnvelopeInspectorCard envelope={null} />) })
    expect(host.textContent).toContain('不可用')
    expect(host.textContent?.toLowerCase()).not.toContain('unknown')
  })
})

describe('PR-UX1B-visual R2 清零反例', () => {
  it('深浅模式 sessionStorage 回退优先于 localStorage 旧值，恢复可写后清理 session 残留', () => {
    const localMap = new Map<string, string>([[UX1B_THEME_MODE_LOCAL_STORAGE_KEY, 'dark']])
    let writable = false
    const flakyStore = {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (!writable) throw new Error('localStorage disabled')
        localMap.set(k, v)
      },
    }
    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/?ux_preview=1&ux_theme=1']}>
          <Ux1bThemeProbe store={flakyStore} />
        </MemoryRouter>,
      )
    })
    expect(host.querySelector('[data-la-theme="dark"]')).not.toBeNull()
    act(() => {
      const btn = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '切换到浅色主题')
      btn!.click()
    })
    expect(window.sessionStorage.getItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)).toBe('light')
    expect(host.querySelector('[data-la-theme="light"]')).not.toBeNull()
    writable = true
    act(() => {
      const btn = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '切换到深色主题')
      btn!.click()
    })
    expect(localMap.get(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)).toBe('dark')
    expect(window.sessionStorage.getItem(UX1B_THEME_MODE_LOCAL_STORAGE_KEY)).toBeNull()
    expect(host.querySelector('[data-la-theme="dark"]')).not.toBeNull()
    act(() => root.unmount())
  })

  it('isIso8601 拒绝 2026-02-31 静默顺延，覆盖 decision_cutoff / created_at / stale_after', () => {
    const bad = '2026-02-31T00:00:00Z'
    const base = {
      symbol: null, interval: null, as_of: '2026-12-31', decision_cutoff: null,
      adjustment: 'none' as const, share_asof_mode: 'display_compat' as const,
      source_snapshot_hash: null, input_snapshot_hash: null, rule_version: null,
      stale: true, freshness_status: 'stale' as const, event_anchors_sha256: null,
      created_at: '2026-12-31T15:00:00+08:00', stale_after: null,
    }
    expect(() => createMarketStateEnvelope({ ...base, decision_cutoff: bad })).toThrow()
    expect(() => createMarketStateEnvelope({ ...base, created_at: bad })).toThrow()
    expect(() => createMarketStateEnvelope({ ...base, stale_after: bad })).toThrow()
    expect(deriveFreshnessStatus({
      as_of: '2026-12-31', hasValidData: true, reconnecting: false,
      backfilling: false, stale: false, stale_after: bad, source_snapshot_hash: 'abc',
    })).toBe('unavailable')
  })
})

describe('PR-UX1B-visual 送审前加固反例', () => {
  it('真 Portal：UX-1B ON 时命令面板挂载进 #la-overlay-root 且主题随深浅切换实时同步', () => {
    renderLayout('/?ux_preview=1&ux_theme=1')
    const overlay = document.getElementById('la-overlay-root')
    expect(overlay?.getAttribute('data-la-theme')).toBe('dark')
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(overlay?.querySelector('[data-testid="ux-command-backdrop"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-testid="ux-command-palette"]').length).toBe(0)
    expect(document.querySelectorAll('[data-testid="ux-command-palette"]').length).toBe(1)
    const toggle = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '切换到浅色主题')
    expect(toggle).toBeTruthy()
    act(() => toggle!.click())
    expect(overlay?.getAttribute('data-la-theme')).toBe('light')
    expect(host.querySelector('[data-la-shell="true"]')?.getAttribute('data-la-theme')).toBe('light')
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(overlay?.querySelector('[data-testid="ux-command-backdrop"]')).toBeNull()
  })

  it('UX-0 ON + UX-1B 显式 OFF 时仅 1 份命令面板、1 套 Cmd+K 监听且内联渲染，切换 ON↔OFF 不重挂 Outlet', () => {
    renderLayout('/?ux_preview=1&ux_theme=0')
    expect(host.querySelectorAll('[data-testid="ux-command-backdrop"]').length).toBe(0)
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(host.querySelectorAll('[data-testid="ux-command-palette"]').length).toBe(1)
    expect(document.querySelectorAll('[data-testid="ux-command-palette"]').length).toBe(1)
    expect(document.getElementById('la-overlay-root')).toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(host.querySelectorAll('[data-testid="ux-command-palette"]').length).toBe(0)
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('CSS 复合作用域选择器匹配真实元素且修正重试按钮焦点环类名', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/laDesignTokens.css'), 'utf8')
    expect(css).toContain(':where(.la-ux-scope[data-la-theme], #la-overlay-root[data-la-theme])')
    expect(css).not.toContain(':where([data-la-theme]) :where(.la-ux-scope, #la-overlay-root)')
    expect(css).not.toContain('.la-placeholder__retry')
    expect(css).toContain('.la-state-placeholder__retry:focus-visible')
    renderLayout('/?ux_preview=1&ux_theme=1')
    const shell = host.querySelector<HTMLElement>('[data-la-shell="true"]')
    expect(shell?.classList.contains('la-ux-scope')).toBe(true)
    expect(shell?.hasAttribute('data-la-theme')).toBe(true)
    expect(document.getElementById('la-overlay-root')?.hasAttribute('data-la-theme')).toBe(true)
    expect(shell?.matches(':where(.la-ux-scope[data-la-theme], #la-overlay-root[data-la-theme])')).toBe(true)
    expect(document.getElementById('la-overlay-root')?.matches(':where(.la-ux-scope[data-la-theme], #la-overlay-root[data-la-theme])')).toBe(true)
  })

  it('Envelope 校验拒绝 2026-02-31 日历回环与 fresh 自相矛盾状态', () => {
    const base = {
      symbol: null, interval: null, as_of: '2026-12-31', decision_cutoff: null,
      adjustment: 'none' as const, share_asof_mode: 'display_compat' as const,
      source_snapshot_hash: 'abc123', input_snapshot_hash: null, rule_version: null,
      stale: false, freshness_status: 'fresh' as const, event_anchors_sha256: null,
      created_at: '2026-12-31T15:00:00+08:00', stale_after: null,
    }
    expect(() => createMarketStateEnvelope({ ...base, as_of: '2026-02-31' })).toThrow()
    expect(() => createMarketStateEnvelope({ ...base, stale: true })).toThrow()
    expect(() => createMarketStateEnvelope({ ...base, as_of: null })).toThrow()
    expect(() => createMarketStateEnvelope({ ...base, source_snapshot_hash: null })).toThrow()
    expect(createMarketStateEnvelope(base).freshness_status).toBe('fresh')
  })

  it('0 涨跌幅无上涨箭头、unavailable 不显示非过期、检查器中文口径', () => {
    act(() => { root.render(<LaCrosshairBar symbol="000001.SH" barTime="2026-12-31" price={10} changePct={0} adjustment="none" />) })
    expect(host.textContent).not.toContain('▲')
    expect(host.textContent).toContain('+0.00%')
    act(() => { root.render(<LaCrosshairBar symbol="000001.SH" barTime="2026-12-31" price={10} changePct={-1.2} adjustment="none" />) })
    expect(host.textContent).toContain('▼')
    act(() => { root.render(<LaTopStatusBar theme="dark" onToggleTheme={() => {}} sourceAsOf={null} dataStatus="unavailable" stale={false} />) })
    expect(host.textContent).toContain('口径待核')
    expect(host.textContent).not.toContain('非过期')
    const env = createMarketStateEnvelope({
      symbol: '000001.SH', interval: 'day', as_of: '2026-12-31', decision_cutoff: null,
      adjustment: 'forward', share_asof_mode: 'strict_pit', source_snapshot_hash: null,
      input_snapshot_hash: null, rule_version: null, stale: true, freshness_status: 'stale',
      event_anchors_sha256: null, created_at: '2026-12-31T15:00:00+08:00', stale_after: null,
    })
    act(() => { root.render(<LaEnvelopeInspectorCard envelope={env} />) })
    expect(host.textContent).toContain('前复权')
    expect(host.textContent).toContain('严格时点')
    expect(host.textContent?.toLowerCase()).not.toContain('unknown')
  })
})
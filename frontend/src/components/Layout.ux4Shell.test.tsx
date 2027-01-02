// @vitest-environment jsdom
import { act, useEffect, useLayoutEffect } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Layout } from './Layout'
import { clearRawStorageItems, getRawStorageItem, setRawStorageItem } from '@/lib/storage'
import { useUx4CanonicalContext, useUx4CanonicalSelector } from '@/lib/ux4CanonicalContext'
import { parseUx4CanonicalFromSearch } from './layout/ux4ShellCanonical'

const layoutState = vi.hoisted(() => ({ isDesktop: true, unreadAlerts: 0, activePipelineId: null as string | null, hasUpdate: false, analysisMenus: [] as { id: string; label: string }[], matrixCaps: [] as { id: string; label: string; desc: string; field: null; default: string; tf_tier: string; tf_available: boolean; usable: boolean; current: string; current_display: string; effective: string }[] }))
const outletLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

vi.mock('@/lib/useMediaQuery', () => ({ useIsDesktop: () => layoutState.isDesktop }))
vi.mock('@/lib/useQuoteStream', () => ({
  useQuoteStream: () => undefined,
  useQuoteStreamStatus: () => 'connected',
  useQuoteStreamDataStatus: () => 'fresh',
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
  useCapabilityMatrix: () => ({ data: { capabilities: layoutState.matrixCaps } }),
  useSettings: () => ({ data: { onboarding_completed: true, ai_configured: true, ai_model: 'test' } }),
  usePreferences: () => ({ data: { nav_order: [], nav_hidden: [], watchlist_groups_in_nav: false, realtime_quotes_enabled: false } }),
  useQuoteStatus: () => ({ data: { running: false, is_trading_hours: false, paused: false, mode: 'none' } }),
  useVersion: () => ({ data: { version: 'test' } }),
}))
vi.mock('@/lib/useSharedMutations', () => ({
  useToggleRealtimeQuotes: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/monitorBadge', () => ({
  setCurrentTotal: vi.fn(),
  useUnreadAlerts: () => layoutState.unreadAlerts,
}))
vi.mock('@/lib/updateCheck', () => ({
  useUpdateCheck: () => ({ status: layoutState.hasUpdate ? 'found' : 'idle', hasUpdate: layoutState.hasUpdate, check: vi.fn(), info: layoutState.hasUpdate ? { latest: 'v9.9.9' } : null }),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      dataSources: async () => ({ sources: [] }),
      analysisMenus: async () => ({ items: layoutState.analysisMenus }),
      watchlistGroups: async () => ({ groups: [] }),
      watchlistList: async () => ({ symbols: [] }),
      watchlistEnriched: async () => ({ rows: [] }),
      pipelineJobs: async () => ({ active_id: layoutState.activePipelineId }),
      indexQuotes: async () => ({ rows: [] }),
      alertsList: async () => ({ total: 0, items: [] }),
      quoteStatus: async () => ({ running: false }),
    },
  }
})

let host: HTMLDivElement
let root: Root
let qc: QueryClient

function ChildWorkspaceSimulator() {
  const { commitCanonicalContext } = useUx4CanonicalContext()
  useLayoutEffect(() => {
    commitCanonicalContext({
      route: '/stock-analysis',
      symbol: '600519.SH',
      asOf: '2026-12-31',
      dataStatus: 'fresh',
      sourceSnapshotHash: 'child-hash-fresh',
    })
  }, [commitCanonicalContext])
  return null
}

function ProbePage({ label }: { label: string }) {
  useEffect(() => {
    outletLifecycle.mounts += 1
    return () => { outletLifecycle.unmounts += 1 }
  }, [])
  const loc = useLocation()
  const navigate = useNavigate()
  const { commitCanonicalContext } = useUx4CanonicalContext()
  const shortcutSuppressed = useUx4CanonicalSelector(s => s.shortcutSuppressed)
  const symbol = useUx4CanonicalSelector(s => s.symbol)
  const hash = useUx4CanonicalSelector(s => s.sourceSnapshotHash)
  const dataStatus = useUx4CanonicalSelector(s => s.dataStatus)
  const shareMode = useUx4CanonicalSelector(s => s.shareAsofMode)
  const strictPit = useUx4CanonicalSelector(s => s.strictPit)
  const step1 = useUx4CanonicalSelector(s => s.decisionSteps.step1Confirmed)
  const asOf = useUx4CanonicalSelector(s => s.asOf)
  const adjustment = useUx4CanonicalSelector(s => s.adjustment)
  const simulateChild = loc.pathname === '/stock-analysis' && new URLSearchParams(loc.search).get('child_sim') === '1'
  return (
    <div data-testid="probe-page" data-label={label}>
      <span>{label}:{loc.pathname}{loc.search}</span>
      <span data-testid="ctx-shortcut">{String(shortcutSuppressed)}</span>
      <span data-testid="ctx-symbol">{symbol ?? 'NULL'}</span>
      <span data-testid="ctx-hash">{hash ?? 'NULL'}</span>
      <span data-testid="ctx-data-status">{dataStatus}</span>
      <span data-testid="ctx-share-mode">{shareMode}</span>
      <span data-testid="ctx-strict-pit">{String(strictPit)}</span>
      <span data-testid="ctx-step1">{String(step1)}</span>
      <span data-testid="ctx-as-of">{asOf ?? 'NULL'}</span>
      <span data-testid="ctx-adjustment">{adjustment}</span>
      {simulateChild && <ChildWorkspaceSimulator />}
      <button
        type="button"
        data-testid="go-watchlist"
        onClick={() => navigate('/watchlist?ux_preview=1')}
      >
        去自选
      </button>
      <button
        type="button"
        data-testid="commit-canonical"
        onClick={() => commitCanonicalContext({
          symbol: '000002.SZ',
          asOf: '2026-12-31',
          adjustment: 'forward',
          shareAsofMode: 'strict_pit',
          sourceSnapshotHash: 'abc12345deadbeef',
          dataStatus: 'fresh',
          decisionSteps: { step1Confirmed: true, step2Confirmed: true, step3Acknowledged: true },
        })}
      >
        提交上下文
      </button>
      <button type="button" data-testid="commit-forensic" onClick={() => commitCanonicalContext({
        symbol: '000001.SZ', sourceSnapshotHash: 'abc', dataStatus: 'fresh', decisionSteps: { step1Confirmed: true },
      })}>提交旧血缘</button>
      <button type="button" data-testid="commit-old-hash" onClick={() => commitCanonicalContext({
        sourceSnapshotHash: 'old-hash-001', dataStatus: 'fresh', decisionSteps: { step1Confirmed: true },
      })}>提交旧哈希</button>
      <button type="button" data-testid="commit-workspace-override" onClick={() => commitCanonicalContext({
        symbol: '000002.SZ', shareAsofMode: 'strict_pit', strictPit: true,
      })}>提交页面口径</button>
      <button type="button" data-testid="go-help" onClick={() => navigate('/help?ux_preview=1')}>去帮助</button>
      <button type="button" data-testid="go-symbol-2" onClick={() => navigate('/stock-analysis?ux_preview=1&symbol=000002.SZ')}>切标的2</button>
      <button type="button" data-testid="go-stock-child" onClick={() => navigate('/stock-analysis?ux_preview=1&child_sim=1')}>去图表子提交</button>
      <button type="button" data-testid="go-stock-child-urlsym" onClick={() => navigate('/stock-analysis?ux_preview=1&child_sim=1&symbol=600519.SH')}>去图表子提交带URL标的</button>
      <button type="button" data-testid="go-help-full" onClick={() => navigate('/help?ux_preview=1&symbol=600000.SH&as_of=2026-12-30&share_asof_mode=strict_pit&adjustment=forward')}>去完整help参数</button>
      <button type="button" data-testid="go-help-short" onClick={() => navigate('/help?ux_preview=1&symbol=600000.SH')}>去精简help参数</button>
      <button type="button" data-testid="nav-back" onClick={() => navigate(-1)}>后退</button>
      <button type="button" data-testid="nav-fwd" onClick={() => navigate(1)}>前进</button>
      <button type="button" data-testid="set-step1-only" onClick={() => commitCanonicalContext({ decisionSteps: { step1Confirmed: true } })}>仅置第一步true</button>
    </div>
  )
}

function renderLayout(initialEntry: string, remount = false) {
  if (remount) {
    act(() => root.unmount())
    root = createRoot(host)
  }
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route index element={<ProbePage label="home" />} />
              <Route path="watchlist" element={<ProbePage label="watchlist" />} />
              <Route path="stock-picker" element={<ProbePage label="stock-picker" />} />
              <Route path="stock-analysis" element={<ProbePage label="stock-analysis" />} />
              <Route path="help" element={<ProbePage label="help" />} />
              <Route path="*" element={<ProbePage label="wildcard" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

function btnByAria(label: string): HTMLButtonElement {
  const el = Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === label)
  expect(el, `button[aria-label="${label}"] should exist`).toBeTruthy()
  return el as HTMLButtonElement
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`)
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  layoutState.isDesktop = true
  outletLifecycle.mounts = 0
  outletLifecycle.unmounts = 0
  layoutState.unreadAlerts = 0
  layoutState.activePipelineId = null
  layoutState.hasUpdate = false
  layoutState.analysisMenus = []
  layoutState.matrixCaps = []
  window.innerWidth = 1440
  clearRawStorageItems()
  window.sessionStorage.clear()
  document.documentElement.classList.add('dark')
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('#la-overlay-root').forEach(el => el.remove())
  document.documentElement.classList.add('dark')
  window.innerWidth = 1440
  clearRawStorageItems()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PR-UX4-5 v1.1-merged 三栏新壳与物理四零', () => {
  it('默认 OFF：0 顶栏、0 右侧检查器、0 研究锚、0 data-la-theme/data-ux4-shell、0 存储写入、Ctrl+K 不弹面板、html.dark 不变', () => {
    const storageSet = vi.spyOn(Storage.prototype, 'setItem')
    renderLayout('/stock-picker')
    expect(byTestId('la-top-status-bar')).toBeNull()
    expect(byTestId('ux-right-inspector-rail')).toBeNull()
    expect(byTestId('ux4-research-anchor')).toBeNull()
    expect(byTestId('ux-preview-control-popover')).toBeNull()
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(document.querySelector('[data-ux4-shell]')).toBeNull()
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.sessionStorage.length).toBe(0)
    expect(storageSet).not.toHaveBeenCalled()

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })) })
    expect(byTestId('ux-command-palette')).toBeNull()
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('?ux_preview=1 桌面 1440：44px 顶栏、204px 左轨 + 研究上下文微锚、256px 检查器与 URL canonical 字段同帧同步', () => {
    renderLayout('/stock-picker?ux_preview=1&symbol=600519.SH&as_of=2026-12-30&share_asof_mode=strict_pit&adjustment=forward&strict_pit=1')
    expect(document.querySelectorAll('[data-testid="la-top-status-bar"]').length).toBe(1)
    expect(byTestId('ux-preview-topbar')).not.toBeNull()
    expect(byTestId('la-topbar-workspace')?.textContent).toBe('选股')
    expect(document.querySelector('.la-ux4-topbar')).not.toBeNull()

    const shell = document.querySelector<HTMLElement>('[data-ux4-shell="true"]')
    expect(shell?.style.gridTemplateColumns).toBe('204px minmax(0, 1fr) 256px')
    const anchor = byTestId('ux4-research-anchor')
    expect(anchor?.textContent).toBe('研究上下文 · UX 5/5 · v1.1-merged')
    expect(anchor?.closest('aside')).not.toBeNull()
    expect(anchor?.classList.contains('ux5-research-anchor')).toBe(true)
    expect(anchor?.textContent).toContain('v1.1-merged')

    const rail = byTestId('ux-right-inspector-rail')
    expect(rail?.textContent).toContain('600519.SH')
    expect(rail?.textContent).toContain('2026-12-30')
    expect(rail?.textContent).toContain('前复权')
    expect(rail?.textContent).toContain('严格时点')
    expect(byTestId('ux4-inspector-data-status')?.textContent).toContain('data_status')
    expect(byTestId('ux4-probe-route')?.textContent).toBe('/stock-picker')
    expect(byTestId('ux4-probe-theme')?.textContent).toBe('dark')
    expect(byTestId('ux4-probe-shortcut')?.textContent).toBe('false')
    expect(byTestId('ux4-inspector-steps')?.textContent).toContain('0 自动下单')
  })

  it('URL 非法口径参数安全回落默认/空值，不写脏数据进上下文', () => {
    renderLayout('/?ux_preview=1&symbol=%20bad%20symbol&as_of=2026-02-31&share_asof_mode=bogus&adjustment=hfq&strict_pit=yes')
    const parsed = parseUx4CanonicalFromSearch('?as_of=2026-02-31&share_asof_mode=bogus&adjustment=hfq&strict_pit=yes')
    expect(parsed).toEqual({ symbol: null, asOf: null, shareAsofMode: 'display_compat', adjustment: 'none', strictPit: false })
    expect(parseUx4CanonicalFromSearch('?share_asof_mode=strict_pit&strict_pit=0').strictPit).toBe(false)
    const rail = byTestId('ux-right-inspector-rail')
    expect(rail?.textContent).not.toContain('2026-02-31')
    expect(rail?.textContent).toContain('展示兼容')
    expect(rail?.textContent).toContain('不复权')
  })

  it('切换深浅主题、收起/展开检查器、打开/关闭体验控制台均 0 重挂载 Outlet 且 shortcutSuppressed 联动、Esc 归还焦点', () => {
    setRawStorageItem('tf-theme', 'dark')
    renderLayout('/?ux_preview=1')
    expect(outletLifecycle.mounts).toBe(1)

    act(() => btnByAria('切换到浅色主题').click())
    expect(document.querySelector('[data-la-shell="true"]')?.getAttribute('data-la-theme')).toBe('light')
    expect(byTestId('ux4-probe-theme')?.textContent).toBe('light')

    const gridColsExpanded = (document.querySelector('[data-ux4-shell="true"]') as HTMLElement).style.gridTemplateColumns
    expect(gridColsExpanded).toContain('256px')
    act(() => btnByAria('收起血缘检查器').click())
    expect(byTestId('ux-right-inspector-rail')).toBeNull()
    const gridColsCollapsed = (document.querySelector('[data-ux4-shell="true"]') as HTMLElement).style.gridTemplateColumns
    expect(gridColsCollapsed).not.toContain('256px')
    expect(gridColsExpanded.replace(' 256px', '')).toBe(gridColsCollapsed)

    act(() => btnByAria('展开血缘检查器').click())
    expect(byTestId('ux-right-inspector-rail')).not.toBeNull()

    act(() => btnByAria('体验控制台').click())
    expect(byTestId('ux-preview-control-popover')).not.toBeNull()
    expect(byTestId('ux4-probe-shortcut')?.textContent).toBe('true')
    expect(byTestId('ctx-shortcut')?.textContent).toBe('true')

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(byTestId('ux-preview-control-popover')).toBeNull()
    expect(byTestId('ux4-probe-shortcut')?.textContent).toBe('false')
    expect(document.activeElement).toBe(btnByAria('体验控制台'))
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('命令面板打开态联动 shortcutSuppressed=true，关闭后恢复 false', () => {
    renderLayout('/?ux_preview=1')
    expect(byTestId('ux4-probe-shortcut')?.textContent).toBe('false')
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(byTestId('ux-command-palette')).not.toBeNull()
    expect(byTestId('ux4-probe-shortcut')?.textContent).toBe('true')
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(byTestId('ux-command-palette')).toBeNull()
    expect(byTestId('ux4-probe-shortcut')?.textContent).toBe('false')
    expect(outletLifecycle.mounts).toBe(1)
  })

  it('UxRightInspectorRail 只读 selector 同帧响应 commitCanonicalContext（顶栏数据日与胶囊同步更新）', () => {
    renderLayout('/?ux_preview=1&symbol=600000.SH')
    const railBefore = byTestId('ux-right-inspector-rail')
    expect(railBefore?.textContent).toContain('600000.SH')

    act(() => (byTestId('commit-canonical') as HTMLButtonElement).click())
    const railAfter = byTestId('ux-right-inspector-rail')
    expect(railAfter?.textContent).toContain('000002.SZ')
    expect(railAfter?.textContent).toContain('2026-12-31')
    expect(railAfter?.textContent).toContain('abc12345deadbeef')
    expect(byTestId('ux4-inspector-data-status')?.textContent).toContain('fresh')
    expect(railAfter?.querySelectorAll('[data-confirmed="true"]').length).toBe(3)
    expect(byTestId('la-top-status-bar')?.textContent).toContain('数据日 2026-12-31')
    expect(byTestId('la-top-status-bar')?.textContent).toContain('新鲜')
    expect(outletLifecycle.mounts).toBe(1)
  })

  it('体验控制台直连 store：显式子开关 OFF 持久化跨切页/刷新/重进 ?ux_preview=1 保持，一键全开恢复', () => {
    renderLayout('/?ux_preview=1')
    act(() => btnByAria('体验控制台').click())
    const themeSwitch = () => document.querySelector<HTMLButtonElement>('[data-testid="ux4-switch-ux1bTheme"]')!
    expect(themeSwitch().getAttribute('aria-checked')).toBe('true')

    act(() => themeSwitch().click())
    expect(themeSwitch().getAttribute('aria-checked')).toBe('false')
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(getRawStorageItem('tf-ux-1b-theme')).toBe('0')
    const versioned = JSON.parse(getRawStorageItem('la-ux4-preview-prefs') ?? '{}') as Record<string, unknown>
    expect(versioned.schema).toBe('la-ux4-preview-prefs')
    expect(versioned.version).toBe(1)
    expect((versioned.overrides as Record<string, unknown>).ux1bTheme).toBe(false)

    // 切页仍保持 OFF（顶栏因 master 仍 ON 而保留）
    act(() => (byTestId('go-watchlist') as HTMLButtonElement).click())
    expect(byTestId('probe-page')?.getAttribute('data-label')).toBe('watchlist')
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(themeSwitch().getAttribute('aria-checked')).toBe('false')

    // 模拟整页刷新并再次进入 ?ux_preview=1：显式 OFF 不被种子覆盖
    clearSessionPreviewOnly()
    renderLayout('/stock-picker?ux_preview=1', true)
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    act(() => btnByAria('体验控制台').click())
    expect(themeSwitch().getAttribute('aria-checked')).toBe('false')

    const mountsBeforeEnableAll = outletLifecycle.mounts
    const unmountsBeforeEnableAll = outletLifecycle.unmounts
    act(() => (document.querySelector('[data-testid="ux4-preview-enable-all"]') as HTMLButtonElement).click())
    for (const key of ['master', 'ux1bTheme', 'ux1cChartWorkspace', 'ux2DecisionDrawer', 'ux3Cockpit']) {
      expect(document.querySelector(`[data-testid="ux4-switch-${key}"]`)?.getAttribute('aria-checked')).toBe('true')
    }
    expect(document.querySelector('[data-la-theme]')?.getAttribute('data-la-theme')).toBe('dark')
    expect(outletLifecycle.mounts).toBe(mountsBeforeEnableAll)
    expect(outletLifecycle.unmounts).toBe(unmountsBeforeEnableAll)
  })

  it('light 模式移除 html.dark、不篡改 tf-theme；一键回滚经典原子清零并精确还原 html.dark 与经典外观', () => {
    setRawStorageItem('tf-theme', 'dark')
    renderLayout('/stock-picker?ux_preview=1&foo=keep')
    expect(document.documentElement.classList.contains('dark')).toBe(true)

    act(() => btnByAria('体验控制台').click())
    // 先落一条显式子开关 OFF 覆盖，确保回滚测试对「不清子开关覆盖」变异敏感
    act(() => (document.querySelector('[data-testid="ux4-switch-ux3Cockpit"]') as HTMLButtonElement).click())
    expect(getRawStorageItem('tf-ux-3-cockpit-briefing')).toBe('0')
    act(() => btnByAria('体验控制台浅色主题').click())
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(document.querySelector('[data-la-shell="true"]')?.getAttribute('data-la-theme')).toBe('light')
    expect(getRawStorageItem('tf-theme')).toBe('dark')

    act(() => (document.querySelector('[data-testid="ux4-preview-rollback"]') as HTMLButtonElement).click())
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(getRawStorageItem('tf-theme')).toBe('dark')
    expect(byTestId('ux-preview-control-popover')).toBeNull()
    expect(byTestId('la-top-status-bar')).toBeNull()
    expect(byTestId('ux-right-inspector-rail')).toBeNull()
    expect(byTestId('ux4-research-anchor')).toBeNull()
    expect(document.querySelector('[data-la-theme]')).toBeNull()
    expect(byTestId('probe-page')?.textContent).not.toContain('ux_preview')
    expect(byTestId('probe-page')?.textContent).toContain('foo=keep')
    expect(getRawStorageItem('tf-ux-master-preview')).toBe('0')
    for (const k of ['tf-ux-1b-theme', 'tf-ui-v9-chart-workspace', 'tf-ux-2-decision-drawer', 'tf-ux-3-cockpit-briefing']) {
      expect(getRawStorageItem(k)).toBeNull()
    }
    expect(window.sessionStorage.getItem('tf-ux-master-preview-tab-preview')).toBeNull()
    expect(window.sessionStorage.getItem('tf-ux-1b-theme')).toBeNull()
    expect(outletLifecycle.mounts).toBe(1)
    expect(outletLifecycle.unmounts).toBe(0)

    // 关闭预览后 Ctrl+K 不再打开命令面板
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })) })
    expect(byTestId('ux-command-palette')).toBeNull()
  })

  it('经典原本无 html.dark（tf-theme=light）时：light 预览切换与卸载后仍精确保持无 dark，不乱加 dark 类', () => {
    document.documentElement.classList.remove('dark')
    setRawStorageItem('tf-theme', 'light')
    renderLayout('/?ux_preview=1&ux_theme=1')
    act(() => btnByAria('切换到浅色主题').click())
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    act(() => root.unmount())
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(getRawStorageItem('tf-theme')).toBe('light')
    // 重建 root 供 afterEach 安全卸载
    root = createRoot(host)
  })

  it('视口自适应：>=1280 默认展开，<=1180 / 720（200% zoom 等效宽度）/ 375 移动端自动收起不挤压主区', () => {
    window.innerWidth = 1180
    renderLayout('/?ux_preview=1')
    expect(byTestId('ux-right-inspector-rail')).toBeNull()
    expect((document.querySelector('[data-ux4-shell="true"]') as HTMLElement).style.gridTemplateColumns).not.toContain('256px')

    act(() => {
      window.innerWidth = 1440
      window.dispatchEvent(new Event('resize'))
    })
    expect(byTestId('ux-right-inspector-rail')).not.toBeNull()

    act(() => {
      window.innerWidth = 720
      window.dispatchEvent(new Event('resize'))
    })
    expect(byTestId('ux-right-inspector-rail')).toBeNull()

    window.innerWidth = 375
    layoutState.isDesktop = false
    renderLayout('/?ux_preview=1', true)
    expect(byTestId('ux-right-inspector-rail')).toBeNull()
    expect((document.querySelector('[data-ux4-shell="true"]') as HTMLElement).style.gridTemplateColumns).toBe('minmax(0, 1fr)')
    expect(byTestId('la-top-status-bar')).not.toBeNull()
    // 打开移动端抽屉联动 shortcutSuppressed
    const burger = document.querySelector<HTMLButtonElement>('button[title="打开菜单"]')!
    act(() => burger.click())
    expect(byTestId('ctx-shortcut')?.textContent).toBe('true')
  })

  it('P2-2① 跨路由切换：探针提交 symbol/旧哈希/fresh/step1 后切到 /help 同事务清零旧血缘', () => {
    renderLayout('/stock-analysis?ux_preview=1')
    act(() => (byTestId('commit-forensic') as HTMLButtonElement).click())
    expect(byTestId('ctx-symbol')?.textContent).toBe('000001.SZ')
    expect(byTestId('ctx-hash')?.textContent).toBe('abc')
    expect(byTestId('ctx-data-status')?.textContent).toBe('fresh')
    expect(byTestId('ctx-step1')?.textContent).toBe('true')

    act(() => (byTestId('go-help') as HTMLButtonElement).click())
    expect(byTestId('probe-page')?.getAttribute('data-label')).toBe('help')
    expect(byTestId('ctx-symbol')?.textContent).toBe('NULL')
    expect(byTestId('ctx-hash')?.textContent).toBe('NULL')
    expect(byTestId('ctx-data-status')?.textContent).toBe('unavailable')
    expect(byTestId('ctx-step1')?.textContent).toBe('false')
    expect(outletLifecycle.unmounts).toBe(0)
  })

  it('P2-2② 同路由切 URL 标的：?symbol=000001.SZ → 000002.SZ 清零旧哈希/状态/步骤并更新标的', () => {
    renderLayout('/stock-analysis?ux_preview=1&symbol=000001.SZ')
    expect(byTestId('ctx-symbol')?.textContent).toBe('000001.SZ')
    act(() => (byTestId('commit-old-hash') as HTMLButtonElement).click())
    expect(byTestId('ctx-hash')?.textContent).toBe('old-hash-001')
    expect(byTestId('ctx-data-status')?.textContent).toBe('fresh')

    act(() => (byTestId('go-symbol-2') as HTMLButtonElement).click())
    expect(byTestId('ctx-symbol')?.textContent).toBe('000002.SZ')
    expect(byTestId('ctx-hash')?.textContent).toBe('NULL')
    expect(byTestId('ctx-data-status')?.textContent).toBe('unavailable')
    expect(byTestId('ctx-step1')?.textContent).toBe('false')
  })

  it('P2-2③ 子组件 useLayoutEffect 同帧先提交新路由血缘时，父同步保留其 hash/dataStatus/symbol 不覆写', () => {
    renderLayout('/help?ux_preview=1')
    // URL 不带 symbol，子组件 useLayoutEffect 提交 route/symbol/fresh/hash
    act(() => (byTestId('go-stock-child') as HTMLButtonElement).click())
    expect(byTestId('probe-page')?.getAttribute('data-label')).toBe('stock-analysis')
    expect(byTestId('ctx-symbol')?.textContent).toBe('600519.SH')
    expect(byTestId('ctx-data-status')?.textContent).toBe('fresh')
    expect(byTestId('ctx-hash')?.textContent).toBe('child-hash-fresh')

    // 变体：URL 显式带一致 symbol 时也不覆写子组件 hash/dataStatus
    renderLayout('/help?ux_preview=1', true)
    act(() => (byTestId('go-stock-child-urlsym') as HTMLButtonElement).click())
    expect(byTestId('ctx-symbol')?.textContent).toBe('600519.SH')
    expect(byTestId('ctx-data-status')?.textContent).toBe('fresh')
    expect(byTestId('ctx-hash')?.textContent).toBe('child-hash-fresh')
  })

  it('P3-1 打开/关闭体验控制台只切 shortcutSuppressed，绝不把页面提交覆盖回 URL 默认值', () => {
    renderLayout('/stock-picker?ux_preview=1')
    act(() => (byTestId('commit-workspace-override') as HTMLButtonElement).click())
    expect(byTestId('ctx-symbol')?.textContent).toBe('000002.SZ')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('strict_pit')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')
    expect(byTestId('ctx-shortcut')?.textContent).toBe('false')

    act(() => btnByAria('体验控制台').click())
    expect(byTestId('ctx-shortcut')?.textContent).toBe('true')
    expect(byTestId('ctx-symbol')?.textContent).toBe('000002.SZ')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('strict_pit')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(byTestId('ctx-shortcut')?.textContent).toBe('false')
    expect(byTestId('ctx-symbol')?.textContent).toBe('000002.SZ')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('strict_pit')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')
  })

  it('P3-4① strict_pit=1 与 share_asof_mode=strict_pit 均明确派生 strictPit=true（纯解析与 Layout 上下文双断言）', () => {
    expect(parseUx4CanonicalFromSearch('?ux_preview=1&strict_pit=1').strictPit).toBe(true)
    expect(parseUx4CanonicalFromSearch('?ux_preview=1&share_asof_mode=strict_pit').strictPit).toBe(true)

    renderLayout('/?ux_preview=1&strict_pit=1')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')
    renderLayout('/?ux_preview=1&share_asof_mode=strict_pit', true)
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')
  })

  it('P3-4② ux4Shell.css 浅色告警选择器存在且精确映射 --la-risk-warn-text（改为 red 必红）', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/components/layout/ux4Shell.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    const selector = '.la-ux4-shell[data-la-theme="light"] .dark\\:text-amber-400'
    const selectorIndex = css.indexOf(selector)
    expect(selectorIndex).toBeGreaterThanOrEqual(0)
    const openBrace = css.indexOf('{', selectorIndex)
    const closeBrace = css.indexOf('}', openBrace)
    expect(openBrace).toBeGreaterThan(selectorIndex)
    expect(closeBrace).toBeGreaterThan(openBrace)
    const block = css.slice(openBrace + 1, closeBrace)
    expect(block).toContain('color: var(--la-risk-warn-text')
    expect(block).not.toContain('color: red')

    const hostEl = document.createElement('div')
    hostEl.setAttribute('class', 'la-ux4-shell')
    hostEl.setAttribute('data-la-theme', 'light')
    const warn = document.createElement('p')
    warn.setAttribute('class', 'dark:text-amber-400')
    hostEl.appendChild(warn)
    expect(warn.matches(selector)).toBe(true)
  })

  it('P3-3① 控制台内关闭/开启新视觉主题切换宿主场景：弹层存活且焦点不落到 BODY', () => {
    renderLayout('/?ux_preview=1')
    act(() => btnByAria('体验控制台').click())
    expect(byTestId('ux-preview-control-popover')).not.toBeNull()

    const themeSwitch = document.querySelector<HTMLButtonElement>('[data-testid="ux4-switch-ux1bTheme"]')!
    act(() => themeSwitch.click())
    expect(document.querySelector('[data-ux4-shell="true"]')?.hasAttribute('data-la-theme')).toBe(false)
    expect(byTestId('ux-preview-control-popover')).not.toBeNull()
    expect(document.activeElement).not.toBe(document.body)

    act(() => (document.querySelector('[data-testid="ux4-switch-ux1bTheme"]') as HTMLButtonElement).click())
    expect(byTestId('ux-preview-control-popover')).not.toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('P3-3② 点击外部空白区关闭归还焦点到触发按钮；点击外部可聚焦按钮不抢焦点', async () => {
    renderLayout('/?ux_preview=1')
    const blank = document.createElement('div')
    blank.setAttribute('data-testid', 'outside-blank')
    blank.style.cssText = 'position:fixed;left:0;bottom:0;width:40px;height:40px;'
    document.body.appendChild(blank)
    const outsideBtn = document.createElement('button')
    outsideBtn.type = 'button'
    outsideBtn.textContent = '外部按钮'
    outsideBtn.style.cssText = 'position:fixed;right:0;bottom:0;'
    document.body.appendChild(outsideBtn)

    try {
      act(() => btnByAria('体验控制台').click())
      expect(byTestId('ux-preview-control-popover')).not.toBeNull()
      await act(async () => {
        blank.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        ;(document.activeElement as HTMLElement | null)?.blur()
        document.body.focus()
        blank.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
        blank.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await new Promise(resolvePromise => setTimeout(resolvePromise, 80))
      })
      expect(byTestId('ux-preview-control-popover')).toBeNull()
      expect(document.activeElement).toBe(btnByAria('体验控制台'))

      act(() => btnByAria('体验控制台').click())
      expect(byTestId('ux-preview-control-popover')).not.toBeNull()
      await act(async () => {
        outsideBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        outsideBtn.focus()
        outsideBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
        outsideBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await new Promise(resolvePromise => setTimeout(resolvePromise, 80))
      })
      expect(byTestId('ux-preview-control-popover')).toBeNull()
      expect(document.activeElement).toBe(outsideBtn)
    } finally {
      blank.remove()
      outsideBtn.remove()
    }
  })

  it('R3 P3-1 点击外部按钮内 SVG/path 图标子节点时不抢焦点，焦点留在外部按钮而非控制台触发器', async () => {
    renderLayout('/?ux_preview=1')
    const extBtn = document.createElement('button')
    extBtn.type = 'button'
    extBtn.setAttribute('aria-label', '外部SVG图标按钮')
    extBtn.innerHTML = '<svg viewBox="0 0 16 16"><path d="M2 2h12v12H2z" /></svg>'
    document.body.appendChild(extBtn)
    const svgEl = extBtn.querySelector('svg')!
    const pathEl = extBtn.querySelector('path')!

    try {
      for (const target of [svgEl, pathEl]) {
        act(() => btnByAria('体验控制台').click())
        expect(byTestId('ux-preview-control-popover')).not.toBeNull()
        await act(async () => {
          target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
          extBtn.focus()
          target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
          target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
          await new Promise(resolvePromise => setTimeout(resolvePromise, 80))
        })
        expect(byTestId('ux-preview-control-popover')).toBeNull()
        expect(document.activeElement).toBe(extBtn)
        expect(document.activeElement).not.toBe(btnByAria('体验控制台'))
      }
    } finally {
      extBtn.remove()
    }
  })

  it('R3 P3-2 同路由删除非 symbol URL 参数时精确恢复默认，后退/前进亦正确回放（含 symbol 不变）', () => {
    renderLayout('/help?ux_preview=1')
    act(() => (byTestId('go-help-full') as HTMLButtonElement).click())
    expect(byTestId('ctx-symbol')?.textContent).toBe('600000.SH')
    expect(byTestId('ctx-as-of')?.textContent).toBe('2026-12-30')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('strict_pit')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')
    expect(byTestId('ctx-adjustment')?.textContent).toBe('forward')

    act(() => (byTestId('go-help-short') as HTMLButtonElement).click())
    expect(byTestId('probe-page')?.textContent).toContain('/help')
    expect(byTestId('ctx-symbol')?.textContent).toBe('600000.SH')
    expect(byTestId('ctx-as-of')?.textContent).toBe('NULL')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('display_compat')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('false')
    expect(byTestId('ctx-adjustment')?.textContent).toBe('none')

    act(() => (byTestId('nav-back') as HTMLButtonElement).click())
    expect(byTestId('ctx-as-of')?.textContent).toBe('2026-12-30')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('strict_pit')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('true')
    expect(byTestId('ctx-adjustment')?.textContent).toBe('forward')

    act(() => (byTestId('nav-fwd') as HTMLButtonElement).click())
    expect(byTestId('ctx-as-of')?.textContent).toBe('NULL')
    expect(byTestId('ctx-share-mode')?.textContent).toBe('display_compat')
    expect(byTestId('ctx-strict-pit')?.textContent).toBe('false')
    expect(byTestId('ctx-adjustment')?.textContent).toBe('none')
  })

  it('R3 P3-3 跨路由 scope 变化即使子组件 useLayoutEffect 先提交新血缘也重置 decisionSteps，同 scope 重提交不重置', () => {
    renderLayout('/help?ux_preview=1')
    act(() => (byTestId('set-step1-only') as HTMLButtonElement).click())
    expect(byTestId('ctx-step1')?.textContent).toBe('true')

    act(() => (byTestId('go-stock-child') as HTMLButtonElement).click())
    // 子组件 useLayoutEffect 提交了 dataStatus/hash/symbol/route，父同步保留这些但重置 decisionSteps
    expect(byTestId('ctx-symbol')?.textContent).toBe('600519.SH')
    expect(byTestId('ctx-data-status')?.textContent).toBe('fresh')
    expect(byTestId('ctx-hash')?.textContent).toBe('child-hash-fresh')
    expect(byTestId('ctx-step1')?.textContent).toBe('false')

    // 同一 (route, symbol) 内重新提交 step1 并开关浮层（或重渲染），不应被反复清掉
    act(() => (byTestId('set-step1-only') as HTMLButtonElement).click())
    act(() => btnByAria('体验控制台').click())
    expect(byTestId('ctx-step1')?.textContent).toBe('true')
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(byTestId('ctx-step1')?.textContent).toBe('true')
  })
})


describe('PR-UX5-1 包 A：左轨信息架构、上下 Chrome 瘦身与经典零回归', () => {
  it('默认态：16 primary + 2 条件项 + 1 DSA 单入口；无树底切回经典/15 DSA 子项；底栏为 3 联工具且无 ThemeToggle', () => {
    renderLayout('/?ux_preview=1')
    const tree = byTestId('ux-scene-nav')!
    expect(tree.querySelectorAll('a[data-ux-tier="primary"]')).toHaveLength(16)
    expect(tree.querySelectorAll('a[data-ux-item-to^="/dsa"]')).toHaveLength(1)
    expect(byTestId('ux5-dsa-entry')?.textContent).toContain('DSA 决策助手')
    expect(tree.querySelector('a[data-ux-item-to="/regime"]')).toBeNull()
    expect(tree.querySelector('a[data-ux-item-to="/hot-events"]')).toBeNull()
    expect(tree.textContent).not.toContain('切回经典')

    const tools = byTestId('ux5-footer-tools')!
    const hrefs = Array.from(tools.querySelectorAll('a')).map(a => a.getAttribute('href'))
    expect(hrefs).toEqual(['/data', '/settings', '/help'])
    expect(tools.querySelector('button[title*="模式"]')).toBeNull()
  })

  it('顶栏微胶囊与搜索按钮、默认折叠指数卡展开/收起、18px 左轨研究锚复用既有数据与回调', () => {
    renderLayout('/?ux_preview=1')
    const searchBtn = byTestId('ux5-nav-search') as HTMLButtonElement
    expect(searchBtn.textContent).toContain('搜索页面/功能')
    expect(searchBtn.textContent).toContain('⌘K')
    act(() => searchBtn.click())
    expect(byTestId('ux-command-palette')).not.toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(byTestId('ux-command-palette')).toBeNull()

    expect(byTestId('ux5-health-row')).not.toBeNull()
    const expand = byTestId('ux5-quote-expand') as HTMLButtonElement
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelectorAll('.ux5-quote-expanded a').length).toBe(0)
    act(() => expand.click())
    expect(expand.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelectorAll('.ux5-quote-expanded a').length).toBe(4)
    act(() => expand.click())
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelectorAll('.ux5-quote-expanded a').length).toBe(0)
  })

  it('活状态插槽：MonitorBadge 挂 /monitor、/data 同步中/完成勾、/settings 更新红点与版本 tooltip、DSA accessory', async () => {
    layoutState.unreadAlerts = 6
    layoutState.activePipelineId = 'sync-job-1'
    layoutState.hasUpdate = true
    const DsaDot = () => <i data-testid="injected-dsa-dot">ok</i>
    const reg = await import('@/extensions/registry')
    const spy = vi.spyOn(reg, 'getFrontendExtensionNavigation').mockReturnValue([
      { label: 'DSA', icon: () => null, route: { path: '/dsa', component: () => null }, accessory: DsaDot, slots: [] },
    ] as unknown as ReturnType<typeof reg.getFrontendExtensionNavigation>)
    try {
      renderLayout('/?ux_preview=1')
      await vi.waitFor(() => expect(document.querySelector('[data-testid="ux5-data-syncing"]')).not.toBeNull())
      const monitorLink = document.querySelector('a[data-ux-item-to="/monitor"]') as HTMLElement
      expect(monitorLink.textContent).toContain('6')
      expect(byTestId('ux5-update-dot')).not.toBeNull()
      const settingsLink = byTestId('ux5-footer-tools')!.querySelector('a[href="/settings"]') as HTMLAnchorElement
      expect(settingsLink.title).toContain('test')
      expect(settingsLink.title).toContain('v9.9.9')
      // R2 P2-2：预览态绝不挂载 extensionNav 自带 30s 轮询的 accessory，改挂纯只读缓存状态点
      expect(byTestId('ux5-dsa-entry')!.querySelector('[data-testid="injected-dsa-dot"]')).toBeNull()
      const cacheDot = byTestId('ux5-dsa-entry')!.querySelector('[data-testid="ux5-dsa-cache-dot"]') as HTMLElement
      expect(cacheDot).not.toBeNull()
      act(() => { qc.setQueryData(['dsa-status'], { reachable: true }) })
      expect(cacheDot.getAttribute('data-dsa-status')).toBe('reachable')

      layoutState.activePipelineId = null
      await act(async () => { await qc.invalidateQueries() })
      await vi.waitFor(() => expect(byTestId('ux5-data-sync-done')).not.toBeNull())
      expect(document.querySelector('[data-testid="ux5-data-syncing"]')).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('深链自动显现：secondary / contextual / 动态合法 slug 自动展开高亮，DSA 任意 section 唯一入口高亮', async () => {
    layoutState.analysisMenus = [{ id: 'my_page', label: '我的自定义页' }]
    for (const [entry, selector] of [
      ['/financials?ux_preview=1', 'a[data-ux-item-to="/financials"][aria-current="page"]'],
      ['/regime?ux_preview=1', 'a[data-ux-item-to="/regime"][aria-current="page"]'],
      ['/hot-events?ux_preview=1', 'a[data-ux-item-to="/hot-events"][aria-current="page"]'],
      ['/backtest?ux_preview=1', 'a[data-ux-item-to="/backtest?tab=strategy"][aria-current="page"]'],
      ['/factors?ux_preview=1', 'a[data-ux-item-to="/factors?tab=inspect"][aria-current="page"]'],
      ['/analysis/my_page?ux_preview=1', 'a[data-ux-item-to="/analysis/my_page"][aria-current="page"]'],
      ['/dsa?section=etf&ux_preview=1', '[data-testid="ux5-dsa-entry"][aria-current="page"]'],
      ['/dsa?section=invalid&ux_preview=1', '[data-testid="ux5-dsa-entry"][aria-current="page"]'],
    ] as const) {
      renderLayout(entry, true)
      await vi.waitFor(() => expect(document.querySelector(selector), 'entry=' + entry + ' selector=' + selector).not.toBeNull())
    }
  })

  it('包 A 桌面折叠只切 expanded(204px) ↔ hidden(0px)；历史 tf-nav-state="rail" 安全映射为 expanded 且不篡改经典存储键', () => {
    setRawStorageItem('tf-nav-state', 'rail')
    renderLayout('/?ux_preview=1')
    const shell = () => document.querySelector<HTMLElement>('[data-ux4-shell="true"]')!
    expect(shell().style.gridTemplateColumns).toBe('204px minmax(0, 1fr) 256px')
    expect(byTestId('ux-scene-nav')).not.toBeNull()
    expect(byTestId('ux-scene-nav')!.getAttribute('data-collapsed')).toBe('false')
    expect(getRawStorageItem('tf-nav-state')).toBe('rail')

    act(() => (document.querySelector('button[aria-label="收起左侧导航"]') as HTMLButtonElement).click())
    expect(shell().style.gridTemplateColumns).toBe('0px minmax(0, 1fr) 256px')
    expect(byTestId('ux-scene-nav')!.getAttribute('data-collapsed')).toBe('false')
    expect(getRawStorageItem('tf-nav-state')).toBe('hidden')

    const reopen = Array.from(document.querySelectorAll('button')).find(b => b.title === '展开菜单' || b.title === '打开菜单')
    expect(reopen).toBeTruthy()
    act(() => (reopen as HTMLButtonElement).click())
    expect(shell().style.gridTemplateColumns).toBe('204px minmax(0, 1fr) 256px')
  })

  it('经典 OFF 物理四零：无 ux5 品牌头/搜索/微条/三联工具行，经典 ThemeToggle 保留', () => {
    renderLayout('/')
    for (const id of ['ux5-brand-header', 'ux5-health-row', 'ux5-nav-search', 'ux5-quote-bar', 'ux5-footer-tools', 'ux5-dsa-entry']) {
      expect(byTestId(id)).toBeNull()
    }
    expect(document.querySelector('.ux5-scene-tree')).toBeNull()
    expect(byTestId('ux-scene-nav')).toBeNull()
    expect(document.querySelector('button[title="切换到亮色模式"], button[title="切换到暗色模式"]')).not.toBeNull()
  })

  it('预览态健康悬浮卡支持鼠标未聚焦时 Escape 关闭；经典 OFF 悬浮不新增 keydown 监听', () => {
    const hover = (el: HTMLElement) => act(() => { el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    renderLayout('/help?ux_preview=1')
    hover(document.querySelector('a[aria-label^="数据源能力"]') as HTMLElement)
    expect(document.querySelector('div.fixed[class*="-translate-y-1/2"]')).not.toBeNull()
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('div.fixed[class*="-translate-y-1/2"]')).toBeNull()
  })

  it('R2 P3-1：无参 /backtest 与 /factors 自动展开对应「更多」并点亮移动 5 槽 review', async () => {
    renderLayout('/backtest?ux_preview=1')
    await vi.waitFor(() => expect(document.querySelector('a[data-ux-item-to="/backtest?tab=strategy"][aria-current="page"]')).not.toBeNull())
    const moreForReview = document.querySelector('[data-ux-more-for="review"]')
    expect(moreForReview?.getAttribute('aria-expanded')).toBe('true')
    const reviewSlot = document.querySelector('[data-testid="ux-mobile-bottom-nav"] a[data-slot="review"]')
    expect(reviewSlot?.getAttribute('data-active')).toBe('true')

    renderLayout('/factors?ux_preview=1', true)
    await vi.waitFor(() => expect(document.querySelector('a[data-ux-item-to="/factors?tab=inspect"][aria-current="page"]')).not.toBeNull())
    expect(document.querySelector('[data-testid="ux-mobile-bottom-nav"] a[data-slot="review"]')?.getAttribute('data-active')).toBe('true')

    renderLayout('/backtest?tab=robustness&ux_preview=1', true)
    await vi.waitFor(() => expect(document.querySelector('a[data-ux-item-to="/backtest?tab=robustness"][aria-current="page"]')).not.toBeNull())
    expect(document.querySelector('a[data-ux-item-to="/backtest?tab=strategy"]')?.getAttribute('aria-current')).toBeNull()
  })

  it('R2 P3-5：Cmd+K 命令面板接收 Layout analysisMenus，合法动态项可直达、非法项 0 出现', async () => {
    layoutState.analysisMenus = [{ id: 'lay_dyn', label: '布局动态分析页' }, { id: 'bad slug', label: '非法布局动态页' }]
    renderLayout('/?ux_preview=1')
    await vi.waitFor(() => expect(document.querySelector('a[data-ux-item-to="/analysis/lay_dyn"]')).not.toBeNull())
    act(() => { (byTestId('ux5-nav-search') as HTMLButtonElement).click() })
    await vi.waitFor(() => expect(document.querySelector('[data-testid="ux-command-palette"]')).not.toBeNull())
    const opt = document.querySelector('[data-ux-cmd-to="/analysis/lay_dyn"]') as HTMLButtonElement
    expect(opt).not.toBeNull()
    expect(document.querySelectorAll('[data-ux-cmd-to^="/analysis/bad"]')).toHaveLength(0)

    const inputEl = document.querySelector('input[aria-label="搜索页面或功能入口"]') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    act(() => { setter.call(inputEl, '非法布局动态页'); inputEl.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(document.querySelectorAll('[data-ux-cmd-to]').length).toBe(0)
    act(() => { setter.call(inputEl, '布局动态'); inputEl.dispatchEvent(new Event('input', { bubbles: true })) })
    const filtered = Array.from(document.querySelectorAll('[data-ux-cmd-to]')).map(e => e.getAttribute('data-ux-cmd-to'))
    expect(filtered).toEqual(['/analysis/lay_dyn'])
    act(() => { (document.querySelector('[data-ux-cmd-to="/analysis/lay_dyn"]') as HTMLButtonElement).click() })
    await vi.waitFor(() => expect(document.querySelector('[data-testid="ux-command-palette"]')).toBeNull())
  })

  it('R2 P3-2/P3-3 CSS 契约：桌面项与 DSA 行高 28px、移动组按钮与可点项 >=44px、底栏不等宽网格防截断', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '')
    const p0 = strip(readFileSync(resolve(process.cwd(), 'src/components/layout/ux0Preview.css'), 'utf8'))
    const s4 = strip(readFileSync(resolve(process.cwd(), 'src/components/layout/ux4Shell.css'), 'utf8'))
    const blockOf = (css: string, sel: string) => {
      const i = css.indexOf(sel)
      expect(i, `selector ${sel} missing`).toBeGreaterThanOrEqual(0)
      const a = css.indexOf('{', i)
      const b = css.indexOf('}', a)
      return css.slice(a + 1, b)
    }
    const p0n = p0.replace(/\s+/g, ' ')
    const itemBlock = blockOf(p0n, '.ux5-scene-item, .ux5-dsa-entry')
    const decls = itemBlock.split(';').map(s => s.trim())
    expect(decls).toContain('height: 28px')
    expect(decls).toContain('min-height: 28px')
    const mobileIdx = p0n.indexOf('@media (max-width: 767px)')
    expect(mobileIdx).toBeGreaterThanOrEqual(0)
    const mobileCss = p0n.slice(mobileIdx)
    expect(blockOf(mobileCss, '.ux5-scene-group-btn')).toContain('min-height: 44px')
    expect(blockOf(mobileCss, '.ux5-scene-item, .ux5-dsa-entry')).toContain('min-height: 44px')
    expect(blockOf(mobileCss, '.ux5-scene-more-btn')).toContain('min-height: 44px')
    expect(blockOf(s4, '.la-ux4-shell .ux5-footer-tools')).toContain('grid-template-columns:')
    expect(blockOf(s4, '.la-ux4-shell .ux5-footer-tools')).not.toMatch(/grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/)
  })

  it('R2 P2-1：预览态紧凑健康徽标使用紧凑类与短标签，经典 OFF 无 R2 紧凑 DOM 属性', () => {
    layoutState.matrixCaps = ['realtime', 'daily', 'minute', 'adjust', 'finance'].map(id => ({
      id, label: id, desc: '', field: null, default: 'x', tf_tier: '', tf_available: true, usable: true, current: 'x', current_display: 'x', effective: 'x',
    }))
    renderLayout('/')
    expect(byTestId('ux5-ds-count')).toBeNull()
    expect(byTestId('ux5-ai-label')).toBeNull()
    expect(document.querySelector('.ux5-ds-badge, .ux5-ai-badge')).toBeNull()

    renderLayout('/?ux_preview=1', true)
    expect(byTestId('ux5-ds-count')?.textContent).toBe('5/5')
    expect(byTestId('ux5-ai-label')).not.toBeNull()
    expect(document.querySelector('.ux5-health-row a.ux5-ds-badge')).not.toBeNull()
    expect(document.querySelector('.ux5-health-row a.ux5-ai-badge')).not.toBeNull()
  })

  it('经典 OFF 健康悬浮卡展开时不新增 document keydown 监听', () => {
    const spy = vi.spyOn(document, 'addEventListener')
    try {
      renderLayout('/help')
      spy.mockClear()
      act(() => { (document.querySelector('a[aria-label^="数据源能力"]') as HTMLElement).dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
      expect(spy.mock.calls.filter(c => c[0] === 'keydown')).toHaveLength(0)
      expect(document.querySelector('div.fixed[class*="-translate-y-1/2"]')).not.toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

function clearSessionPreviewOnly() {
  window.sessionStorage.clear()
}

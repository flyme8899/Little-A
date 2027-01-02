// @vitest-environment jsdom
import { act, createElement, useMemo } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KVStoreLike } from './uiV9Flags'
import {
  UX4_PREVIEW_PREFS_SCHEMA,
  UX4_PREVIEW_PREFS_STORAGE_KEY,
  UX4_PREVIEW_PREFS_VERSION,
  UX4_SWITCH_LOCAL_KEYS,
  deriveUx4SubSwitchEnabled,
  getUx4PreviewStore,
  parseUx4VersionedPrefs,
  useUx4PreviewControls,
  useUx4PreviewStore,
  useUx4StoreSelector,
} from './ux4PreviewStore'
import { useUxMasterPreviewFlag } from './uxMasterPreviewFlag'
import { useUx1bThemeFlag } from './ux1bThemeFlag'
import { useUx1cChartWorkspaceFlag } from './ux1cChartWorkspaceFlag'
import { useUxDecisionDrawerFlag } from './uxDecisionDrawerFlag'
import { useUx3CockpitFlag } from './ux3CockpitFlag'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const setItem = vi.fn((k: string, v: string) => { data[k] = String(v) })
  const removeItem = vi.fn((k: string) => { delete data[k] })
  const api: KVStoreLike & { removeItem: (k: string) => void } = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem,
    removeItem,
  }
  return { api, data, setItem, removeItem }
}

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
  act(() => { root.unmount() })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
  host.remove()
})

describe('ux4PreviewStore 单一 Store 核心契约（UX-4 规则 1）', () => {
  it('版本化记录强制 schema + version: 1；非法 JSON / 旧版本 / 错 schema / 非布尔覆盖全部安全回落', () => {
    expect(UX4_PREVIEW_PREFS_SCHEMA).toBe('la-ux4-preview-prefs')
    expect(UX4_PREVIEW_PREFS_VERSION).toBe(1)
    expect(parseUx4VersionedPrefs(null)).toBeNull()
    expect(parseUx4VersionedPrefs('{broken')).toBeNull()
    expect(parseUx4VersionedPrefs('{"schema":"la-ux4-preview-prefs","version":2,"overrides":{"ux1bTheme":false}}')).toBeNull()
    expect(parseUx4VersionedPrefs('{"schema":"la-ux4-preview-prefs","version":"1","overrides":{"ux1bTheme":false}}')).toBeNull()
    expect(parseUx4VersionedPrefs('{"schema":"other","version":1,"overrides":{"ux1bTheme":false}}')).toBeNull()
    expect(parseUx4VersionedPrefs('[]')).toBeNull()

    const parsed = parseUx4VersionedPrefs('{"schema":"la-ux4-preview-prefs","version":1,"overrides":{"ux1bTheme":"yes","ux3Cockpit":false,"evil":true},"themeMode":"blue","master":false}')
    expect(parsed).toEqual({
      schema: 'la-ux4-preview-prefs',
      version: 1,
      master: false,
      overrides: { ux3Cockpit: false },
    })

    // 脏版本记录写入 localStore 不崩溃、不劫持派生
    const dirty = makeMemStore({
      [UX4_PREVIEW_PREFS_STORAGE_KEY]: '{"schema":"la-ux4-preview-prefs","version":99,"master":true,"overrides":{"ux1cChartWorkspace":true}}',
    })
    const store = getUx4PreviewStore(dirty.api)
    store.setSearch('/')
    const snap = store.getSnapshot()
    expect(snap.master).toBe(false)
    expect(snap.ux1cChartWorkspace).toBe(false)
  })

  it('默认 OFF（无预览、无覆盖）：5 开关全 false、深浅默认 dark、0 存储写入', () => {
    const mem = makeMemStore()
    const storageSet = vi.spyOn(Storage.prototype, 'setItem')
    const store = getUx4PreviewStore(mem.api)
    store.setSearch('/')
    expect(store.getSnapshot()).toEqual({
      master: false,
      ux1bTheme: false,
      ux1cChartWorkspace: false,
      ux2DecisionDrawer: false,
      ux3Cockpit: false,
      themeMode: 'dark',
      localStorageUnavailable: false,
    })
    expect(mem.setItem).not.toHaveBeenCalled()
    expect(storageSet).not.toHaveBeenCalled()
    storageSet.mockRestore()
  })

  it('优先级严格锁死：显式子 OFF > 显式子 ON > master 种子 > 默认 OFF；纯派生函数与 Store 一致', () => {
    expect(deriveUx4SubSwitchEnabled({ urlOverride: null, localPref: '0', sessionPref: null, masterEnabled: true })).toBe(false)
    expect(deriveUx4SubSwitchEnabled({ urlOverride: null, localPref: '1', sessionPref: null, masterEnabled: false })).toBe(true)
    expect(deriveUx4SubSwitchEnabled({ urlOverride: null, localPref: null, sessionPref: null, masterEnabled: true })).toBe(true)
    expect(deriveUx4SubSwitchEnabled({ urlOverride: null, localPref: null, sessionPref: null, masterEnabled: false })).toBe(false)

    const mem = makeMemStore()
    const store = getUx4PreviewStore(mem.api)
    store.setSearch('/?ux_preview=1')
    store.syncUrlSeed('/?ux_preview=1')
    let snap = store.getSnapshot()
    expect(snap).toMatchObject({ master: true, ux1bTheme: true, ux1cChartWorkspace: true, ux2DecisionDrawer: true, ux3Cockpit: true })
    // URL 绝不强写 localStorage（版本化或既有键均不写）
    expect(mem.setItem).not.toHaveBeenCalled()

    store.setSwitchEnabled('ux1cChartWorkspace', false)
    snap = store.getSnapshot()
    expect(snap.master).toBe(true)
    expect(snap.ux1cChartWorkspace).toBe(false)
    expect(snap.ux1bTheme).toBe(true)
    const persistedRaw = mem.data[UX4_PREVIEW_PREFS_STORAGE_KEY]
    expect(persistedRaw).toBeTruthy()
    expect(JSON.parse(persistedRaw)).toMatchObject({ schema: 'la-ux4-preview-prefs', version: 1, overrides: { ux1cChartWorkspace: false } })

    // master 显式关闭（薄适配层同步剥离 ux_preview 参数后）用户显式子 ON 仍优先
    store.setSwitchEnabled('master', false)
    store.setSearch('/')
    store.setSwitchEnabled('ux3Cockpit', true)
    snap = store.getSnapshot()
    expect(snap.master).toBe(false)
    expect(snap.ux3Cockpit).toBe(true)
    expect(snap.ux2DecisionDrawer).toBe(false)
  })

  it('显式 OFF 跨切页、刷新（session 清空）与重进 ?ux_preview=1 持久保持；切页会话保态不掉预览', () => {
    const mem = makeMemStore()
    const store = getUx4PreviewStore(mem.api)
    store.setSearch('/?ux_preview=1')
    store.syncUrlSeed('/?ux_preview=1')

    // 切页：URL 已无 ux_preview，但 session 保态使预览态不掉
    store.setSearch('/stock-analysis')
    expect(store.getSnapshot().master).toBe(true)
    expect(store.getSnapshot().ux1bTheme).toBe(true)

    // 用户在预览态显式关闭 UX-2 抽屉与 UX-1B 主题
    store.setSwitchEnabled('ux2DecisionDrawer', false)
    store.setSwitchEnabled('ux1bTheme', false)
    expect(store.getSnapshot().ux2DecisionDrawer).toBe(false)

    // 模拟刷新/重开浏览器会话（仅清 session，local 保留）
    window.sessionStorage.clear()
    store.setSearch('/?ux_preview=1')
    store.syncUrlSeed('/?ux_preview=1')
    let snap = store.getSnapshot()
    expect(snap.master).toBe(true)
    expect(snap.ux1cChartWorkspace).toBe(true)
    expect(snap.ux3Cockpit).toBe(true)
    expect(snap.ux2DecisionDrawer).toBe(false)
    expect(snap.ux1bTheme).toBe(false)

    // 模拟全新会话重新挂载同一 KVStoreLike（新 store 包装对象验证不依赖单例内存缓存）
    const wrapped: KVStoreLike = {
      getItem: k => mem.api.getItem(k),
      setItem: (k, v) => mem.api.setItem(k, v),
    }
    const freshStore = getUx4PreviewStore(wrapped)
    freshStore.setSearch('/?ux_preview=1')
    freshStore.syncUrlSeed('/?ux_preview=1')
    snap = freshStore.getSnapshot()
    expect(snap.ux2DecisionDrawer).toBe(false)
    expect(snap.ux1bTheme).toBe(false)
    expect(snap.ux1cChartWorkspace).toBe(true)
  })

  it('深浅模式由单一 Store 持有：仅在主题 ON 时可写，local 成功清 session、写失败回退 session，回滚复位', () => {
    const mem = makeMemStore()
    const store = getUx4PreviewStore(mem.api)
    store.setSearch('/?ux_preview=1')
    store.setThemeMode('light')
    expect(store.getSnapshot().themeMode).toBe('light')

    store.setSwitchEnabled('ux1bTheme', false)
    expect(store.getSnapshot().themeMode).toBe('dark')
    store.setThemeMode('light') // OFF 态忽略模式写入
    expect(store.getSnapshot().themeMode).toBe('dark')

    store.setSwitchEnabled('ux1bTheme', true)
    expect(store.getSnapshot().themeMode).toBe('light')

    store.rollbackToClassic()
    expect(store.getSnapshot()).toMatchObject({
      master: false,
      ux1bTheme: false,
      ux1cChartWorkspace: false,
      ux2DecisionDrawer: false,
      ux3Cockpit: false,
      themeMode: 'dark',
    })
  })

  it('rollbackToClassic 原子清除全部显式覆盖与会话保态、置 master=0、剥离预览参数并立即恢复经典', () => {
    const mem = makeMemStore()
    const store = getUx4PreviewStore(mem.api)
    store.setSearch('/stock-analysis?ux_preview=1&ux_cockpit=1&keep=1#top')
    store.syncUrlSeed('/stock-analysis?ux_preview=1&ux_cockpit=1&keep=1#top')
    store.setSwitchEnabled('ux1cChartWorkspace', false)
    store.setSwitchEnabled('ux3Cockpit', true)
    store.setSwitchEnabled('ux1bTheme', true)
    store.setThemeMode('light')
    window.sessionStorage.setItem('tf-ui-v9-chart-workspace-tab-preview', '1')
    expect(store.getSnapshot().master).toBe(true)

    const stripped = store.rollbackToClassic()
    expect(stripped).toBe('?keep=1')
    const snap = store.getSnapshot()
    expect(snap.master).toBe(false)
    expect(snap.ux1bTheme).toBe(false)
    expect(snap.ux1cChartWorkspace).toBe(false)
    expect(snap.ux2DecisionDrawer).toBe(false)
    expect(snap.ux3Cockpit).toBe(false)
    expect(snap.themeMode).toBe('dark')
    expect(mem.api.getItem(UX4_SWITCH_LOCAL_KEYS.ux1cChartWorkspace)).not.toBe('1')
    expect(mem.api.getItem(UX4_SWITCH_LOCAL_KEYS.ux1cChartWorkspace)).not.toBe('0')
    expect(mem.api.getItem('tf-ux-1b-theme-mode')).toBeNull()
    expect(window.sessionStorage.getItem('tf-ux-master-preview-tab-preview')).toBeNull()
    expect(window.sessionStorage.getItem('tf-ui-v9-chart-workspace-tab-preview')).toBeNull()
    expect(window.sessionStorage.getItem('tf-ux-2-decision-drawer')).toBeNull()
    expect(window.sessionStorage.getItem('tf-ux-3-cockpit-briefing')).toBeNull()

    // 原子通知：订阅者恰好收到 1 次通知且拿到清零后完整快照
    const listener = vi.fn()
    const unsub = store.subscribe(listener)
    store.rollbackToClassic()
    expect(listener).toHaveBeenCalledTimes(1)
    unsub()
  })

  it('5 个薄适配 hook 共享同一单一 Store 与同一 window storage 监听；无关选择器订阅不重渲染', () => {
    const mem = makeMemStore()
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const renders = { themeOnly: 0, cockpit: 0 }

    function Probe() {
      const master = useUxMasterPreviewFlag(mem.api)
      const theme = useUx1bThemeFlag(mem.api)
      const ws = useUx1cChartWorkspaceFlag(mem.api)
      const store = useUx4PreviewStore(mem.api)
      const selectTheme = useMemo(() => (s: { ux1bTheme: boolean }) => s.ux1bTheme, [])
      const isolatedTheme = useUx4StoreSelector(store, selectTheme)
      renders.themeOnly += 1
      void isolatedTheme
      return createElement('output', { 'data-testid': 'all' }, JSON.stringify({
        master: master.enabled,
        theme: theme.enabled,
        ws: ws.enabled,
        mode: theme.mode,
        themeEnabledApi: theme.enableTheme !== null,
      }))
    }

    function SiblingSwitchesProbe() {
      const drawer = useUxDecisionDrawerFlag(mem.api)
      const cockpit = useUx3CockpitFlag(mem.api)
      renders.cockpit += 1
      return createElement('output', { 'data-testid': 'sibling' }, `${drawer.enabled}:${cockpit.enabled}`)
    }

    act(() => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/?ux_preview=1'] }, createElement('div', null, createElement(Probe), createElement(SiblingSwitchesProbe))))
    })
    expect(addSpy.mock.calls.filter(c => c[0] === 'storage')).toHaveLength(1)

    const store = getUx4PreviewStore(mem.api)
    expect(store.getSnapshot().ux2DecisionDrawer).toBe(true)
    expect(host.textContent).toContain('true:true')
    const rendersBefore = renders.themeOnly
    const siblingBefore = renders.cockpit
    act(() => {
      // 只改 cockpit：订阅 master/theme/ws 的 Probe 快照均未变，不应重渲染；订阅 cockpit 的兄弟组件更新
      store.setSwitchEnabled('ux3Cockpit', false)
    })
    expect(store.getSnapshot().ux3Cockpit).toBe(false)
    expect(store.getSnapshot().ux2DecisionDrawer).toBe(true)
    expect(renders.themeOnly).toBe(rendersBefore)
    expect(renders.cockpit).toBe(siblingBefore + 1)
    expect(host.querySelector('[data-testid="sibling"]')!.textContent).toBe('true:false')

    act(() => root.unmount())
    root = createRoot(host)
    expect(removeSpy.mock.calls.some(c => c[0] === 'storage')).toBe(true)
  })

  it('useUx4PreviewControls 一键回滚剥离 URL 预览参数、保留其余 query 并恢复经典', () => {
    const mem = makeMemStore()
    let searchSeen = ''
    function Probe() {
      const controls = useUx4PreviewControls(mem.api)
      const loc = useLocation()
      const navigate = useNavigate()
      void navigate
      searchSeen = loc.search
      return createElement(
        'button',
        { id: 'rollback', type: 'button', onClick: () => controls.rollbackToClassic() },
        `${controls.snapshot.master}:${controls.snapshot.ux1bTheme}`,
      )
    }
    act(() => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/review?ux_preview=1&tab=tech#hash'] }, createElement(Probe)))
    })
    expect(searchSeen).toBe('?ux_preview=1&tab=tech')
    act(() => { (host.querySelector('#rollback') as HTMLButtonElement).click() })
    expect(searchSeen).toBe('?tab=tech')
    expect(host.textContent).toBe('false:false')
  })

  it('localStorage 读写抛异常时安全降级到 sessionStorage 不抛错；跨标签 storage 事件同步翻转', () => {
    const badLocal: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError') },
    }
    const store = getUx4PreviewStore(badLocal)
    store.setSearch('/')
    expect(() => store.setSwitchEnabled('ux3Cockpit', true)).not.toThrow()
    expect(store.getSnapshot().ux3Cockpit).toBe(true)
    expect(window.sessionStorage.getItem('tf-ux-3-cockpit-briefing')).toBe('1')
    expect(store.getSnapshot().localStorageUnavailable).toBe(true)

    const mem = makeMemStore()
    const s2 = getUx4PreviewStore(mem.api)
    s2.setSearch('/')
    const results: boolean[] = []
    const unsub = s2.subscribe(() => { results.push(s2.getSnapshot().ux3Cockpit) })
    act(() => {
      mem.data[UX4_SWITCH_LOCAL_KEYS.ux3Cockpit] = '1'
      window.dispatchEvent(new StorageEvent('storage', { key: UX4_SWITCH_LOCAL_KEYS.ux3Cockpit, newValue: '1' }))
    })
    expect(s2.getSnapshot().ux3Cockpit).toBe(true)
    expect(results.length).toBeGreaterThan(0)
    unsub()
  })
})

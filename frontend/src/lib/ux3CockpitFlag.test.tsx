// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveUx3CockpitEnabled,
  resolveUx3CockpitUrlOverride,
  UX3_COCKPIT_LOCAL_STORAGE_KEY,
  useUx3CockpitFlag,
} from './ux3CockpitFlag'
import type { KVStoreLike } from './uiV9Flags'

function memoryStore(initial: Record<string, string> = {}) {
  const data: Record<string, string> = { ...initial }
  const setSpy = vi.fn((k: string, v: string) => { data[k] = v })
  const store: KVStoreLike = {
    getItem: k => (k in data ? data[k] : null),
    setItem: setSpy,
  }
  return { store, data, setSpy }
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('UX-3 开关纯解析：默认 OFF、显式 0 永久优先、预览不隐式开启', () => {
  it('默认严格 false；URL 覆盖与任意显式 0 优先矩阵', () => {
    expect(resolveUx3CockpitEnabled('', null, null)).toBe(false)
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=1')).toBe(true)
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=0')).toBe(false)
    expect(resolveUx3CockpitUrlOverride('?tf-ux-3-cockpit-briefing=1')).toBe(true)
    expect(resolveUx3CockpitUrlOverride('?tf-ux-3-cockpit-briefing=0')).toBe(false)
    // 多参数 / 多值：任意 0 压过 1
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=1&ux_cockpit=0')).toBe(false)
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=0&ux_cockpit=1')).toBe(false)
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=1&tf-ux-3-cockpit-briefing=0')).toBe(false)
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=1&tf-ux-3-cockpit-briefing=1')).toBe(true)
    expect(resolveUx3CockpitUrlOverride('?ux_cockpit=yes')).toBeNull()

    expect(resolveUx3CockpitEnabled('?ux_cockpit=0', '1', '1')).toBe(false)
    expect(resolveUx3CockpitEnabled('?ux_cockpit=1&ux_cockpit=0', '1', '1')).toBe(false)
  })

  it('UX-4 规则 1：?ux_preview=1 种子派生开启但显式 OFF 优先；其它子开关参数不隐式开启本开关', () => {
    expect(resolveUx3CockpitEnabled('?ux_preview=1', null, null)).toBe(true)
    expect(resolveUx3CockpitEnabled('?ux_preview=1', '0', '0')).toBe(false)
    expect(resolveUx3CockpitEnabled('?ux_preview=1&ux_drawer=1', '0', null)).toBe(false)
    // session > local
    expect(resolveUx3CockpitEnabled('', '1', '0')).toBe(false)
    expect(resolveUx3CockpitEnabled('', '0', '1')).toBe(true)
    expect(resolveUx3CockpitEnabled('', '1', null)).toBe(true)
  })
})

describe('UX-3 开关 hook：跨标签同步、0 OFF 写入与存储异常回退', () => {
  function renderFlag(localStore: KVStoreLike | null, initialEntry: string) {
    const out: { enabled: boolean; setEnabled: ((v: boolean) => void) | null } = { enabled: false, setEnabled: null }
    function Probe() {
      const flag = useUx3CockpitFlag(localStore)
      out.enabled = flag.enabled
      out.setEnabled = flag.setEnabled
      useLocation()
      return <output data-testid="flag-val">{String(flag.enabled)}</output>
    }
    act(() => {
      root.render(
        <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: false, v7_relativeSplatPath: false }}>
          <Probe />
        </MemoryRouter>,
      )
    })
    return out
  }

  it('默认 OFF 0 存储写入；?ux_preview=1 派生 ON 但不写 localStorage；显式 0 下 0 本地写入', () => {
    const storageSet = vi.spyOn(Storage.prototype, 'setItem')
    const { store, setSpy } = memoryStore({ 'tf-ux-1b-theme': 'dark', 'tf-ux-2-decision-drawer': '1' })
    const offProbe = renderFlag(store, '/')
    expect(offProbe.enabled).toBe(false)
    expect(storageSet).not.toHaveBeenCalled()

    act(() => { root.unmount() })
    root = createRoot(host)
    window.sessionStorage.clear()
    const a = renderFlag(store, '/?ux_preview=1')
    expect(a.enabled).toBe(true)
    expect(setSpy).not.toHaveBeenCalled()

    act(() => { root.unmount() })
    root = createRoot(host)
    window.sessionStorage.clear()
    storageSet.mockClear()
    const b = renderFlag(store, '/?ux_cockpit=0')
    expect(b.enabled).toBe(false)
    expect(setSpy).not.toHaveBeenCalled()
    expect(storageSet).not.toHaveBeenCalled()
    storageSet.mockRestore()
  })

  it('setEnabled 写 local 成功清 session 残留并同步跨标签；URL 参数在 setEnabled 后剥离', () => {
    window.sessionStorage.setItem(UX3_COCKPIT_LOCAL_STORAGE_KEY, '0')
    const { store, setSpy } = memoryStore()
    const a = renderFlag(store, '/dash?ux_cockpit=0&foo=bar')
    expect(a.enabled).toBe(false)
    act(() => { a.setEnabled!(true) })
    expect(a.enabled).toBe(true)
    expect(setSpy).toHaveBeenCalledWith(UX3_COCKPIT_LOCAL_STORAGE_KEY, '1')
    expect(window.sessionStorage.getItem(UX3_COCKPIT_LOCAL_STORAGE_KEY)).toBeNull()

    // 第二个独立 root 共享同一 KVStoreLike：通过模块订阅同步
    const host2 = document.createElement('div')
    document.body.appendChild(host2)
    const root2 = createRoot(host2)
    let enabled2 = false
    function Probe2() {
      enabled2 = useUx3CockpitFlag(store).enabled
      return null
    }
    act(() => {
      root2.render(<MemoryRouter future={{ v7_startTransition: false, v7_relativeSplatPath: false }}><Probe2 /></MemoryRouter>)
    })
    expect(enabled2).toBe(true)
    act(() => { a.setEnabled!(false) })
    expect(a.enabled).toBe(false)
    expect(enabled2).toBe(false)
    act(() => { root2.unmount() })
    host2.remove()
  })

  it('跨标签 storage 事件清除 session 预览残留后读取最新 local 值', () => {
    window.sessionStorage.setItem(UX3_COCKPIT_LOCAL_STORAGE_KEY, '0')
    const { store, data } = memoryStore({ [UX3_COCKPIT_LOCAL_STORAGE_KEY]: '0' })
    const a = renderFlag(store, '/')
    expect(a.enabled).toBe(false)
    act(() => {
      data[UX3_COCKPIT_LOCAL_STORAGE_KEY] = '1'
      window.dispatchEvent(new StorageEvent('storage', { key: UX3_COCKPIT_LOCAL_STORAGE_KEY, newValue: '1' }))
    })
    expect(a.enabled).toBe(true)
    expect(window.sessionStorage.getItem(UX3_COCKPIT_LOCAL_STORAGE_KEY)).toBeNull()
  })

  it('localStorage 抛错回退 sessionStorage；双抛错回退内存不崩', () => {
    const throwingStore: KVStoreLike = {
      getItem: () => null,
      setItem: () => { throw new Error('SecurityError') },
    }
    const a = renderFlag(throwingStore, '/')
    expect(a.enabled).toBe(false)
    act(() => { a.setEnabled!(true) })
    expect(a.enabled).toBe(true)
    expect(window.sessionStorage.getItem(UX3_COCKPIT_LOCAL_STORAGE_KEY)).toBe('1')

    act(() => { root.unmount() })
    host.remove()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    const sessionSetSpy = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceeded') })
    const b = renderFlag(throwingStore, '/')
    act(() => { b.setEnabled!(true) })
    expect(b.enabled).toBe(true)
    act(() => { b.setEnabled!(false) })
    expect(b.enabled).toBe(false)
    sessionSetSpy.mockRestore()
  })
})

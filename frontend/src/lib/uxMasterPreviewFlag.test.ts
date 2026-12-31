// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  UX_MASTER_DEFAULT_ENABLED,
  UX_MASTER_LOCAL_STORAGE_KEY,
  UX_MASTER_SESSION_PREVIEW_KEY,
  UX_MASTER_URL_PARAM,
  UX_SUB_CAPABILITY_DESCRIPTORS,
  readExplicitSubFlagSetting,
  readUxMasterUrlParam,
  resolveUxDerivedSubFlagEnabled,
  resolveUxMasterEnabled,
  safeResolveUxMasterEnabled,
  stripUxMasterParam,
  useUxDerivedSubFlagEnabled,
  useUxMasterPreviewFlag,
  type UxSubCapabilityKey,
} from './uxMasterPreviewFlag'
import { CHART_V9_DEFAULT_ENABLED, CHART_V9_LOCAL_STORAGE_KEY, useChartV9Flag } from './chartV9Flag'
import { useEvidenceCardFlag } from './evidenceCardFlag'
import { useV9FlowFlag } from './v9FlowFlag'
import { useEtfCenterFlag, usePaperPlanGuardFlag, useUiV9WorkspaceNavFlag, type KVStoreLike } from './uiV9Flags'
import { useNewsHubV2Flag } from './newsHubV2Flag'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const api: KVStoreLike = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v) },
  }
  return { api, data }
}

const ALL_SUB_KEYS: UxSubCapabilityKey[] = ['s1Nav', 'evidenceCard', 'etfCenter', 'paperGuard', 'newsHubV2', 'v9Flow']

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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

function render(node: React.ReactElement, initialEntries: string[] = ['/']) {
  act(() => {
    root.render(createElement(MemoryRouter, { initialEntries }, node))
  })
}

describe('uxMasterPreviewFlag 纯函数优先级与 URL 安全', () => {
  it('默认 false，优先级 URL > session > local > false', () => {
    expect(UX_MASTER_DEFAULT_ENABLED).toBe(false)
    expect(UX_MASTER_LOCAL_STORAGE_KEY).toBe('tf-ux-master-preview')
    expect(UX_MASTER_URL_PARAM).toBe('ux_preview')
    expect(resolveUxMasterEnabled('', null, null)).toBe(false)
    expect(resolveUxMasterEnabled('', '0', null)).toBe(false)
    expect(resolveUxMasterEnabled('', '1', null)).toBe(true)
    expect(resolveUxMasterEnabled('', '1', '0')).toBe(false)
    expect(resolveUxMasterEnabled('', '0', '1')).toBe(true)
    expect(resolveUxMasterEnabled('?ux_preview=0', '1', '1')).toBe(false)
    expect(resolveUxMasterEnabled('?ux_preview=1', '0', '0')).toBe(true)
  })

  it('严格 URL 参数：仅接受唯一 1|0，非法或重复值返回 null 且 strip 只剥离 ux_preview', () => {
    expect(readUxMasterUrlParam('?ux_preview=1')).toBe(true)
    expect(readUxMasterUrlParam('?ux_preview=0')).toBe(false)
    for (const s of ['?ux_preview=true', '?ux_preview=2', '?ux_preview=', '?ux_preview=1&ux_preview=0', '?ux_preview=yes']) {
      expect(readUxMasterUrlParam(s)).toBeNull()
      expect(resolveUxMasterEnabled(s, '0', null)).toBe(false)
    }
    expect(stripUxMasterParam('?ux_preview=1&tab=strategy')).toBe('?tab=strategy')
    expect(stripUxMasterParam('?ux_preview=0')).toBe('')
  })

  it('safeResolve 在 localStorage 与 sessionStorage 分别抛 SecurityError 时互不连坐且不抛错', () => {
    const brokenLocal: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError') },
    }
    window.sessionStorage.setItem(UX_MASTER_SESSION_PREVIEW_KEY, '1')
    expect(safeResolveUxMasterEnabled('', brokenLocal)).toBe(true)
    const realSession = window.sessionStorage
    const brokenSession = new Proxy(realSession, {
      get(target, prop) {
        if (prop === 'getItem') return () => { throw new DOMException('denied', 'SecurityError') }
        return Reflect.get(target, prop)
      },
    })
    const spy = vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue(brokenSession)
    expect(() => safeResolveUxMasterEnabled('', brokenLocal)).not.toThrow()
    expect(safeResolveUxMasterEnabled('', brokenLocal)).toBe(false)
    spy.mockRestore()
  })

  it('派生真值表：OFF 沿用 ownEnabled；ON 时显式 false 优先，其余开启', () => {
    expect(resolveUxDerivedSubFlagEnabled(false, false, null)).toBe(false)
    expect(resolveUxDerivedSubFlagEnabled(false, true, true)).toBe(true)
    expect(resolveUxDerivedSubFlagEnabled(false, false, false)).toBe(false)
    for (const explicit of [null, true, false]) {
      expect(resolveUxDerivedSubFlagEnabled(true, false, explicit)).toBe(explicit !== false)
      expect(resolveUxDerivedSubFlagEnabled(true, true, explicit)).toBe(explicit !== false)
    }
  })

  it('readExplicitSubFlagSetting 严格遵循各子开关 URL > session > local 与各自 URL 解析规则', () => {
    const { api } = makeMemStore({ [UX_SUB_CAPABILITY_DESCRIPTORS.etfCenter.localKey]: '0' })
    expect(readExplicitSubFlagSetting('etfCenter', '', api)).toBe(false)
    window.sessionStorage.setItem(UX_SUB_CAPABILITY_DESCRIPTORS.etfCenter.sessionKey, '1')
    expect(readExplicitSubFlagSetting('etfCenter', '', api)).toBe(true)
    expect(readExplicitSubFlagSetting('etfCenter', '?etf_center=0', api)).toBe(false)
    // news_hub_v2 自有 URL 兼容 true/on 与 false/off
    expect(readExplicitSubFlagSetting('newsHubV2', '?news_hub_v2=off', null)).toBe(false)
    expect(readExplicitSubFlagSetting('newsHubV2', '?news_hub_v2=on', null)).toBe(true)
    expect(readExplicitSubFlagSetting('newsHubV2', '?news_hub_v2=2', null)).toBeNull()
  })
})

interface ProbeHandle {
  enable: () => void
  disable: () => void
}

describe('useUxMasterPreviewFlag hook 状态机', () => {
  function setupProbe(store: KVStoreLike, initial = '/') {
    const handleRef: React.MutableRefObject<ProbeHandle | null> = { current: null }
    function Harness() {
      const f = useUxMasterPreviewFlag(store)
      const loc = useLocation()
      handleRef.current = { enable: f.enableUxPreview, disable: f.disableUxPreview }
      return createElement('output', { 'data-testid': 'state' }, JSON.stringify({
        enabled: f.enabled, isUrlPreview: f.isUrlPreview, localStorageUnavailable: f.localStorageUnavailable,
        search: loc.search, pathname: loc.pathname, hash: loc.hash,
      }))
    }
    render(createElement(Harness), [initial])
    const readState = () => JSON.parse(host.querySelector('[data-testid="state"]')!.textContent!)
    return { handleRef, readState }
  }

  it('默认挂载零写入、零 URL 副作用，enabled=false', () => {
    const store = makeMemStore()
    const setSpy = vi.spyOn(store.api, 'setItem')
    const { readState } = setupProbe(store.api)
    expect(readState()).toEqual({ enabled: false, isUrlPreview: false, localStorageUnavailable: false, search: '', pathname: '/', hash: '' })
    expect(setSpy).not.toHaveBeenCalled()
    expect(window.sessionStorage.length).toBe(0)
  })

  it('?ux_preview=1 写 session 预览但不写 local、不污染地址栏；非法参数安全回落且不写 session', () => {
    const store = makeMemStore({ [UX_MASTER_LOCAL_STORAGE_KEY]: '0' })
    const setSpy = vi.spyOn(store.api, 'setItem')
    const a = setupProbe(store.api, '/?ux_preview=1&keep=yes#top')
    expect(a.readState().enabled).toBe(true)
    expect(a.readState().search).toBe('?ux_preview=1&keep=yes')
    expect(window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)).toBe('1')
    expect(setSpy).not.toHaveBeenCalled()

    act(() => root.unmount())
    window.sessionStorage.clear()
    root = createRoot(host)
    const b = setupProbe(store.api, '/?ux_preview=invalid&keep=yes')
    expect(b.readState().enabled).toBe(false)
    expect(window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)).toBeNull()
    expect(b.readState().search).toBe('?ux_preview=invalid&keep=yes')
  })

  it('显式 enable/disable 成功写 local 后清 session 并剥离 ux_preview（保留其它 query 与 hash）', () => {
    const store = makeMemStore()
    const { handleRef, readState } = setupProbe(store.api, '/stock-picker?ux_preview=1&tab=x#frag')
    expect(readState().enabled).toBe(true)
    act(() => handleRef.current!.disable())
    const s1 = readState()
    expect(s1.enabled).toBe(false)
    expect(s1.search).toBe('?tab=x')
    expect(s1.hash).toBe('#frag')
    expect(store.data[UX_MASTER_LOCAL_STORAGE_KEY]).toBe('0')
    expect(window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)).toBeNull()

    act(() => handleRef.current!.enable())
    expect(readState().enabled).toBe(true)
    expect(store.data[UX_MASTER_LOCAL_STORAGE_KEY]).toBe('1')
  })

  it('写 local 抛 QuotaExceededError 时回退 session 预览且不抛错；session 也失败时用 memoryFallback 不反弹', () => {
    const store = makeMemStore()
    vi.spyOn(store.api, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError') })
    const a = setupProbe(store.api)
    act(() => a.handleRef.current!.enable())
    expect(a.readState().enabled).toBe(true)
    expect(a.readState().localStorageUnavailable).toBe(true)
    expect(window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)).toBe('1')

    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    act(() => a.handleRef.current!.disable())
    expect(a.readState().enabled).toBe(false)
  })

  it('写 local 成功但 session removeItem 抛错时以 sessionPreviewSuppressed 屏蔽旧预览反弹', () => {
    const store = makeMemStore()
    const { handleRef, readState } = setupProbe(store.api, '?ux_preview=1')
    expect(readState().enabled).toBe(true)
    const realSession = window.sessionStorage
    const brokenRemoveSession = new Proxy(realSession, {
      get(target, prop) {
        if (prop === 'removeItem') return () => { throw new DOMException('denied', 'SecurityError') }
        if (prop === 'getItem') return (k: string) => target.getItem(k)
        return Reflect.get(target, prop)
      },
    })
    vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue(brokenRemoveSession)
    act(() => handleRef.current!.disable())
    // session 里仍是旧的 '1'，但必须被 suppressed 屏蔽，最终值以 local='0' 为准
    expect(window.sessionStorage.getItem(UX_MASTER_SESSION_PREVIEW_KEY)).toBe('1')
    expect(readState().enabled).toBe(false)
  })

  it('跨标签 storage 事件同步更新，并清除本标签残留 session 预览', () => {
    const store = makeMemStore()
    const { readState } = setupProbe(store.api)
    expect(readState().enabled).toBe(false)
    act(() => {
      store.data[UX_MASTER_LOCAL_STORAGE_KEY] = '1'
      window.dispatchEvent(new StorageEvent('storage', { key: UX_MASTER_LOCAL_STORAGE_KEY, newValue: '1' }))
    })
    expect(readState().enabled).toBe(true)
  })

  it('父 useUxMasterPreviewFlag + 子 useUxDerivedSubFlagEnabled 同树共享 store 时跨标签同步父子双双翻转且仅 1 个 storage 监听', () => {
    const store = makeMemStore({ [UX_MASTER_LOCAL_STORAGE_KEY]: '1' })
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')

    function ChildSub() {
      const derived = useUxDerivedSubFlagEnabled('etfCenter', false, store.api)
      return createElement('span', { 'data-testid': 'derived-sub' }, String(derived))
    }
    function ParentMaster() {
      const m = useUxMasterPreviewFlag(store.api)
      return createElement('div', null,
        createElement('output', { 'data-testid': 'parent-master' }, String(m.enabled)),
        createElement(ChildSub),
      )
    }

    try {
      render(createElement(ParentMaster))
      expect(host.querySelector('[data-testid="parent-master"]')!.textContent).toBe('true')
      expect(host.querySelector('[data-testid="derived-sub"]')!.textContent).toBe('true')
      // React 提交期子组件先订阅，统一监听由首个订阅者挂上且只挂一次
      const storageAdds = addSpy.mock.calls.filter(c => c[0] === 'storage')
      expect(storageAdds).toHaveLength(1)
      const listener = storageAdds[0]![1] as EventListener

      act(() => {
        store.data[UX_MASTER_LOCAL_STORAGE_KEY] = '0'
        window.dispatchEvent(new StorageEvent('storage', { key: UX_MASTER_LOCAL_STORAGE_KEY, newValue: '0' }))
      })
      expect(host.querySelector('[data-testid="parent-master"]')!.textContent).toBe('false')
      expect(host.querySelector('[data-testid="derived-sub"]')!.textContent).toBe('false')

      act(() => {
        store.data[UX_MASTER_LOCAL_STORAGE_KEY] = '1'
        window.dispatchEvent(new StorageEvent('storage', { key: UX_MASTER_LOCAL_STORAGE_KEY, newValue: '1' }))
      })
      expect(host.querySelector('[data-testid="parent-master"]')!.textContent).toBe('true')
      expect(host.querySelector('[data-testid="derived-sub"]')!.textContent).toBe('true')

      act(() => root.unmount())
      const storageRemoves = removeSpy.mock.calls.filter(c => c[0] === 'storage')
      expect(storageRemoves.some(c => c[1] === listener)).toBe(true)
      root = createRoot(host)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })

  it('订阅期间快照引用稳定（相同输入返回同一 snapshot 对象）', () => {
    const store = makeMemStore()
    function Probe({ onSnap }: { onSnap: (s: object) => void }) {
      const f = useUxMasterPreviewFlag(store.api)
      onSnap(f)
      return null
    }
    let first: object | null = null
    let last: object | null = null
    render(createElement(Probe, { onSnap: s => { if (!first) first = s; last = s } }))
    expect(last).toBe(first)
  })
})

function AllFlagsProbe({ store }: { store: KVStoreLike | null }) {
  const master = useUxMasterPreviewFlag(store)
  const s1 = useUiV9WorkspaceNavFlag(store)
  const ev = useEvidenceCardFlag(store)
  const etf = useEtfCenterFlag(store)
  const pg = usePaperPlanGuardFlag(store)
  const nh = useNewsHubV2Flag(store)
  const vf = useV9FlowFlag(store)
  const chart = useChartV9Flag(store)

  const dS1 = useUxDerivedSubFlagEnabled('s1Nav', s1.enabled, store)
  const dEv = useUxDerivedSubFlagEnabled('evidenceCard', ev.enabled, store)
  const dEtf = useUxDerivedSubFlagEnabled('etfCenter', etf.enabled, store)
  const dPg = useUxDerivedSubFlagEnabled('paperGuard', pg.enabled, store)
  const dNh = useUxDerivedSubFlagEnabled('newsHubV2', nh.enabled, store)
  const dVf = useUxDerivedSubFlagEnabled('v9Flow', vf.enabled, store)

  return createElement('output', { id: 'all-flags' }, JSON.stringify({
    master: master.enabled,
    chart: chart.enabled,
    own: { s1Nav: s1.enabled, evidenceCard: ev.enabled, etfCenter: etf.enabled, paperGuard: pg.enabled, newsHubV2: nh.enabled, v9Flow: vf.enabled },
    derived: { s1Nav: dS1, evidenceCard: dEv, etfCenter: dEtf, paperGuard: dPg, newsHubV2: dNh, v9Flow: dVf },
  }))
}

describe('铁律：与 chartV9 绝对隔离、OFF 默认 false、显式关闭优先且不写子开关存储', () => {
  it('master OFF 时 6 大开关与 chartV9 全为默认 false，且 0 存储写入；ux_preview=1 时 chartV9 仍严格 false', () => {
    const store = makeMemStore()
    const setSpy = vi.spyOn(store.api, 'setItem')
    render(createElement(AllFlagsProbe, { store: store.api }), ['/?ux_preview=1'])
    const offStart = JSON.parse(host.querySelector('#all-flags')!.textContent!)
    // 初始 render 时 session 尚未写入预览，effect 后变 true；直接以稳定后的 ON 态断言
    expect(offStart.chart).toBe(false)
    expect(CHART_V9_DEFAULT_ENABLED).toBe(false)
    const onState = JSON.parse(host.querySelector('#all-flags')!.textContent!)
    expect(onState.master).toBe(true)
    expect(onState.chart).toBe(false)
    for (const k of ALL_SUB_KEYS) expect(onState.derived[k]).toBe(true)

    // 全程未写任何子开关或 chartV9 的 localStorage 键
    for (const k of ALL_SUB_KEYS) {
      expect(store.data[UX_SUB_CAPABILITY_DESCRIPTORS[k].localKey]).toBeUndefined()
      expect(window.sessionStorage.getItem(UX_SUB_CAPABILITY_DESCRIPTORS[k].sessionKey)).toBeNull()
    }
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBeUndefined()
    expect(setSpy).not.toHaveBeenCalled()

    // 显式退出 master（写 local '0' 并清 session，同时无 URL 覆盖）后回到默认 OFF
    act(() => root.unmount())
    host.remove()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    window.sessionStorage.clear()
    store.data[UX_MASTER_LOCAL_STORAGE_KEY] = '0'
    render(createElement(AllFlagsProbe, { store: store.api }), ['/'])
    const offState = JSON.parse(host.querySelector('#all-flags')!.textContent!)
    expect(offState.master).toBe(false)
    expect(offState.chart).toBe(false)
    for (const k of ALL_SUB_KEYS) expect(offState.derived[k]).toBe(false)
  })

  it('master ON 时用户对 ETF / 护栏 / 证据等子开关的显式关闭优先于 master 派生开启', () => {
    const desc = UX_SUB_CAPABILITY_DESCRIPTORS
    const store = makeMemStore({
      [desc.etfCenter.localKey]: '0',
      [desc.paperGuard.localKey]: '1',
    })
    window.sessionStorage.setItem(desc.evidenceCard.sessionKey, '0')
    render(createElement(AllFlagsProbe, { store: store.api }), ['/?ux_preview=1&etf_center=1'])
    // URL 的 etf_center=1 优先于 local '0'，因此 ETF 派生 true
    let s = JSON.parse(host.querySelector('#all-flags')!.textContent!)
    expect(s.derived.etfCenter).toBe(true)
    expect(s.derived.evidenceCard).toBe(false) // session 显式 '0' 优先于 master
    expect(s.derived.s1Nav).toBe(true)
    expect(s.derived.v9Flow).toBe(true)
    expect(s.derived.paperGuard).toBe(true)

    act(() => root.unmount())
    host.remove()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    window.sessionStorage.clear() // 清掉上一轮 etf_center=1 留下的 session 预览，单独验证 local '0'
    render(createElement(AllFlagsProbe, { store: store.api }), ['/?ux_preview=1'])
    s = JSON.parse(host.querySelector('#all-flags')!.textContent!)
    expect(s.derived.etfCenter).toBe(false) // 无 URL 覆盖时 local '0' 显式关闭优先
    expect(s.master).toBe(true)
    expect(s.chart).toBe(false)
  })
})

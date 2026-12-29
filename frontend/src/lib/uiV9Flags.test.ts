// @vitest-environment jsdom
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  V9_NAV_LOCAL_STORAGE_KEY,
  V9_NAV_SESSION_PREVIEW_KEY,
  S2_S4_FLAGS_LOCKED_OFF,
  readV9UrlParam,
  resolveUiV9NavEnabled,
  safeResolveUiV9NavEnabled,
  useUiV9WorkspaceNavFlag,
  type KVStoreLike,
} from './uiV9Flags'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const api: KVStoreLike = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v) },
  }
  return { api, data }
}

let host: HTMLDivElement
let root: Root
let store: ReturnType<typeof makeMemStore>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  store = makeMemStore()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

function Probe({ storeProp }: { storeProp: KVStoreLike }) {
  const { enabled, exitToClassic, enableV9 } = useUiV9WorkspaceNavFlag(storeProp)
  const location = useLocation()
  const navigate = useNavigate()
  const [draft, setDraft] = useState('initial-draft')
  return createElement(
    'div',
    null,
    createElement('output', { id: 'state' }, JSON.stringify({ enabled, path: location.pathname, search: location.search, hash: location.hash, draft })),
    createElement('input', {
      id: 'draft-input',
      value: draft,
      onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    }),
    createElement('button', { id: 'exit', type: 'button', onClick: exitToClassic }, '切回经典导航'),
    createElement('button', { id: 'enable', type: 'button', onClick: enableV9 }, '启用新版导航'),
    createElement('button', { id: 'inner-nav', type: 'button', onClick: () => navigate('/stock-picker?foo=bar') }, '内部跳转'),
  )
}

function readState() {
  const raw = host.querySelector('#state')?.textContent ?? '{}'
  return JSON.parse(raw) as { enabled: boolean; path: string; search: string; hash: string; draft: string }
}

async function renderAt(entry: string, storeProp: KVStoreLike = store.api) {
  await act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Probe, { storeProp })))
  })
}

async function clickBtn(id: string) {
  const btn = host.querySelector<HTMLButtonElement>(`#${id}`)
  expect(btn).not.toBeNull()
  await act(async () => { btn!.click() })
}

describe('uiV9Flags 纯函数优先级', () => {
  it('默认关闭，URL > 本标签页 session 预览 > localStorage 显式偏好', () => {
    expect(resolveUiV9NavEnabled('', null, null)).toBe(false)
    expect(resolveUiV9NavEnabled('', '0', null)).toBe(false)
    expect(resolveUiV9NavEnabled('', '1', null)).toBe(true)
    expect(resolveUiV9NavEnabled('', '0', '1')).toBe(true)
    expect(resolveUiV9NavEnabled('', '1', '0')).toBe(false)
    expect(resolveUiV9NavEnabled('?ui_v9_nav=1', '0', '0')).toBe(true)
    expect(resolveUiV9NavEnabled('?ui_v9_nav=0', '1', '1')).toBe(false)
    expect(resolveUiV9NavEnabled('?foo=1&ui_v9_nav=0', '1', '1')).toBe(false)
    expect(resolveUiV9NavEnabled('?ui_v9_nav=yes', '1', null)).toBe(true)
    expect(resolveUiV9NavEnabled('?ui_v9_nav=true', null, null)).toBe(false)
  })

  it('URL 参数解析与存储异常安全回退', () => {
    expect(readV9UrlParam('?ui_v9_nav=1')).toBe(true)
    expect(readV9UrlParam('?ui_v9_nav=0')).toBe(false)
    expect(readV9UrlParam('?ui_v9_nav=2')).toBeNull()
    const throwingStore: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    expect(safeResolveUiV9NavEnabled('', throwingStore)).toBe(false)
    expect(safeResolveUiV9NavEnabled('?ui_v9_nav=1', throwingStore)).toBe(false)
  })

  it('S2–S4 独立开关在 S1 恒为关闭', () => {
    expect(S2_S4_FLAGS_LOCKED_OFF).toEqual({
      evidence_card_enabled: false,
      etf_center_v9_enabled: false,
      paper_plan_guard_v9_enabled: false,
    })
  })
})

describe('useUiV9WorkspaceNavFlag 交互与刷新不反弹', () => {
  it('URL 临时预览只写本标签页 sessionStorage，绝不写 localStorage；内部跳转保持本标签页预览，新标签页不污染', async () => {
    store = makeMemStore({ [V9_NAV_LOCAL_STORAGE_KEY]: '0' })
    await renderAt('/stock-picker?foo=bar&ui_v9_nav=1#top', store.api)
    expect(readState().enabled).toBe(true)
    // URL 访问绝不写 localStore
    expect(store.data[V9_NAV_LOCAL_STORAGE_KEY]).toBe('0')
    expect(window.sessionStorage.getItem(V9_NAV_SESSION_PREVIEW_KEY)).toBe('1')

    await clickBtn('inner-nav')
    expect(readState().enabled).toBe(true)
    expect(store.data[V9_NAV_LOCAL_STORAGE_KEY]).toBe('0')

    // 模拟全新标签页（独立 sessionStorage 为空）：仍按本地显式偏好 '0' 回经典
    window.sessionStorage.clear()
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderAt('/stock-picker?foo=bar', store.api)
    expect(readState().enabled).toBe(false)
  })

  it('切回经典导航用 replace 保留路径/其它 query/锚点与业务草稿，显式关闭后刷新不反弹', async () => {
    store = makeMemStore({ [V9_NAV_LOCAL_STORAGE_KEY]: '1' })
    await renderAt('/stock-picker?foo=bar&baz=2&ui_v9_nav=1#top', store.api)
    expect(readState().enabled).toBe(true)

    const input = host.querySelector<HTMLInputElement>('#draft-input')!
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(input, 'user-typed-keep')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(readState().draft).toBe('user-typed-keep')

    await clickBtn('exit')
    const st = readState()
    expect(st.enabled).toBe(false)
    expect(st.path).toBe('/stock-picker')
    expect(st.hash).toBe('#top')
    const qs = new URLSearchParams(st.search)
    expect(qs.get('foo')).toBe('bar')
    expect(qs.get('baz')).toBe('2')
    expect(qs.get('ui_v9_nav')).toBeNull()
    expect(st.draft).toBe('user-typed-keep')
    expect(store.data[V9_NAV_LOCAL_STORAGE_KEY]).toBe('0')

    window.sessionStorage.clear()
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderAt('/stock-picker?foo=bar&baz=2', store.api)
    expect(readState().enabled).toBe(false)
  })

  it('存储读写抛异常时稳定回经典且不崩溃', async () => {
    const badStore: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    await renderAt('/watchlist?group=g1#x', badStore)
    expect(readState().enabled).toBe(false)
    await clickBtn('exit')
    expect(readState().enabled).toBe(false)
    expect(readState().path).toBe('/watchlist')
    expect(readState().hash).toBe('#x')
  })

  it('仅 sessionStorage 抛 SecurityError 时 ?ui_v9_nav=1 仍开启且不崩，内部跳转保持预览', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    await renderAt('/stock-picker?foo=bar&ui_v9_nav=1#top')
    expect(readState().enabled).toBe(true)
    expect(readState().path).toBe('/stock-picker')
    // 退出本标签预览（写 localStorage 成功但 sessionStorage 仍不可写）也不崩
    await clickBtn('inner-nav')
    expect(readState().enabled).toBe(true)
  })

  it('?ui_v9_nav=0 临时覆盖 localStorage=\'1\' 且不改写 localStorage 持久值', async () => {
    store = makeMemStore({ [V9_NAV_LOCAL_STORAGE_KEY]: '1' })
    await renderAt('/stock-picker?foo=bar&ui_v9_nav=0#top')
    expect(readState().enabled).toBe(false)
    expect(store.data[V9_NAV_LOCAL_STORAGE_KEY]).toBe('1')

    // 内部跳转剥掉 URL 参数后仍保持会话临时关闭，localStorage 依旧未被改写
    await clickBtn('inner-nav')
    expect(store.data[V9_NAV_LOCAL_STORAGE_KEY]).toBe('1')
    expect(readState().enabled).toBe(false)
  })
})

import {
  PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY,
  PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY,
  readPaperGuardUrlParam,
  resolvePaperPlanGuardEnabled,
  safeResolvePaperPlanGuardEnabled,
  usePaperPlanGuardFlag,
  usePaperPlanGuardV9Flag,
} from './uiV9Flags'

function GuardProbe({ storeProp }: { storeProp: KVStoreLike | null }) {
  const { enabled, enableGuard, disableGuard } = usePaperPlanGuardFlag(storeProp)
  const location = useLocation()
  const [draft, setDraft] = useState('guard-draft-keep')
  return createElement(
    'div',
    null,
    createElement('output', { id: 'guard-state' }, JSON.stringify({ enabled, path: location.pathname, search: location.search, hash: location.hash, draft })),
    createElement('input', {
      id: 'guard-draft-input',
      value: draft,
      onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    }),
    createElement('button', { id: 'guard-enable', type: 'button', onClick: enableGuard }, '开启护栏'),
    createElement('button', { id: 'guard-disable', type: 'button', onClick: disableGuard }, '关闭护栏'),
  )
}

function readGuardState() {
  return JSON.parse(host.querySelector('#guard-state')?.textContent ?? '{}') as {
    enabled: boolean; path: string; search: string; hash: string; draft: string
  }
}

async function renderGuardAt(entry: string, storeProp: KVStoreLike | null = store.api) {
  await act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(GuardProbe, { storeProp })))
  })
}

describe('paper_plan_guard_v9_enabled 开关状态机', () => {
  it('纯函数：默认 OFF，URL > session 预览 > 本地显式偏好；仅认 1/0；存储异常安全回 false', () => {
    expect(readPaperGuardUrlParam('?paper_guard=1')).toBe(true)
    expect(readPaperGuardUrlParam('?paper_guard=0')).toBe(false)
    expect(readPaperGuardUrlParam('?paper_guard=yes')).toBeNull()
    expect(readPaperGuardUrlParam('?paper_guard=2')).toBeNull()
    expect(resolvePaperPlanGuardEnabled('', null, null)).toBe(false)
    expect(resolvePaperPlanGuardEnabled('', '1', null)).toBe(true)
    expect(resolvePaperPlanGuardEnabled('', '0', '1')).toBe(true)
    expect(resolvePaperPlanGuardEnabled('', '1', '0')).toBe(false)
    expect(resolvePaperPlanGuardEnabled('?paper_guard=0', '1', '1')).toBe(false)
    expect(resolvePaperPlanGuardEnabled('?paper_guard=1', '0', '0')).toBe(true)

    const throwingLocal: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    expect(safeResolvePaperPlanGuardEnabled('', throwingLocal)).toBe(false)
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(safeResolvePaperPlanGuardEnabled('?paper_guard=1', store.api)).toBe(false)
  })

  it('URL ?paper_guard=1 只写本标签页 sessionStorage 预览、不污染 localStorage；刷新本标签保持、新标签不串', async () => {
    store = makeMemStore({ [PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]: '0' })
    await renderGuardAt('/paper?foo=bar&paper_guard=1#sec')
    expect(readGuardState().enabled).toBe(true)
    expect(store.data[PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]).toBe('0')
    expect(window.sessionStorage.getItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY)).toBe('1')

    // 模拟本标签刷新（重新挂载但 sessionStorage 仍在）
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderGuardAt('/paper?foo=bar')
    expect(readGuardState().enabled).toBe(true)

    // 模拟新标签页（清空 sessionStorage）：按本地显式偏好 '0' 回 OFF
    window.sessionStorage.clear()
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderGuardAt('/paper?foo=bar')
    expect(readGuardState().enabled).toBe(false)
  })

  it('显式开启/一键关闭：replace 仅移除 paper_guard 保留路径/其他 query/hash/表单，localStorage 写入且刷新不反弹', async () => {
    store = makeMemStore()
    await renderGuardAt('/paper?foo=bar&paper_guard=1#tab1')
    expect(readGuardState().enabled).toBe(true)

    await act(async () => { host.querySelector<HTMLButtonElement>('#guard-disable')!.click() })
    const st = readGuardState()
    expect(st.enabled).toBe(false)
    expect(st.path).toBe('/paper')
    expect(new URLSearchParams(st.search).get('foo')).toBe('bar')
    expect(new URLSearchParams(st.search).get('paper_guard')).toBeNull()
    expect(st.hash).toBe('#tab1')
    expect(st.draft).toBe('guard-draft-keep')
    expect(store.data[PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]).toBe('0')
    expect(window.sessionStorage.getItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY)).toBe('0')

    await act(async () => root.unmount())
    root = createRoot(host)
    window.sessionStorage.clear()
    await renderGuardAt('/paper?foo=bar')
    expect(readGuardState().enabled).toBe(false)

    await act(async () => { host.querySelector<HTMLButtonElement>('#guard-enable')!.click() })
    expect(readGuardState().enabled).toBe(true)
    expect(store.data[PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]).toBe('1')
  })

  it('?paper_guard=0 覆盖 localStorage=1 且不覆写本地持久值；存储全抛 SecurityError 不白屏且内存兜底可切', async () => {
    store = makeMemStore({ [PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]: '1' })
    await renderGuardAt('/paper?paper_guard=0')
    expect(readGuardState().enabled).toBe(false)
    expect(store.data[PAPER_PLAN_GUARD_LOCAL_STORAGE_KEY]).toBe('1')

    const badStore: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    await act(async () => root.unmount())
    root = createRoot(host)
    window.sessionStorage.clear()
    await renderGuardAt('/paper', badStore)
    expect(readGuardState().enabled).toBe(false)
    await act(async () => { host.querySelector<HTMLButtonElement>('#guard-enable')!.click() })
    expect(readGuardState().enabled).toBe(true)
    await act(async () => { host.querySelector<HTMLButtonElement>('#guard-disable')!.click() })
    expect(readGuardState().enabled).toBe(false)
  })

  it('仅 sessionStorage 抛 SecurityError 时 ?paper_guard=1 仍开启且不崩', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    await renderGuardAt('/paper?paper_guard=1&foo=bar')
    expect(readGuardState().enabled).toBe(true)
  })
})

describe('P2-4 localStorage 异常不短路 sessionStorage 写入', () => {
  it('localStorage 读写均抛 SecurityError：?paper_guard=1 进页点关闭写 session=0，刷新重挂载不反弹', async () => {
    const badLocal: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    await renderGuardAt('/paper?foo=1&paper_guard=1#x', badLocal)
    expect(readGuardState().enabled).toBe(true)

    await act(async () => { host.querySelector<HTMLButtonElement>('#guard-disable')!.click() })
    expect(readGuardState().enabled).toBe(false)
    expect(window.sessionStorage.getItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY)).toBe('0')
    expect(new URLSearchParams(readGuardState().search).get('paper_guard')).toBeNull()

    // 模拟整页刷新重挂载（新 hook 实例 memRef=null，URL 已无 paper_guard）
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderGuardAt('/paper?foo=1#x', badLocal)
    expect(readGuardState().enabled).toBe(false)

    // 反向：localStorage 不可写时显式开启也应落 session='1'
    await act(async () => { host.querySelector<HTMLButtonElement>('#guard-enable')!.click() })
    expect(readGuardState().enabled).toBe(true)
    expect(window.sessionStorage.getItem(PAPER_PLAN_GUARD_SESSION_PREVIEW_KEY)).toBe('1')
  })

  it('usePaperPlanGuardV9Flag 别名与 usePaperPlanGuardFlag 同一状态机实现', () => {
    expect(typeof usePaperPlanGuardV9Flag).toBe('function')
    expect(usePaperPlanGuardV9Flag).toBe(usePaperPlanGuardFlag)
  })
})

import {
  ETF_CENTER_LOCAL_STORAGE_KEY,
  ETF_CENTER_SESSION_PREVIEW_KEY,
  readEtfCenterUrlParam,
  resolveEtfCenterEnabled,
  safeResolveEtfCenterEnabled,
  useEtfCenterFlag,
} from './uiV9Flags'

function EtfProbe({ storeProp }: { storeProp: KVStoreLike | null }) {
  const { enabled, isUrlPreview, localStorageUnavailable, enableEtfCenter, disableEtfCenter } = useEtfCenterFlag(storeProp)
  const location = useLocation()
  return createElement(
    'div',
    null,
    createElement('output', { id: 'etf-state' }, JSON.stringify({
      enabled, isUrlPreview, localStorageUnavailable, search: location.search, hash: location.hash,
    })),
    createElement('button', { id: 'etf-enable', type: 'button', onClick: enableEtfCenter }, '开启'),
    createElement('button', { id: 'etf-disable', type: 'button', onClick: disableEtfCenter }, '关闭'),
  )
}

function readEtfState() {
  return JSON.parse(host.querySelector('#etf-state')?.textContent ?? '{}') as {
    enabled: boolean; isUrlPreview: boolean; localStorageUnavailable: boolean; search: string; hash: string
  }
}

async function renderEtfAt(entry: string, storeProp: KVStoreLike | null = store.api) {
  await act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(EtfProbe, { storeProp })))
  })
}

describe('etf_center_v9_enabled 开关状态机（S3a）', () => {
  it('默认 OFF、优先级 URL > session > localStorage、仅认 1/0、安全读取异常回 false', () => {
    expect(readEtfCenterUrlParam('?etf_center=1')).toBe(true)
    expect(readEtfCenterUrlParam('?etf_center=0')).toBe(false)
    expect(readEtfCenterUrlParam('?etf_center=yes')).toBeNull()
    expect(resolveEtfCenterEnabled('', null, null)).toBe(false)
    expect(resolveEtfCenterEnabled('', '1', null)).toBe(true)
    expect(resolveEtfCenterEnabled('', '0', '1')).toBe(true)
    expect(resolveEtfCenterEnabled('', '1', '0')).toBe(false)
    expect(resolveEtfCenterEnabled('?etf_center=1', '0', '0')).toBe(true)
    const bad: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    expect(safeResolveEtfCenterEnabled('?etf_center=1', bad)).toBe(true)
    expect(safeResolveEtfCenterEnabled('', bad)).toBe(false)
  })

  it('URL ?etf_center=1 只写本标签 session 预览不写 localStorage；关闭清 etf_center/tab 保留无关 query 与 hash 且刷新不反弹', async () => {
    store = makeMemStore()
    await renderEtfAt('/etf?etf_center=1&tab=hot&foo=bar#sec')
    expect(readEtfState().enabled).toBe(true)
    expect(store.data[ETF_CENTER_LOCAL_STORAGE_KEY]).toBeUndefined()
    expect(window.sessionStorage.getItem(ETF_CENTER_SESSION_PREVIEW_KEY)).toBe('1')

    await act(async () => { host.querySelector<HTMLButtonElement>('#etf-disable')!.click() })
    const st = readEtfState()
    expect(st.enabled).toBe(false)
    const qs = new URLSearchParams(st.search)
    expect(qs.get('etf_center')).toBeNull()
    expect(qs.get('tab')).toBeNull()
    expect(qs.get('foo')).toBe('bar')
    expect(st.hash).toBe('#sec')
    expect(store.data[ETF_CENTER_LOCAL_STORAGE_KEY]).toBe('0')
  })

  it('localStorage 抛 SecurityError 时不短路 sessionStorage 写入，并提示 localStorageUnavailable', async () => {
    const bad: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    await renderEtfAt('/etf?etf_center=1&foo=bar', bad)
    expect(readEtfState().enabled).toBe(true)
    await act(async () => { host.querySelector<HTMLButtonElement>('#etf-disable')!.click() })
    expect(readEtfState().enabled).toBe(false)
    expect(readEtfState().localStorageUnavailable).toBe(true)
    expect(window.sessionStorage.getItem(ETF_CENTER_SESSION_PREVIEW_KEY)).toBe('0')

    // 重新挂载（URL 已无 etf_center），session='0' 防止任何残留状态反弹
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderEtfAt('/etf?foo=bar', bad)
    expect(readEtfState().enabled).toBe(false)
  })
})

describe('PR #330 R2 P2-1/P2-2 状态同步与 tab 不误删', () => {
  it('同标签页双实例共享 store：A 调 enableEtfCenter 后 B 无需路由变更即时开启；storage 事件同步', async () => {
    const shared = makeMemStore()
    function TwoProbes() {
      const a = useEtfCenterFlag(shared.api)
      const b = useEtfCenterFlag(shared.api)
      return createElement('div', null,
        createElement('output', { id: 'p-a' }, String(a.enabled)),
        createElement('output', { id: 'p-b' }, String(b.enabled)),
        createElement('button', { id: 'btn-a-enable', type: 'button', onClick: a.enableEtfCenter }, 'A开启'),
      )
    }
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/stock-picker'] }, createElement(TwoProbes)))
    })
    expect(host.querySelector('#p-a')!.textContent).toBe('false')
    expect(host.querySelector('#p-b')!.textContent).toBe('false')

    await act(async () => { host.querySelector<HTMLButtonElement>('#btn-a-enable')!.click() })
    expect(host.querySelector('#p-a')!.textContent).toBe('true')
    expect(host.querySelector('#p-b')!.textContent).toBe('true')

    // P3-A 去掩盖测试：绝不清 sessionStorage！本标签 enable 成功后 sessionStorage 预览键应已移除
    expect(window.sessionStorage.getItem(ETF_CENTER_SESSION_PREVIEW_KEY)).toBeNull()
    // 外部标签改写 localStorage 为 '0' 并派发真实 StorageEvent（不碰 sessionStorage）→ 本标签立即变 false
    await act(async () => {
      shared.data[ETF_CENTER_LOCAL_STORAGE_KEY] = '0'
      window.dispatchEvent(new StorageEvent('storage', { key: ETF_CENTER_LOCAL_STORAGE_KEY }))
    })
    expect(host.querySelector('#p-a')!.textContent).toBe('false')
    expect(host.querySelector('#p-b')!.textContent).toBe('false')

    // 反向：外部改写回 '1' → 立即变 true
    await act(async () => {
      shared.data[ETF_CENTER_LOCAL_STORAGE_KEY] = '1'
      window.dispatchEvent(new StorageEvent('storage', { key: ETF_CENTER_LOCAL_STORAGE_KEY }))
    })
    expect(host.querySelector('#p-b')!.textContent).toBe('true')
  })

  it('P3-A 历史 URL 预览残留 sessionStorage 也不阻挡 storage 事件同步 localStorage', async () => {
    const shared = makeMemStore({ [ETF_CENTER_LOCAL_STORAGE_KEY]: '0' })
    // 先前访问过 ?etf_center=1 留下 session 预览 '1'
    window.sessionStorage.setItem(ETF_CENTER_SESSION_PREVIEW_KEY, '1')
    await renderEtfAt('/etf', shared.api)
    expect(readEtfState().enabled).toBe(true)

    // 外部标签关闭写 local='0'，storage 监听清 sessionPreview 后本标签同步回 false
    await act(async () => {
      shared.data[ETF_CENTER_LOCAL_STORAGE_KEY] = '0'
      window.dispatchEvent(new StorageEvent('storage', { key: ETF_CENTER_LOCAL_STORAGE_KEY }))
    })
    expect(window.sessionStorage.getItem(ETF_CENTER_SESSION_PREVIEW_KEY)).toBeNull()
    expect(readEtfState().enabled).toBe(false)
  })

  it('P3-B localStore=null 且 sessionStorage 写失败开启后卸载再挂载，初始 enabled 为 false 零跨挂载残留', async () => {
    // sessionStorage.setItem 抛错触发 memoryFallback，而 localStore=null
    const nativeSet = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!.value
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === ETF_CENTER_SESSION_PREVIEW_KEY) throw new DOMException('denied', 'SecurityError')
      nativeSet.call(this, k, v)
    })

    function NullProbe() {
      const f = useEtfCenterFlag(null)
      return createElement('div', null,
        createElement('span', { id: 'null-en' }, String(f.enabled)),
        createElement('button', { id: 'null-enable', type: 'button', onClick: f.enableEtfCenter }, '开'),
      )
    }
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/etf'] }, createElement(NullProbe)))
    })
    expect(host.querySelector('#null-en')!.textContent).toBe('false')
    await act(async () => { host.querySelector<HTMLButtonElement>('#null-enable')!.click() })
    expect(host.querySelector('#null-en')!.textContent).toBe('true')

    // 卸载后重新挂载全新 root：应干净重置为 false
    await act(async () => root.unmount())
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/etf'] }, createElement(NullProbe)))
    })
    expect(host.querySelector('#null-en')!.textContent).toBe('false')
  })

  it('读 localStorage 抛 SecurityError 时 localStorageUnavailable 立即 true', async () => {
    const bad: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    await renderEtfAt('/etf', bad)
    expect(readEtfState().localStorageUnavailable).toBe(true)
  })

  it('在 /settings?tab=account&x=1#h 调 disableEtfCenter 完整保留 ?tab=account&x=1#h', async () => {
    store = makeMemStore({ [ETF_CENTER_LOCAL_STORAGE_KEY]: '1' })
    await renderEtfAt('/settings?tab=account&x=1#h')
    expect(readEtfState().enabled).toBe(true)
    await act(async () => { host.querySelector<HTMLButtonElement>('#etf-disable')!.click() })
    const st = readEtfState()
    expect(st.enabled).toBe(false)
    const qs = new URLSearchParams(st.search)
    expect(qs.get('tab')).toBe('account')
    expect(qs.get('x')).toBe('1')
    expect(qs.get('etf_center')).toBeNull()
    expect(st.hash).toBe('#h')
  })
})

describe('PR #332 R2 P3-1 瞬时读错恢复复位', () => {
  it('getItem 首次抛 SecurityError → 卸载 → 恢复正常返回 1 后重挂载 → { enabled: true, localStorageUnavailable: false }', async () => {
    let shouldThrow = true
    const flakyStore: KVStoreLike = {
      getItem: () => {
        if (shouldThrow) throw new DOMException('denied', 'SecurityError')
        return '1'
      },
      setItem: () => {},
    }
    await renderEtfAt('/etf', flakyStore)
    expect(readEtfState().enabled).toBe(false)
    expect(readEtfState().localStorageUnavailable).toBe(true)

    // 卸载并恢复正常存储后重新挂载同一 store
    shouldThrow = false
    await act(async () => root.unmount())
    root = createRoot(host)
    await renderEtfAt('/etf', flakyStore)
    expect(readEtfState()).toMatchObject({ enabled: true, localStorageUnavailable: false })
  })
})

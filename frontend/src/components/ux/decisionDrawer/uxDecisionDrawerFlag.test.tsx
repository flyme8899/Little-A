// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveUxDecisionDrawerEnabled,
  UX_DECISION_DRAWER_LOCAL_STORAGE_KEY,
  useUxDecisionDrawerFlag,
  type UxDecisionDrawerFlagState,
} from '@/lib/uxDecisionDrawerFlag'
import { getRawStorageItem, trySetRawStorageItem } from '@/lib/storage'
import type { KVStoreLike } from '@/lib/uiV9Flags'

function makeMemoryStore(initial: Record<string, string> = {}): KVStoreLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial }
  return {
    data,
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v) },
  }
}

let root: Root | null = null
let host: HTMLDivElement | null = null
let latest: UxDecisionDrawerFlagState | null = null

function Probe({ store }: { store: KVStoreLike | null }) {
  latest = useUxDecisionDrawerFlag(store)
  return <div data-testid="flag-state" data-enabled={String(latest.enabled)} />
}

function renderProbe(store: KVStoreLike | null, search = '') {
  act(() => {
    root!.render(
      <MemoryRouter key={search} initialEntries={[`/stock-picker${search}`]}>
        <Probe store={store} />
      </MemoryRouter>,
    )
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  window.sessionStorage.clear()
})

afterEach(() => {
  if (root) {
    act(() => root!.unmount())
    root = null
  }
  host?.remove()
  host = null
  latest = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe('tf-ux-2-decision-drawer 独立默认 OFF 开关', () => {
  it('纯函数优先级：URL > session ?? local > 默认 false；显式 OFF 永久优先于 ?ux_preview=1', () => {
    expect(resolveUxDecisionDrawerEnabled('', null, null)).toBe(false)
    expect(resolveUxDecisionDrawerEnabled('?ux_preview=1', null, null)).toBe(false)
    expect(resolveUxDecisionDrawerEnabled('?ux_preview=1', '1', '0')).toBe(false)
    expect(resolveUxDecisionDrawerEnabled('?ux_preview=1&ux_drawer=0', '1', '1')).toBe(false)
    expect(resolveUxDecisionDrawerEnabled('?ux_preview=1&ux_drawer=1', '0', '0')).toBe(true)
    expect(resolveUxDecisionDrawerEnabled('?tf-ux-2-decision-drawer=0&ux_drawer=1', '1', '1')).toBe(false)
    expect(resolveUxDecisionDrawerEnabled('', '0', '1')).toBe(true)
    expect(resolveUxDecisionDrawerEnabled('', '1', '0')).toBe(false)
    expect(resolveUxDecisionDrawerEnabled('', '1', null)).toBe(true)
    expect(resolveUxDecisionDrawerEnabled('?ux_drawer=1&ux_drawer=0', '1', null)).toBe(true)
  })

  it('默认 OFF 时 0 存储写入；URL ?ux_drawer=1 开启并写 session；显式关闭后即使 ?ux_preview=1 仍关闭', () => {
    const localWrites = vi.spyOn(Storage.prototype, 'setItem')
    const store = makeMemoryStore()
    renderProbe(store, '?ux_preview=1&tf-ux-1b-theme=1')
    expect(latest!.enabled).toBe(false)
    expect(localWrites).not.toHaveBeenCalled()

    renderProbe(store, '?ux_drawer=1')
    expect(latest!.enabled).toBe(true)
    expect(window.sessionStorage.getItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)).toBe('1')

    act(() => { latest!.disableDrawer() })
    expect(latest!.enabled).toBe(false)
    expect(store.getItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)).toBe('0')
    expect(store.getItem('tf-ux-1b-theme')).toBeNull()
    expect(store.getItem('tf-ui-v9-chart-workspace')).toBeNull()

    renderProbe(store, '?ux_preview=1')
    expect(latest!.enabled).toBe(false)
    localWrites.mockRestore()
  })

  it('sessionStorage 写失败时回退内存会话态开启，且不污染 localStorage；session 读取优先于 local', () => {
    const store = makeMemoryStore({ [UX_DECISION_DRAWER_LOCAL_STORAGE_KEY]: '0' })
    const originalSet = window.sessionStorage.setItem.bind(window.sessionStorage)
    const sessionSetMock = vi.fn((k: string, v: string) => {
      if (k === UX_DECISION_DRAWER_LOCAL_STORAGE_KEY) throw new DOMException('SecurityError')
      originalSet(k, v)
    })
    Object.defineProperty(window.sessionStorage, 'setItem', { value: sessionSetMock, configurable: true })

    try {
      renderProbe(store, '?ux_drawer=1')
      expect(latest!.enabled).toBe(true)
      expect(store.getItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)).toBe('0')
    } finally {
      delete (window.sessionStorage as unknown as Record<string, unknown>)['setItem']
    }

    // 正常 session 值优先于 local '1'
    window.sessionStorage.setItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY, '0')
    renderProbe(makeMemoryStore({ [UX_DECISION_DRAWER_LOCAL_STORAGE_KEY]: '1' }), '')
    expect(latest!.enabled).toBe(false)
  })

  it('存储原始工具读取独立键不与主题开关键串扰', () => {
    trySetRawStorageItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY, '1')
    expect(getRawStorageItem(UX_DECISION_DRAWER_LOCAL_STORAGE_KEY)).toBe('1')
    expect(getRawStorageItem('tf-ux-1b-theme')).toBeNull()
  })
})

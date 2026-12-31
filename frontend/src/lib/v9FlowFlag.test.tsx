// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveV9FlowEnabled,
  setV9FlowEnabled,
  useV9FlowFlag,
  V9_FLOW_LOCAL_STORAGE_KEY,
  V9_FLOW_SESSION_PREVIEW_KEY,
} from './v9FlowFlag'
import type { KVStoreLike } from './uiV9Flags'

function memoryStore(initial: Record<string, string> = {}) {
  const data = { ...initial }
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
  act(() => root.unmount())
  host.remove()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
})

function HookProbe({ id, store }: { id: string; store: KVStoreLike | null }) {
  const { enabled } = useV9FlowFlag(store)
  const loc = useLocation()
  return <span data-testid={id} data-search={loc.search}>{enabled ? 'ON' : 'OFF'}</span>
}

describe('v9FlowFlag 默认 OFF 与存储隔离', () => {
  it('纯函数优先级：URL 参数 > session 预览 > KVStoreLike 偏好 > 默认 false', () => {
    expect(resolveV9FlowEnabled('', null, null)).toBe(false)
    expect(resolveV9FlowEnabled('', '1', null)).toBe(true)
    expect(resolveV9FlowEnabled('', '1', '0')).toBe(false)
    expect(resolveV9FlowEnabled('?v9_flow=0', '1', '1')).toBe(false)
    expect(resolveV9FlowEnabled('?v9_flow=1', '0', '0')).toBe(true)
  })

  it('默认严格 OFF；?v9_flow=1 仅写本标签页 sessionStorage 不碰 localStore、不改地址栏', async () => {
    const { store, setSpy } = memoryStore()
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/stock-picker?foo=bar']}>
          <HookProbe id="a" store={store} />
        </MemoryRouter>,
      )
    })
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('OFF')

    // 新页面加载 ?v9_flow=1（重建 root 使 MemoryRouter 使用新 initialEntries）
    act(() => root.unmount())
    root = createRoot(host)
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/stock-picker?foo=bar&v9_flow=1']}>
          <HookProbe id="b" store={store} />
        </MemoryRouter>,
      )
    })
    const el = host.querySelector('[data-testid="b"]')!
    expect(el.textContent).toBe('ON')
    expect(window.sessionStorage.getItem(V9_FLOW_SESSION_PREVIEW_KEY)).toBe('1')
    expect(setSpy).not.toHaveBeenCalled()
    expect(el.getAttribute('data-search')).toBe('?foo=bar&v9_flow=1')
  })

  it('同标签页多实例实时同步 + 跨标签 storage 事件同步', async () => {
    const { store, data } = memoryStore()
    const { store: otherTabStore } = memoryStore()
    void otherTabStore
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/monitor']}>
          <HookProbe id="a" store={store} />
          <HookProbe id="b" store={store} />
        </MemoryRouter>,
      )
    })
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('OFF')
    expect(host.querySelector('[data-testid="b"]')!.textContent).toBe('OFF')

    await act(async () => { setV9FlowEnabled(store, true) })
    expect(data[V9_FLOW_LOCAL_STORAGE_KEY]).toBe('1')
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('ON')
    expect(host.querySelector('[data-testid="b"]')!.textContent).toBe('ON')

    // 模拟另一标签页写 localStorage 后浏览器派发 storage 事件
    await act(async () => {
      data[V9_FLOW_LOCAL_STORAGE_KEY] = '0'
      window.dispatchEvent(new StorageEvent('storage', { key: V9_FLOW_LOCAL_STORAGE_KEY, newValue: '0' }))
    })
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('OFF')
    expect(host.querySelector('[data-testid="b"]')!.textContent).toBe('OFF')
  })

  it('P3-1 R2 setV9FlowEnabled 写 localStore 成功后清除旧 session 预览而非回写，跨标签 storage 同步不被预览遮蔽', async () => {
    const { store, data } = memoryStore()
    // 预先存在本标签旧 session 预览 '0'
    window.sessionStorage.setItem(V9_FLOW_SESSION_PREVIEW_KEY, '0')
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/monitor']}>
          <HookProbe id="a" store={store} />
        </MemoryRouter>,
      )
    })
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('OFF')

    await act(async () => { setV9FlowEnabled(store, true) })
    expect(data[V9_FLOW_LOCAL_STORAGE_KEY]).toBe('1')
    expect(window.sessionStorage.getItem(V9_FLOW_SESSION_PREVIEW_KEY)).toBeNull()
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('ON')

    // 另一标签写入 '0' 后派发 storage 事件：本标签直接以 localStorage 为真源立即变 OFF
    await act(async () => {
      data[V9_FLOW_LOCAL_STORAGE_KEY] = '0'
      window.dispatchEvent(new StorageEvent('storage', { key: V9_FLOW_LOCAL_STORAGE_KEY, newValue: '0' }))
    })
    expect(window.sessionStorage.getItem(V9_FLOW_SESSION_PREVIEW_KEY)).toBeNull()
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('OFF')
  })

  it('localStore 读写抛 SecurityError 时安全回退不崩溃', async () => {
    const broken: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/review']}>
          <HookProbe id="a" store={broken} />
        </MemoryRouter>,
      )
    })
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('OFF')
    await act(async () => { setV9FlowEnabled(broken, true) })
    expect(host.querySelector('[data-testid="a"]')!.textContent).toBe('ON')
  })
})

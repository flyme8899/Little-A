// @vitest-environment jsdom
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHART_V9_DEFAULT_ENABLED,
  CHART_V9_LOCAL_STORAGE_KEY,
  CHART_V9_SESSION_PREVIEW_KEY,
  CHART_V9_URL_PARAM,
  readChartV9UrlParam,
  resolveChartV9Enabled,
  safeResolveChartV9Enabled,
  stripChartV9Param,
  useChartV9Flag,
  type KVStoreLike,
} from './chartV9Flag'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const api: KVStoreLike = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v) },
  }
  return { api, data }
}

interface ProbeState {
  enabled: boolean
  isUrlPreview: boolean
  localStorageUnavailable: boolean
  search: string
  pathname: string
  hash: string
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

function Probe({ storeProp }: { storeProp: KVStoreLike | null }) {
  const { enabled, isUrlPreview, localStorageUnavailable, enableChartV9, disableChartV9 } =
    useChartV9Flag(storeProp)
  const location = useLocation()
  return createElement(
    'div',
    null,
    createElement(
      'output',
      { id: 'chart-state' },
      JSON.stringify({
        enabled,
        isUrlPreview,
        localStorageUnavailable,
        search: location.search,
        pathname: location.pathname,
        hash: location.hash,
      }),
    ),
    createElement('button', { id: 'chart-enable', type: 'button', onClick: enableChartV9 }, '开启'),
    createElement('button', { id: 'chart-disable', type: 'button', onClick: disableChartV9 }, '关闭'),
  )
}

function readState(): ProbeState {
  return JSON.parse(host.querySelector('#chart-state')?.textContent ?? '{}') as ProbeState
}

async function renderAt(entry: string, storeProp: KVStoreLike | null = store.api) {
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [entry] },
        createElement(Probe, { storeProp }),
      ),
    )
  })
}

async function click(id: 'chart-enable' | 'chart-disable') {
  const button = host.querySelector<HTMLButtonElement>(`#${id}`)
  expect(button).not.toBeNull()
  await act(async () => { button!.click() })
}

describe('chartV9Flag 纯函数与严格优先级', () => {
  it('键名固定、默认 OFF、URL 仅接受精确 1/0，非法值一律忽略', () => {
    expect(CHART_V9_LOCAL_STORAGE_KEY).toBe('tf-ui-v9-chart-workspace')
    expect(CHART_V9_URL_PARAM).toBe('chart_ws')
    expect(CHART_V9_DEFAULT_ENABLED).toBe(false)
    expect(resolveChartV9Enabled('', null, null)).toBe(false)
    expect(readChartV9UrlParam('?chart_ws=1')).toBe(true)
    expect(readChartV9UrlParam('?chart_ws=0')).toBe(false)
    for (const bad of [
      '?chart_ws=true',
      '?chart_ws=yes',
      '?chart_ws=2',
      '?chart_ws=',
      '?chart_ws=%E4%B9%B1%E7%A0%81',
      '?chart_ws=1&chart_ws=0',
      '',
      '?foo=1',
    ]) {
      expect(readChartV9UrlParam(bad), bad).toBeNull()
    }
  })

  it('优先级矩阵：URL > sessionStorage 预览 > localStorage 偏好 > false', () => {
    // URL 最高，即使 session/local 都是反值
    expect(resolveChartV9Enabled('?chart_ws=1', '0', '0')).toBe(true)
    expect(resolveChartV9Enabled('?chart_ws=0', '1', '1')).toBe(false)
    // 非法 URL 忽略并回落：session 优先于 local
    expect(resolveChartV9Enabled('?chart_ws=true', '1', '0')).toBe(false)
    expect(resolveChartV9Enabled('?chart_ws=yes', '0', '1')).toBe(true)
    // 无 session 合法值 -> local 偏好
    expect(resolveChartV9Enabled('?chart_ws=2', '1', null)).toBe(true)
    expect(resolveChartV9Enabled('', '1', null)).toBe(true)
    expect(resolveChartV9Enabled('', '0', null)).toBe(false)
    // 非法 session/local 值不生效，最终回落 false
    expect(resolveChartV9Enabled('', 'true', null)).toBe(false)
    expect(resolveChartV9Enabled('', '1', 'yes')).toBe(true)
    expect(resolveChartV9Enabled('', '0', 'yes')).toBe(false)
    expect(resolveChartV9Enabled('', null, null)).toBe(false)
  })

  it('safeResolve 存储异常不抛错，且 localStore 与 sessionStorage 互不连坐', () => {
    const bad: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    expect(safeResolveChartV9Enabled('?chart_ws=1', bad)).toBe(true)
    expect(safeResolveChartV9Enabled('', bad)).toBe(false)

    window.sessionStorage.setItem(CHART_V9_SESSION_PREVIEW_KEY, '1')
    expect(safeResolveChartV9Enabled('', bad)).toBe(true)
    window.sessionStorage.clear()

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, _key: string) {
      if (this === window.sessionStorage) throw new DOMException('denied', 'SecurityError')
      return null
    })
    expect(safeResolveChartV9Enabled('?chart_ws=1', bad)).toBe(true)
    expect(safeResolveChartV9Enabled('', bad)).toBe(false)
  })

  it('stripChartV9Param 只剥离 chart_ws，保留其余 query，且不引入 chart_state', () => {
    expect(stripChartV9Param('?chart_ws=1&foo=bar&tab=day')).toBe('?foo=bar&tab=day')
    expect(stripChartV9Param('?chart_ws=0')).toBe('')
    expect(stripChartV9Param('?foo=1')).toBe('?foo=1')
    const stripped = stripChartV9Param('?chart_ws=1&foo=bar')
    expect(stripped).not.toContain('chart_state')
    expect(stripped).not.toContain('visible_range')
  })
})

describe('useChartV9Flag hook 行为', () => {
  it('默认 OFF：无 URL/session/local 信号时不开启、不写任何存储', async () => {
    await renderAt('/chart')
    const state = readState()
    expect(state.enabled).toBe(false)
    expect(state.isUrlPreview).toBe(false)
    expect(state.localStorageUnavailable).toBe(false)
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBeNull()
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBeUndefined()
  })

  it('URL chart_ws=1 仅写本标签 session 预览、不污染 localStorage；关闭写 local 0、清过期预览并保留其它 query/hash', async () => {
    await renderAt('/chart?chart_ws=1&tab=day&foo=bar#sec')
    expect(readState().enabled).toBe(true)
    expect(readState().isUrlPreview).toBe(true)
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBe('1')
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBeUndefined()

    await click('chart-disable')
    const state = readState()
    expect(state.enabled).toBe(false)
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('0')
    // localStorage 写成功 -> 过期 session 预览必须被清除，保障跨标签同步
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBeNull()
    const qs = new URLSearchParams(state.search)
    expect(qs.get('chart_ws')).toBeNull()
    expect(qs.get('tab')).toBe('day')
    expect(qs.get('foo')).toBe('bar')
    expect(qs.get('chart_state')).toBeNull()
    expect(qs.get('visible_range')).toBeNull()
    expect(state.hash).toBe('#sec')
  })

  it('URL chart_ws=0 预览下开启：写 local 1、清过期 session 预览并剥离 URL 参数', async () => {
    window.sessionStorage.setItem(CHART_V9_SESSION_PREVIEW_KEY, '0')
    await renderAt('/chart?chart_ws=0&foo=bar#h')
    expect(readState().enabled).toBe(false)

    await click('chart-enable')
    const state = readState()
    expect(state.enabled).toBe(true)
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('1')
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBeNull()
    const qs = new URLSearchParams(state.search)
    expect(qs.get('chart_ws')).toBeNull()
    expect(qs.get('foo')).toBe('bar')
    expect(state.hash).toBe('#h')
  })

  it('非法 URL chart_ws 值不写 session 预览，按优先级安全回落 localStorage', async () => {
    store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    await renderAt('/chart?chart_ws=yes&foo=1', store.api)
    const state = readState()
    expect(state.enabled).toBe(true)
    expect(state.isUrlPreview).toBe(false)
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBeNull()
  })

  it('localStorage 读抛 SecurityError：安全回落 false 且标记 localStorageUnavailable，不崩', async () => {
    const bad: KVStoreLike = {
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError') },
    }
    await renderAt('/chart', bad)
    const state = readState()
    expect(state.enabled).toBe(false)
    expect(state.localStorageUnavailable).toBe(true)
  })

  it('localStorage 写抛 QuotaExceededError：不短路 session 预览写入、不抛错', async () => {
    const bad: KVStoreLike = {
      getItem: () => null,
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError') },
    }
    await renderAt('/chart?chart_ws=1', bad)
    expect(readState().enabled).toBe(true)
    await click('chart-disable')
    const state = readState()
    expect(state.enabled).toBe(false)
    expect(state.localStorageUnavailable).toBe(true)
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBe('0')
    expect(new URLSearchParams(state.search).get('chart_ws')).toBeNull()
  })

  it('sessionStorage 写抛 SecurityError：URL 预览仍可用、不崩，关闭后可回落', async () => {
    const nativeSet = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!.value
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === CHART_V9_SESSION_PREVIEW_KEY) throw new DOMException('denied', 'SecurityError')
      nativeSet.call(this, k, v)
    })
    await renderAt('/chart?chart_ws=1')
    expect(readState().enabled).toBe(true)
    await click('chart-disable')
    const state = readState()
    expect(state.enabled).toBe(false)
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('0')
    expect(new URLSearchParams(state.search).get('chart_ws')).toBeNull()
  })

  it('localPref 变化时快照按完整解析状态更新（缓存比较 localPref，不返回陈旧值）', async () => {
    store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '0' })
    function RerenderProbe() {
      const { enabled } = useChartV9Flag(store.api)
      const [tick, setTick] = useState(0)
      return createElement(
        'div',
        null,
        createElement('output', { id: 'cache-enabled' }, String(enabled)),
        createElement('button', {
          id: 'cache-rerender',
          type: 'button',
          onClick: () => setTick(t => t + 1),
        }, String(tick)),
      )
    }
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/chart'] }, createElement(RerenderProbe)))
    })
    expect(host.querySelector('#cache-enabled')!.textContent).toBe('false')

    // 直接改写 store 的 localPref，不触发 storage 事件 / version bump，仅靠组件重渲染触发 getSnapshot
    store.data[CHART_V9_LOCAL_STORAGE_KEY] = '1'
    await act(async () => { host.querySelector<HTMLButtonElement>('#cache-rerender')!.click() })
    expect(host.querySelector('#cache-enabled')!.textContent).toBe('true')
  })

  it('写 localStorage 成功但 sessionStorage.removeItem 抛 SecurityError：新本地写入立即生效，不被残留 session 预览覆盖', async () => {
    store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '0' })
    window.sessionStorage.setItem(CHART_V9_SESSION_PREVIEW_KEY, '1')
    const nativeRemove = Object.getOwnPropertyDescriptor(Storage.prototype, 'removeItem')!.value
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
      if (k === CHART_V9_SESSION_PREVIEW_KEY) throw new DOMException('denied', 'SecurityError')
      nativeRemove.call(this, k)
    })

    await renderAt('/chart')
    // 初始：残留 session '1' 优先于 local '0'
    expect(readState().enabled).toBe(true)

    await click('chart-disable')
    const state = readState()
    // 本地写入 '0' 成功，虽 removeItem 失败残留旧 session '1'，仍须立即以本地写入为准
    expect(state.enabled).toBe(false)
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('0')
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBe('1')
  })

  it('同标签双实例共享 store 即时同步；storage 事件跨标签同步并清除遮挡的过期 session 预览', async () => {
    const shared = makeMemStore()
    function TwoProbes() {
      const a = useChartV9Flag(shared.api)
      const b = useChartV9Flag(shared.api)
      return createElement(
        'div',
        null,
        createElement('output', { id: 'p-a' }, String(a.enabled)),
        createElement('output', { id: 'p-b' }, String(b.enabled)),
        createElement('button', { id: 'btn-a-enable', type: 'button', onClick: a.enableChartV9 }, 'A开启'),
      )
    }
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/chart'] }, createElement(TwoProbes)))
    })
    expect(host.querySelector('#p-a')!.textContent).toBe('false')
    expect(host.querySelector('#p-b')!.textContent).toBe('false')

    await act(async () => { host.querySelector<HTMLButtonElement>('#btn-a-enable')!.click() })
    expect(host.querySelector('#p-a')!.textContent).toBe('true')
    expect(host.querySelector('#p-b')!.textContent).toBe('true')
    expect(shared.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('1')
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBeNull()

    // 模拟历史 URL 预览残留的 session 预览 '1'，不应长期遮挡外部标签写入的 local '0'
    window.sessionStorage.setItem(CHART_V9_SESSION_PREVIEW_KEY, '1')
    await act(async () => {
      shared.data[CHART_V9_LOCAL_STORAGE_KEY] = '0'
      window.dispatchEvent(new StorageEvent('storage', { key: CHART_V9_LOCAL_STORAGE_KEY }))
    })
    expect(window.sessionStorage.getItem(CHART_V9_SESSION_PREVIEW_KEY)).toBeNull()
    expect(host.querySelector('#p-a')!.textContent).toBe('false')
    expect(host.querySelector('#p-b')!.textContent).toBe('false')

    // 反向：外部标签改写回 '1' -> 立即同步为 true
    await act(async () => {
      shared.data[CHART_V9_LOCAL_STORAGE_KEY] = '1'
      window.dispatchEvent(new StorageEvent('storage', { key: CHART_V9_LOCAL_STORAGE_KEY }))
    })
    expect(host.querySelector('#p-a')!.textContent).toBe('true')
    expect(host.querySelector('#p-b')!.textContent).toBe('true')

    // storage.clear() 事件（key === null）也触发重新读取本地偏好
    delete shared.data[CHART_V9_LOCAL_STORAGE_KEY]
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
    })
    expect(host.querySelector('#p-a')!.textContent).toBe('false')
  })
})

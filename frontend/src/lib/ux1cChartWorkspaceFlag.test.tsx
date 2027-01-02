// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHART_V9_LOCAL_STORAGE_KEY, type KVStoreLike } from '@/lib/chartV9Flag'
import { useUx1cChartWorkspaceFlag } from '@/lib/ux1cChartWorkspaceFlag'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const api: KVStoreLike = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v) },
  }
  return { api, data }
}

function FlagProbe({ localStore }: { localStore: KVStoreLike }) {
  const flag = useUx1cChartWorkspaceFlag(localStore)
  return createElement(
    'div',
    null,
    createElement('output', { id: 'flag-state' }, String(flag.enabled)),
    createElement('button', {
      id: 'btn-enable',
      onClick: () => act(() => { flag.enableWorkspace() }),
    }, '开'),
    createElement('button', {
      id: 'btn-disable',
      onClick: () => act(() => { flag.disableWorkspace() }),
    }, '关'),
  )
}

let host: HTMLDivElement
let root: Root

async function renderAt(search: string, store: KVStoreLike) {
  await act(async () => {
    root.render(
      createElement(MemoryRouter, { initialEntries: [`/chart${search}`] }, createElement(FlagProbe, { localStore: store })),
    )
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** 独立新 root 渲染（避免复用已卸载 root） */
async function renderFresh(search: string, store: KVStoreLike): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const h = document.createElement('div')
  document.body.append(h)
  const r = createRoot(h)
  await act(async () => {
    r.render(
      createElement(MemoryRouter, { initialEntries: [`/chart${search}`] }, createElement(FlagProbe, { localStore: store })),
    )
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  return {
    host: h,
    unmount: async () => {
      await act(async () => { r.unmount() })
      h.remove()
    },
  }
}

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
  window.sessionStorage.clear()
})

describe('UX-1C 开关：显式 0 永久优先与跨标签同步', () => {
  it('OFF 态零写入：无 URL/存储信号时 enabled=false 且不写任何存储', async () => {
    const store = makeMemStore()
    await renderAt('', store.api)
    expect(host.querySelector('#flag-state')!.textContent).toBe('false')
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBeUndefined()
    expect(window.sessionStorage.length).toBe(0)
  })

  it('?chart_workspace=0 与 ?tf-ui-v9-chart-workspace=0 显式关闭永久优先，压过 localStorage=1', async () => {
    const store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    const first = await renderFresh('?chart_workspace=0', store.api)
    expect(first.host.querySelector('#flag-state')!.textContent).toBe('false')
    await first.unmount()
    const second = await renderFresh('?tf-ui-v9-chart-workspace=0', store.api)
    expect(second.host.querySelector('#flag-state')!.textContent).toBe('false')
    await second.unmount()
  })

  it('?chart_workspace=1 显式开启（预览语义：只写本标签 session，不污染 localStorage）', async () => {
    const store = makeMemStore()
    await renderAt('?chart_workspace=1', store.api)
    expect(host.querySelector('#flag-state')!.textContent).toBe('true')
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBeUndefined()
  })

  it('?chart_ws=0 显式关闭压过 session 预览与 localStorage 偏好（hook 层联动）', async () => {
    const store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    window.sessionStorage.setItem('tf-ui-v9-chart-workspace-tab-preview', '1')
    const first = await renderFresh('?chart_ws=0', store.api)
    expect(first.host.querySelector('#flag-state')!.textContent).toBe('false')
    await first.unmount()
    const second = await renderFresh('?chart_ws=1&chart_ws=0', store.api)
    expect(second.host.querySelector('#flag-state')!.textContent).toBe('false')
    await second.unmount()
  })

  it('P3-7 session removeItem 抛错后 disableWorkspace 仍 enabled===false（memoryFallback 语义复用）', async () => {
    const store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    await renderAt('', store.api)
    expect(host.querySelector('#flag-state')!.textContent).toBe('true')
    const originalRemove = window.sessionStorage.removeItem.bind(window.sessionStorage)
    window.sessionStorage.removeItem = () => { throw new Error('SecurityError') }
    try {
      const btn = host.querySelector('#btn-disable') as HTMLButtonElement
      await act(async () => { btn.click() })
      expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('0')
      expect(host.querySelector('#flag-state')!.textContent).toBe('false')
    } finally {
      window.sessionStorage.removeItem = originalRemove
    }
  })

  it('P3-7 全部存储写入抛错后 enableWorkspace 仍 enabled===true（内存兜底复用）', async () => {
    const badStore: KVStoreLike = {
      getItem: () => null,
      setItem: () => { throw new Error('SecurityError') },
    }
    const originalSet = window.sessionStorage.setItem.bind(window.sessionStorage)
    window.sessionStorage.setItem = () => { throw new Error('QuotaExceededError') }
    try {
      const fresh = await renderFresh('', badStore)
      const enable = fresh.host.querySelector('#btn-enable') as HTMLButtonElement
      await act(async () => { enable.click() })
      expect(fresh.host.querySelector('#flag-state')!.textContent).toBe('true')
      await fresh.unmount()
    } finally {
      window.sessionStorage.setItem = originalSet
    }
  })

  it('P2-6 三参数任一显式 0 永久优先：chart_ws=0 压过 chart_workspace=1', async () => {
    const store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    window.sessionStorage.setItem('tf-ui-v9-chart-workspace-tab-preview', '1')
    const first = await renderFresh('?chart_workspace=1&chart_ws=0', store.api)
    expect(first.host.querySelector('#flag-state')!.textContent).toBe('false')
    await first.unmount()
    const second = await renderFresh('?tf-ui-v9-chart-workspace=1&chart_ws=0', store.api)
    expect(second.host.querySelector('#flag-state')!.textContent).toBe('false')
    await second.unmount()
  })

  it('tf-ux-1b-theme 单独开启不派生图表工作区；?ux_preview=1 种子派生 ON 但显式 OFF 优先（UX-4 规则 1）', async () => {
    const store = makeMemStore()
    const themeOnly = await renderFresh('?tf-ux-1b-theme=1', store.api)
    expect(themeOnly.host.querySelector('#flag-state')!.textContent).toBe('false')
    await themeOnly.unmount()
    const seeded = await renderFresh('?ux_preview=1', store.api)
    expect(seeded.host.querySelector('#flag-state')!.textContent).toBe('true')
    await seeded.unmount()
    const explicitOff = await renderFresh('?ux_preview=1&chart_workspace=0', store.api)
    expect(explicitOff.host.querySelector('#flag-state')!.textContent).toBe('false')
    await explicitOff.unmount()
    // sessionStorage 会话保态：同标签切页去掉 ux_preview 后预览态不掉；新会话清空后回到默认 OFF
    const second = await renderFresh('', store.api)
    expect(second.host.querySelector('#flag-state')!.textContent).toBe('true')
    await second.unmount()
    window.sessionStorage.clear()
    const fresh = await renderFresh('', store.api)
    expect(fresh.host.querySelector('#flag-state')!.textContent).toBe('false')
    await fresh.unmount()
  })

  it('显式开启写 localStorage 成功即清 sessionStorage 残留；跨标签 storage 同步翻转', async () => {
    const store = makeMemStore()
    window.sessionStorage.setItem('tf-ui-v9-chart-workspace-tab-preview', '0')
    await renderAt('?chart_workspace=1', store.api)
    expect(host.querySelector('#flag-state')!.textContent).toBe('true')
    const btn = host.querySelector('#btn-enable') as HTMLButtonElement
    await act(async () => { btn.click() })
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('1')
    expect(window.sessionStorage.getItem('tf-ui-v9-chart-workspace-tab-preview')).toBeNull()
    // 跨标签：模拟另一标签写入 storage 事件
    store.data[CHART_V9_LOCAL_STORAGE_KEY] = '0'
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: CHART_V9_LOCAL_STORAGE_KEY }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(host.querySelector('#flag-state')!.textContent).toBe('false')
  })

  it('显式关闭写 localStorage=0；localStorage 写失败回落 sessionStorage', async () => {
    const store = makeMemStore()
    await renderAt('?chart_workspace=1', store.api)
    const disableBtn = host.querySelector('#btn-disable') as HTMLButtonElement
    await act(async () => { disableBtn.click() })
    expect(store.data[CHART_V9_LOCAL_STORAGE_KEY]).toBe('0')
    expect(host.querySelector('#flag-state')!.textContent).toBe('false')
    // localStorage 抛异常场景单独渲染：写失败回落 sessionStorage 且不抛错
    const badStore: KVStoreLike = {
      getItem: () => null,
      setItem: () => { throw new Error('SecurityError') },
    }
    const fresh = await renderFresh('', badStore)
    const enable = fresh.host.querySelector('#btn-enable') as HTMLButtonElement
    await act(async () => { enable.click() })
    expect(window.sessionStorage.getItem('tf-ui-v9-chart-workspace-tab-preview')).toBe('1')
    expect(fresh.host.querySelector('#flag-state')!.textContent).toBe('true')
    await fresh.unmount()
  })
})

// @vitest-environment jsdom
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UxCommandPaletteHost, filterUxCommands } from './UxCommandPalette'
import { ETF_CENTER_LOCAL_STORAGE_KEY, useEtfCenterFlag, type KVStoreLike } from '@/lib/uiV9Flags'
import { CHART_V9_LOCAL_STORAGE_KEY } from '@/lib/chartV9Flag'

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

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  document.body.style.overflow = ''
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.style.overflow = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

function PathProbe() {
  const loc = useLocation()
  return createElement('output', { 'data-testid': 'pathname' }, loc.pathname + loc.search)
}

function Harness({ store, initialOpen = false, onCloseDrawer }: { store: KVStoreLike | null; initialOpen?: boolean; onCloseDrawer?: () => void }) {
  const [open, setOpen] = useState(initialOpen)
  return createElement(
    'div',
    null,
    createElement('button', { id: 'palette-trigger', type: 'button', onClick: () => setOpen(true) }, '打开命令面板'),
    createElement(EtfSubSwitchControl, { store }),
    createElement(Routes, null,
      createElement(Route, { path: '*', element: createElement(PathProbe) }),
    ),
    createElement(UxCommandPaletteHost, { open, onOpenChange: setOpen, localStore: store, onBeforeOpen: onCloseDrawer }),
  )
}

function EtfSubSwitchControl({ store }: { store: KVStoreLike | null }) {
  const etf = useEtfCenterFlag(store)
  return createElement('button', { id: 'etf-sub-toggle', type: 'button', onClick: () => etf.disableEtfCenter() }, '关闭ETF子开关')
}

function renderApp(store: KVStoreLike | null, initial = '/?ux_preview=1', initialOpen = false, onCloseDrawer?: () => void) {
  act(() => {
    root.render(createElement(MemoryRouter, { initialEntries: [initial] },
      createElement(Harness, { store, initialOpen, onCloseDrawer }),
    ))
  })
}

function key(target: EventTarget, init: KeyboardEventInit) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
}

const palette = () => host.querySelector('[data-testid="ux-command-palette"]')
const input = () => host.querySelector('input[aria-label="搜索页面或功能入口"]') as HTMLInputElement

function setQueryValue(v: string) {
  const el = input()
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('受控全局命令面板 UxCommandPalette', () => {
  it('显式 allowlist 同源生成，永不出现图表工作区/chart_ws，全中文无 unknown', () => {
    const store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    renderApp(store.api, '/?ux_preview=1', true)
    expect(palette()).not.toBeNull()
    const tos = Array.from(host.querySelectorAll('[data-ux-cmd-to]')).map(el => el.getAttribute('data-ux-cmd-to'))
    expect(tos.length).toBeGreaterThan(20)
    expect(tos.every(t => t && !t.includes('chart_ws') && !t.includes('/dev'))).toBe(true)
    expect(host.textContent).not.toContain('unknown')
    expect(palette()!.textContent).not.toContain('图表工作区')

    setQueryValue('chart_ws')
    expect(host.querySelectorAll('[data-ux-cmd-to]').length).toBe(0)
  })

  it('OFF（未挂载 Host）时按 Ctrl+K 0 反应、0 弹层', () => {
    const store = makeMemStore()
    act(() => {
      root.render(createElement(MemoryRouter, null, createElement('div', null, '经典模式')))
    })
    key(window, { key: 'k', ctrlKey: true })
    expect(palette()).toBeNull()
    expect(host.textContent).toBe('经典模式')
    void store
  })

  it('Ctrl+K 打开/关闭、输入聚焦、ArrowDown/Up 移动高亮、Enter 导航', () => {
    const store = makeMemStore()
    renderApp(store.api, '/?ux_preview=1', false)
    const trigger = host.querySelector('#palette-trigger') as HTMLButtonElement
    trigger.focus()
    key(window, { key: 'k', ctrlKey: true })
    expect(palette()).not.toBeNull()
    expect(document.activeElement).toBe(input())

    const firstSelected = () => host.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('data-ux-cmd-index')
    expect(firstSelected()).toBe('0')
    key(input(), { key: 'ArrowDown' })
    expect(firstSelected()).toBe('1')
    key(input(), { key: 'ArrowDown' })
    expect(firstSelected()).toBe('2')
    key(input(), { key: 'ArrowUp' })
    expect(firstSelected()).toBe('1')

    const expectedTo = host.querySelectorAll('[data-ux-cmd-to]')[1].getAttribute('data-ux-cmd-to')
    key(input(), { key: 'Enter' })
    expect(palette()).toBeNull()
    expect(host.querySelector('[data-testid="pathname"]')!.textContent).toBe(expectedTo)
  })

  it('Escape 仅关闭命令面板：不误关底层监听浮层，焦点归还触发元素', () => {
    const store = makeMemStore()
    const outerEscapeSpy = vi.fn()
    // 模拟抽屉等底层浮层的 window bubble 监听
    const onWinKey = (e: KeyboardEvent) => { if (e.key === 'Escape') outerEscapeSpy() }
    window.addEventListener('keydown', onWinKey)
    try {
      renderApp(store.api, '/?ux_preview=1', false)
      const trigger = host.querySelector('#palette-trigger') as HTMLButtonElement
      trigger.focus()
      act(() => trigger.click())
      expect(palette()).not.toBeNull()
      key(input(), { key: 'Escape' })
      expect(palette()).toBeNull()
      expect(outerEscapeSpy).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(trigger)
    } finally {
      window.removeEventListener('keydown', onWinKey)
    }
  })

  it('显式 allowlist 实时受子开关过滤：显式关闭 ETF 后立即搜不到 /etf，重新打开 store 键也不被派生篡改', () => {
    const store = makeMemStore({ [ETF_CENTER_LOCAL_STORAGE_KEY]: '0' })
    renderApp(store.api, '/?ux_preview=1', true)
    setQueryValue('ETF')
    let tos = Array.from(host.querySelectorAll('[data-ux-cmd-to]')).map(el => el.getAttribute('data-ux-cmd-to'))
    expect(tos).not.toContain('/etf')
    expect(store.data[ETF_CENTER_LOCAL_STORAGE_KEY]).toBe('0') // 未覆写用户显式关闭

    // 场景 2：先开启 master 派生可见，再通过子开关按钮显式关闭 -> 命令面板立即不可搜出 /etf
    act(() => root.unmount())
    host.remove()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    window.sessionStorage.clear()
    const store2 = makeMemStore()
    renderApp(store2.api, '/?ux_preview=1', true)
    setQueryValue('ETF中心')
    tos = Array.from(host.querySelectorAll('[data-ux-cmd-to]')).map(el => el.getAttribute('data-ux-cmd-to'))
    expect(tos).toContain('/etf')
    act(() => (host.querySelector('#etf-sub-toggle') as HTMLButtonElement).click())
    tos = Array.from(host.querySelectorAll('[data-ux-cmd-to]')).map(el => el.getAttribute('data-ux-cmd-to'))
    expect(tos).not.toContain('/etf')
  })

  it('空搜索结果展示中文引导与「清除筛选」按钮，点击后恢复全部结果；overscroll-behavior 为 contain', () => {
    const store = makeMemStore()
    renderApp(store.api, '/?ux_preview=1', true)
    const listbox = host.querySelector('#ux-command-listbox') as HTMLElement
    expect(listbox.style.overscrollBehavior).toBe('contain')
    expect(input().className).toContain('text-[16px]')

    setQueryValue('绝对不存在的功能zzz999')
    expect(host.querySelector('[data-testid="ux-command-empty"]')).not.toBeNull()
    expect(host.textContent).toContain('未找到匹配的页面或功能入口')
    const clearBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '清除筛选') as HTMLButtonElement
    act(() => clearBtn.click())
    expect(input().value).toBe('')
    expect(host.querySelectorAll('[data-ux-cmd-to]').length).toBeGreaterThan(20)
  })

  it('P2-1：Ctrl+Shift+K / Ctrl+Alt+K 不打开；关闭态输入框/文本域/下拉/contenteditable 内 Ctrl+K 不抢焦点；打开态 Ctrl+K 正常关闭', () => {
    const store = makeMemStore()
    renderApp(store.api, '/?ux_preview=1', false)
    key(window, { key: 'k', ctrlKey: true, shiftKey: true })
    expect(palette()).toBeNull()
    key(window, { key: 'k', ctrlKey: true, altKey: true })
    expect(palette()).toBeNull()

    const inputEl = document.createElement('input')
    const ta = document.createElement('textarea')
    const sel = document.createElement('select')
    const ce = document.createElement('div')
    ce.setAttribute('contenteditable', 'true')
    const ceChild = document.createElement('span')
    ceChild.textContent = '可编辑子节点'
    ce.appendChild(ceChild)
    for (const el of [inputEl, ta, sel, ce]) document.body.appendChild(el)
    try {
      for (const el of [inputEl, ta, sel, ceChild]) {
        inputEl.focus()
        if (el === inputEl) expect(document.activeElement).toBe(inputEl)
        act(() => {
          const ev = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
          el.dispatchEvent(ev)
          expect(ev.defaultPrevented).toBe(false)
        })
        expect(palette()).toBeNull()
      }
      expect(document.activeElement).toBe(inputEl)
    } finally {
      for (const el of [inputEl, ta, sel, ce]) el.remove()
    }

    const trigger = host.querySelector('#palette-trigger') as HTMLButtonElement
    trigger.focus()
    key(window, { key: 'k', ctrlKey: true })
    expect(palette()).not.toBeNull()
    expect(document.activeElement).toBe(input())
    // 打开态焦点位于面板 input 内时 Ctrl+K 仍正常切换关闭
    key(input(), { key: 'k', ctrlKey: true })
    expect(palette()).toBeNull()
  })

  it('P2-2：打开时锁定 document.body 滚动并给遮罩 overscroll-contain，关闭/卸载恢复原 overflow 值', () => {
    const store = makeMemStore()
    document.body.style.overflow = 'scroll'
    try {
      renderApp(store.api, '/?ux_preview=1', false)
      expect(document.body.style.overflow).toBe('scroll')
      key(window, { key: 'k', ctrlKey: true })
      expect(palette()).not.toBeNull()
      expect(document.body.style.overflow).toBe('hidden')
      expect(host.querySelector('[data-testid="ux-command-backdrop"]')!.className).toContain('overscroll-contain')

      key(window, { key: 'k', ctrlKey: true })
      expect(palette()).toBeNull()
      expect(document.body.style.overflow).toBe('scroll')

      key(window, { key: 'k', ctrlKey: true })
      expect(palette()).not.toBeNull()
      expect(document.body.style.overflow).toBe('hidden')
      act(() => root.unmount())
      expect(document.body.style.overflow).toBe('scroll')
      root = createRoot(host)
    } finally {
      document.body.style.overflow = ''
    }
  })

  it('filterUxCommands 纯函数匹配中文标签、路径与关键词', () => {
    const items = [
      { id: '1', label: '每日复盘', to: '/review', sceneLabel: '复盘', keywords: ['复盘', '/review'] },
      { id: '2', label: 'ETF 中心', to: '/etf', sceneLabel: '发现', keywords: ['ETF', '/etf'] },
    ]
    expect(filterUxCommands(items, '').length).toBe(2)
    expect(filterUxCommands(items, '复盘')[0].to).toBe('/review')
    expect(filterUxCommands(items, 'etf')[0].to).toBe('/etf')
    expect(filterUxCommands(items, '没有').length).toBe(0)
  })

  it('P3-5（PR-UX5-1 R2）：接收 analysisMenus 后合法可见动态分析项可搜直达，非法 slug 与隐藏项物理拒收', () => {
    const store = makeMemStore()
    const analysisMenus = [
      { id: 'alpha_lab', label: '阿尔法实验室' },
      { id: 'ok_2', label: '动态二号' },
      { id: 'bad slug', label: '非法空格菜单' },
      { id: '../escape', label: '非法穿越菜单' },
      { id: 'hidden_menu', label: '隐藏配置菜单', visible: false },
    ]
    act(() => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/'] },
        createElement('div', null,
          createElement(PathProbe),
          createElement(UxCommandPaletteHost, { open: true, onOpenChange: () => {}, localStore: store.api, analysisMenus }),
        ),
      ))
    })

    const tos = () => Array.from(host.querySelectorAll('[data-ux-cmd-to]')).map(el => el.getAttribute('data-ux-cmd-to'))
    expect(tos()).toContain('/analysis/alpha_lab')
    expect(tos()).toContain('/analysis/ok_2')
    expect(tos().some(t => t && (t.includes('bad') || t.includes('escape') || t.includes('hidden_menu') || t.includes('%')))).toBe(false)

    // 中文标签搜索并点击直达
    setQueryValue('阿尔法')
    expect(tos()).toEqual(['/analysis/alpha_lab'])
    const opt = host.querySelector('[data-ux-cmd-to="/analysis/alpha_lab"]') as HTMLButtonElement
    act(() => { opt.click() })
    expect(host.querySelector('[data-testid="pathname"]')?.textContent).toBe('/analysis/alpha_lab')

    // 重开并验证非法与隐藏项即使搜索其名称/ID 也 0 结果
    act(() => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/'] },
        createElement(UxCommandPaletteHost, { open: true, onOpenChange: () => {}, localStore: store.api, analysisMenus }),
      ))
    })
    for (const q of ['bad slug', '非法空格菜单', 'hidden_menu', '隐藏配置菜单', 'escape']) {
      setQueryValue(q)
      expect(tos(), `query=${q}`).toEqual([])
    }

    // 不传 analysisMenus 时动态项不出现
    act(() => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/'] },
        createElement(UxCommandPaletteHost, { open: true, onOpenChange: () => {}, localStore: store.api }),
      ))
    })
    setQueryValue('alpha_lab')
    expect(tos()).toEqual([])
  })
})

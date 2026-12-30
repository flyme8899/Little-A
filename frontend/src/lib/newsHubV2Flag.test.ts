// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NEWS_HUB_V2_LOCAL_STORAGE_KEY,
  NEWS_HUB_V2_SESSION_PREVIEW_KEY,
  readNewsHubV2UrlParam,
  resolveNewsHubV2Enabled,
  safeResolveNewsHubV2Enabled,
  stripNewsHubV2Params,
  useNewsHubV2Flag,
} from './newsHubV2Flag'
import type { KVStoreLike } from './uiV9Flags'

function makeMemoryStore(initial: Record<string, string> = {}): KVStoreLike & {
  data: Record<string, string>
  setItem: ReturnType<typeof vi.fn>
} {
  const data: Record<string, string> = { ...initial }
  return {
    data,
    getItem: (key: string) => (key in data ? data[key] : null),
    setItem: vi.fn((key: string, value: string) => {
      data[key] = value
    }),
  }
}

type FlagValue = ReturnType<typeof useNewsHubV2Flag>

function Probe({ store, onValue }: { store: KVStoreLike | null; onValue: (v: FlagValue) => void }) {
  const v = useNewsHubV2Flag(store)
  const loc = useLocation()
  onValue(v)
  return createElement('div', { 'data-testid': 'state' }, `${v.enabled ? 'on' : 'off'}|${loc.pathname}${loc.search}`)
}

describe('newsHubV2Flag pure helpers', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.sessionStorage.clear()
  })

  afterEach(() => {
    window.sessionStorage.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('parses legal and illegal URL params case-insensitively with trim', () => {
    expect(readNewsHubV2UrlParam('?news_hub_v2=1')).toBe(true)
    expect(readNewsHubV2UrlParam('?news_hub_v2=TRUE')).toBe(true)
    expect(readNewsHubV2UrlParam('?news_hub_v2=%20on%20')).toBe(true)
    expect(readNewsHubV2UrlParam('?news_hub_v2=0')).toBe(false)
    expect(readNewsHubV2UrlParam('?news_hub_v2=False')).toBe(false)
    expect(readNewsHubV2UrlParam('?news_hub_v2=OFF')).toBe(false)
    expect(readNewsHubV2UrlParam('?news_hub_v2=yes')).toBeNull()
    expect(readNewsHubV2UrlParam('?news_hub_v2=')).toBeNull()
    expect(readNewsHubV2UrlParam('')).toBeNull()
  })

  it('resolves priority URL > session > local > false and strips params correctly', () => {
    expect(resolveNewsHubV2Enabled('?news_hub_v2=0', '1', '1')).toBe(false)
    expect(resolveNewsHubV2Enabled('?news_hub_v2=1', '0', '0')).toBe(true)
    expect(resolveNewsHubV2Enabled('?news_hub_v2=bad', '0', '1')).toBe(true)
    expect(resolveNewsHubV2Enabled('', '0', '1')).toBe(true)
    expect(resolveNewsHubV2Enabled('', '1', '0')).toBe(false)
    expect(resolveNewsHubV2Enabled('', '1', null)).toBe(true)
    expect(resolveNewsHubV2Enabled('', null, null)).toBe(false)

    expect(stripNewsHubV2Params('?tab=calendar&news_hub_v2=1&foo=bar')).toBe('?foo=bar')
    expect(stripNewsHubV2Params('?tab=calendar&news_hub_v2=1&foo=bar', '/news-hub-v2', true))
      .toBe('?tab=calendar&foo=bar')
    expect(stripNewsHubV2Params('?tab=calendar&news_hub_v2=1', '/settings')).toBe('?tab=calendar')
    expect(stripNewsHubV2Params('?news_hub_v2=1')).toBe('')
  })

  it('safeResolve isolates localStore and sessionStorage failures', () => {
    const badStore: KVStoreLike = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
    }
    window.sessionStorage.setItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY, '1')
    expect(safeResolveNewsHubV2Enabled('', badStore)).toBe(true)
    expect(safeResolveNewsHubV2Enabled('?news_hub_v2=0', badStore)).toBe(false)
  })
})

describe('useNewsHubV2Flag integration', () => {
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
    window.sessionStorage.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function mountAt(entry: string, store: KVStoreLike | null) {
    let current: FlagValue | null = null
    act(() => root.unmount())
    act(() => {
      root = createRoot(host)
      root.render(createElement(
        MemoryRouter,
        { initialEntries: [entry] },
        createElement(Routes, null, createElement(Route, {
          path: '*',
          element: createElement(Probe, { store, onValue: (v: FlagValue) => { current = v } }),
        })),
      ))
    })
    return () => {
      if (!current) throw new Error('probe not mounted')
      return current as FlagValue
    }
  }

  it('defaults to false and URL preview writes session only, never localStore', () => {
    const store = makeMemoryStore()
    const get = mountAt('/news-hub-v2', store)
    expect(get().enabled).toBe(false)

    const s1 = makeMemoryStore()
    const g1 = mountAt('/news-hub-v2?news_hub_v2=1', s1)
    expect(g1().enabled).toBe(true)
    expect(g1().isUrlPreview).toBe(true)
    expect(s1.setItem).not.toHaveBeenCalled()
    expect(window.sessionStorage.getItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY)).toBe('1')

    const s2 = makeMemoryStore()
    const g2 = mountAt('/news-hub-v2?news_hub_v2=true', s2)
    expect(g2().enabled).toBe(true)
    expect(s2.setItem).not.toHaveBeenCalled()
  })

  it('URL news_hub_v2=0 overrides localStore 1, and session preview beats localStore 0', () => {
    const store = makeMemoryStore({ [NEWS_HUB_V2_LOCAL_STORAGE_KEY]: '1' })
    const getOff = mountAt('/news-hub-v2?news_hub_v2=0', store)
    expect(getOff().enabled).toBe(false)

    const store2 = makeMemoryStore({ [NEWS_HUB_V2_LOCAL_STORAGE_KEY]: '0' })
    window.sessionStorage.setItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY, '1')
    const getOn = mountAt('/news-hub-v2', store2)
    expect(getOn().enabled).toBe(true)
  })

  it('enableNewsHubV2 writes local 1, clears session 0, keeps enabled and strips URL param with keepTab', () => {
    const store = makeMemoryStore({ [NEWS_HUB_V2_LOCAL_STORAGE_KEY]: '0' })
    window.sessionStorage.setItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY, '0')
    const get = mountAt('/news-hub-v2?news_hub_v2=1&tab=calendar', store)
    expect(get().enabled).toBe(true)
    expect(get().isUrlPreview).toBe(true)

    act(() => get().enableNewsHubV2())
    expect(store.data[NEWS_HUB_V2_LOCAL_STORAGE_KEY]).toBe('1')
    expect(window.sessionStorage.getItem(NEWS_HUB_V2_SESSION_PREVIEW_KEY)).toBeNull()
    expect(get().enabled).toBe(true)
    expect(get().isUrlPreview).toBe(false)
    expect(host.textContent).toContain('?tab=calendar')
  })

  it('falls back to session/memory without throwing and flags storage unavailable on setItem failure', () => {
    const store: KVStoreLike = {
      getItem: () => null,
      setItem: () => { throw new Error('quota denied') },
    }
    const get = mountAt('/news-hub-v2', store)
    expect(get().enabled).toBe(false)

    act(() => get().enableNewsHubV2())
    expect(get().enabled).toBe(true)
    expect(get().localStorageUnavailable).toBe(true)

    act(() => get().disableNewsHubV2())
    expect(get().enabled).toBe(false)
    expect(get().localStorageUnavailable).toBe(true)
  })

  it('uses memoryFallback when both local and session writes fail', () => {
    const originalSetItem = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k, v) {
      if (this === window.sessionStorage) throw new Error('session denied')
      return originalSetItem.call(this, k, v)
    })
    try {
      const badStore: KVStoreLike = { getItem: () => null, setItem: () => { throw new Error('denied') } }
      const get = mountAt('/news-hub-v2', badStore)
      act(() => get().enableNewsHubV2())
      expect(get().enabled).toBe(true)
      expect(get().localStorageUnavailable).toBe(true)

      act(() => get().disableNewsHubV2())
      expect(get().enabled).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps enabled from URL even when localStore.getItem throws', async () => {
    const store: KVStoreLike = {
      getItem: () => { throw new Error('read blocked') },
      setItem: () => {},
    }
    const get = mountAt('/news-hub-v2?news_hub_v2=1', store)
    expect(get().enabled).toBe(true)
    await act(async () => { await Promise.resolve() })
    expect(get().enabled).toBe(true)
  })

  it('resets cached fallback state after all subscribers unmount and remount fresh', () => {
    const originalSetItem = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k, v) {
      if (this === window.sessionStorage) throw new Error('session denied')
      return originalSetItem.call(this, k, v)
    })
    const badStore: KVStoreLike = { getItem: () => null, setItem: () => { throw new Error('denied') } }
    const get1 = mountAt('/news-hub-v2', badStore)
    act(() => get1().enableNewsHubV2())
    expect(get1().enabled).toBe(true)
    expect(get1().localStorageUnavailable).toBe(true)
    spy.mockRestore()

    window.sessionStorage.clear()
    act(() => root.unmount())
    act(() => {
      root = createRoot(host)
    })
    const s2 = makeMemoryStore()
    const get2 = mountAt('/news-hub-v2', s2)
    expect(get2().enabled).toBe(false)
    expect(get2().localStorageUnavailable).toBe(false)
  })
})

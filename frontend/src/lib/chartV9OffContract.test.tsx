// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHART_V9_LOCAL_STORAGE_KEY, useChartV9Flag, type KVStoreLike } from './chartV9Flag'
import { QK } from './queryKeys'

function makeMemStore(init: Record<string, string> = {}) {
  const data: Record<string, string> = { ...init }
  const api: KVStoreLike = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v) },
  }
  return { api, data }
}

function ExtraChartChild({ onMount }: { onMount: () => void }) {
  useEffect(() => { onMount() }, [onMount])
  return createElement('div', { id: 'extra-chart-child' }, 'chart-mounted')
}

function Consumer({
  localStore,
  onMount,
  queryFn,
}: {
  localStore: KVStoreLike
  onMount: () => void
  queryFn: () => Promise<{ symbol: string; rows: never[] }>
}) {
  const { enabled } = useChartV9Flag(localStore)
  useQuery({
    queryKey: QK.kline('600000.SH', '2026-12-01', '2026-12-31', '', null),
    queryFn,
    enabled,
  })
  return createElement(
    'div',
    null,
    createElement('output', { id: 'flag-state' }, String(enabled)),
    enabled ? createElement(ExtraChartChild, { onMount }) : null,
  )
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
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe('默认 OFF 零额外挂载 / 零额外请求契约', () => {
  it('默认 tf-ui-v9-chart-workspace 关闭且无激活 chart state：不挂载额外图表组件、不触发任何查询', async () => {
    const store = makeMemStore()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onMount = vi.fn()
    const queryFn = vi.fn(async () => ({ symbol: '600000.SH', rows: [] }))

    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ['/chart'] },
            createElement(Consumer, { localStore: store.api, onMount, queryFn }),
          ),
        ),
      )
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    expect(host.querySelector('#flag-state')!.textContent).toBe('false')
    expect(host.querySelector('#extra-chart-child')).toBeNull()
    expect(onMount).not.toHaveBeenCalled()
    expect(queryFn).not.toHaveBeenCalled()
    expect(client.getQueryData(QK.kline('600000.SH', '2026-12-01', '2026-12-31', '', null))).toBeUndefined()
    expect(client.getQueryCache().getAll().every(query => query.state.fetchStatus === 'idle')).toBe(true)
  })

  it('正向对照：localStorage 显式偏好开启后才挂载额外组件并触发一次查询', async () => {
    const store = makeMemStore({ [CHART_V9_LOCAL_STORAGE_KEY]: '1' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onMount = vi.fn()
    const queryFn = vi.fn(async () => ({ symbol: '600000.SH', rows: [] as never[] }))

    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ['/chart'] },
            createElement(Consumer, { localStore: store.api, onMount, queryFn }),
          ),
        ),
      )
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    expect(host.querySelector('#flag-state')!.textContent).toBe('true')
    expect(host.querySelector('#extra-chart-child')).not.toBeNull()
    expect(onMount).toHaveBeenCalledTimes(1)
    expect(queryFn).toHaveBeenCalledTimes(1)
  })
})

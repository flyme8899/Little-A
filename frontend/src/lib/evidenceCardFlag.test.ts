// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EVIDENCE_CARD_LOCAL_STORAGE_KEY,
  EVIDENCE_CARD_SESSION_PREVIEW_KEY,
  EVIDENCE_CARD_URL_PARAM,
  readEvidenceCardUrlParam,
  resolveEvidenceCardEnabled,
  safeResolveEvidenceCardEnabled,
  stripEvidenceCardParam,
  useEvidenceCardFlag,
  type KVStoreLike,
} from './evidenceCardFlag'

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

function Probe({ storeProp }: { storeProp: KVStoreLike | null }) {
  const { enabled, enableEvidenceCard, disableEvidenceCard } = useEvidenceCardFlag(storeProp)
  const location = useLocation()
  return createElement(
    'div',
    null,
    createElement(
      'output',
      { id: 'state' },
      JSON.stringify({ enabled, search: location.search, path: location.pathname }),
    ),
    createElement('button', { id: 'enable', type: 'button', onClick: enableEvidenceCard }, 'enable'),
    createElement('button', { id: 'disable', type: 'button', onClick: disableEvidenceCard }, 'disable'),
  )
}

function readState() {
  const raw = host.querySelector('#state')?.textContent ?? '{}'
  return JSON.parse(raw) as { enabled: boolean; search: string; path: string }
}

async function renderAt(entry: string, storeProp: KVStoreLike | null = null) {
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

async function clickBtn(id: string) {
  const btn = host.querySelector<HTMLButtonElement>(`#${id}`)
  expect(btn).not.toBeNull()
  await act(async () => { btn!.click() })
}

describe('evidenceCardFlag 纯函数', () => {
  it('默认开关为 false 且键名固定', () => {
    expect(EVIDENCE_CARD_LOCAL_STORAGE_KEY).toBe('tf-ui-v9-evidence-card')
    expect(EVIDENCE_CARD_URL_PARAM).toBe('evidence_card')
    expect(resolveEvidenceCardEnabled('', null, null)).toBe(false)
    expect(resolveEvidenceCardEnabled('?foo=1', null, null)).toBe(false)
  })

  it('URL 参数只接受 1/0', () => {
    expect(readEvidenceCardUrlParam('?evidence_card=1')).toBe(true)
    expect(readEvidenceCardUrlParam('?evidence_card=0')).toBe(false)
    expect(readEvidenceCardUrlParam('?evidence_card=yes')).toBeNull()
    expect(readEvidenceCardUrlParam('')).toBeNull()
  })

  it('优先级: URL > sessionStorage 预览 > 本地偏好 > false', () => {
    expect(resolveEvidenceCardEnabled('?evidence_card=1', '0', '0')).toBe(true)
    expect(resolveEvidenceCardEnabled('?evidence_card=0', '1', '1')).toBe(false)
    expect(resolveEvidenceCardEnabled('', '0', '1')).toBe(true)
    expect(resolveEvidenceCardEnabled('', '1', '0')).toBe(false)
    expect(resolveEvidenceCardEnabled('', '1', null)).toBe(true)
    expect(resolveEvidenceCardEnabled('', null, null)).toBe(false)
  })

  it('stripEvidenceCardParam 只删自己的参数', () => {
    expect(stripEvidenceCardParam('?evidence_card=1&foo=bar')).toBe('?foo=bar')
    expect(stripEvidenceCardParam('?evidence_card=1')).toBe('')
    expect(stripEvidenceCardParam('')).toBe('')
  })

  it('safeResolve 在存储抛异常时安全回 false', () => {
    expect(safeResolveEvidenceCardEnabled('?evidence_card=1', null)).toBe(true)
    const broken: KVStoreLike = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
    }
    // 与 uiV9Flags.safeResolve* 同口径: 存储读取抛异常时整条链路安全回 false。
    expect(safeResolveEvidenceCardEnabled('?evidence_card=1', broken)).toBe(false)
    expect(safeResolveEvidenceCardEnabled('', broken)).toBe(false)
  })
})

describe('useEvidenceCardFlag', () => {
  it('默认 OFF: 不带参数且无偏好时 enabled=false', async () => {
    await renderAt('/monitor')
    expect(readState().enabled).toBe(false)
  })

  it('?evidence_card=1 只写 sessionStorage 不写 localStorage', async () => {
    await renderAt('/monitor?evidence_card=1')
    expect(readState().enabled).toBe(true)
    expect(window.sessionStorage.getItem(EVIDENCE_CARD_SESSION_PREVIEW_KEY)).toBe('1')
    expect(store.data[EVIDENCE_CARD_LOCAL_STORAGE_KEY]).toBeUndefined()
  })

  it('?evidence_card=0 显式关闭并覆盖本地偏好', async () => {
    const withPref = makeMemStore({ [EVIDENCE_CARD_LOCAL_STORAGE_KEY]: '1' })
    await renderAt('/monitor?evidence_card=0', withPref.api)
    expect(readState().enabled).toBe(false)
  })

  it('一键回退: disable 去掉 URL 参数并写 sessionStorage=0', async () => {
    const withPref = makeMemStore({ [EVIDENCE_CARD_LOCAL_STORAGE_KEY]: '1' })
    await renderAt('/monitor?evidence_card=1&tab=alerts', withPref.api)
    expect(readState().enabled).toBe(true)
    await clickBtn('disable')
    const state = readState()
    expect(state.enabled).toBe(false)
    expect(state.search).toBe('?tab=alerts')
    expect(state.path).toBe('/monitor')
    expect(window.sessionStorage.getItem(EVIDENCE_CARD_SESSION_PREVIEW_KEY)).toBe('0')
    expect(withPref.data[EVIDENCE_CARD_LOCAL_STORAGE_KEY]).toBe('0')
  })

  it('无本地注入 (null) 时仍可通过 URL 临时预览并在回退后关闭', async () => {
    await renderAt('/monitor?evidence_card=1', null)
    expect(readState().enabled).toBe(true)
    await clickBtn('disable')
    expect(readState().enabled).toBe(false)
    expect(readState().search).toBe('')
  })

  it('enable 写 localStore=1 并清除 URL 参数', async () => {
    await renderAt('/monitor?evidence_card=0', store.api)
    await clickBtn('enable')
    const state = readState()
    expect(state.enabled).toBe(true)
    expect(state.search).toBe('')
    expect(store.data[EVIDENCE_CARD_LOCAL_STORAGE_KEY]).toBe('1')
  })

  it('存储抛异常时回退内存态, 不崩', async () => {
    const broken: KVStoreLike = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
    }
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    await renderAt('/monitor', broken)
    expect(readState().enabled).toBe(false)
    await clickBtn('enable')
    expect(readState().enabled).toBe(true)
  })
})

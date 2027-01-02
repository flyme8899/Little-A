// @vitest-environment jsdom
import { act, createElement, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UX4_CANONICAL_CONTEXT,
  Ux4CanonicalProvider,
  createUx4CanonicalStore,
  useUx4CanonicalCommit,
  useUx4CanonicalContext,
  useUx4CanonicalSelector,
  type Ux4CanonicalContextPatch,
  type Ux4CanonicalContextState,
} from './ux4CanonicalContext'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => { root.unmount() })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  host.remove()
})

const selectSymbol = (s: Ux4CanonicalContextState): string | null => s.symbol

describe('ux4CanonicalContext 单一 Canonical Context 契约', () => {
  it('默认契约字段完整且 fail-closed（sourceSnapshotHash 严格 null，禁乐观 fresh）', () => {
    expect(DEFAULT_UX4_CANONICAL_CONTEXT).toEqual({
      route: '',
      symbol: null,
      asOf: null,
      shareAsofMode: 'display_compat',
      adjustment: 'none',
      strictPit: false,
      sourceSnapshotHash: null,
      dataStatus: 'unavailable',
      shortcutSuppressed: false,
      decisionSteps: { step1Confirmed: false, step2Confirmed: false, step3Acknowledged: false },
      cloudBriefingStatus: 'idle',
    })
    expect(Object.isFrozen(DEFAULT_UX4_CANONICAL_CONTEXT)).toBe(true)
  })

  it('纯 store commitCanonicalContext 单事务合并：一次通知、无部分状态、no-op 不通知且引用不变', () => {
    const store = createUx4CanonicalStore()
    const seen: Ux4CanonicalContextState[] = []
    const unsub = store.subscribe(() => { seen.push(store.getState()) })

    store.commitCanonicalContext({
      symbol: '600000.SH',
      asOf: '2026-12-31',
      shareAsofMode: 'strict_pit',
      strictPit: true,
      adjustment: 'forward',
      sourceSnapshotHash: 'abc123',
      dataStatus: 'fresh',
      shortcutSuppressed: true,
      decisionSteps: { step1Confirmed: true },
      cloudBriefingStatus: 'unavailable',
      route: '/stock-analysis',
    })
    expect(seen).toHaveLength(1)
    const committed = seen[0]!
    expect(committed).toMatchObject({
      symbol: '600000.SH',
      asOf: '2026-12-31',
      shareAsofMode: 'strict_pit',
      strictPit: true,
      adjustment: 'forward',
      sourceSnapshotHash: 'abc123',
      dataStatus: 'fresh',
      shortcutSuppressed: true,
      decisionSteps: { step1Confirmed: true, step2Confirmed: false, step3Acknowledged: false },
      cloudBriefingStatus: 'unavailable',
      route: '/stock-analysis',
    })
    expect(Object.isFrozen(committed)).toBe(true)
    expect(Object.isFrozen(committed.decisionSteps)).toBe(true)

    store.commitCanonicalContext({})
    store.commitCanonicalContext({ symbol: '600000.SH', decisionSteps: { step1Confirmed: true } })
    expect(seen).toHaveLength(1)
    expect(store.getState()).toBe(committed)

    // 非法运行时枚举值 fail-closed 忽略
    store.commitCanonicalContext({ adjustment: 'qfq' as unknown as 'none', dataStatus: 'bogus' as unknown as 'fresh' })
    expect(store.getState().adjustment).toBe('forward')
    expect(store.getState().dataStatus).toBe('fresh')
    unsub()
  })

  it('选择器订阅隔离：无关字段提交不重渲染订阅者，Provider 与子树绝不重挂载', () => {
    let symbolRenders = 0
    let cloudRenders = 0
    let consumerMounts = 0
    const commits: Array<(patch: Ux4CanonicalContextPatch) => void> = []

    function SymbolSubscriber() {
      symbolRenders += 1
      const symbol = useUx4CanonicalSelector(selectSymbol)
      const mountRef = useRef(false)
      useEffect(() => {
        if (!mountRef.current) {
          mountRef.current = true
          consumerMounts += 1
        }
      }, [])
      return createElement('span', { 'data-testid': 'sym' }, symbol ?? 'none')
    }

    function CloudSubscriber() {
      cloudRenders += 1
      const status = useUx4CanonicalSelector(s => s.cloudBriefingStatus)
      return createElement('span', { 'data-testid': 'cloud' }, status)
    }

    function Committer() {
      const commit = useUx4CanonicalCommit()
      commits.push(commit)
      return null
    }

    act(() => {
      root.render(
        createElement(
          Ux4CanonicalProvider,
          { initialValue: { symbol: '000001.SZ' } },
          createElement(Committer),
          createElement(SymbolSubscriber),
          createElement(CloudSubscriber),
        ),
      )
    })
    expect(symbolRenders).toBe(1)
    expect(cloudRenders).toBe(1)
    expect(consumerMounts).toBe(1)
    const commit = commits[0]!

    // 只改 cloudBriefingStatus：SymbolSubscriber 不重渲染，CloudSubscriber 渲染一次
    act(() => { commit({ cloudBriefingStatus: 'available' }) })
    expect(symbolRenders).toBe(1)
    expect(cloudRenders).toBe(2)
    expect(host.querySelector('[data-testid="cloud"]')!.textContent).toBe('available')

    // 同时改 symbol + cloudBriefingStatus：单次事务内各自最多渲染一次且拿到同一帧最新值
    act(() => {
      commit({ symbol: '600519.SH', cloudBriefingStatus: 'unavailable', decisionSteps: { step2Confirmed: true } })
    })
    expect(symbolRenders).toBe(2)
    expect(cloudRenders).toBe(3)
    expect(consumerMounts).toBe(1)
    expect(host.querySelector('[data-testid="sym"]')!.textContent).toBe('600519.SH')
  })

  it('useUx4CanonicalContext 暴露完整字段与稳定 commitCanonicalContext；自定义 isEqual 支持对象切片', () => {
    const patchesSeen: Array<ReturnType<typeof useUx4CanonicalContext>> = []
    let stepsRenders = 0

    function FullProbe() {
      const ctx = useUx4CanonicalContext()
      patchesSeen.push(ctx)
      const steps = useUx4CanonicalSelector(
        s => ({ first: s.decisionSteps.step1Confirmed }),
        (a, b) => a.first === b.first,
      )
      stepsRenders += 1
      return createElement('div', null, `${ctx.symbol}:${steps.first}`)
    }

    act(() => {
      root.render(createElement(Ux4CanonicalProvider, null, createElement(FullProbe)))
    })
    expect(patchesSeen[0]!.symbol).toBeNull()
    act(() => { patchesSeen[0]!.commitCanonicalContext({ symbol: '300750.SZ', decisionSteps: { step1Confirmed: true } }) })
    expect(patchesSeen.at(-1)!.symbol).toBe('300750.SZ')
    expect(patchesSeen.at(-1)!.decisionSteps.step1Confirmed).toBe(true)
    expect(host.textContent).toBe('300750.SZ:true')

    // 修改无关字段：FullProbe 因 useUx4CanonicalContext 全量订阅会重渲染，但 steps 自定义 isEqual 切片引用不变
    const beforeStepsRenders = stepsRenders
    act(() => { patchesSeen.at(-1)!.commitCanonicalContext({ route: '/paper' }) })
    expect(patchesSeen.at(-1)!.route).toBe('/paper')
    expect(stepsRenders).toBeGreaterThan(beforeStepsRenders)
  })

  it('useUx4CanonicalCommit 只提交不订阅：状态变化不触发纯提交方重渲染', () => {
    let committerRenders = 0
    let externalCommit: ((p: Ux4CanonicalContextPatch) => void) | null = null

    function PureCommitter() {
      committerRenders += 1
      externalCommit = useUx4CanonicalCommit()
      return null
    }
    function ValueProbe() {
      const v = useUx4CanonicalSelector(s => s.asOf)
      return createElement('output', { id: 'asof' }, v ?? '')
    }

    act(() => {
      root.render(createElement(Ux4CanonicalProvider, null, createElement(PureCommitter), createElement(ValueProbe)))
    })
    expect(committerRenders).toBe(1)
    act(() => { externalCommit!({ asOf: '2027-01-04' }) })
    expect(committerRenders).toBe(1)
    expect(host.querySelector('#asof')!.textContent).toBe('2027-01-04')
  })

  it('Provider 外使用 hook 抛出明确中文错误', () => {
    function Bad() {
      useUx4CanonicalContext()
      return null
    }
    expect(() => {
      act(() => { root.render(createElement(Bad)) })
    }).toThrow(/Ux4CanonicalProvider/)
  })
})

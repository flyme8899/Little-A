/**
 * Wave UX-4 单一 Canonical Context（PR-UX4-1 契约底座，供 PR-UX4-4 / PR-UX4-5 无损消费）。
 *
 * 冻结规范 §规则 3：
 * - symbol / as_of / share_asof_mode / adjustment / strict_pit / route 等由单一上下文持有；
 * - `commitCanonicalContext(patch)` 单次事务合并提交、单次通知，订阅同一事务内所有字段同帧一致；
 * - 基于 `useSyncExternalStore` + 订阅选择器：无关字段变化不重渲染订阅者；
 * - Provider 内部持有稳定 store 引用（不因状态提交触发自身重渲染），绝不导致 `<Outlet>` 重挂载；
 * - 纯内存上下文：0 localStorage/sessionStorage 写入、0 网络请求。
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { FreshnessStatus, MarketStateEnvelope } from './marketStateEnvelope'

export type Ux4ShareAsofMode = MarketStateEnvelope['share_asof_mode']
export type Ux4Adjustment = MarketStateEnvelope['adjustment']
export type Ux4DataStatus = FreshnessStatus

export type Ux4CloudBriefingStatus =
  | 'idle'
  | 'loading'
  | 'available'
  | 'unavailable'
  | 'disabled'
  | 'forbidden'
  | 'offline'

export interface Ux4DecisionStepsState {
  readonly step1Confirmed: boolean
  readonly step2Confirmed: boolean
  readonly step3Acknowledged: boolean
}

export interface Ux4CanonicalContextState {
  readonly route: string
  readonly symbol: string | null
  readonly asOf: string | null
  readonly shareAsofMode: Ux4ShareAsofMode
  readonly adjustment: Ux4Adjustment
  readonly strictPit: boolean
  readonly sourceSnapshotHash: string | null
  readonly dataStatus: Ux4DataStatus
  readonly shortcutSuppressed: boolean
  readonly decisionSteps: Ux4DecisionStepsState
  readonly cloudBriefingStatus: Ux4CloudBriefingStatus
}

export type Ux4CanonicalContextPatch = Partial<Omit<Ux4CanonicalContextState, 'decisionSteps'>> & {
  readonly decisionSteps?: Partial<Ux4DecisionStepsState>
}

export interface Ux4CanonicalContextValue extends Ux4CanonicalContextState {
  readonly commitCanonicalContext: (patch: Ux4CanonicalContextPatch) => void
}

export const DEFAULT_UX4_DECISION_STEPS: Ux4DecisionStepsState = Object.freeze({
  step1Confirmed: false,
  step2Confirmed: false,
  step3Acknowledged: false,
})

export const DEFAULT_UX4_CANONICAL_CONTEXT: Ux4CanonicalContextState = Object.freeze({
  route: '',
  symbol: null,
  asOf: null,
  shareAsofMode: 'display_compat',
  adjustment: 'none',
  strictPit: false,
  sourceSnapshotHash: null,
  dataStatus: 'unavailable',
  shortcutSuppressed: false,
  decisionSteps: DEFAULT_UX4_DECISION_STEPS,
  cloudBriefingStatus: 'idle',
})

const VALID_SHARE_ASOF_MODES: readonly Ux4ShareAsofMode[] = ['display_compat', 'strict_pit']
const VALID_ADJUSTMENTS: readonly Ux4Adjustment[] = ['none', 'forward']
const VALID_DATA_STATUSES: readonly Ux4DataStatus[] = ['fresh', 'stale', 'reconnecting', 'unavailable', 'backfill']
const VALID_CLOUD_BRIEFING_STATUSES: readonly Ux4CloudBriefingStatus[] = [
  'idle', 'loading', 'available', 'unavailable', 'disabled', 'forbidden', 'offline',
]

export interface Ux4CanonicalStore {
  readonly getState: () => Ux4CanonicalContextState
  readonly subscribe: (onChange: () => void) => () => void
  readonly commitCanonicalContext: (patch: Ux4CanonicalContextPatch) => void
}

function freezeState(state: Ux4CanonicalContextState): Ux4CanonicalContextState {
  const decisionSteps = Object.freeze({ ...state.decisionSteps })
  return Object.freeze({ ...state, decisionSteps })
}

/** 纯内存 Canonical Store 工厂（可脱离 React 单测；Provider 与非 React 消费者共用同一事务语义）。 */
export function createUx4CanonicalStore(initial?: Partial<Ux4CanonicalContextState>): Ux4CanonicalStore {
  const base: Ux4CanonicalContextState = initial
    ? {
        ...DEFAULT_UX4_CANONICAL_CONTEXT,
        ...initial,
        decisionSteps: { ...DEFAULT_UX4_DECISION_STEPS, ...(initial.decisionSteps ?? {}) },
      }
    : DEFAULT_UX4_CANONICAL_CONTEXT
  let state: Ux4CanonicalContextState = freezeState(base)
  const listeners = new Set<() => void>()

  const commitCanonicalContext = (patch: Ux4CanonicalContextPatch): void => {
    if (!patch || typeof patch !== 'object') return
    type MutableDraft = { -readonly [K in keyof Ux4CanonicalContextState]: Ux4CanonicalContextState[K] }
    const next: MutableDraft = { ...state }
    if (typeof patch.route === 'string') next.route = patch.route
    if (patch.symbol !== undefined) next.symbol = patch.symbol
    if (patch.asOf !== undefined) next.asOf = patch.asOf
    if (patch.shareAsofMode !== undefined && VALID_SHARE_ASOF_MODES.includes(patch.shareAsofMode)) {
      next.shareAsofMode = patch.shareAsofMode
    }
    if (patch.adjustment !== undefined && VALID_ADJUSTMENTS.includes(patch.adjustment)) {
      next.adjustment = patch.adjustment
    }
    if (typeof patch.strictPit === 'boolean') next.strictPit = patch.strictPit
    if (patch.sourceSnapshotHash !== undefined) next.sourceSnapshotHash = patch.sourceSnapshotHash
    if (patch.dataStatus !== undefined && VALID_DATA_STATUSES.includes(patch.dataStatus)) {
      next.dataStatus = patch.dataStatus
    }
    if (typeof patch.shortcutSuppressed === 'boolean') next.shortcutSuppressed = patch.shortcutSuppressed
    if (patch.cloudBriefingStatus !== undefined && VALID_CLOUD_BRIEFING_STATUSES.includes(patch.cloudBriefingStatus)) {
      next.cloudBriefingStatus = patch.cloudBriefingStatus
    }
    if (patch.decisionSteps && typeof patch.decisionSteps === 'object') {
      next.decisionSteps = {
        step1Confirmed: typeof patch.decisionSteps.step1Confirmed === 'boolean'
          ? patch.decisionSteps.step1Confirmed
          : state.decisionSteps.step1Confirmed,
        step2Confirmed: typeof patch.decisionSteps.step2Confirmed === 'boolean'
          ? patch.decisionSteps.step2Confirmed
          : state.decisionSteps.step2Confirmed,
        step3Acknowledged: typeof patch.decisionSteps.step3Acknowledged === 'boolean'
          ? patch.decisionSteps.step3Acknowledged
          : state.decisionSteps.step3Acknowledged,
      }
    }

    const prev = state
    const unchanged = prev.route === next.route
      && prev.symbol === next.symbol
      && prev.asOf === next.asOf
      && prev.shareAsofMode === next.shareAsofMode
      && prev.adjustment === next.adjustment
      && prev.strictPit === next.strictPit
      && prev.sourceSnapshotHash === next.sourceSnapshotHash
      && prev.dataStatus === next.dataStatus
      && prev.shortcutSuppressed === next.shortcutSuppressed
      && prev.decisionSteps.step1Confirmed === next.decisionSteps.step1Confirmed
      && prev.decisionSteps.step2Confirmed === next.decisionSteps.step2Confirmed
      && prev.decisionSteps.step3Acknowledged === next.decisionSteps.step3Acknowledged
      && prev.cloudBriefingStatus === next.cloudBriefingStatus
    if (unchanged) return

    state = freezeState(next)
    listeners.forEach(listener => listener())
  }

  const subscribe = (onChange: () => void): (() => void) => {
    listeners.add(onChange)
    return () => {
      listeners.delete(onChange)
    }
  }

  return {
    getState: () => state,
    subscribe,
    commitCanonicalContext,
  }
}

interface CanonicalContextBridge {
  readonly store: Ux4CanonicalStore
  readonly commitCanonicalContext: (patch: Ux4CanonicalContextPatch) => void
}

const CanonicalStoreContext = createContext<CanonicalContextBridge | null>(null)

export interface Ux4CanonicalProviderProps {
  readonly children?: ReactNode
  readonly initialValue?: Partial<Ux4CanonicalContextState>
  /** `initialValue` 的兼容别名；两者同时给出时以 `initialValue` 为准。 */
  readonly initialContext?: Partial<Ux4CanonicalContextState>
}

export function Ux4CanonicalProvider({ children, initialValue, initialContext }: Ux4CanonicalProviderProps) {
  const storeRef = useRef<Ux4CanonicalStore | null>(null)
  if (!storeRef.current) {
    storeRef.current = createUx4CanonicalStore(initialValue ?? initialContext)
  }
  const store = storeRef.current
  const bridge = useMemo<CanonicalContextBridge>(
    () => ({ store, commitCanonicalContext: store.commitCanonicalContext }),
    [store],
  )
  return <CanonicalStoreContext.Provider value={bridge}>{children}</CanonicalStoreContext.Provider>
}

function useCanonicalBridge(): CanonicalContextBridge {
  const bridge = useContext(CanonicalStoreContext)
  if (!bridge) {
    throw new Error('useUx4CanonicalContext / useUx4CanonicalSelector 必须在 Ux4CanonicalProvider 内使用')
  }
  return bridge
}

/** 仅订阅单个字段/派生切片：选择器返回值按 `isEqual`（默认 Object.is）相等时不重渲染。 */
export function useUx4CanonicalSelector<T>(
  selector: (state: Ux4CanonicalContextState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const { store } = useCanonicalBridge()
  const getSnapshot = useMemo(() => {
    let hasLast = false
    let last: T | undefined
    return (): T => {
      const next = selector(store.getState())
      if (hasLast && isEqual(last as T, next)) return last as T
      hasLast = true
      last = next
      return next
    }
  }, [store, selector, isEqual])
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

/** 读取完整上下文（含 `commitCanonicalContext` 事务提交方法）。 */
export function useUx4CanonicalContext(): Ux4CanonicalContextValue {
  const { commitCanonicalContext } = useCanonicalBridge()
  const state = useUx4CanonicalSelector(useCallback(s => s, []))
  return useMemo(
    () => ({ ...state, commitCanonicalContext }),
    [state, commitCanonicalContext],
  )
}

/** 仅获取稳定的 `commitCanonicalContext` 提交函数（不订阅任何状态字段，提交方自身零重渲染）。 */
export function useUx4CanonicalCommit(): (patch: Ux4CanonicalContextPatch) => void {
  return useCanonicalBridge().commitCanonicalContext
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { buildDrawerEnvelope, type BuiltDrawerEnvelope, type DecisionDrawerOpenInput, type RedlistState } from './contract'
import { defaultDrawerDataLoader, type DrawerDataLoader, type DrawerLoadedData } from './drawerDataSource'
import { DecisionDrawerHost } from './DecisionDrawerHost'

export interface ActiveDrawerSession {
  readonly seq: number
  readonly input: DecisionDrawerOpenInput
  readonly built: BuiltDrawerEnvelope
  readonly triggerEl: HTMLElement | null
  readonly scrollPositions: readonly { readonly el: HTMLElement; readonly top: number }[]
  readonly windowScrollY: number
  readonly bodyOverflow: string
}

export interface LoadedDrawerState {
  readonly seq: number
  readonly status: 'loading' | 'ready' | 'error'
  readonly data: DrawerLoadedData | null
}

export interface DecisionDrawerContextValue {
  readonly enabled: boolean
  readonly isOpen: boolean
  readonly session: ActiveDrawerSession | null
  readonly loaded: LoadedDrawerState
  readonly openDrawer: (input: DecisionDrawerOpenInput, triggerEl?: HTMLElement | null) => void
  readonly closeDrawer: () => void
}

const NOOP = () => {}

const DEFAULT_CONTEXT: DecisionDrawerContextValue = {
  enabled: false,
  isOpen: false,
  session: null,
  loaded: { seq: 0, status: 'loading', data: null },
  openDrawer: NOOP,
  closeDrawer: NOOP,
}

const DecisionDrawerContext = createContext<DecisionDrawerContextValue>(DEFAULT_CONTEXT)

export function useDecisionDrawer(): DecisionDrawerContextValue {
  return useContext(DecisionDrawerContext)
}

export interface DecisionDrawerProviderProps {
  readonly enabled: boolean
  readonly children: ReactNode
  readonly dataLoader?: DrawerDataLoader
  /** 纯前端依赖注入红榜状态（未注入时严格默认 redlist_unavailable）；可为函数按会话返回。 */
  readonly redlistState?: RedlistState | ((input: DecisionDrawerOpenInput) => RedlistState | undefined)
  /** 供纯前端单测注入确定性时钟（历史/当日判断）。 */
  readonly now?: Date
}

function collectScrollPositions(anchor: HTMLElement | null): { el: HTMLElement; top: number }[] {
  const targets = new Set<HTMLElement>()
  if (document.scrollingElement instanceof HTMLElement) targets.add(document.scrollingElement)
  if (document.documentElement) targets.add(document.documentElement)
  document.querySelectorAll<HTMLElement>('main').forEach(el => targets.add(el))
  let node: HTMLElement | null = anchor
  while (node) {
    targets.add(node)
    node = node.parentElement
  }
  const list: { el: HTMLElement; top: number }[] = []
  targets.forEach(el => {
    list.push({ el, top: el.scrollTop })
  })
  return list
}

export function DecisionDrawerProvider({
  enabled,
  children,
  dataLoader = defaultDrawerDataLoader,
  redlistState,
  now,
}: DecisionDrawerProviderProps) {
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const sessionRef = useRef<ActiveDrawerSession | null>(null)
  const loaderRef = useRef(dataLoader)
  loaderRef.current = dataLoader
  const [session, setSession] = useState<ActiveDrawerSession | null>(null)
  const [loaded, setLoaded] = useState<LoadedDrawerState>({ seq: 0, status: 'loading', data: null })

  const disposeSession = useCallback((restoreFocus: boolean) => {
    const active = sessionRef.current
    sessionRef.current = null
    if (active) {
      document.body.style.overflow = active.bodyOverflow
      active.scrollPositions.forEach(item => {
        if (item.el.scrollTop !== item.top) item.el.scrollTop = item.top
      })
      if (window.scrollY !== active.windowScrollY) window.scrollTo(0, active.windowScrollY)
      if (restoreFocus && active.triggerEl && active.triggerEl.isConnected !== false) {
        try {
          active.triggerEl.focus({ preventScroll: true })
        } catch {
          // 非焦点元素安全忽略
        }
      }
    }
    setSession(null)
    setLoaded(prev => ({ seq: prev.seq, status: 'loading', data: null }))
  }, [])

  const closeDrawer = useCallback(() => {
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    disposeSession(true)
  }, [disposeSession])

  const openDrawer = useCallback((input: DecisionDrawerOpenInput, triggerEl?: HTMLElement | null) => {
    if (!enabled) return
    // 已打开状态下切票/重开：先释放上一会话的滚锁与 scrollTop 快照（不归还旧焦点），避免 bodyOverflow 叠加污染。
    if (sessionRef.current !== null) {
      disposeSession(false)
    }
    const built = buildDrawerEnvelope(input)
    seqRef.current += 1
    const seq = seqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    const targetTrigger = triggerEl
      ?? (input && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null)
    const scrollPositions = collectScrollPositions(targetTrigger)
    const bodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const winY = typeof window !== 'undefined' ? window.scrollY : 0

    // 切票/重开立刻丢弃上一票会话与草稿上下文（Host 按 seq key 重挂载）。
    const nextSession: ActiveDrawerSession = {
      seq,
      input,
      built,
      triggerEl: targetTrigger,
      scrollPositions,
      windowScrollY: winY,
      bodyOverflow,
    }
    sessionRef.current = nextSession
    setLoaded({ seq, status: 'loading', data: null })
    setSession(nextSession)

    let task: Promise<DrawerLoadedData>
    try {
      task = Promise.resolve(loaderRef.current(input, built.envelope, controller.signal))
    } catch {
      if (!controller.signal.aborted && seq === seqRef.current) {
        setLoaded({ seq, status: 'error', data: null })
      }
      return
    }
    task
      .then(data => {
        if (controller.signal.aborted || seq !== seqRef.current) return
        setLoaded({ seq, status: 'ready', data })
      })
      .catch(() => {
        if (controller.signal.aborted || seq !== seqRef.current) return
        setLoaded({ seq, status: 'error', data: null })
      })
  }, [enabled, disposeSession])

  // 开关由 ON 切 OFF 时立即中止并清理会话，绝不留存抽屉 DOM 或草稿。
  useEffect(() => {
    if (!enabled && sessionRef.current !== null) {
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      disposeSession(true)
    }
  }, [enabled, disposeSession])

  useEffect(() => {
    return () => {
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      const active = sessionRef.current
      if (active) {
        document.body.style.overflow = active.bodyOverflow
        active.scrollPositions.forEach(item => {
          item.el.scrollTop = item.top
        })
      }
      sessionRef.current = null
    }
  }, [])

  const value = useMemo<DecisionDrawerContextValue>(() => ({
    enabled,
    isOpen: enabled && session !== null,
    session: enabled ? session : null,
    loaded,
    openDrawer,
    closeDrawer,
  }), [enabled, session, loaded, openDrawer, closeDrawer])

  return (
    <DecisionDrawerContext.Provider value={value}>
      {children}
      {enabled && session && (
        <DecisionDrawerHost
          key={session.seq}
          session={session}
          loaded={loaded}
          closeDrawer={closeDrawer}
          redlistState={redlistState}
          now={now}
        />
      )}
    </DecisionDrawerContext.Provider>
  )
}

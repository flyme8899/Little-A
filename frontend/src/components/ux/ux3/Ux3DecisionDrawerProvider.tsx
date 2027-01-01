import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { DecisionDrawerProvider, useDecisionDrawer } from '@/components/ux/decisionDrawer/DecisionDrawerContext'
import type { DecisionDrawerOpenInput, RedlistState, RedlistStatus } from '@/components/ux/decisionDrawer/contract'
import type { DrawerDataLoader } from '@/components/ux/decisionDrawer/drawerDataSource'
import { normalizeAshareSymbolCode } from '@/components/ux/decisionDrawer/entryAdapters'
import {
  adaptUx3RedlistForDrawer,
  buildDrawerRedlistContextFromInput,
  evaluateUx3RedlistSameSourceGate,
  fetchLocalBriefingRedlist,
  isStrictIsoDate,
} from '@/lib/localBriefing'

export interface Ux3SessionRedlistFact {
  readonly symbol: string
  readonly redlistStatus: RedlistStatus | null
  readonly sameSourceVerified: boolean
}

export const Ux3LastRedlistContext = createContext<Ux3SessionRedlistFact | null>(null)

interface SessionRedlistEntry {
  readonly sessionSeq: number
  readonly symbol: string
  readonly snapshot: unknown | null
  readonly fact: Ux3SessionRedlistFact
}

interface InnerLoaderProps {
  readonly activeSessionSeqRef: { current: number | null }
  readonly onResult: (entry: SessionRedlistEntry | null) => void
}

/** 在 DecisionDrawerProvider 内部只读追踪当前会话并拉取红榜快照（0 DOM 输出）。 */
function Ux3SessionRedlistLoader({ activeSessionSeqRef, onResult }: InnerLoaderProps) {
  const drawer = useDecisionDrawer()
  const seqRef = useRef(0)
  const session = drawer.isOpen ? drawer.session : null
  activeSessionSeqRef.current = session ? session.seq : null

  useEffect(() => {
    const currentSeq = ++seqRef.current
    if (!session) {
      onResult(null)
      return
    }
    const symbol = normalizeAshareSymbolCode(session.input.symbol)
    if (!symbol) {
      onResult(null)
      return
    }
    const controller = new AbortController()
    const sessionSeq = session.seq
    const inputSnapshot = session.input
    const date = isStrictIsoDate(inputSnapshot.asOf) ? inputSnapshot.asOf : null
    fetchLocalBriefingRedlist(symbol, date, controller.signal)
      .then(data => {
        if (controller.signal.aborted || seqRef.current !== currentSeq) return
        const gate = evaluateUx3RedlistSameSourceGate(buildDrawerRedlistContextFromInput(inputSnapshot), data)
        onResult({
          sessionSeq,
          symbol,
          snapshot: data,
          fact: { symbol, redlistStatus: gate.allowed ? data.redlist_status : null, sameSourceVerified: gate.allowed },
        })
      })
      .catch(() => {
        if (controller.signal.aborted || seqRef.current !== currentSeq) return
        onResult({
          sessionSeq,
          symbol,
          snapshot: null,
          fact: { symbol, redlistStatus: null, sameSourceVerified: false },
        })
      })
    return () => controller.abort()
  }, [session, onResult])

  return null
}

export interface Ux3DecisionDrawerProviderProps {
  readonly enabled: boolean
  /** tf-ux-3-cockpit-briefing 开关：OFF 时严格透传 UX-2 原始行为（0 redlist 请求、0 redlistState 注入）。 */
  readonly ux3Enabled: boolean
  readonly children: ReactNode
  readonly dataLoader?: DrawerDataLoader
  readonly now?: Date
}

/**
 * UX-3 单向只读红榜源接线（纯适配器）：
 * - `ux3Enabled=false` 时 `redlistState=undefined`、不挂载内层追踪器 → 与 UX-2A/UX-2B 100% 一致；
 * - `ux3Enabled=true` 时先过 §3.2 强同源闸门，未通过返回 unavailable 交 UX-2 既有门二次阻断（0 绕过）。
 */
export function Ux3DecisionDrawerProvider({
  enabled,
  ux3Enabled,
  children,
  dataLoader,
  now,
}: Ux3DecisionDrawerProviderProps) {
  const [entry, setEntry] = useState<SessionRedlistEntry | null>(null)
  const activeSessionSeqRef = useRef<number | null>(null)

  const handleResult = useCallback((next: SessionRedlistEntry | null) => {
    setEntry(prev => {
      if (prev === null && next === null) return prev
      if (prev && next && prev.sessionSeq === next.sessionSeq && prev.symbol === next.symbol && prev.snapshot === next.snapshot) {
        return prev
      }
      return next
    })
  }, [])

  const redlistState = useCallback((input: DecisionDrawerOpenInput): RedlistState => {
    const symbol = normalizeAshareSymbolCode(input.symbol)
    const matched = entry
      && activeSessionSeqRef.current !== null
      && entry.sessionSeq === activeSessionSeqRef.current
      && entry.symbol === symbol
      ? entry.snapshot
      : null
    const drawerCtx = buildDrawerRedlistContextFromInput(input)
    return adaptUx3RedlistForDrawer(drawerCtx, matched).state
  }, [entry])

  const activeFact = ux3Enabled && entry ? entry.fact : null

  return (
    <Ux3LastRedlistContext.Provider value={activeFact}>
      <DecisionDrawerProvider
        enabled={enabled}
        dataLoader={dataLoader}
        redlistState={ux3Enabled && enabled ? redlistState : undefined}
        now={now}
      >
        {ux3Enabled && enabled && (
          <Ux3SessionRedlistLoader activeSessionSeqRef={activeSessionSeqRef} onResult={handleResult} />
        )}
        {children}
      </DecisionDrawerProvider>
    </Ux3LastRedlistContext.Provider>
  )
}

/** 供卡片按需读取最近一次抽屉核验的红榜事实角标（未核验同票返回 null，不伪造红榜状态）。 */
export function useLastUx3RedlistFactForSymbol(symbol: string | null): Ux3SessionRedlistFact | null {
  const ctx = useContext(Ux3LastRedlistContext)
  if (!ctx || !symbol || ctx.symbol !== symbol) return null
  return ctx
}

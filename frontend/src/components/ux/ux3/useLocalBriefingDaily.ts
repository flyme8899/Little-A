import { useEffect, useRef, useState } from 'react'
import {
  classifyLocalBriefingError,
  fetchLocalBriefingDaily,
  fetchLocalBriefingStatus,
  type LocalBriefingDailyResponse,
  type LocalBriefingErrorKind,
  type LocalBriefingStatusResponse,
} from '@/lib/localBriefing'

export interface LocalBriefingDailyState {
  readonly statusData: LocalBriefingStatusResponse | null
  readonly statusErrorKind: LocalBriefingErrorKind | null
  readonly daily: LocalBriefingDailyResponse | null
  readonly dailyErrorKind: LocalBriefingErrorKind | null
  readonly dailyReasonCode: string | null
  readonly loading: boolean
  readonly available: boolean
}

/** 只读消费 status + daily：切日期带 AbortController + 单调 seq 防晚到串日。 */
export function useLocalBriefingDaily(selectedDate: string | null): LocalBriefingDailyState {
  const [statusData, setStatusData] = useState<LocalBriefingStatusResponse | null>(null)
  const [statusErrorKind, setStatusErrorKind] = useState<LocalBriefingErrorKind | null>(null)
  const [daily, setDaily] = useState<LocalBriefingDailyResponse | null>(null)
  const [dailyErrorKind, setDailyErrorKind] = useState<LocalBriefingErrorKind | null>(null)
  const [dailyReasonCode, setDailyReasonCode] = useState<string | null>(null)
  /** 当前 daily 对应的请求日期（undefined 表示尚无已落地结果；切日首帧起即可与 selectedDate 比对拦截旧数据）。 */
  const [loadedDate, setLoadedDate] = useState<string | null | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const seqRef = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    fetchLocalBriefingStatus(controller.signal)
      .then(data => {
        if (controller.signal.aborted) return
        setStatusData(data)
        setStatusErrorKind(data.status === 'available' ? null : 'unavailable')
      })
      .catch(err => {
        if (controller.signal.aborted || (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError')) return
        setStatusData(null)
        setStatusErrorKind(classifyLocalBriefingError(err))
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    const currentSeq = ++seqRef.current
    const controller = new AbortController()
    setLoading(true)
    setDaily(null)
    setDailyErrorKind(null)
    setDailyReasonCode(null)
    fetchLocalBriefingDaily(selectedDate, controller.signal)
      .then(data => {
        if (controller.signal.aborted || seqRef.current !== currentSeq) return
        setLoading(false)
        setLoadedDate(selectedDate)
        if (data && data.status === 'available') {
          setDaily(data)
          setDailyErrorKind(null)
          setDailyReasonCode(data.reason_code ?? null)
        } else {
          setDaily(null)
          setDailyErrorKind('unavailable')
          setDailyReasonCode(data && typeof data.reason_code === 'string' ? data.reason_code : null)
        }
      })
      .catch(err => {
        if (controller.signal.aborted || seqRef.current !== currentSeq) return
        if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') return
        setLoading(false)
        setLoadedDate(selectedDate)
        setDaily(null)
        setDailyErrorKind(classifyLocalBriefingError(err))
        setDailyReasonCode(null)
      })
    return () => controller.abort()
  }, [selectedDate])

  const isDateMatch = loadedDate === selectedDate
  const available = daily !== null && daily.status === 'available' && dailyErrorKind === null && isDateMatch
  return { statusData, statusErrorKind, daily: available ? daily : null, dailyErrorKind, dailyReasonCode, loading, available }
}

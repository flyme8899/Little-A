/**
 * LaCrosshairBar — 主图上方固定 28px 防遮挡十字星信息条（模块 D + P2-1 窄屏零裁切根治）。
 *
 * - 严格固定 28px 高度（box-sizing:border-box），绝不覆盖 / 遮挡主图蜡烛；
 * - 宽屏（>480px）单行 28px 排布；窄屏（<=480px）两行超紧凑微排布装入精确 28px
 *   （2×12px 行高 + 1px gap + 2px padding = 27px <= 28px），收盘价与成交量 0 裁切；
 * - 第 1 行（高优核心）：压缩时间 + 收<C> + 量<V>；第 2 行：开<O> + 高<H> + 低<L>；
 * - 周/月压缩 MM-DD~MM-DD、日 MM-DD、分钟窄屏 HH:MM；成交量 123456→12.3万、123456789→1.23亿；
 * - 完整信息（完整时间/区间、OHLC、成交量）放根节点 aria-label 与 title，宽窄屏都不截断；
 * - `tabular-nums` 等宽数字 + 全中文标签，0 英文 unknown。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'

export interface Ux1cCrosshairBarDatum {
  readonly time: string
  /** 周/月真实桶区间（P2-2 对齐 first_bar_time/last_bar_time）；日K/分钟为 null */
  readonly startTime?: string | null
  readonly endTime?: string | null
  readonly open: number | null
  readonly high: number | null
  readonly low: number | null
  readonly close: number | null
  readonly volume: number | null
}

const NARROW_MEDIA_QUERY = '(max-width: 480px)'

/** 响应式窄屏判定（<=480px 命中；jsdom/无 matchMedia 安全回落 false）。 */
function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    let mq: MediaQueryList | null = null
    try {
      mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(NARROW_MEDIA_QUERY) : null
    } catch {
      mq = null
    }
    if (!mq) return
    const update = () => setNarrow(mq!.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq!.removeEventListener('change', update)
  }, [])
  return narrow
}

/** 窄屏压缩时间：'2026-12-25' → '12-25'；'2026-12-31 09:30:00' → '12-31 09:30'。 */
export function ux1cCompactStamp(raw: string): string {
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/)
  if (!m) return raw
  const md = `${m[2]}-${m[3]}`
  return m[4] ? `${md} ${m[4]}:${m[5]}` : md
}

/** 分钟窄屏只保留 HH:MM（<=360px 极限压缩）。 */
export function ux1cCompactMinuteTime(raw: string): string {
  const m = raw.match(/[ T](\d{2}):(\d{2})/)
  return m ? `${m[1]}:${m[2]}` : ux1cCompactStamp(raw)
}

/** 成交量紧凑单位（P3-4③）：123456→12.3万、123456789→1.23亿。 */
export function ux1cCompactVolume(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (abs >= 1e8) return `${(value / 1e8).toFixed(2)}亿`
  if (abs >= 1e4) return `${(value / 1e4).toFixed(1)}万`
  return String(value)
}

function fmt(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return String(Math.round(value * 1000) / 1000)
}

function timeRange(datum: Ux1cCrosshairBarDatum, narrow: boolean): string {
  if (datum.startTime && datum.endTime) {
    // 周/月区间压缩为 MM-DD~MM-DD（宽窄屏同款紧凑可读区间）
    return `${ux1cCompactStamp(datum.startTime.slice(0, 10))}~${ux1cCompactStamp(datum.endTime.slice(0, 10))}`
  }
  if (datum.time.includes('T') || datum.time.includes(':')) {
    return narrow ? ux1cCompactMinuteTime(datum.time) : ux1cCompactStamp(datum.time)
  }
  return ux1cCompactStamp(datum.time)
}

const BASE_STYLE: CSSProperties = {
  height: 28,
  minHeight: 28,
  maxHeight: 28,
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
  overflowX: 'hidden',
  overflowY: 'hidden',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  minWidth: 0,
  maxWidth: '100%',
}

const FIELD_LABEL_STYLE: CSSProperties = { flexShrink: 0 }

function Field({ label, value, field }: { label: string; value: string; field?: string }) {
  return (
    <span data-la-bar-field={field} style={FIELD_LABEL_STYLE}>
      {label}
      {' '}
      {value}
    </span>
  )
}

export function LaCrosshairBar({ datum, isLive }: { datum: Ux1cCrosshairBarDatum; isLive: boolean }) {
  const narrow = useNarrowViewport()
  const state = isLive ? '最新' : '选中'
  const timeText = datum.time ? timeRange(datum, narrow) : '—'
  const closeText = fmt(datum.close)
  const volumeText = ux1cCompactVolume(datum.volume)

  // 完整信息（不截断）：完整时间/区间原文、OHLC、成交量原文
  const fullTime = datum.startTime && datum.endTime
    ? `${datum.startTime} ~ ${datum.endTime}`
    : (datum.time || '—')
  const ariaText = `十字星信息条 ${state}｜时间 ${fullTime}｜开 ${fmt(datum.open)}｜高 ${fmt(datum.high)}｜低 ${fmt(datum.low)}｜收 ${closeText}｜量 ${datum.volume === null || !Number.isFinite(datum.volume) ? '—' : String(datum.volume)}`

  const containerStyle: CSSProperties = narrow
    ? {
        ...BASE_STYLE,
        flexDirection: 'column',
        justifyContent: 'center',
        gap: 1,
        padding: '1px 6px',
        fontSize: 10,
        lineHeight: '12px',
        letterSpacing: 0,
      }
    : {
        ...BASE_STYLE,
        flexDirection: 'row',
        gap: 4,
        padding: '0 8px',
        fontSize: 11,
      }

  const coreRow: ReactNode = (
    <>
      <Field label="时间" value={timeText} field="time" />
      <Field label="收" value={closeText} field="close" />
      <Field label="量" value={volumeText} field="volume" />
    </>
  )
  const ohlcRow: ReactNode = (
    <>
      <Field label="开" value={fmt(datum.open)} />
      <Field label="高" value={fmt(datum.high)} />
      <Field label="低" value={fmt(datum.low)} />
    </>
  )

  return (
    <div
      data-testid="ux1c-crosshair-bar"
      className="ux1c-crosshair-bar w-full"
      style={containerStyle}
      role="status"
      aria-label={ariaText}
      title={ariaText}
    >
      {narrow ? (
        <>
          <div style={{ display: 'flex', gap: 4, minWidth: 0, maxWidth: '100%' }}>
            <span style={{ flexShrink: 0 }}>{state}</span>
            {coreRow}
          </div>
          <div style={{ display: 'flex', gap: 4, minWidth: 0, maxWidth: '100%' }}>
            {ohlcRow}
          </div>
        </>
      ) : (
        <>
          <span style={{ flexShrink: 0 }}>{state}</span>
          {coreRow}
          {ohlcRow}
        </>
      )}
    </div>
  )
}

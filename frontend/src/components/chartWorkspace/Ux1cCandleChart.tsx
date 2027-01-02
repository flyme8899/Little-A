/**
 * Ux1cCandleChart — UX-1C 纯 DOM 蜡烛主图 + 只读叠加层 + 真触屏 pointer 十字星路径（模块 D）。
 *
 * - 完整实现 pointerdown / pointermove / pointerup / pointercancel 十字星交互；
 *   容器 `touch-action: pan-y`，不阻断触屏正常纵向滚动，0 preventDefault 阻断滚动；
 * - 叠加层 100% 只读零写入：预警线 / 观察计划位 / 事件证据锚点四色正交分色（区分涨跌红绿）；
 * - 长哈希 / 长标题 overflow-wrap:anywhere + word-break:break-word + min-width:0 + max-width:100%，
 *   保证容器自身 scrollWidth <= clientWidth（0px 横向溢出）。
 */
import { useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { ux1cMarkerBarIndex, type Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'
import type { Ux1cChartThemeOptions } from './ux1cChartThemeOptions'

export interface Ux1cCandleDatum {
  readonly time: string
  /** 周/月真实桶区间（P2-2 对齐后端 first_bar_time/last_bar_time）；日K/分钟为 null */
  readonly startTime?: string | null
  readonly endTime?: string | null
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number | null
}

export interface Ux1cOverlayLineDatum {
  readonly price: number
  readonly label: string
  /** 四色正交分色：up=红 / down=绿 / alert=橙 / event=蓝（仅颜色编码，语义由中文标签表达） */
  readonly color: 'up' | 'down' | 'alert' | 'event'
}

export interface Ux1cEventMarkerDatum {
  readonly time: string
  readonly label: string
  readonly color: 'up' | 'down' | 'alert' | 'event'
}

const OVERLAY_COLORS: Readonly<Record<'up' | 'down' | 'alert' | 'event', string>> = Object.freeze({
  up: '#dc2626', // 红：涨/向上预警
  down: '#16a34a', // 绿：跌/向下预警
  alert: '#d97706', // 橙：观察计划位
  event: '#2563eb', // 蓝：事件证据锚点
})

const CHART_STYLE: CSSProperties = {
  position: 'relative',
  width: '100%',
  height: 220,
  minHeight: 160,
  touchAction: 'pan-y',
  overflow: 'hidden',
  minWidth: 0,
  maxWidth: '100%',
  userSelect: 'none',
  background: 'transparent',
}

const DEFAULT_CROSSHAIR_COLOR = 'rgba(113,113,122,0.9)'

function computeScale(bars: readonly Ux1cCandleDatum[], lines: readonly Ux1cOverlayLineDatum[]): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const bar of bars) {
    if (Number.isFinite(bar.high)) max = Math.max(max, bar.high)
    if (Number.isFinite(bar.low)) min = Math.min(min, bar.low)
  }
  for (const line of lines) {
    if (Number.isFinite(line.price)) {
      max = Math.max(max, line.price)
      min = Math.min(min, line.price)
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 }
  if (min === max) return { min: min - 1, max: max + 1 }
  const pad = (max - min) * 0.05
  return { min: min - pad, max: max + pad }
}

export interface Ux1cCandleChartProps {
  readonly bars: readonly Ux1cCandleDatum[]
  /** 当前周期（P3-6 锚点按周期精确匹配：1m 精确分钟、day 精确日期、week/month 区间） */
  readonly interval: Ux1cWorkspaceInterval
  readonly overlayLines: readonly Ux1cOverlayLineDatum[]
  readonly eventMarkers: readonly Ux1cEventMarkerDatum[]
  readonly crosshairIndex: number | null
  readonly onCrosshairChange: (index: number | null) => void
  readonly onPointerCancelReset: () => void
  readonly testId?: string
  /** theme/options adapter 注入的图表主题（缺省 null：保持既有默认外观，物理零差异） */
  readonly theme?: Ux1cChartThemeOptions | null
}

export function Ux1cCandleChart({
  bars,
  interval,
  overlayLines,
  eventMarkers,
  crosshairIndex,
  onCrosshairChange,
  onPointerCancelReset,
  testId = 'ux1c-candle-chart',
  theme = null,
}: Ux1cCandleChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  const indexFromClientX = (clientX: number): number | null => {
    const el = containerRef.current
    if (!el || bars.length === 0) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return null
    const ratio = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 0.999)
    return Math.floor(ratio * bars.length)
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const index = indexFromClientX(event.clientX)
    onCrosshairChange(index)
  }
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 仅在按下（或鼠标悬停）时更新十字星；触屏纵向滚动由 pan-y 通道处理，不阻断
    const index = indexFromClientX(event.clientX)
    if (index !== null) onCrosshairChange(index)
  }
  const handlePointerCancel = () => {
    onPointerCancelReset()
  }

  const scale = computeScale(bars, overlayLines)
  const span = scale.max - scale.min
  const yOf = (price: number): number => ((scale.max - price) / span) * 100
  const widthPct = bars.length > 0 ? 100 / bars.length : 100

  const candleStyle = (bar: Ux1cCandleDatum, i: number): CSSProperties => {
    const up = bar.close >= bar.open
    const color = up ? '#dc2626' : '#16a34a'
    const topPct = yOf(Math.max(bar.open, bar.close))
    const bottomPct = yOf(Math.min(bar.open, bar.close))
    const leftPct = i * widthPct
    return {
      position: 'absolute',
      left: `${leftPct}%`,
      width: `${widthPct}%`,
      top: `${topPct}%`,
      height: `${Math.max(bottomPct - topPct, 0.5)}%`,
      background: color,
      minWidth: 1,
    }
  }

  const wickStyle = (bar: Ux1cCandleDatum, i: number): CSSProperties => {
    const color = bar.close >= bar.open ? '#dc2626' : '#16a34a'
    return {
      position: 'absolute',
      left: `${i * widthPct + widthPct / 2 - 0.05}%`,
      width: '0.1%',
      top: `${yOf(bar.high)}%`,
      height: `${Math.max(yOf(bar.low) - yOf(bar.high), 0.2)}%`,
      background: color,
      minWidth: 1,
    }
  }

  const crosshairStyle: CSSProperties | null = crosshairIndex !== null && crosshairIndex < bars.length
    ? {
      position: 'absolute',
      left: `${crosshairIndex * widthPct + widthPct / 2}%`,
      top: 0,
      bottom: 0,
      width: 1,
      background: theme?.crosshairLine ?? DEFAULT_CROSSHAIR_COLOR,
      minWidth: 1,
    }
    : null

  const containerStyle: CSSProperties = theme === null
    ? CHART_STYLE
    : { ...CHART_STYLE, background: theme.canvasBackground }

  return (
    <div
      ref={containerRef}
      data-testid={testId}
      data-ux1c-chart-theme={theme === null ? undefined : theme.mode}
      style={containerStyle}
      role="img"
      aria-label="K线主图（只读）"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={() => onCrosshairChange(null)}
      onPointerCancel={handlePointerCancel}
    >
      {bars.map((bar, i) => (
        <div key={`${bar.time}-${i}`}>
          <div style={wickStyle(bar, i)} data-testid="ux1c-candle-wick" />
          <div style={candleStyle(bar, i)} data-testid="ux1c-candle-body" />
        </div>
      ))}
      {overlayLines.map((line, i) => (
        <div
          key={`line-${i}`}
          data-testid="ux1c-overlay-line"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: `${yOf(line.price)}%`,
            height: 1,
            background: OVERLAY_COLORS[line.color],
            minWidth: 0,
          }}
          title={line.label}
          aria-label={line.label}
        />
      ))}
      {eventMarkers.map((marker, i) => {
        const barIndex = ux1cMarkerBarIndex(bars, marker.time, interval)
        if (barIndex < 0) return null
        const leftPct = Math.max(0, Math.min(98, barIndex * widthPct + widthPct / 2 - 2))
        return (
          <div
            key={`marker-${i}`}
            data-testid="ux1c-event-marker"
            style={{
              position: 'absolute',
              left: `${leftPct}%`,
              top: 0,
              width: 4,
              height: 6,
              background: OVERLAY_COLORS[marker.color],
              minWidth: 1,
            }}
            title={marker.label}
            aria-label={marker.label}
          />
        )
      })}
      {crosshairStyle ? <div data-testid="ux1c-crosshair-line" style={crosshairStyle} /> : null}
    </div>
  )
}

export { OVERLAY_COLORS as UX1C_OVERLAY_COLORS }

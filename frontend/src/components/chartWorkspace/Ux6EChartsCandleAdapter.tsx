/**
 * PR-UX6-1A 最小真 Canvas 引擎壳：零请求标准 EChartsCandlestick Adapter。
 *
 * - 100% 纯 props 渲染：0 fetch / 0 api.* / 0 useQuery；Ux1cChartWorkspace 独占 PIT/SSE/abort+seq 状态编排；
 * - 桌面 420px / 窄屏(<768px) 320px，彻底替换 220px 纯 DOM 玩具蜡烛；
 * - 完整 init / ResizeObserver resize / dispose 生命周期由 EChartsCandlestick 内部托管；
 * - 空 bars 时不建立无效 ECharts 实例，切回空态/卸载即释放实例与 ResizeObserver；
 * - host 暴露稳定只读契约属性与叠加层中文无障碍摘要，供 LaCrosshairBar / 契约测试核验。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { EChartsCandlestick } from '@/components/EChartsCandlestick'
import type { Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'
import {
  findUx1cBarIndexByDate,
  mapUx1cBarsToEChartsOhlc,
  mapUx1cEventMarkersToChartMarkers,
  mapUx1cOverlayLinesToPriceLines,
} from './ux6CandleAdapterMapper'
import type { Ux1cCandleChartProps } from './Ux1cCandleChart'

export interface Ux6EChartsCandleAdapterProps extends Ux1cCandleChartProps {
  /** 当前标的（透传给 EChartsCandlestick 以正确重置切股悬停上下文，非请求参数） */
  readonly symbol?: string
}

const NARROW_VIEWPORT_QUERY = '(max-width: 767px)'
const EMPTY_INDICATORS: string[] = []
const STABLE_VOLUME_COMPARE = { enabled: true, days: 1 }

function useNarrowCanvasHeight(): number {
  // 懒初始化：窄屏首帧直接 320px，消除 420px → dispose → 320px 闪重建
  const [narrow, setNarrow] = useState(() => {
    try {
      return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(NARROW_VIEWPORT_QUERY).matches
        : false
    } catch {
      return false
    }
  })
  useEffect(() => {
    let mq: MediaQueryList | null = null
    try {
      mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(NARROW_VIEWPORT_QUERY) : null
    } catch {
      mq = null
    }
    if (!mq) return
    const update = () => setNarrow(mq!.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  return narrow ? 320 : 420
}

const HOST_STYLE: CSSProperties = {
  position: 'relative',
  width: '100%',
  minWidth: 0,
  maxWidth: '100%',
  overflow: 'hidden',
  touchAction: 'pan-y',
  userSelect: 'none',
  background: 'transparent',
}

const EMPTY_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '100%',
  minWidth: 0,
  maxWidth: '100%',
  overflow: 'hidden',
  fontSize: 12,
}

export function Ux6EChartsCandleAdapter({
  bars,
  interval,
  overlayLines,
  eventMarkers,
  crosshairIndex,
  onCrosshairChange,
  onPointerCancelReset,
  testId = 'ux1c-candle-chart',
  theme = null,
  symbol,
}: Ux6EChartsCandleAdapterProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const height = useNarrowCanvasHeight()
  const ohlc = useMemo(() => mapUx1cBarsToEChartsOhlc(bars), [bars])
  const priceLines = useMemo(() => mapUx1cOverlayLinesToPriceLines(overlayLines), [overlayLines])
  const chartMarkers = useMemo(
    () => mapUx1cEventMarkersToChartMarkers(bars, interval as Ux1cWorkspaceInterval, eventMarkers),
    [bars, interval, eventMarkers],
  )
  const handleHoverDate = (date: string | null) => onCrosshairChange(findUx1cBarIndexByDate(bars, date))
  const hasBars = ohlc.length > 0
  const showMarkers = chartMarkers.length > 0

  const hostStyle: CSSProperties = {
    ...HOST_STYLE,
    height,
    ...(theme === null ? {} : { background: theme.canvasBackground }),
  }

  const indexFromClientX = (clientX: number): number | null => {
    const el = hostRef.current
    if (!el || !hasBars) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return null
    const ratio = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 0.999)
    const ohlcIdx = Math.floor(ratio * ohlc.length)
    return findUx1cBarIndexByDate(bars, ohlc[ohlcIdx]?.date)
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 鼠标指针由 EChartsCandlestick onHoverDate 唯一驱动（含 grid 边距与 dataZoom 窗口映射）
    if (event.pointerType === 'mouse') return
    onCrosshairChange(indexFromClientX(event.clientX))
  }
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse') return
    const index = indexFromClientX(event.clientX)
    if (index !== null) onCrosshairChange(index)
  }
  const handlePointerCancel = () => {
    onPointerCancelReset()
  }
  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse') return
    onCrosshairChange(null)
  }

  // 叠加层中文无障碍摘要（不画假 DOM 蜡烛 / 假 DOM 叠加条）
  const overlaySummary = overlayLines.length > 0
    ? `叠加层：${overlayLines.map(line => line.label).join('；')}`
    : '叠加层：无'
  const markerSummary = chartMarkers.length > 0
    ? `；事件锚点：${chartMarkers.map(marker => marker.label).join('；')}`
    : ''
  const ariaDescription = `${overlaySummary}${markerSummary}；事件锚点数 ${chartMarkers.length}；K线 ${ohlc.length} 根`

  return (
    <div
      ref={hostRef}
      data-testid={testId}
      data-ux1c-chart-theme={theme === null ? undefined : theme.mode}
      data-chart-engine="echarts-canvas"
      data-bar-count={ohlc.length}
      data-overlay-line-count={priceLines.length}
      data-event-marker-count={chartMarkers.length}
      data-crosshair-index={crosshairIndex !== null ? String(crosshairIndex) : ''}
      data-crosshair-active={crosshairIndex !== null ? 'true' : 'false'}
      style={hostStyle}
      role="region"
      aria-label="K线主图"
      aria-description={ariaDescription}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
    >
      {hasBars ? (
        <EChartsCandlestick
          data={ohlc}
          priceLines={priceLines}
          markers={chartMarkers}
          height={height}
          showInfoBar={false}
          showMA={false}
          showMarkers={showMarkers}
          activeIndicators={EMPTY_INDICATORS}
          volumeCompare={STABLE_VOLUME_COMPARE}
          visibleBars={ohlc.length > 60 ? 60 : 'all'}
          symbol={symbol}
          onHoverDate={handleHoverDate}
        />
      ) : (
        <div style={EMPTY_STYLE} role="status" data-testid="ux1c-chart-empty">
          暂无可渲染的K线数据
        </div>
      )}
    </div>
  )
}

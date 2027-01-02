/**
 * PR-UX6-1A 纯函数映射层：把 UX-1C 只读数据映射为既有 EChartsCandlestick 的标准 props。
 *
 * - 100% 纯函数、0 fetch / 0 api.* / 0 存储；
 * - volume === null 绝不补 0（禁止伪造成交量）；
 * - 任何非有限数字（NaN / ±Infinity）一律过滤，绝不污染 Canvas；
 * - 叠加层四色正交与 ECharts 内置 KLINE_OVERLAY_BAND(0.2) 防远价压扁复用既有实现。
 */
import type { ChartMarker, ChartPriceLine, OHLC } from '@/components/EChartsCandlestick'
import { KLINE_OVERLAY_BAND } from '@/components/EChartsCandlestick'
import { ux1cMarkerBarIndex, type Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'
import type { Ux1cCandleDatum, Ux1cEventMarkerDatum, Ux1cOverlayLineDatum } from './Ux1cCandleChart'

/** 直接复用 EChartsCandlestick 内置 KLINE_OVERLAY_BAND(0.2) 防远价压扁。 */
export { KLINE_OVERLAY_BAND as UX6_KLINE_OVERLAY_BAND }

export const UX6_OVERLAY_COLORS: Readonly<Record<'up' | 'down' | 'alert' | 'event', string>> = Object.freeze({
  up: '#dc2626',
  down: '#16a34a',
  alert: '#d97706',
  event: '#2563eb',
})
export { UX6_OVERLAY_COLORS as UX1C_OVERLAY_COLORS }

/** 有效 Ux1cCandleDatum → 标准 OHLC；过滤非有限数，volume:null 不补 0。 */
export function mapUx1cBarsToEChartsOhlc(bars: readonly Ux1cCandleDatum[]): OHLC[] {
  const result: OHLC[] = []
  for (const bar of bars) {
    if (
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close)
    ) continue
    result.push({
      date: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      ...(bar.volume != null && Number.isFinite(bar.volume) ? { volume: bar.volume } : {}),
    })
  }
  return result
}

/** 四色正交映射，保留中文 label 与精确 value；ECharts 内置 KLINE_OVERLAY_BAND 防远价压扁。 */
export function mapUx1cOverlayLinesToPriceLines(lines: readonly Ux1cOverlayLineDatum[]): ChartPriceLine[] {
  return lines
    .filter(line => Number.isFinite(line.price))
    .map(line => ({
      value: line.price,
      label: line.label,
      color: UX6_OVERLAY_COLORS[line.color],
    }))
}

/** 复用 ux1cMarkerBarIndex（1m 精确分钟 / day 精确日期 / week-month 桶区间），仅命中 idx>=0 生成 ChartMarker。 */
export function mapUx1cEventMarkersToChartMarkers(
  bars: readonly Ux1cCandleDatum[],
  interval: Ux1cWorkspaceInterval,
  markers: readonly Ux1cEventMarkerDatum[],
): ChartMarker[] {
  // 与 mapUx1cBarsToEChartsOhlc 完全相同的有限数守卫，避免锚点指向已被过滤的幽灵日期
  const validBars = bars.filter(bar =>
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close),
  )
  const result: ChartMarker[] = []
  for (const marker of markers) {
    const idx = ux1cMarkerBarIndex(validBars, marker.time, interval)
    if (idx < 0) continue
    result.push({
      date: validBars[idx]!.time,
      kind: marker.color === 'up' ? 'buy' : marker.color === 'down' ? 'sell' : 'neutral',
      label: marker.label,
      color: UX6_OVERLAY_COLORS[marker.color],
      above: true,
    })
  }
  return result
}

/** EChartsCandlestick onHoverDate(date) → Ux1cCandleDatum 下标，驱动 LaCrosshairBar 联动。 */
export function findUx1cBarIndexByDate(
  bars: readonly Ux1cCandleDatum[],
  date: string | null | undefined,
): number | null {
  if (date == null || date === '') return null
  const idx = bars.findIndex(bar => bar.time === date)
  return idx >= 0 ? idx : null
}

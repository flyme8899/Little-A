/**
 * Ux1cCandleChart — UX-1C K线主图契约入口（PR-UX6-1A 真 Canvas 引擎壳）。
 *
 * 历史 220px 纯 DOM 玩具蜡烛已彻底替换为标准零请求 Ux6EChartsCandleAdapter；
 * 本文件保留既有类型导出与组件签名，不改动 Ux1cChartWorkspace 的状态编排。
 */
import { Ux6EChartsCandleAdapter } from './Ux6EChartsCandleAdapter'
import type { Ux1cWorkspaceInterval } from '@/lib/ux1cChartWorkspace'
import type { Ux1cChartThemeOptions } from './ux1cChartThemeOptions'

export { UX1C_OVERLAY_COLORS } from './ux6CandleAdapterMapper'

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
  /** 当前标的，仅用于 EChartsCandlestick 切股悬停上下文重置 */
  readonly symbol?: string
}

export function Ux1cCandleChart(props: Ux1cCandleChartProps) {
  return <Ux6EChartsCandleAdapter {...props} />
}

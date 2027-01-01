/**
 * LaCrosshairBar — 主图上方固定 28px 防遮挡十字星信息条（模块 D）。
 *
 * - 固定 28px 高度独立信息条，绝不覆盖 / 遮挡主图蜡烛；
 * - `tabular-nums` 等宽数字 + 全中文标签（时间/开/高/低/收/量），0 英文 unknown；
 * - 无十字星时显示当前视图最后一根 K 线摘要（诚实标注「最新」）。
 */
import type { CSSProperties } from 'react'

export interface Ux1cCrosshairBarDatum {
  readonly time: string
  readonly open: number | null
  readonly high: number | null
  readonly low: number | null
  readonly close: number | null
  readonly volume: number | null
}

const BAR_STYLE: CSSProperties = {
  height: 28,
  minHeight: 28,
  maxHeight: 28,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  overflowX: 'hidden',
  overflowY: 'hidden',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  fontSize: 12,
  minWidth: 0,
  maxWidth: '100%',
}

function fmt(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return String(Math.round(value * 1000) / 1000)
}

export function LaCrosshairBar({ datum, isLive }: { datum: Ux1cCrosshairBarDatum; isLive: boolean }) {
  return (
    <div
      data-testid="ux1c-crosshair-bar"
      className="ux1c-crosshair-bar w-full"
      style={BAR_STYLE}
      role="status"
      aria-label={`十字星信息条 ${isLive ? '最新' : '选中'} ${datum.time}`}
    >
      <span style={{ minWidth: 0 }}>{isLive ? '最新' : '选中'}</span>
      <span>时间 {datum.time || '—'}</span>
      <span>开 {fmt(datum.open)}</span>
      <span>高 {fmt(datum.high)}</span>
      <span>低 {fmt(datum.low)}</span>
      <span>收 {fmt(datum.close)}</span>
      <span>量 {datum.volume === null ? '—' : String(datum.volume)}</span>
    </div>
  )
}

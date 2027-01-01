/**
 * LaCrosshairBar — 主图上方固定 28px 防遮挡十字星信息条（模块 D + P2-5 窄屏零裁切）。
 *
 * - 固定 28px 高度独立信息条，绝不覆盖 / 遮挡主图蜡烛；
 * - `tabular-nums` 等宽数字 + 全中文标签（时间/开/高/低/收/量），0 英文 unknown；
 * - 375px/320px 窄屏压缩格式：日期 MM-DD、分钟 MM-DD HH:MM、成交量 万/亿、紧凑间距，
 *   保证 crosshairBar.scrollWidth <= clientWidth，全字段（含成交量）完全可见；
 * - 周/月展示真实桶区间 first_bar_time ~ last_bar_time（P2-2），绝非「—」。
 */
import type { CSSProperties } from 'react'

export interface Ux1cCrosshairBarDatum {
  readonly time: string
  /** 周/月真实桶区间（P2-2）；日K/分钟为 null */
  readonly startTime?: string | null
  readonly endTime?: string | null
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
  gap: 4,
  overflowX: 'hidden',
  overflowY: 'hidden',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  fontSize: 11,
  letterSpacing: 0,
  minWidth: 0,
  maxWidth: '100%',
}

/** 窄屏压缩时间：'2026-12-25' → '12-25'；'2026-12-31 09:30:00' → '12-31 09:30'；周/月区间 → '12-08~12-14'。 */
function fmtTime(raw: string): string {
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/)
  if (!m) return raw
  const md = `${m[2]}-${m[3]}`
  return m[4] ? `${md} ${m[4]}:${m[5]}` : md
}

function timeRange(datum: Ux1cCrosshairBarDatum): string {
  if (datum.startTime && datum.endTime) {
    return `${fmtTime(datum.startTime)}~${fmtTime(datum.endTime)}`
  }
  return fmtTime(datum.time)
}

/** 成交量 万/亿 压缩（P2-5）：375px/320px 全字段可见。 */
function fmtVolume(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 1e8) return `${(value / 1e8).toFixed(2)}亿`
  if (Math.abs(value) >= 1e4) return `${(value / 1e4).toFixed(2)}万`
  return String(value)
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
      <span>时间 {datum.time ? timeRange(datum) : '—'}</span>
      <span>开 {fmt(datum.open)}</span>
      <span>高 {fmt(datum.high)}</span>
      <span>低 {fmt(datum.low)}</span>
      <span>收 {fmt(datum.close)}</span>
      <span>量 {fmtVolume(datum.volume)}</span>
    </div>
  )
}

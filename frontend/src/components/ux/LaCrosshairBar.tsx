import type { ReactNode } from 'react'

export interface LaCrosshairBarProps {
  readonly symbol?: string | null
  readonly barTime?: string | null
  readonly price?: string | number | null
  readonly changePct?: string | number | null
  readonly adjustment?: 'none' | 'forward' | null
  readonly children?: ReactNode
}

/** 28px 防手指遮挡十字星信息条原语，等宽数字 + 弹性 min-width: 0。 */
export function LaCrosshairBar({ symbol, barTime, price, changePct, adjustment, children }: LaCrosshairBarProps) {
  const fmtNum = (v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === '') return '--'
    return typeof v === 'number' ? (Number.isFinite(v) ? v.toFixed(2) : '--') : v
  }
  const pct = changePct === null || changePct === undefined || changePct === ''
    ? null
    : typeof changePct === 'number'
      ? (Number.isFinite(changePct) ? `${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%` : null)
      : changePct
  const pctNum = pct === null ? null : Number.parseFloat(pct)
  const pctArrow = pctNum === null || !Number.isFinite(pctNum) ? '' : pctNum > 0 ? '▲ ' : pctNum < 0 ? '▼ ' : ''
  return (
    <div className="la-crosshair-bar" data-testid="la-crosshair-bar" role="status" aria-live="off">
      <span className="la-num">{symbol ?? '--'}</span>
      <span className="la-num">{barTime ?? '--'}</span>
      <span className="la-num">价 {fmtNum(price)}</span>
      <span className="la-num">{pct === null ? '涨跌 --' : `${pctArrow}${pct}`}</span>
      {adjustment && <span className="la-num">{adjustment === 'none' ? '不复权' : '前复权'}</span>}
      {children}
    </div>
  )
}

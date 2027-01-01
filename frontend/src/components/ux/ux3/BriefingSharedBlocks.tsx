export const UNEXPIRED_SLOT_TEXT = '20 日观察窗积累中，暂未启用'

/** 未到期轨道 A1 / A2 / Pro-Lite v2.2-B 严格静态未点亮占位（0 读数、0 请求、0 按钮）。 */
export function UnexpiredSlots() {
  return (
    <div className="ux3-card-grid" data-testid="ux3-unexpired-slots">
      <div className="ux3-slot-muted" data-testid="slot-a1" data-a1-lit="false">
        <strong>A1 自动对账</strong>
        <div>{UNEXPIRED_SLOT_TEXT}</div>
      </div>
      <div className="ux3-slot-muted" data-testid="slot-a2" data-a2-lit="false">
        <strong>A2 事件-盘面反应</strong>
        <div>{UNEXPIRED_SLOT_TEXT}</div>
      </div>
      <div className="ux3-slot-muted" data-testid="slot-v22b" data-v22b-lit="false">
        <strong>Pro-Lite v2.2-B</strong>
        <div>{UNEXPIRED_SLOT_TEXT}</div>
      </div>
    </div>
  )
}

const POOL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  breakout_and_lurk: '突破潜伏',
  inst_resonance: '机构共振',
  trend_pullback: '趋势回踩',
})

export function formatPoolLabel(pool: string | null | undefined): string | null {
  if (typeof pool !== 'string' || pool.trim().length === 0) return null
  const t = pool.trim()
  if (POOL_LABELS[t]) return POOL_LABELS[t]
  if (/[一-龥]/.test(t) && !/unknown/i.test(t)) return t
  return null
}

/** 可空文本展示：null/空串/英文 unknown 一律显「暂无」，绝不补 0 或显示 unknown。 */
export function textOrNone(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().toLowerCase() === 'unknown') return '暂无'
  return value
}

export function formatSeverityLabel(severity: string | null | undefined): string | null {
  if (typeof severity !== 'string' || severity.trim() === '') return null
  const s = severity.trim().toLowerCase()
  if (s === 'high' || s === 'critical') return '高危'
  if (s === 'medium' || s === 'moderate') return '中'
  if (s === 'low') return '低'
  if (s === 'unknown') return '暂无'
  return severity
}

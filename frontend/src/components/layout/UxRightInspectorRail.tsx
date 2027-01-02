/**
 * PR-UX4-5 右侧 256px 常驻血缘检查器（v1.1-merged 三栏新壳）。
 *
 * - 只读消费 `useUx4CanonicalSelector`，严禁复制本地 state；
 * - 卡 1：`LaEnvelopeInspectorCard` + data_status；卡 2：route / data-la-theme / shortcutSuppressed 探针；
 *   卡 3：三步人工确认流只读进度（0 自动下单）；
 * - 纯只读渲染：0 请求、0 存储写入、0 写回上下文。
 */
import { useMemo } from 'react'
import {
  useUx4CanonicalSelector,
  type Ux4Adjustment,
  type Ux4DataStatus,
  type Ux4ShareAsofMode,
} from '@/lib/ux4CanonicalContext'
import type { MarketStateEnvelope } from '@/lib/marketStateEnvelope'
import { LaEnvelopeInspectorCard } from '@/components/ux/LaEnvelopeInspectorCard'

export interface UxRightInspectorRailProps {
  readonly dataLaTheme: 'dark' | 'light' | null
}

function buildEnvelope(input: {
  symbol: string | null
  asOf: string | null
  adjustment: Ux4Adjustment
  shareAsofMode: Ux4ShareAsofMode
  sourceSnapshotHash: string | null
  dataStatus: Ux4DataStatus
}): MarketStateEnvelope {
  return {
    contract_version: 'market_state_envelope_v1',
    symbol: input.symbol,
    interval: null,
    as_of: input.asOf,
    decision_cutoff: null,
    adjustment: input.adjustment,
    share_asof_mode: input.shareAsofMode,
    source_snapshot_hash: input.sourceSnapshotHash,
    bar_data_hash: null,
    input_snapshot_hash: null,
    rule_version: null,
    stale: input.dataStatus === 'stale',
    freshness_status: input.dataStatus,
    event_anchors_sha256: null,
    created_at: '',
    stale_after: null,
  }
}

export function UxRightInspectorRail({ dataLaTheme }: UxRightInspectorRailProps) {
  const symbol = useUx4CanonicalSelector(s => s.symbol)
  const asOf = useUx4CanonicalSelector(s => s.asOf)
  const adjustment = useUx4CanonicalSelector(s => s.adjustment)
  const shareAsofMode = useUx4CanonicalSelector(s => s.shareAsofMode)
  const sourceSnapshotHash = useUx4CanonicalSelector(s => s.sourceSnapshotHash)
  const dataStatus = useUx4CanonicalSelector(s => s.dataStatus)
  const route = useUx4CanonicalSelector(s => s.route)
  const shortcutSuppressed = useUx4CanonicalSelector(s => s.shortcutSuppressed)
  const step1 = useUx4CanonicalSelector(s => s.decisionSteps.step1Confirmed)
  const step2 = useUx4CanonicalSelector(s => s.decisionSteps.step2Confirmed)
  const step3 = useUx4CanonicalSelector(s => s.decisionSteps.step3Acknowledged)

  const envelope = useMemo(
    () => buildEnvelope({ symbol, asOf, adjustment, shareAsofMode, sourceSnapshotHash, dataStatus }),
    [symbol, asOf, adjustment, shareAsofMode, sourceSnapshotHash, dataStatus],
  )

  return (
    <aside
      data-testid="ux-right-inspector-rail"
      aria-label="常驻血缘检查器"
      className="ux4-right-inspector h-full min-h-0 overflow-y-auto border-l"
    >
      <div className="ux4-inspector-head">
        <strong>血缘检查器</strong>
        <span className="ux4-inspector-tag">只读</span>
      </div>

      <section className="ux4-inspector-block" aria-label="Envelope 血缘卡">
        <LaEnvelopeInspectorCard envelope={envelope} title="当前上下文 Envelope" />
        <div className="ux4-kv" data-testid="ux4-inspector-data-status">
          <span>data_status</span>
          <code>{dataStatus}</code>
        </div>
      </section>

      <section className="ux4-inspector-block" data-testid="ux4-inspector-probe" aria-label="一致性探针">
        <h3 className="ux4-inspector-subtitle">一致性与主题探针</h3>
        <div className="ux4-kv"><span>route</span><code data-testid="ux4-probe-route" title={route}>{route || '/'}</code></div>
        <div className="ux4-kv"><span>data-la-theme</span><code data-testid="ux4-probe-theme">{dataLaTheme ?? 'off'}</code></div>
        <div className="ux4-kv">
          <span>shortcutSuppressed</span>
          <code data-testid="ux4-probe-shortcut">{shortcutSuppressed ? 'true' : 'false'}</code>
        </div>
      </section>

      <section className="ux4-inspector-block" data-testid="ux4-inspector-steps" aria-label="三步人工确认进度">
        <h3 className="ux4-inspector-subtitle">三步人工确认流</h3>
        <div className="ux4-kv" data-step="1" data-confirmed={step1 ? 'true' : 'false'}>
          <span>1. 建立观察计划</span>
          <code>{step1 ? '已确认' : '未确认'}</code>
        </div>
        <div className="ux4-kv" data-step="2" data-confirmed={step2 ? 'true' : 'false'}>
          <span>2. 生成预警草稿</span>
          <code>{step2 ? '已确认' : '未确认'}</code>
        </div>
        <div className="ux4-kv" data-step="3" data-confirmed={step3 ? 'true' : 'false'}>
          <span>3. 模拟盘核对</span>
          <code>{step3 ? '已核对' : '未核对'}</code>
        </div>
        <p className="ux4-inspector-foot">单向只读同步 · 0 自动下单</p>
      </section>
    </aside>
  )
}

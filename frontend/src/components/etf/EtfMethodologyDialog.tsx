import { X } from 'lucide-react'

/** 「数据口径」说明弹窗（替代占屏横幅；诚实声明实时折溢价/分钟风格尚未开放）。 */
export function EtfMethodologyDialog({ onClose }: { onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-3" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="数据口径说明"
        className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-card border border-border bg-surface p-4 shadow-xl motion-reduce:transition-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border pb-2">
          <h2 className="text-sm font-semibold">数据口径与能力边界</h2>
          <button
            type="button"
            aria-label="关闭数据口径说明"
            onClick={onClose}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <ul className="mt-3 list-disc space-y-2 pl-5 text-xs leading-relaxed text-secondary">
          <li>本页全部为<strong>盘后日频</strong>只读数据，不是盘中实时行情，也不代表 T+0 交易制度。</li>
          <li><strong>三套数据严格分列、互不跨列回填</strong>：① 交易所披露份额（单位份，展示时换算万份/亿份）；② 按份额变化估算净流入（份额差 × 收盘价，单位亿元）；③ 权威稿件净流入（单位亿元）。三者的统计时点与覆盖区间可能不同。</li>
          <li>真实数值 <span className="font-mono">0</span> 显示为 0；缺失显示「—」并附原因，绝不补零、不用其它来源顶替。</li>
          <li>标记「口径有差异」仅说明估算与稿件方向/幅度差异，标记「日期不同」说明统计日期不同，本页不判定哪一方更准确。</li>
          <li><strong>暂未开放能力</strong>：实时折溢价（IOPV）与分钟级风格监测因缺少连续分钟样本尚未开放，本页不提供对应页签或假占位。</li>
          <li>「对比与组合」基于未复权收盘价归一计算，不含分红、交易成本与滑点，不等于基金单位净值或全收益指数。</li>
        </ul>
      </div>
    </div>
  )
}

/** 可选最小只读展示组件：直接渲染 B-02 unavailable 结果，全中文 0 英文 unknown。 */
import { LaStatePlaceholder } from '@/components/ux/LaStatePlaceholder'
import type { ChartNavigationResult } from '@/lib/chartNavigationContract'

export interface LaChartNavigationPlaceholderProps {
  readonly result: ChartNavigationResult
}

export function LaChartNavigationPlaceholder({ result }: LaChartNavigationPlaceholderProps) {
  if (result.status === 'ready') return null
  return <LaStatePlaceholder kind="unavailable" detail={result.message_zh} />
}

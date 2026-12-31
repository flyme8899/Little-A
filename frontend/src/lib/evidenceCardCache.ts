import type { QueryClient } from '@tanstack/react-query'

// 证据卡 queryKey 前缀：Monitor 内联面板 + 全局深链抽屉（均不含规则版本，改参/启停/删除后必须主动失效）。
// 仅标记失效：只有当前仍挂载（激活）的证据卡会自动重拉，开关 OFF / 未展开时 0 额外请求。
export const EVIDENCE_CARD_QUERY_PREFIXES = [
  ['monitor', 'evidence-card'],
  ['evidence-drawer'],
] as const

export function invalidateEvidenceCardCaches(qc: QueryClient): void {
  for (const prefix of EVIDENCE_CARD_QUERY_PREFIXES) {
    void qc.invalidateQueries({ queryKey: [...prefix] })
  }
}

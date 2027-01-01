export type LaStatePlaceholderKind = 'empty' | 'loading' | 'offline' | 'http422' | 'http500' | 'unavailable' | 'forbidden'

const PLACEHOLDER_COPY: Readonly<Record<LaStatePlaceholderKind, { readonly title: string; readonly detail: string; readonly tone: 'neutral' | 'warn' | 'error' }>> = {
  empty: {
    title: '暂无可展示数据',
    detail: '当前筛选条件下没有记录，请调整条件后重试。',
    tone: 'neutral',
  },
  loading: {
    title: '正在加载数据',
    detail: '数据就绪后将自动展示，请稍候。',
    tone: 'neutral',
  },
  offline: {
    title: '与服务连接已断开',
    detail: '正在重连；恢复后需要收到新数据包才会更新展示。',
    tone: 'warn',
  },
  http422: {
    title: '请求参数校验未通过',
    detail: '时点或口径不被当前数据支持，未回退至其他口径。',
    tone: 'error',
  },
  http500: {
    title: '服务暂时不可用',
    detail: '本次请求未成功，未使用缓存或占位数值替代。',
    tone: 'error',
  },
  unavailable: {
    title: '数据不可用',
    detail: '缺少可核验的数据或时间戳，已按诚实缺值展示，不做补零或推测。',
    tone: 'neutral',
  },
  forbidden: {
    title: '权限受限',
    detail: '当前账号无权查看该数据，未展示任何替代内容。',
    tone: 'warn',
  },
}

export interface LaStatePlaceholderProps {
  readonly kind: LaStatePlaceholderKind
  readonly detail?: string
  readonly onRetry?: () => void
  readonly className?: string
}

/** 统一诚实降级卡：空态/加载/断线/422/500/unavailable/403，全中文 0 英文 unknown。 */
export function LaStatePlaceholder({ kind, detail, onRetry, className }: LaStatePlaceholderProps) {
  const copy = PLACEHOLDER_COPY[kind] ?? PLACEHOLDER_COPY.unavailable
  const toneClass = copy.tone === 'error' ? ' la-state-placeholder--error' : copy.tone === 'warn' ? ' la-state-placeholder--warn' : ''
  return (
    <div className={['la-state-placeholder', toneClass, className].filter(Boolean).join(' ')} role="status" data-placeholder-kind={kind}>
      <span className="la-state-placeholder__title">{copy.title}</span>
      <span className="la-state-placeholder__detail">{detail ?? copy.detail}</span>
      {onRetry && (
        <button type="button" className="la-state-placeholder__retry" onClick={onRetry}>
          重新加载
        </button>
      )}
    </div>
  )
}

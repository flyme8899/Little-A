/**
 * Ux1cFoldPanel — 下置可折叠折页（模块 D）。
 *
 * - `aria-expanded` 可控折叠；触发按钮热区 >= 44×44px；
 * - 关闭（收起）时精准归还焦点到触发按钮；
 * - 长内容 overflow-wrap:anywhere，容器 min-width:0 / max-width:100%，0 横向溢出。
 */
import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'

export interface Ux1cFoldPanelProps {
  readonly id: string
  readonly title: string
  readonly open: boolean
  readonly onToggle: (open: boolean) => void
  readonly children: ReactNode
  /** 收起时把焦点归还给触发按钮（默认 true） */
  readonly returnFocusOnCollapse?: boolean
}

const TRIGGER_STYLE: CSSProperties = {
  minHeight: 44,
  minWidth: 44,
  padding: '8px 12px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  width: '100%',
  textAlign: 'left',
  cursor: 'pointer',
  background: 'transparent',
  border: '1px solid rgba(113,113,122,0.4)',
  borderRadius: 6,
  fontSize: 14,
  fontVariantNumeric: 'tabular-nums',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
}

const CONTENT_STYLE: CSSProperties = {
  padding: '8px 4px',
  fontSize: 12,
  minWidth: 0,
  maxWidth: '100%',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
  overflowX: 'hidden',
}

export function Ux1cFoldPanel({ id, title, open, onToggle, children, returnFocusOnCollapse = true }: Ux1cFoldPanelProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const wasOpen = useRef(open)

  useEffect(() => {
    // 折页从展开收起时，精准归还触发焦点（模块 A 焦点归还红线）
    if (wasOpen.current && !open && returnFocusOnCollapse) {
      triggerRef.current?.focus()
    }
    wasOpen.current = open
  }, [open, returnFocusOnCollapse])

  return (
    <section
      data-testid={`ux1c-fold-panel-${id}`}
      style={{ minWidth: 0, maxWidth: '100%', width: '100%' }}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid={`ux1c-fold-trigger-${id}`}
        aria-expanded={open}
        aria-controls={`ux1c-fold-content-${id}`}
        style={TRIGGER_STYLE}
        onClick={() => onToggle(!open)}
      >
        <span>{title}</span>
        <span aria-hidden="true">{open ? '收起 ▲' : '展开 ▼'}</span>
      </button>
      {open ? (
        <div id={`ux1c-fold-content-${id}`} data-testid={`ux1c-fold-content-${id}`} style={CONTENT_STYLE} role="region" aria-label={title}>
          {children}
        </div>
      ) : null}
    </section>
  )
}

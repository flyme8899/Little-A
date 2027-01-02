/**
 * PR-UX4-5 顶栏「体验控制台」弹出面板（v1.1-merged 三栏新壳）。
 *
 * - 直连 `useUx4PreviewControls()`（ux4PreviewStore 单一数据源），不复制任何开关本地 state；
 * - 展示 5 个可视化开关 + 深/浅主题切换 + 一键全开 + 一键回滚经典版（原子清零并剥离预览 URL）；
 * - 经 `#la-overlay-root`（或 document.body 兜底）Portal 挂载；Esc / 点击外部关闭并归还触发按钮焦点。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { SlidersHorizontal, RotateCcw, Sparkles } from 'lucide-react'
import type { KVStoreLike } from '@/lib/uiV9Flags'
import {
  stripUx4AllPreviewParams,
  useUx4PreviewControls,
  type Ux4SwitchKey,
  type Ux4ThemeMode,
} from '@/lib/ux4PreviewStore'
import { useOverlayRoot } from '@/components/ux/OverlayRootProvider'

const SWITCH_ITEMS: ReadonlyArray<{ readonly key: Ux4SwitchKey; readonly label: string }> = [
  { key: 'master', label: '总预览（新壳体验）' },
  { key: 'ux1bTheme', label: '新视觉主题' },
  { key: 'ux1cChartWorkspace', label: '专业图表工作区' },
  { key: 'ux2DecisionDrawer', label: '原地决策抽屉' },
  { key: 'ux3Cockpit', label: '今日驾驶舱' },
]

export interface UxPreviewControlPopoverProps {
  readonly localStore: KVStoreLike | null
  readonly onOpenChange?: (open: boolean) => void
}

export function UxPreviewControlPopover({ localStore, onOpenChange }: UxPreviewControlPopoverProps) {
  const controls = useUx4PreviewControls(localStore)
  const { snapshot, setSwitchEnabled, setThemeMode, rollbackToClassic } = controls
  const overlay = useOverlayRoot()
  const location = useLocation()
  const navigate = useNavigate()

  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; right: number }>({ top: 50, right: 8 })
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange

  const notifyOpen = useCallback((next: boolean) => {
    if (openRef.current === next) return
    openRef.current = next
    setOpen(next)
    onOpenChangeRef.current?.(next)
  }, [])

  const updatePosition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const right = Math.max(8, window.innerWidth - rect.right)
    const top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 120))
    setPos({ top, right })
  }, [])

  const closeAndRestoreFocus = useCallback(() => {
    notifyOpen(false)
    triggerRef.current?.focus()
  }, [notifyOpen])

  useEffect(() => {
    if (!open) return
    updatePosition()
    const panel = panelRef.current
    const firstSwitch = panel?.querySelector<HTMLElement>('[role="switch"]')
    ;(firstSwitch ?? panel)?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeAndRestoreFocus()
      }
    }
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      closeAndRestoreFocus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [open, closeAndRestoreFocus, updatePosition])

  // 组件卸载（如外层预览壳关闭）时同步通知父级释放 shortcutSuppressed 标志
  useEffect(() => () => { onOpenChangeRef.current?.(false) }, [])

  const handleToggleSwitch = (key: Ux4SwitchKey) => {
    setSwitchEnabled(key, !snapshot[key])
  }

  const handleEnableAll = () => {
    for (const key of ['master', 'ux1bTheme', 'ux1cChartWorkspace', 'ux2DecisionDrawer', 'ux3Cockpit'] as const) {
      setSwitchEnabled(key, true)
    }
    const cleanSearch = stripUx4AllPreviewParams(location.search)
    if (cleanSearch !== location.search) {
      navigate({ pathname: location.pathname, search: cleanSearch, hash: location.hash }, { replace: true })
    }
  }

  const handleRollback = () => {
    notifyOpen(false)
    rollbackToClassic()
  }

  const setTheme = (mode: Ux4ThemeMode) => setThemeMode(mode)

  const portalHost: HTMLElement | null = overlay?.overlayContainer ?? (typeof document !== 'undefined' ? document.body : null)

  const panel = open && portalHost
    ? createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label="体验控制台"
          tabIndex={-1}
          data-testid="ux-preview-control-popover"
          data-la-theme={snapshot.ux1bTheme ? snapshot.themeMode : undefined}
          className="la-ux-scope la-ux4-popover fixed z-[120] flex w-[min(320px,calc(100vw-16px))] flex-col gap-2.5 rounded-lg border p-3 shadow-2xl"
          style={{
            top: pos.top,
            right: pos.right,
            maxHeight: 'calc(100dvh - 16px)',
            overflowY: 'auto',
          }}
          onClick={e => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm font-semibold">体验控制台</strong>
            <span className="ux4-popover-muted text-[11px]">即点即存 · 切页/刷新保持</span>
          </div>

          <div className="flex flex-col gap-1.5" aria-label="可视化开关">
            {SWITCH_ITEMS.map(item => {
              const on = snapshot[item.key]
              return (
                <div key={item.key} className="ux4-popover-row flex items-center justify-between gap-2">
                  <span id={`ux4-switch-label-${item.key}`} className="text-xs font-medium">{item.label}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-labelledby={`ux4-switch-label-${item.key}`}
                    data-testid={`ux4-switch-${item.key}`}
                    onClick={() => handleToggleSwitch(item.key)}
                    className={`la-ux4-switch la-focusable rounded-full border px-2.5 py-1 text-[11px] font-semibold ${on ? 'la-ux4-switch--on' : ''}`}
                  >
                    {on ? 'ON' : 'OFF'}
                  </button>
                </div>
              )
            })}
          </div>

          <div className="ux4-popover-divider border-t pt-2">
            <div className="mb-1.5 text-xs font-medium">视觉主题深浅</div>
            <div className="flex items-center gap-2">
              {(['dark', 'light'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={snapshot.ux1bTheme && snapshot.themeMode === mode}
                  aria-label={mode === 'dark' ? '体验控制台深色主题' : '体验控制台浅色主题'}
                  disabled={!snapshot.ux1bTheme}
                  onClick={() => setTheme(mode)}
                  className={`la-ux4-mode-btn la-focusable flex-1 rounded border px-2 py-1.5 text-xs ${snapshot.ux1bTheme && snapshot.themeMode === mode ? 'la-ux4-mode-btn--active' : ''}`}
                >
                  {mode === 'dark' ? '深色' : '浅色'}
                </button>
              ))}
            </div>
            {!snapshot.ux1bTheme && (
              <p className="ux4-popover-muted mt-1 text-[11px]">开启「新视觉主题」后可切换深/浅主题</p>
            )}
          </div>

          <div className="ux4-popover-divider flex flex-col gap-1.5 border-t pt-2">
            <button
              type="button"
              data-testid="ux4-preview-enable-all"
              onClick={handleEnableAll}
              className="la-ux4-primary-btn la-focusable flex items-center justify-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden />
              一键全开新一代体验
            </button>
            <button
              type="button"
              data-testid="ux4-preview-rollback"
              onClick={handleRollback}
              className="la-ux4-danger-btn la-focusable flex items-center justify-center gap-1.5 rounded border px-3 py-1.5 text-xs font-semibold"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              一键回滚经典版
            </button>
          </div>
        </div>,
        portalHost,
      )
    : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label="体验控制台"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="体验控制台"
        onClick={() => notifyOpen(!open)}
        className="la-top-status-bar__button la-focusable"
      >
        <SlidersHorizontal className="h-4 w-4 shrink-0" aria-hidden />
        <span className="la-top-status-bar__btn-label">体验控制台</span>
      </button>
      {panel}
    </>
  )
}

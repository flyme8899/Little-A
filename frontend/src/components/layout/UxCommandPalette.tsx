import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { CornerDownLeft, Search, X } from 'lucide-react'
import { useEtfCenterFlag, type KVStoreLike } from '@/lib/uiV9Flags'
import { useNewsHubV2Flag } from '@/lib/newsHubV2Flag'
import { useUxDerivedSubFlagEnabled } from '@/lib/uxMasterPreviewFlag'
import { buildUxCommandAllowlist, buildUxSceneNavTree, type UxAnalysisMenuOption, type UxCommandCandidate } from '@/lib/uxSceneNavTree'
import { cn } from '@/lib/cn'
import './ux0Preview.css'

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
}

/** 纯函数筛选：匹配中文标签、同源关键词与路径，空查询返回全部。 */
export function filterUxCommands(allowlist: readonly UxCommandCandidate[], query: string): UxCommandCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...allowlist]
  const compact = q.replace(/\s+/g, '')
  const compactLabel = (s: string) => s.toLowerCase().replace(/\s+/g, '')
  return allowlist.filter(c =>
    c.label.toLowerCase().includes(q)
    || c.to.toLowerCase().includes(q)
    || c.keywords.some(k => k.toLowerCase().includes(q))
    || compactLabel(c.label).includes(compact),
  )
}

export interface UxCommandPaletteHostProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  localStore: KVStoreLike | null
  /** 打开面板前回调（用于先关闭移动抽屉，保证 Escape 层级清晰）。 */
  onBeforeOpen?: () => void
  /** Wave UX-1B 浮层宿主；ON 时命令面板 Portal 挂载入 #la-overlay-root 防串主题。 */
  overlayContainer?: HTMLElement | null
  /** Layout 既有 `analysisMenus` 查询缓存结果（0 新增请求）；仅安全 slug 且可见项进入命令 allowlist。 */
  analysisMenus?: readonly UxAnalysisMenuOption[]
}

/**
 * 受控全局命令面板 Host。
 * 仅在 master UX = ON 时由 Layout 挂载：OFF 时 0 挂载、0 全局键盘监听。
 */
export function UxCommandPaletteHost({
  open,
  onOpenChange,
  localStore,
  onBeforeOpen,
  overlayContainer = null,
  analysisMenus,
}: UxCommandPaletteHostProps) {
  const navigate = useNavigate()
  const etfFlag = useEtfCenterFlag(localStore)
  const newsFlag = useNewsHubV2Flag(localStore)
  const etfEnabled = useUxDerivedSubFlagEnabled('etfCenter', etfFlag.enabled, localStore)
  const newsHubEnabled = useUxDerivedSubFlagEnabled('newsHubV2', newsFlag.enabled, localStore)

  const allowlist = useMemo(
    () => buildUxCommandAllowlist(buildUxSceneNavTree({ etfCenter: etfEnabled, newsHubV2: newsHubEnabled, analysisMenus })),
    [etfEnabled, newsHubEnabled, analysisMenus],
  )

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const triggerElRef = useRef<HTMLElement | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const onBeforeOpenRef = useRef(onBeforeOpen)
  onBeforeOpenRef.current = onBeforeOpen

  const restoreTriggerFocus = useCallback(() => {
    const el = triggerElRef.current
    if (el && el.isConnected) el.focus()
  }, [])

  const closePalette = useCallback(() => {
    onOpenChangeRef.current(false)
    restoreTriggerFocus()
  }, [restoreTriggerFocus])

  const openFromShortcut = useCallback(() => {
    const active = document.activeElement
    triggerElRef.current = active instanceof HTMLElement ? active : null
    onBeforeOpenRef.current?.()
    onOpenChangeRef.current(true)
  }, [])

  const filtered = useMemo(() => filterUxCommands(allowlist, query), [allowlist, query])
  const clampedIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1)

  // 挂载即注册全局快捷键，卸载（master OFF）即移除：OFF 态 0 全局监听
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (e.altKey || e.shiftKey) return
        if (!openRef.current && isEditableEventTarget(e.target)) return
        e.preventDefault()
        e.stopPropagation()
        if (openRef.current) closePalette()
        else openFromShortcut()
        return
      }
      if (openRef.current && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closePalette()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [closePalette, openFromShortcut])

  useEffect(() => {
    if (!open) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prevOverflow }
  }, [open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    const active = document.activeElement
    if (!dialogRef.current?.contains(active)) {
      triggerElRef.current = active instanceof HTMLElement ? active : triggerElRef.current
    }
    inputRef.current?.focus()
  }, [open])

  useEffect(() => {
    if (!open) return
    const activeBtn = listRef.current?.querySelector<HTMLElement>(`[data-ux-cmd-index="${clampedIndex}"]`)
    activeBtn?.scrollIntoView?.({ block: 'nearest' })
  }, [open, clampedIndex])

  const goTo = useCallback((cmd: UxCommandCandidate | undefined) => {
    if (!cmd) return
    closePalette()
    navigate(cmd.to)
  }, [closePalette, navigate])

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(i => (filtered.length ? (i + 1) % filtered.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(i => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      goTo(filtered[clampedIndex])
    } else if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault()
      closePalette()
    }
  }

  if (!open) return null

  const palette = (
    <div
      data-testid="ux-command-backdrop"
      className="ux0-safe-bottom overscroll-contain fixed inset-0 z-[95] flex items-start justify-center bg-black/55 px-3 pt-[10dvh] max-md:items-stretch max-md:p-0"
      onClick={closePalette}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        data-testid="ux-command-palette"
        onClick={e => e.stopPropagation()}
        onKeyDown={handleDialogKeyDown}
        className="flex max-h-[78dvh] w-full max-w-xl flex-col overflow-hidden rounded-dialog border border-border bg-surface shadow-2xl max-md:h-[100dvh] max-md:max-h-[100dvh] max-md:rounded-none ux0-motion-none"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 max-md:ux0-safe-top">
          <Search className="h-5 w-5 shrink-0 text-muted" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="ux-command-listbox"
            aria-autocomplete="list"
            aria-activedescendant={filtered[clampedIndex] ? `ux-cmd-option-${clampedIndex}` : undefined}
            aria-label="搜索页面或功能入口"
            placeholder="搜索页面或功能，如：复盘、ETF、回测…"
            value={query}
            onChange={e => { setQuery(e.target.value); setActiveIndex(0) }}
            className="h-11 min-w-0 flex-1 rounded-input bg-transparent text-[16px] leading-6 text-foreground placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={closePalette}
            aria-label="关闭命令面板"
            className="ux0-hover flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-btn px-2 text-sm text-secondary"
          >
            <X className="h-4 w-4 shrink-0" aria-hidden />
            <span>关闭</span>
          </button>
        </div>

        <div
          id="ux-command-listbox"
          ref={listRef}
          role="listbox"
          aria-label="命令结果"
          style={{ overscrollBehavior: 'contain' }}
          className="ux0-scroll-contain min-h-0 flex-1 overflow-y-auto p-2"
        >
          {filtered.length === 0 ? (
            <div data-testid="ux-command-empty" className="px-4 py-10 text-center">
              <p className="text-sm font-medium text-foreground">未找到匹配的页面或功能入口</p>
              <p className="mt-2 text-sm text-muted">试试「复盘」「选股」「ETF」，或清除筛选查看全部可用入口。</p>
              <button
                type="button"
                onClick={() => { setQuery(''); setActiveIndex(0); inputRef.current?.focus() }}
                className="ux0-hover-accent mt-4 inline-flex min-h-[44px] items-center rounded-btn border border-border px-4 text-sm font-medium text-accent"
              >
                清除筛选
              </button>
            </div>
          ) : (
            filtered.map((cmd, idx) => {
              const active = idx === clampedIndex
              return (
                <button
                  key={`${cmd.id}-${cmd.to}`}
                  id={`ux-cmd-option-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-ux-cmd-index={idx}
                  data-ux-cmd-to={cmd.to}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => goTo(cmd)}
                  className={cn(
                    'flex min-h-[44px] w-full items-center justify-between gap-3 rounded-btn px-3 py-2 text-left text-sm transition-colors',
                    active ? 'bg-accent/15 font-medium text-accent' : 'ux0-item-hover text-foreground',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{cmd.label}</span>
                  <span className="flex shrink-0 items-center gap-2 text-sm text-muted">
                    <span>{cmd.sceneLabel}</span>
                    {active && <CornerDownLeft className="h-4 w-4 shrink-0" aria-hidden />}
                  </span>
                </button>
              )
            })
          )}
        </div>

        <div className="shrink-0 border-t border-border px-4 py-2.5 text-sm text-muted">
          ↑↓ 移动 · Enter 前往 · Esc 关闭并返回原焦点
        </div>
      </div>
    </div>
  )

  return overlayContainer ? createPortal(palette, overlayContainer) : palette
}

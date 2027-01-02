/**
 * PR-UX4-4 统一 `shortcutSuppressed` 信号：抽屉 / 弹窗 / 命令面板等高层浮层打开时静默图表快捷键。
 *
 * - 只读 DOM 语义（`role="dialog"` / `aria-modal="true"` / 决策抽屉作用域 / 命令面板），
 *   不写入任何存储、不发任何请求；
 * - MutationObserver 观察挂载/卸载与关键属性变化，值不变不触发重渲染；
 * - 默认 OFF（无浮层）恒为 false，零额外 DOM。
 */
import { useEffect, useState } from 'react'

/** 高层浮层语义选择器（抽屉 / 弹窗 / 命令面板 / 显式标记）。 */
export const UX1C_OVERLAY_OPEN_SELECTOR = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[data-la-drawer-scope]',
  '[data-testid="ux-command-palette"]',
  '[data-ux4-overlay-open="true"]',
].join(', ')

/** 纯函数读取：当前文档是否存在打开的高层浮层。 */
export function readUx1cOverlayOpen(doc?: Document | null): boolean {
  const target = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!target) return false
  try {
    return target.querySelector(UX1C_OVERLAY_OPEN_SELECTOR) !== null
  } catch {
    return false
  }
}

export function useUx1cOverlayOpenSignal(): boolean {
  const [open, setOpen] = useState<boolean>(() => readUx1cOverlayOpen())

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = () => {
      const next = readUx1cOverlayOpen()
      setOpen(prev => (prev === next ? prev : next))
    }
    sync()
    const observer = new MutationObserver(sync)
    const root = document.body ?? document.documentElement
    if (!root) return
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['role', 'aria-modal', 'data-la-drawer-scope', 'data-ux4-overlay-open'],
    })
    return () => { observer.disconnect() }
  }, [])

  return open
}

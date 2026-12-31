import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

export interface AccessibleDialogOptions {
  closeOnBackdrop?: boolean
  restoreFocusRef?: RefObject<HTMLElement | null>
}

export interface AccessibleDialogResult<T extends HTMLElement> {
  dialogRef: RefObject<T>
  portalHost: HTMLElement | null
}

export function useAccessibleDialog<T extends HTMLElement = HTMLDivElement>(
  open: boolean,
  onClose: () => void,
  options?: AccessibleDialogOptions,
): AccessibleDialogResult<T> {
  const dialogRef = useRef<T | null>(null)
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const restoreFocusRef = options?.restoreFocusRef
  const closeOnBackdrop = options?.closeOnBackdrop ?? false

  useEffect(() => {
    if (!open || typeof document === 'undefined') return

    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const explicitRestoreTarget = restoreFocusRef?.current ?? null
    const host = document.createElement('div')
    host.setAttribute('data-accessible-dialog-portal', '')
    document.body.appendChild(host)

    const addedInert: HTMLElement[] = []
    for (const child of Array.from(document.body.children)) {
      if (child === host || !(child instanceof HTMLElement)) continue
      if (!child.hasAttribute('inert')) {
        child.setAttribute('inert', '')
        addedInert.push(child)
      }
    }
    setPortalHost(host)

    return () => {
      for (const el of addedInert) el.removeAttribute('inert')
      if (host.parentNode) host.parentNode.removeChild(host)
      setPortalHost(null)
      const target = explicitRestoreTarget ?? prevFocus
      if (target && target.isConnected && typeof target.focus === 'function') target.focus()
    }
  }, [open, restoreFocusRef])

  useEffect(() => {
    if (!open || !portalHost) return
    dialogRef.current?.focus()

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const container = dialogRef.current
      if (!container) return
      const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        .filter(el => !el.hasAttribute('disabled'))
      if (items.length === 0) {
        e.preventDefault()
        container.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement as HTMLElement | null
      const idx = active ? items.indexOf(active) : -1
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault()
          last.focus()
        }
      } else if (idx === -1 || active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)

    const onBackdropMouseDown = closeOnBackdrop
      ? (e: MouseEvent) => {
        if (e.target === portalHost) onCloseRef.current()
      }
      : null
    if (onBackdropMouseDown) portalHost.addEventListener('mousedown', onBackdropMouseDown)

    return () => {
      document.removeEventListener('keydown', onKey)
      if (onBackdropMouseDown) portalHost.removeEventListener('mousedown', onBackdropMouseDown)
    }
  }, [open, portalHost, closeOnBackdrop])

  return { dialogRef, portalHost }
}

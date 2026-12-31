// @vitest-environment jsdom
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAccessibleDialog } from './useAccessibleDialog'

let host: HTMLDivElement
let root: Root

function Harness({ open, onClose }: { open: boolean; onClose: () => void }) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const { dialogRef, portalHost } = useAccessibleDialog<HTMLDivElement>(open, onClose, { restoreFocusRef: triggerRef })
  return createElement(
    'div',
    null,
    createElement('button', { id: 'outside-trigger', ref: triggerRef, type: 'button' }, '外部触发按钮'),
    portalHost && open
      ? createPortal(
        createElement(
          'div',
          { ref: dialogRef, role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
          createElement('button', { id: 'dlg-first', type: 'button' }, '第一个按钮'),
          createElement('button', { id: 'dlg-last', type: 'button' }, '最后一个按钮'),
        ),
        portalHost,
      )
      : null,
  )
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('[data-accessible-dialog-portal]').forEach(el => el.remove())
  vi.unstubAllGlobals()
})

describe('useAccessibleDialog', () => {
  it('manages portal, own inert cleanup, Tab loop, Escape and explicit focus restore', async () => {
    const onClose = vi.fn()
    const preInert = document.createElement('div')
    preInert.setAttribute('inert', '')
    document.body.appendChild(preInert)

    try {
      await act(async () => {
        root.render(createElement(Harness, { open: true, onClose }))
      })
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
      expect(host.hasAttribute('inert')).toBe(true)

      const first = document.getElementById('dlg-first') as HTMLButtonElement
      const last = document.getElementById('dlg-last') as HTMLButtonElement
      last.focus()
      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(first)

      first.focus()
      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, shiftKey: true, cancelable: true })) })
      expect(document.activeElement).toBe(last)

      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(onClose).toHaveBeenCalledTimes(1)

      await act(async () => {
        root.render(createElement(Harness, { open: false, onClose }))
      })
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(host.hasAttribute('inert')).toBe(false)
      expect(preInert.hasAttribute('inert')).toBe(true)
      expect(document.activeElement).toBe(document.getElementById('outside-trigger'))
    } finally {
      preInert.remove()
    }
  })
})

// @vitest-environment jsdom
/**
 * PR-UX1C-bypass 扩编收敛 —— StockPreviewDialog 可选收敛上下文无损透传。
 * 仅验证懒加载壳把 ux1cContext 原样交给 StockPreviewDialogContent（默认未传 = OFF）。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./StockPreviewDialogContent', () => ({
  StockPreviewDialogContent: ({
    symbol,
    ux1cContext,
  }: {
    symbol?: string | null
    ux1cContext?: { state?: string; chartState?: { as_of?: string | null } | null } | null
  }) => (
    <div
      data-testid="mock-preview-content"
      data-symbol={symbol ?? ''}
      data-ctx-state={ux1cContext ? (ux1cContext.state ?? '') : ''}
      data-ctx-asof={ux1cContext?.chartState?.as_of ?? ''}
    />
  ),
}))

import { StockPreviewDialog } from './StockPreviewDialog'
import { resolveUx1cBypassChartState } from '@/lib/ux1cBypassChartState'

const SYMBOL = '600000.SH'
const TODAY = '2026-12-30'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

async function settle(times = 12) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

describe('StockPreviewDialog 收敛上下文透传', () => {
  it('未传 ux1cContext（OFF）：Content 收到空上下文（原样）', async () => {
    await act(async () => {
      root.render(<StockPreviewDialog symbol={SYMBOL} onClose={() => {}} />)
    })
    await settle()
    const content = host.querySelector('[data-testid="mock-preview-content"]')
    expect(content).not.toBeNull()
    expect(content?.getAttribute('data-symbol')).toBe(SYMBOL)
    expect(content?.getAttribute('data-ctx-state')).toBe('')
    expect(content?.getAttribute('data-ctx-asof')).toBe('')
  })

  it('ON 态：Content 收到完整 resolver（chartState.as_of / state 无损）', async () => {
    const resolver = resolveUx1cBypassChartState({
      search: '?as_of=2026-06-01&share_asof_mode=display_compat&adjustment=none',
      symbol: SYMBOL,
      todayCst: TODAY,
    })
    await act(async () => {
      root.render(
        <StockPreviewDialog symbol={SYMBOL} onClose={() => {}} ux1cContext={resolver} />,
      )
    })
    await settle()
    const content = host.querySelector('[data-testid="mock-preview-content"]')
    expect(content?.getAttribute('data-ctx-state')).toBe('ready')
    expect(content?.getAttribute('data-ctx-asof')).toBe('2026-06-01')
  })
})

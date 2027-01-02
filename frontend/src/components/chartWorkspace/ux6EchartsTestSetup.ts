// @vitest-environment jsdom
import { vi } from 'vitest'

/**
 * jsdom 无 ResizeObserver / 真实 Canvas 2D 上下文：
 * 为 PR-UX6-1A 的真 EChartsCandlestick Adapter 提供最小稳定桩（不影响任何业务断言）。
 */
const UX6_RO = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as unknown as { __ux6ResizeObserverFallback: unknown }).__ux6ResizeObserverFallback = UX6_RO
vi.stubGlobal('ResizeObserver', UX6_RO)

function stub2dContext(ctx: Record<string, unknown>) {
  ctx.dpr = 1
  for (const fn of [
    'clearRect', 'fillRect', 'strokeRect', 'save', 'restore', 'beginPath', 'closePath',
    'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse',
    'rect', 'clip', 'fill', 'stroke', 'translate', 'scale', 'rotate', 'setTransform',
    'resetTransform', 'transform', 'fillText', 'strokeText', 'measureText', 'drawImage',
    'putImageData', 'createLinearGradient', 'createRadialGradient', 'createPattern',
    'setLineDash', 'getLineDash', 'isPointInPath', 'isPointInStroke',
  ]) {
    ctx[fn] = vi.fn(() => (fn === 'measureText' ? { width: 10 } : undefined))
  }
  ctx.canvas = null
  return ctx
}

if (typeof HTMLCanvasElement !== 'undefined') {
  const cache = new WeakMap<HTMLCanvasElement, Record<string, unknown>>()
  HTMLCanvasElement.prototype.getContext = vi.fn(function (this: HTMLCanvasElement) {
    let ctx = cache.get(this)
    if (!ctx) {
      ctx = stub2dContext({})
      ctx.canvas = this
      cache.set(this, ctx)
    }
    return ctx
  }) as never
}

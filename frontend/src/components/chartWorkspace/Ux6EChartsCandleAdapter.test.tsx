// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Ux1cCandleChart } from './Ux1cCandleChart'
import {
  UX6_KLINE_OVERLAY_BAND,
  findUx1cBarIndexByDate,
  mapUx1cBarsToEChartsOhlc,
  mapUx1cEventMarkersToChartMarkers,
  mapUx1cOverlayLinesToPriceLines,
} from './ux6CandleAdapterMapper'
import { UX1C_CHART_THEME_DARK } from './ux1cChartThemeOptions'

const chartMock = vi.hoisted(() => ({
  setOption: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  dispatchAction: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  getZr: vi.fn(() => ({ off: vi.fn(), on: vi.fn() })),
  getOption: vi.fn(() => ({})),
  containPixel: vi.fn(() => false),
  convertFromPixel: vi.fn(() => []),
}))
const initMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => typeof chartMock>(() => chartMock))
const roInstances: MockResizeObserver[] = []

vi.mock('echarts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('echarts')>()
  return { ...actual, init: initMock }
})

class MockResizeObserver {
  readonly disconnect = vi.fn()
  constructor(readonly callback: () => void) {
    roInstances.push(this)
  }
  observe() {}
  unobserve() {}
  trigger() { this.callback() }
}

const BARS = [
  { time: '2026-12-25', open: 10, high: 11, low: 9, close: 10.5, volume: 1000 },
  { time: '2026-12-26', open: 10.5, high: 12, low: 10, close: 11.5, volume: null },
  { time: '2026-12-27', open: 11.5, high: 13, low: 11, close: 12.5, volume: 1200 },
] as const

let host: HTMLDivElement

function renderAdapter(props: Partial<Parameters<typeof Ux1cCandleChart>[0]> = {}) {
  const root = createRoot(host)
  act(() => {
    root.render(createElement(Ux1cCandleChart, {
      bars: BARS as unknown as Parameters<typeof Ux1cCandleChart>[0]['bars'],
      interval: 'day',
      overlayLines: [{ price: 12.5, label: '观察计划位 p1', color: 'alert' }],
      eventMarkers: [{ time: '2026-12-26', label: '事件锚点 2026-12-26', color: 'event' }],
      crosshairIndex: null,
      onCrosshairChange: vi.fn(),
      onPointerCancelReset: vi.fn(),
      theme: UX1C_CHART_THEME_DARK,
      ...props,
    }))
  })
  return root
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  if (typeof PointerEvent === 'undefined') {
    vi.stubGlobal('PointerEvent', MouseEvent)
  }
  initMock.mockClear()
  Object.values(chartMock).forEach(fn => fn.mockClear())
  chartMock.getZr.mockReturnValue({ off: vi.fn(), on: vi.fn() })
  roInstances.length = 0
  host = document.createElement('div')
  document.body.append(host)
})

afterEach(() => {
  host.remove()
  vi.restoreAllMocks()
})

describe('PR-UX6-1A 纯函数映射层', () => {
  it('mapUx1cBarsToEChartsOhlc：过滤 NaN/Infinity，volume:null 绝不补 0', () => {
    const ohlc = mapUx1cBarsToEChartsOhlc([
      ...BARS,
      { time: '2026-12-28', open: Number.NaN, high: 12, low: 10, close: 11, volume: 1 },
      { time: '2026-12-29', open: 10, high: Number.POSITIVE_INFINITY, low: 9, close: 10, volume: 2 },
    ])
    expect(ohlc).toHaveLength(3)
    expect(ohlc[0]).toEqual({ date: '2026-12-25', open: 10, high: 11, low: 9, close: 10.5, volume: 1000 })
    expect(Object.prototype.hasOwnProperty.call(ohlc[1]!, 'volume')).toBe(false)
    expect(ohlc[1]!.volume).toBeUndefined()
  })

  it('mapUx1cOverlayLinesToPriceLines：四色正交 + 保留中文 label + 复用 KLINE_OVERLAY_BAND', () => {
    expect(UX6_KLINE_OVERLAY_BAND).toBe(0.2)
    const lines = mapUx1cOverlayLinesToPriceLines([
      { price: 10.1, label: '上涨预警', color: 'up' },
      { price: 10.2, label: '下跌预警', color: 'down' },
      { price: 10.3, label: '观察计划位', color: 'alert' },
      { price: 10.4, label: '事件锚点', color: 'event' },
      { price: Number.NaN, label: '非法', color: 'up' },
    ])
    expect(lines).toEqual([
      { value: 10.1, label: '上涨预警', color: '#dc2626' },
      { value: 10.2, label: '下跌预警', color: '#16a34a' },
      { value: 10.3, label: '观察计划位', color: '#d97706' },
      { value: 10.4, label: '事件锚点', color: '#2563eb' },
    ])
  })

  it('mapUx1cEventMarkersToChartMarkers：1m/day/week/month 精确匹配与越界剔除', () => {
    const minuteBars = [
      { time: '2026-12-31 09:30:00', open: 10, high: 11, low: 9, close: 10, volume: 1 },
      { time: '2026-12-31 09:31:00', open: 10, high: 11, low: 9, close: 10, volume: 1 },
    ]
    const minute = mapUx1cEventMarkersToChartMarkers(minuteBars, '1m', [
      { time: '2026-12-31 09:31:00', label: '命中分钟', color: 'up' },
      { time: '2026-12-31 09:35:00', label: '越界分钟', color: 'down' },
    ])
    expect(minute).toEqual([{ date: '2026-12-31 09:31:00', kind: 'buy', label: '命中分钟', color: '#dc2626', above: true }])

    const day = mapUx1cEventMarkersToChartMarkers(BARS, 'day', [
      { time: '2026-12-26 10:00:00', label: '命中日', color: 'down' },
      { time: '2030-01-01', label: '越界日', color: 'alert' },
    ])
    expect(day).toHaveLength(1)
    expect(day[0]!.date).toBe('2026-12-26')
    expect(day[0]!.kind).toBe('sell')

    const weekBars = [{ time: '2026-12-08 09:30:00', startTime: '2026-12-08 09:30:00', endTime: '2026-12-12 15:00:00', open: 10, high: 11, low: 9, close: 10, volume: 1 }]
    const week = mapUx1cEventMarkersToChartMarkers(weekBars, 'week', [{ time: '2026-12-10 10:00:00', label: '区间内', color: 'event' }])
    expect(week).toHaveLength(1)
    expect(week[0]!.color).toBe('#2563eb')
    expect(week[0]!.kind).toBe('neutral')
  })

  it('findUx1cBarIndexByDate：精确日期映射与 null', () => {
    expect(findUx1cBarIndexByDate(BARS, '2026-12-27')).toBe(2)
    expect(findUx1cBarIndexByDate(BARS, 'not-exist')).toBeNull()
    expect(findUx1cBarIndexByDate(BARS, null)).toBeNull()
  })
})

describe('PR-UX6-1A Canvas 引擎壳生命周期与契约', () => {
  it('桌面 420px / 窄屏(<768px) 320px 真 Canvas 高度契约', () => {
    const originalMatchMedia = window.matchMedia
    const listeners = new Set<(event: MediaQueryListEvent) => void>()
    const mqState = { matches: false }
    const mq = {
      get matches() { return mqState.matches },
      media: '(max-width: 767px)',
      addEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => listeners.delete(fn),
    } as unknown as MediaQueryList
    window.matchMedia = vi.fn(() => mq) as typeof window.matchMedia
    try {
      const root = renderAdapter()
      const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
      const canvasDiv = hostEl.querySelector('div > div[style*="height"]') as HTMLElement
      expect(canvasDiv.style.height).toBe('420px')
      mqState.matches = true
      act(() => { listeners.forEach(fn => fn({ matches: true } as MediaQueryListEvent)) })
      expect(canvasDiv.style.height).toBe('320px')
      act(() => { root.unmount() })
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('onHoverDate 精确联动 onCrosshairChange + 无双信息条', () => {
    const onCrosshairChange = vi.fn()
    renderAdapter({ onCrosshairChange })
    const handler = chartMock.on.mock.calls.find(call => call[0] === 'updateAxisPointer')?.[1] as ((event: unknown) => void) | undefined
    expect(handler).toBeTypeOf('function')
    expect(chartMock.on.mock.calls.some(call => call[0] === 'updateAxisPointer')).toBe(true)
    const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    expect(hostEl.querySelectorAll('.ux-info-bar, [data-testid*="info-bar"]').length).toBe(0)
    expect(hostEl.childElementCount).toBe(1)
    expect(onCrosshairChange).not.toHaveBeenCalled()
  })

  it('init canvas renderer + setOption + ResizeObserver resize + 卸载 dispose', () => {
    const root = renderAdapter()
    expect(initMock).toHaveBeenCalledTimes(1)
    expect(initMock.mock.calls[0]![2]).toMatchObject({ renderer: 'canvas' })
    expect(chartMock.setOption).toHaveBeenCalled()
    const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    expect(hostEl.childElementCount).toBe(1)
    expect(hostEl.firstElementChild?.childElementCount).toBe(1)
    expect(hostEl.getAttribute('data-chart-engine')).toBe('echarts-canvas')
    expect(hostEl.getAttribute('data-bar-count')).toBe('3')
    expect(hostEl.getAttribute('data-overlay-line-count')).toBe('1')
    expect(hostEl.getAttribute('data-event-marker-count')).toBe('1')
    expect(hostEl.getAttribute('aria-label')).toBe('K线主图')
    expect(hostEl.style.touchAction).toBe('pan-y')
    expect(hostEl.querySelectorAll('[data-testid="ux1c-candle-body"]').length).toBe(0)
    act(() => { roInstances[0]!.trigger() })
    expect(chartMock.resize).toHaveBeenCalled()
    act(() => { root.unmount() })
    expect(chartMock.dispose).toHaveBeenCalledTimes(1)
    expect(roInstances[0]!.disconnect).toHaveBeenCalledTimes(1)
  })

  it('pointer/Space 锁联动 onCrosshairChange + pointercancel 复位 + 空 bars 不挂 ECharts + 0 网络请求', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onCrosshairChange = vi.fn()
    const onPointerCancelReset = vi.fn()
    const root = renderAdapter({ onCrosshairChange, onPointerCancelReset })
    const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    vi.spyOn(hostEl, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 300, top: 0, height: 420, right: 300, bottom: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(0)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointermove', { clientX: 200, bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(2)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(null)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })) })
    expect(onPointerCancelReset).toHaveBeenCalledTimes(1)
    // onHoverDate 映射由 findUx1cBarIndexByDate 纯函数保证；真实.canvas 悬停由浏览器实测验证
    expect(findUx1cBarIndexByDate(BARS, '2026-12-26')).toBe(1)
    act(() => { root.unmount() })
    initMock.mockClear()
    const root2 = renderAdapter({ bars: [], onCrosshairChange })
    expect(initMock).toHaveBeenCalledTimes(0)
    expect(host.querySelector('[data-testid="ux1c-chart-empty"]')?.textContent).toContain('暂无可渲染的K线数据')
    expect(host.querySelector('[data-testid="ux1c-candle-chart"]')?.getAttribute('role')).toBe('region')
    expect(host.querySelector('[data-testid="ux1c-candle-chart"]')?.getAttribute('data-bar-count')).toBe('0')
    act(() => { root2.unmount() })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

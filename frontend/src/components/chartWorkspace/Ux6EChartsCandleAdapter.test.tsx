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
    class JsdomPointerEvent extends MouseEvent {
      readonly pointerType: string
      constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
        super(type, init)
        this.pointerType = init.pointerType ?? ''
      }
    }
    vi.stubGlobal('PointerEvent', JsdomPointerEvent)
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

  it('mapUx1cEventMarkersToChartMarkers：唯一命中日期含 NaN 时返回空数组（不指向幽灵日期）', () => {
    const invalidBars = [
      { time: '2026-12-25', open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
      { time: '2026-12-26', open: Number.NaN, high: 12, low: 10, close: 11.5, volume: null },
    ]
    expect(mapUx1cBarsToEChartsOhlc(invalidBars)).toHaveLength(1)
    expect(mapUx1cEventMarkersToChartMarkers(invalidBars, 'day', [
      { time: '2026-12-26', label: '幽灵锚点', color: 'event' },
    ])).toEqual([])
    expect(mapUx1cEventMarkersToChartMarkers(invalidBars, 'day', [
      { time: '2026-12-25', label: '有效锚点', color: 'event' },
    ])).toEqual([{ date: '2026-12-25', kind: 'neutral', label: '有效锚点', color: '#2563eb', above: true }])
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
      const firstCanvasDiv = hostEl.querySelector('div > div[style*="height"]') as HTMLElement
      expect(firstCanvasDiv.style.height).toBe('420px')
      expect(hostEl.style.height).toBe('420px')
      mqState.matches = true
      act(() => { listeners.forEach(fn => fn({ matches: true } as MediaQueryListEvent)) })
      expect(hostEl.style.height).toBe('320px')
      expect((hostEl.querySelector('div > div[style*="height"]') as HTMLElement).style.height).toBe('320px')
      act(() => { root.unmount() })
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('P3-2：窄屏首帧直接 320px，0 次 420px → dispose → 320px 闪重建', () => {
    const originalMatchMedia = window.matchMedia
    const listeners = new Set<(event: MediaQueryListEvent) => void>()
    const mqState = { matches: true }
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
      expect(hostEl.style.height).toBe('320px')
      expect((hostEl.querySelector('div > div[style*="height"]') as HTMLElement).style.height).toBe('320px')
      expect(initMock).toHaveBeenCalledTimes(1)
      expect(chartMock.dispose).not.toHaveBeenCalled()
      act(() => { listeners.forEach(fn => fn({ matches: true } as MediaQueryListEvent)) })
      expect(chartMock.dispose).not.toHaveBeenCalled()
      act(() => { root.unmount() })
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('onHoverDate 精确联动 onCrosshairChange + 无双信息条', () => {
    const onCrosshairChange = vi.fn()
    const root = createRoot(host)
    const stableTheme = { ...UX1C_CHART_THEME_DARK }
    const stableOverlayLines = [{ price: 12.5, label: '观察计划位 p1', color: 'alert' as const }]
    const stableEventMarkers = [{ time: '2026-12-26', label: '事件锚点 2026-12-26', color: 'event' as const }]
    const stableBars = BARS as unknown as Parameters<typeof Ux1cCandleChart>[0]['bars']
    const renderWithCrosshair = (crosshairIndex: number | null) => {
      act(() => {
        root.render(createElement(Ux1cCandleChart, {
          bars: stableBars,
          interval: 'day',
          overlayLines: stableOverlayLines,
          eventMarkers: stableEventMarkers,
          crosshairIndex,
          onCrosshairChange,
          onPointerCancelReset: vi.fn(),
          theme: stableTheme,
        }))
      })
    }
    renderWithCrosshair(null)
    const handler = chartMock.on.mock.calls.find(call => call[0] === 'updateAxisPointer')?.[1] as ((event: unknown) => void) | undefined
    expect(handler).toBeTypeOf('function')
    const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    expect(hostEl.querySelectorAll('.ux-info-bar, [data-testid*="info-bar"]').length).toBe(0)
    expect(hostEl.childElementCount).toBe(1)
    expect(onCrosshairChange).not.toHaveBeenCalled()
    const setOptionBaseline = chartMock.setOption.mock.calls.length
    act(() => { handler!({ axesInfo: [{ value: 1 }] }) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(1)
    expect(chartMock.setOption.mock.calls.length - setOptionBaseline).toBe(0)
    act(() => { handler!({ axesInfo: [{ value: 2 }] }) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(2)
    act(() => { hostEl.firstElementChild!.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(null)
    // 真正把 crosshairIndex 回灌给 adapter（workspace 的受控路径），断言 data-crosshair-index 精确同步
    renderWithCrosshair(1)
    expect(hostEl.getAttribute('data-crosshair-index')).toBe('1')
    expect(hostEl.getAttribute('data-crosshair-active')).toBe('true')
    renderWithCrosshair(null)
    expect(hostEl.getAttribute('data-crosshair-active')).toBe('false')
    expect(chartMock.setOption.mock.calls.length - setOptionBaseline).toBe(0)
    act(() => { root.unmount() })
  })

  it('P1-1：mouse 指针不触发 host 线性覆写；非有限 OHLC 过滤后 indexFromClientX 与 onHoverDate 均映回原始 bars 下标', () => {
    const invalidFirstBars = [
      { time: '2026-12-24', open: Number.NaN, high: 11, low: 9, close: 10.5, volume: 100 },
      ...BARS,
    ] as unknown as Parameters<typeof Ux1cCandleChart>[0]['bars']
    const onCrosshairChange = vi.fn()
    const root = renderAdapter({ bars: invalidFirstBars, onCrosshairChange })
    const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    vi.spyOn(hostEl, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 300, top: 0, height: 420, right: 300, bottom: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    expect(hostEl.getAttribute('data-bar-count')).toBe('3')
    // 真实鼠标指针：host 不得线性覆写，十字星仅由 onHoverDate 唯一驱动
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', clientX: 200, bubbles: true })) })
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', clientX: 10, bubbles: true })) })
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', bubbles: true })) })
    expect(onCrosshairChange).not.toHaveBeenCalled()
    // onHoverDate 精确映射回原始 bars 下标（含 NaN 首行）
    const handler = chartMock.on.mock.calls.find(call => call[0] === 'updateAxisPointer')?.[1] as ((event: unknown) => void) | undefined
    act(() => { handler!({ axesInfo: [{ value: 0 }] }) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(1)
    act(() => { handler!({ axesInfo: [{ value: 2 }] }) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(3)
    // touch / 合成空 pointerType 保留兜底，且经 findUx1cBarIndexByDate 映回原始 bars 下标
    onCrosshairChange.mockClear()
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', clientX: 10, bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(1)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointermove', { pointerType: '', clientX: 200, bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(3)
    act(() => { root.unmount() })
  })

  it('P1-2：crosshairIndex 连续变化不触发 ECharts setOption 增量重建', () => {
    const bars = BARS as unknown as Parameters<typeof Ux1cCandleChart>[0]['bars']
    const overlayLines = [{ price: 12.5, label: '观察计划位 p1', color: 'alert' as const }]
    const eventMarkers = [{ time: '2026-12-26', label: '事件锚点 2026-12-26', color: 'event' as const }]
    const root = createRoot(host)
    const onCrosshairChange = vi.fn()
    const onPointerCancelReset = vi.fn()
    const stableTheme = { ...UX1C_CHART_THEME_DARK }
    const renderWithCrosshair = (crosshairIndex: number | null) => {
      act(() => {
        root.render(createElement(Ux1cCandleChart, {
          bars,
          interval: 'day',
          overlayLines,
          eventMarkers,
          crosshairIndex,
          onCrosshairChange,
          onPointerCancelReset,
          theme: stableTheme,
        }))
      })
    }
    renderWithCrosshair(null)
    expect(chartMock.setOption).toHaveBeenCalled()
    const baseline = chartMock.setOption.mock.calls.length
    for (const idx of [0, 1, 2, null]) renderWithCrosshair(idx)
    expect(chartMock.setOption.mock.calls.length - baseline).toBe(0)
    expect(initMock).toHaveBeenCalledTimes(1)
    act(() => { root.unmount() })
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

  it('触屏/合成 pointer 联动 onCrosshairChange + pointercancel 复位 + 空 bars 不挂 ECharts + 0 网络请求', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onCrosshairChange = vi.fn()
    const onPointerCancelReset = vi.fn()
    const root = renderAdapter({ onCrosshairChange, onPointerCancelReset })
    const hostEl = host.querySelector('[data-testid="ux1c-candle-chart"]') as HTMLElement
    vi.spyOn(hostEl, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 300, top: 0, height: 420, right: 300, bottom: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', clientX: 10, bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(0)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', clientX: 200, bubbles: true })) })
    expect(onCrosshairChange).toHaveBeenLastCalledWith(2)
    act(() => { hostEl.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', bubbles: true })) })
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
    expect((host.querySelector('[data-testid="ux1c-chart-empty"]') as HTMLElement).style.height).toBe('100%')
    act(() => { root2.unmount() })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

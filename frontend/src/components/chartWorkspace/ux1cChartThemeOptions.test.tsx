// @vitest-environment jsdom
/**
 * PR-UX4-4 图表主题 options adapter 单测：
 * - 响应 `[data-la-theme="dark" | "light"]`（无属性 → null，默认 OFF 零回归）；
 * - 语义色 Denylist（涨跌方向色）两主题严格不变；
 * - 浅/深切换经 MutationObserver 实时更新。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  UX1C_CHART_SEMANTIC_PRICE_COLORS,
  UX1C_CHART_THEME_DARK,
  UX1C_CHART_THEME_LIGHT,
  readLaThemeModeFromDocument,
  readUx1cChartThemeOptionsFromDocument,
  resolveUx1cChartThemeMode,
  resolveUx1cChartThemeOptions,
} from './ux1cChartThemeOptions'
import { useUx1cChartThemeOptions } from './useUx1cChartThemeOptions'

describe('ux1cChartThemeOptions 纯函数', () => {
  it('resolveUx1cChartThemeMode 仅严格 dark/light 生效，其余（含 null/undefined/乱码）→ null', () => {
    expect(resolveUx1cChartThemeMode('dark')).toBe('dark')
    expect(resolveUx1cChartThemeMode('light')).toBe('light')
    expect(resolveUx1cChartThemeMode(null)).toBeNull()
    expect(resolveUx1cChartThemeMode(undefined)).toBeNull()
    expect(resolveUx1cChartThemeMode('')).toBeNull()
    expect(resolveUx1cChartThemeMode('blue')).toBeNull()
  })

  it('resolveUx1cChartThemeOptions：ON 返回只读 options，OFF（null）返回 null', () => {
    expect(resolveUx1cChartThemeOptions(null)).toBeNull()
    expect(resolveUx1cChartThemeOptions('dark')).toBe(UX1C_CHART_THEME_DARK)
    expect(resolveUx1cChartThemeOptions('light')).toBe(UX1C_CHART_THEME_LIGHT)
    expect(Object.isFrozen(UX1C_CHART_THEME_DARK)).toBe(true)
    expect(Object.isFrozen(UX1C_CHART_THEME_LIGHT)).toBe(true)
  })

  it('深/浅中性色区分，但语义色 Denylist（涨跌方向色）两主题严格一致且不被主题改写', () => {
    expect(UX1C_CHART_THEME_DARK.canvasBackground).not.toBe(UX1C_CHART_THEME_LIGHT.canvasBackground)
    expect(UX1C_CHART_THEME_DARK.gridLine).not.toBe(UX1C_CHART_THEME_LIGHT.gridLine)
    expect(UX1C_CHART_THEME_DARK.axisText).not.toBe(UX1C_CHART_THEME_LIGHT.axisText)
    expect(UX1C_CHART_THEME_DARK.tooltipText).not.toBe(UX1C_CHART_THEME_LIGHT.tooltipText)
    for (const palette of [UX1C_CHART_THEME_DARK, UX1C_CHART_THEME_LIGHT]) {
      expect(palette.rise).toBe(UX1C_CHART_SEMANTIC_PRICE_COLORS.rise)
      expect(palette.fall).toBe(UX1C_CHART_SEMANTIC_PRICE_COLORS.fall)
    }
    expect(UX1C_CHART_THEME_DARK.rise).toBe('#dc2626')
    expect(UX1C_CHART_THEME_DARK.fall).toBe('#16a34a')
  })
})

describe('readLaThemeModeFromDocument / useUx1cChartThemeOptions', () => {
  let host: HTMLDivElement
  let root: Root
  let shell: HTMLDivElement

  function Probe() {
    const options = useUx1cChartThemeOptions()
    return (
      <span
        data-testid="theme-probe"
        data-mode={options?.mode ?? ''}
        data-bg={options?.canvasBackground ?? ''}
      >
        {options?.mode ?? 'off'}
      </span>
    )
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    shell = document.createElement('div')
    document.body.append(shell)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    shell.remove()
    vi.unstubAllGlobals()
  })

  it('默认 OFF（无 [data-la-theme]）：readLaThemeModeFromDocument / options 均为 null', () => {
    expect(readLaThemeModeFromDocument(document)).toBeNull()
    expect(readUx1cChartThemeOptionsFromDocument(document)).toBeNull()
  })

  it('壳层 [data-la-theme] 深→浅→移除：hook 实时同步 options（MutationObserver，无 CSS 依赖）', async () => {
    shell.className = 'la-ux-scope'
    shell.setAttribute('data-la-theme', 'dark')
    await act(async () => { root.render(<Probe />) })
    const probe = () => host.querySelector('[data-testid="theme-probe"]')
    expect(probe()?.getAttribute('data-mode')).toBe('dark')
    expect(probe()?.getAttribute('data-bg')).toBe(UX1C_CHART_THEME_DARK.canvasBackground)

    await act(async () => { shell.setAttribute('data-la-theme', 'light') })
    expect(probe()?.getAttribute('data-mode')).toBe('light')
    expect(probe()?.getAttribute('data-bg')).toBe(UX1C_CHART_THEME_LIGHT.canvasBackground)

    await act(async () => { shell.removeAttribute('data-la-theme') })
    expect(probe()?.getAttribute('data-mode')).toBe('')
    expect(probe()?.getAttribute('data-bg')).toBe('')
  })
})

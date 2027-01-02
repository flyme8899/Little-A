/**
 * PR-UX4-4 图表主题 / options 适配器（纯前端只读，默认 OFF 零副作用）。
 *
 * 冻结规范 §规则 2 第 3 条（图表画布物理豁免）：
 * - ECharts / LightweightCharts / 自绘蜡烛图的画布颜色、网格、十字星、tooltip 绝不由桥接 CSS 改写，
 *   统一经本 theme/options adapter 注入（主题桥 CSS 不触碰 canvas / 图表容器尺寸）；
 * - 响应当前 `[data-la-theme="dark" | "light"]`（Layout 壳层与 `#la-overlay-root` 同一属性）；
 *   无该属性（默认 OFF）时返回 `null` → 图表保持既有默认外观（零回归）；
 * - 语义色 Denylist：涨跌方向色（rise/fall）、叠加层四色语义严格不随主题改写，仅映射中性
 *   canvas 背景 / 网格 / 轴文本 / 十字星 / tooltip 与焦点环；
 * - 纯函数 + 无存储 / 无网络 / 无 localStorage / sessionStorage 访问，默认 OFF 零规则命中。
 */

export type Ux1cChartThemeMode = 'dark' | 'light'

export interface Ux1cChartThemeOptions {
  readonly mode: Ux1cChartThemeMode
  /** 中性画布背景（图表根容器背景；不动尺寸 / 定位 / pointer-events） */
  readonly canvasBackground: string
  /** 中性网格线（图表内部网格由 options 注入，不由桥接 CSS 改） */
  readonly gridLine: string
  /** 中性坐标轴 / 刻度文本 */
  readonly axisText: string
  /** 中性十字星线 */
  readonly crosshairLine: string
  readonly tooltipBackground: string
  readonly tooltipText: string
  readonly focusRing: string
  /** 语义色 Denylist：涨跌方向色两主题严格一致，禁止主题改写 */
  readonly rise: string
  readonly fall: string
}

/** 语义色 Denylist（涨跌方向色）——两主题恒定，主题桥与 theme adapter 均不得改写 */
export const UX1C_CHART_SEMANTIC_PRICE_COLORS = Object.freeze({
  rise: '#dc2626',
  fall: '#16a34a',
} as const)

export const UX1C_CHART_THEME_DARK: Ux1cChartThemeOptions = Object.freeze({
  mode: 'dark',
  canvasBackground: '#0B0E14',
  gridLine: 'rgba(148,163,184,0.14)',
  axisText: '#84909F',
  crosshairLine: 'rgba(148,163,184,0.9)',
  tooltipBackground: '#161D29',
  tooltipText: '#E6EDF3',
  focusRing: '#60A5FA',
  rise: UX1C_CHART_SEMANTIC_PRICE_COLORS.rise,
  fall: UX1C_CHART_SEMANTIC_PRICE_COLORS.fall,
})

export const UX1C_CHART_THEME_LIGHT: Ux1cChartThemeOptions = Object.freeze({
  mode: 'light',
  canvasBackground: '#F4F6F9',
  gridLine: 'rgba(71,85,105,0.18)',
  axisText: '#5B6779',
  crosshairLine: 'rgba(71,85,105,0.9)',
  tooltipBackground: '#FFFFFF',
  tooltipText: '#0F172A',
  focusRing: '#1D4ED8',
  rise: UX1C_CHART_SEMANTIC_PRICE_COLORS.rise,
  fall: UX1C_CHART_SEMANTIC_PRICE_COLORS.fall,
})

/** 解析 data-la-theme 属性值：仅严格 `dark` / `light` 生效，其余（含缺省）一律 null（保持经典外观）。 */
export function resolveUx1cChartThemeMode(attrValue: string | null | undefined): Ux1cChartThemeMode | null {
  if (attrValue === 'dark') return 'dark'
  if (attrValue === 'light') return 'light'
  return null
}

/** 纯函数 theme/options 构造：无主题（OFF）返回 null，有主题返回只读 options。 */
export function resolveUx1cChartThemeOptions(
  mode: Ux1cChartThemeMode | null | undefined,
): Ux1cChartThemeOptions | null {
  if (mode === 'dark') return UX1C_CHART_THEME_DARK
  if (mode === 'light') return UX1C_CHART_THEME_LIGHT
  return null
}

/** 从当前文档读取 `[data-la-theme]`（优先壳层 `[data-la-shell="true"]` / `.la-ux-scope`，再通用回退）。 */
export function readLaThemeModeFromDocument(doc?: Document | null): Ux1cChartThemeMode | null {
  const target = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!target) return null
  const el = target.querySelector(
    '[data-la-shell="true"][data-la-theme], .la-ux-scope[data-la-theme], #la-overlay-root[data-la-theme], [data-la-theme]',
  )
  return resolveUx1cChartThemeMode(el?.getAttribute('data-la-theme') ?? null)
}

/** 读取当前文档的图表 theme options（无 `[data-la-theme]` → null）。 */
export function readUx1cChartThemeOptionsFromDocument(doc?: Document | null): Ux1cChartThemeOptions | null {
  return resolveUx1cChartThemeOptions(readLaThemeModeFromDocument(doc))
}

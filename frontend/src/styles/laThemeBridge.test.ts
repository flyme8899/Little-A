// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface CssNode {
  prelude: string
  body?: string
  children?: CssNode[]
}

/** 极简块解析：保留 @layer / @media 嵌套关系，逗号拆分忽略括号与属性选择器内部。 */
function parseNodes(src: string, start = 0, inBlock = false): { nodes: CssNode[]; end: number } {
  const nodes: CssNode[] = []
  let buf = ''
  let i = start
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '{') {
      const prelude = buf.trim()
      const inner = parseNodes(src, i + 1, true)
      nodes.push({ prelude, body: src.slice(i + 1, inner.end - 1), children: inner.nodes })
      buf = ''
      i = inner.end
      continue
    }
    if (ch === '}') {
      if (!inBlock) throw new Error('Unmatched closing brace')
      if (buf.trim()) nodes.push({ prelude: buf.trim() })
      return { nodes, end: i + 1 }
    }
    if (ch === ';') {
      if (buf.trim()) nodes.push({ prelude: buf.trim() })
      buf = ''
      i += 1
      continue
    }
    buf += ch
    i += 1
  }
  if (inBlock) throw new Error('Unclosed block')
  if (buf.trim()) nodes.push({ prelude: buf.trim() })
  return { nodes, end: src.length }
}

function splitSelectors(prelude: string): string[] {
  const out: string[] = []
  let buf = ''
  let depth = 0
  for (const ch of prelude) {
    if (ch === '(' || ch === '[') depth += 1
    if (ch === ')' || ch === ']') depth -= 1
    if (ch === ',' && depth === 0) {
      out.push(buf.trim())
      buf = ''
    } else {
      buf += ch
    }
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

function declarations(body: string): Array<[string, string]> {
  return body
    .split(';')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const idx = part.indexOf(':')
      if (idx < 0) throw new Error(`Bad declaration: ${part}`)
      return [part.slice(0, idx).trim(), part.slice(idx + 1).trim()] as [string, string]
    })
}

function hslToHex(hsl: string): string {
  const m = hsl.match(/^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/)
  if (!m) throw new Error(`Unexpected HSL: ${hsl}`)
  const h = Number(m[1]) / 360
  const s = Number(m[2]) / 100
  const l = Number(m[3]) / 100
  const hue2rgb = (p: number, q: number, tIn: number) => {
    let t = tIn
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  let r = l
  let g = l
  let b = l
  if (s !== 0) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s
    const p = 2 * l - q
    r = hue2rgb(p, q, h + 1 / 3)
    g = hue2rgb(p, q, h)
    b = hue2rgb(p, q, h - 1 / 3)
  }
  const to2 = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0').toUpperCase()
  return `#${to2(r)}${to2(g)}${to2(b)}`
}

const cssPath = resolve(process.cwd(), 'src/styles/laThemeBridge.css')
const tokensPath = resolve(process.cwd(), 'src/styles/laDesignTokens.css')
const overlayProviderPath = resolve(process.cwd(), 'src/components/ux/OverlayRootProvider.tsx')
const rawCss = readFileSync(cssPath, 'utf8')
const cleanCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
const parsed = parseNodes(cleanCss)
const bridgeLayer = parsed.nodes.find(n => n.prelude === '@layer la-ux-bridge')

const NEUTRAL_PROP_MAP: Record<string, string> = {
  '--base': 'canvas',
  '--surface': 'surface',
  '--elevated': 'surface',
  '--fg-primary': 'textPrimary',
  '--fg-secondary': 'textSecondary',
  '--fg-muted': 'textMuted',
}
const ALLOWED_NEUTRAL_CUSTOM_PROPS = new Set([...Object.keys(NEUTRAL_PROP_MAP), '--border'])
const ALLOWED_PROPERTIES = new Set([
  'accent-color',
  'caret-color',
  'scrollbar-color',
  'background-color',
  'color',
  'border-color',
  'border-bottom-color',
  'font-size',
  'font-variant-numeric',
  'outline',
  'outline-offset',
  'scroll-behavior',
  'animation-duration',
  'animation-iteration-count',
  'transition-duration',
  'transition-delay',
])
const SCOPE_RE = /^:where\(\[data-la-theme(?:="(?:dark|light)")?\]\)(?:$|\s|:where\()/
const CHART_EXCLUSION = ':not(.tv-lightweight-charts, .tv-lightweight-charts *, .echarts-for-react, .echarts-for-react *)'
const FORM_EXCLUSION = ':not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], .tv-lightweight-charts, .tv-lightweight-charts *, .echarts-for-react, .echarts-for-react *)'
const SELECTOR_BAN_RE = /(?:\*|\bbody\b|\bhtml\b|canvas|svg|\.echarts|\.tv-lightweight-charts)/i
const DENYLIST_SUBSTRINGS = [
  ':root',
  '100vh',
  '--bull',
  '--bear',
  '--warning',
  '--danger',
  '--la-mkt-up',
  '--la-mkt-down',
  '--la-risk-',
  '--la-warn-',
  '--la-fresh-',
  'price-direction',
  'text-red-',
  'text-rose-',
  'text-green-',
  'text-emerald-',
  'bg-red-',
  'bg-rose-',
  'bg-green-',
  'bg-emerald-',
  'text-bull',
  'text-bear',
  'bg-bull',
  'bg-bear',
]

function walkStyleRules(nodes: CssNode[], ctx: { inLayer: boolean; inMedia: boolean }, visit: (sel: string, decls: Array<[string, string]>) => void): void {
  for (const node of nodes) {
    if (!node.children && node.body === undefined) continue // 裸 @layer a,b; 顺序声明（由专门断言白名单校验）
    if (node.prelude.startsWith('@')) {
      expect(node.children).toBeDefined()
      if (node.prelude.startsWith('@layer')) {
        expect(node.prelude).toBe('@layer la-ux-bridge')
        expect(ctx.inLayer).toBe(false)
        walkStyleRules(node.children ?? [], { inLayer: true, inMedia: false }, visit)
      } else if (node.prelude.startsWith('@media')) {
        expect(ctx.inLayer).toBe(true)
        expect(ctx.inMedia).toBe(false)
        walkStyleRules(node.children ?? [], { inLayer: true, inMedia: true }, visit)
      } else {
        throw new Error(`Unexpected at-rule or nested block: ${node.prelude}`)
      }
    } else {
      expect(ctx.inLayer && node.body !== undefined).toBe(true)
      for (const sel of splitSelectors(node.prelude)) visit(sel, declarations(node.body ?? ''))
    }
  }
}

describe('PR-UX4-3 laThemeBridge.css 静态作用域与语义防污染守卫', () => {
  it('所有规则（含 @media 内）100% 位于 @layer la-ux-bridge 且以 :where([data-la-theme...]) 根作用域开头；默认 OFF 零命中', () => {
    expect(bridgeLayer).toBeDefined()
    const bareNodes = parsed.nodes.filter(n => !n.children && n.body === undefined)
    expect(bareNodes.map(n => n.prelude)).toEqual(['@layer la-ux-tokens, la-ux-primitives, la-ux-bridge'])
    expect(parsed.nodes).toHaveLength(2)
    const seenSelectors: string[] = []
    walkStyleRules(parsed.nodes, { inLayer: false, inMedia: false }, (sel) => {
      seenSelectors.push(sel)
      expect(sel).toMatch(SCOPE_RE)
      // 仅剔除精确豁免串；若别处残留 * 或图表选择器则仍被 SELECTOR_BAN_RE 拦截
      const withoutExclusions = sel.split(FORM_EXCLUSION).join('').split(CHART_EXCLUSION).join('')
      expect(withoutExclusions).not.toMatch(SELECTOR_BAN_RE)
    })
    expect(seenSelectors.length).toBeGreaterThanOrEqual(18)
    // 默认 OFF（无 data-la-theme）时三种根作用域均匹配不到任何节点
    document.body.innerHTML = '<div id="plain"><button id="b">x</button><div id="la-overlay-root"><table><thead><tr><th>H</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div></div>'
    expect(document.querySelectorAll('[data-la-theme]').length).toBe(0)
    expect(document.querySelectorAll(':where([data-la-theme]), :where([data-la-theme="dark"]), :where([data-la-theme="light"])').length).toBe(0)
    document.body.innerHTML = ''
  })

  it('零 :root / 100vh / 裸元素 / 图表容器 / 涨跌与风险新鲜度语义色 Denylist；自定义属性只声明 7 个中性变量', () => {
    for (const bad of DENYLIST_SUBSTRINGS) {
      expect(rawCss.toLowerCase()).not.toContain(bad.toLowerCase())
    }
    walkStyleRules(parsed.nodes, { inLayer: false, inMedia: false }, (_sel, decls) => {
      for (const [prop, value] of decls) {
        if (prop.startsWith('--')) {
          expect(ALLOWED_NEUTRAL_CUSTOM_PROPS.has(prop)).toBe(true)
        } else {
          expect(ALLOWED_PROPERTIES.has(prop)).toBe(true)
        }
        expect(value.length).toBeGreaterThan(0)
      }
    })
  })

  it('深色与浅色桥接 HSL 通道逐位还原 laDesignTokens 令牌 hex，三档文字对全部表面对比度 >= 4.5', () => {
    const tokensCss = readFileSync(tokensPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const extractVars = (scopeSelector: string): Record<string, string> => {
      const node = parseNodes(tokensCss).nodes.find(n => n.prelude === '@layer la-ux-tokens')
      const block = node?.children?.find(n => n.prelude === scopeSelector)
      expect(block?.body).toBeTruthy()
      const out: Record<string, string> = {}
      for (const [k, v] of declarations(block?.body ?? '')) out[k] = v
      return out
    }
    const darkTokens = extractVars(':where([data-la-theme="dark"])')
    const lightTokens = extractVars(':where([data-la-theme="light"])')
    const layer = bridgeLayer?.children ?? []
    const darkVars = Object.fromEntries(declarations(layer.find(n => n.prelude === ':where([data-la-theme="dark"])')?.body ?? ''))
    const lightVars = Object.fromEntries(declarations(layer.find(n => n.prelude === ':where([data-la-theme="light"])')?.body ?? ''))

    const pairs: Array<[Record<string, string>, Record<string, string>, string, string]> = [
      [darkVars, darkTokens, '--base', '--la-bg-canvas'],
      [darkVars, darkTokens, '--surface', '--la-bg-surface'],
      [darkVars, darkTokens, '--elevated', '--la-bg-elevated'],
      [darkVars, darkTokens, '--fg-primary', '--la-text-primary'],
      [darkVars, darkTokens, '--fg-secondary', '--la-text-secondary'],
      [darkVars, darkTokens, '--fg-muted', '--la-text-muted'],
      [lightVars, lightTokens, '--base', '--la-bg-canvas'],
      [lightVars, lightTokens, '--surface', '--la-bg-surface'],
      [lightVars, lightTokens, '--elevated', '--la-bg-hover'],
      [lightVars, lightTokens, '--fg-primary', '--la-text-primary'],
      [lightVars, lightTokens, '--fg-secondary', '--la-text-secondary'],
      [lightVars, lightTokens, '--fg-muted', '--la-text-muted'],
    ]
    for (const [vars, tokens, bridgeKey, tokenKey] of pairs) {
      expect(hslToHex(vars[bridgeKey] ?? '')).toBe(tokens[tokenKey]?.toUpperCase())
    }

    const lum = (hex: string) => {
      const c = [1, 3, 5].map(i => {
        const v = parseInt(hex.slice(i, i + 2), 16) / 255
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
    }
    const ratio = (a: string, b: string) => {
      const la = lum(a)
      const lb = lum(b)
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
    }
    for (const [vars, tokens] of [[darkVars, darkTokens], [lightVars, lightTokens]] as const) {
      for (const fgKey of ['--fg-primary', '--fg-secondary', '--fg-muted']) {
        for (const bgVar of ['--base', '--surface', '--elevated']) {
          expect(ratio(hslToHex(vars[fgKey]!), hslToHex(vars[bgVar]!))).toBeGreaterThanOrEqual(4.5)
        }
      }
      expect(tokens['--la-text-primary']).toBeTruthy()
    }
  })

  it('浮层、移动端 >=16px 控件、表格斑马纹/hover、焦点环、tabular-nums、reduced-motion、forced-colors 全覆盖且接线正确', () => {
    const children = bridgeLayer?.children ?? []
    const mediaPreludes = children.filter(n => n.prelude.startsWith('@media')).map(n => n.prelude)
    expect(mediaPreludes.some(m => m.includes('max-width: 767px'))).toBe(true)
    expect(mediaPreludes.some(m => m.includes('hover: hover'))).toBe(true)
    expect(mediaPreludes.some(m => m.includes('prefers-reduced-motion: reduce'))).toBe(true)
    expect(mediaPreludes.some(m => m.includes('forced-colors: active'))).toBe(true)
    expect(cleanCss).toContain('#la-overlay-root')
    expect(cleanCss).toContain('font-size: max(1rem, 16px) !important')
    expect(cleanCss).toContain('tbody tr:not(')
    expect(cleanCss).toContain(':nth-child(even)')
    expect(cleanCss).toContain(':hover')
    expect(cleanCss).toContain('th:not(')
    expect(cleanCss).toContain('var(--la-focus-ring)')
    expect(cleanCss).toContain('tabular-nums')

    const overlaySrc = readFileSync(overlayProviderPath, 'utf8')
    expect(overlaySrc).toContain("import '@/styles/laThemeBridge.css'")
    expect(overlaySrc.indexOf("host.setAttribute('data-la-theme'")).toBeLessThan(overlaySrc.indexOf('document.body.appendChild(host)'))

    const tokensCss = readFileSync(tokensPath, 'utf8')
    expect(tokensCss).toContain('@layer la-ux-tokens, la-ux-primitives, la-ux-bridge;')
  })

  it('R2 P3 回归：全部桥接选择器对 .tv-lightweight-charts 内部无 tbody 表（appendChild 构造）/canvas 与 .echarts-for-react 子树 0 命中，且普通页面控件仍正常命中', () => {
    const scope = document.createElement('div')
    scope.setAttribute('data-la-theme', 'dark')

    // lightweight-charts 4.x 内部 createElement('table') > tr > td 直接挂接，不经 HTML 解析器补 <tbody>
    const tv = document.createElement('div')
    tv.className = 'tv-lightweight-charts'
    const tvTable = document.createElement('table')
    const tvTr = document.createElement('tr')
    const tvTd = document.createElement('td')
    const tvLink = document.createElement('a')
    tvLink.setAttribute('href', 'https://www.tradingview.com/')
    tvLink.textContent = 'attribution'
    const tvCanvas = document.createElement('canvas')
    tv.appendChild(tvTable)
    tvTable.appendChild(tvTr)
    tvTr.appendChild(tvTd)
    tvTd.appendChild(tvLink)
    tv.appendChild(tvCanvas)
    const tvBtn = document.createElement('button')
    tvBtn.type = 'button'
    tv.appendChild(tvBtn)

    // ECharts 容器 div > div > canvas
    const ec = document.createElement('div')
    ec.className = 'echarts-for-react'
    const ecInner = document.createElement('div')
    const ecCanvas = document.createElement('canvas')
    ec.appendChild(ecInner)
    ecInner.appendChild(ecCanvas)

    scope.appendChild(tv)
    scope.appendChild(ec)

    // 正向对照：普通页面表格（含 tbody）与交互控件仍应命中桥接规则
    const uiTable = document.createElement('table')
    const uiThead = document.createElement('thead')
    const uiHeadTr = document.createElement('tr')
    const uiTh = document.createElement('th')
    uiHeadTr.appendChild(uiTh)
    uiThead.appendChild(uiHeadTr)
    const uiTbody = document.createElement('tbody')
    const uiTr = document.createElement('tr')
    const uiTd = document.createElement('td')
    uiTr.appendChild(uiTd)
    uiTbody.appendChild(uiTr)
    uiTable.appendChild(uiThead)
    uiTable.appendChild(uiTbody)
    const uiInput = document.createElement('input')
    const uiBtn = document.createElement('button')
    uiBtn.type = 'button'
    const uiLink = document.createElement('a')
    uiLink.setAttribute('href', '#/review')
    scope.appendChild(uiTable)
    scope.appendChild(uiInput)
    scope.appendChild(uiBtn)
    scope.appendChild(uiLink)
    document.body.appendChild(scope)

    expect(tv.querySelector('tbody')).toBeNull()
    expect(tvTable.parentElement).toBe(tv)
    expect(tvTr.parentElement).toBe(tvTable)

    const individualSelectors: string[] = []
    walkStyleRules(parsed.nodes, { inLayer: false, inMedia: false }, (sel) => {
      for (const single of splitSelectors(sel)) individualSelectors.push(single)
    })
    expect(individualSelectors.length).toBeGreaterThanOrEqual(18)

    const chartNodes = [tv, tvTable, tvTr, tvTd, tvLink, tvCanvas, tvBtn, ec, ecInner, ecCanvas]
    const hitBy = (el: Element, sel: string): boolean => {
      // 去掉 :hover/:focus-visible 交集条件得到匹配超集：超集 0 命中即证明原选择器必 0 命中
      const superset = sel.replace(/:focus-visible|:hover/g, '')
      if (!el.matches(superset)) return false
      try {
        return el.matches(sel)
      } catch {
        return true
      }
    }

    for (const node of chartNodes) {
      for (const sel of individualSelectors) {
        expect(hitBy(node, sel), `chart node ${node.tagName} matched ${sel}`).toBe(false)
      }
    }

    // 正向断言：普通表格各部位、输入框、按钮、链接均至少被 1 条桥接规则覆盖
    for (const el of [uiTable, uiTh, uiTd, uiTr, uiInput, uiBtn, uiLink]) {
      const hits = individualSelectors.filter(sel => hitBy(el, sel))
      expect(hits.length, `normal UI node ${el.tagName} should still be bridged`).toBeGreaterThanOrEqual(1)
    }
    scope.remove()
  })

  it('Grok PR #367 备忘：普通 table > tbody > tr > td 内嵌 div.tv-lightweight-charts > table > tr > td 时图表内部节点 0 命中桥接', () => {
    const scope = document.createElement('div')
    scope.setAttribute('data-la-theme', 'dark')
    const outerTable = document.createElement('table')
    const outerBody = document.createElement('tbody')
    const outerTr = document.createElement('tr')
    const outerTd = document.createElement('td')

    const tv = document.createElement('div')
    tv.className = 'tv-lightweight-charts'
    const innerTable = document.createElement('table')
    const innerTr = document.createElement('tr')
    const innerTd = document.createElement('td')
    const innerBtn = document.createElement('button')
    innerBtn.type = 'button'
    innerBtn.textContent = 'chart-internal'

    innerTd.appendChild(innerBtn)
    innerTr.appendChild(innerTd)
    innerTable.appendChild(innerTr)
    tv.appendChild(innerTable)
    outerTd.appendChild(tv)
    outerTr.appendChild(outerTd)
    outerBody.appendChild(outerTr)
    outerTable.appendChild(outerBody)
    scope.appendChild(outerTable)
    document.body.appendChild(scope)

    const individualSelectors: string[] = []
    walkStyleRules(parsed.nodes, { inLayer: false, inMedia: false }, (sel) => {
      for (const single of splitSelectors(sel)) individualSelectors.push(single)
    })
    const hitBy = (el: Element, sel: string): boolean => {
      const superset = sel.replace(/:focus-visible|:hover/g, '')
      if (!el.matches(superset)) return false
      try {
        return el.matches(sel)
      } catch {
        return true
      }
    }

    // 外层普通表格 table 与 tbody > tr > td 仍被桥接覆盖（tbody 标签本身桥接规则本不直接声明属性）
    for (const outerEl of [outerTable, outerTd]) {
      expect(individualSelectors.filter(sel => hitBy(outerEl, sel)).length).toBeGreaterThanOrEqual(1)
    }
    // 嵌套在普通 td 内的图表内部 table/tr/td/button 对全部桥接选择器严格 0 命中
    for (const innerEl of [tv, innerTable, innerTr, innerTd, innerBtn]) {
      for (const sel of individualSelectors) {
        expect(hitBy(innerEl, sel), `nested chart node ${innerEl.tagName} matched ${sel}`).toBe(false)
      }
    }
    scope.remove()
  })
})

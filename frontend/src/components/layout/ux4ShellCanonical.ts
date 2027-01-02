/**
 * PR-UX4-5 Layout 新壳纯工具：URL 合法口径解析、工作区标题与桌面宽视口探测。
 * 纯只读：不写任何存储、不发请求、不改动 DOM 属性。
 */
import { useEffect, useState } from 'react'
import type { Ux4Adjustment, Ux4CanonicalContextPatch, Ux4ShareAsofMode } from '@/lib/ux4CanonicalContext'

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const SYMBOL_RE = /^[A-Za-z0-9._-]{1,32}$/

export function isValidUx4CalendarDay(raw: string | null): raw is string {
  if (!raw || raw !== raw.trim()) return false
  const m = ISO_DAY_RE.exec(raw)
  if (!m) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

function singleParam(params: URLSearchParams, name: string): string | null {
  const all = params.getAll(name)
  return all.length === 1 ? all[0] ?? null : null
}

/** 从 URL search 解析 canonical 上下文字段（非法/缺省回落显式默认值，避免跨页残留旧口径）。 */
export function parseUx4CanonicalFromSearch(search: string): Pick<
  Ux4CanonicalContextPatch,
  'symbol' | 'asOf' | 'shareAsofMode' | 'adjustment' | 'strictPit'
> {
  const params = new URLSearchParams(search)
  const rawSymbol = singleParam(params, 'symbol')
  const symbol = rawSymbol && rawSymbol === rawSymbol.trim() && SYMBOL_RE.test(rawSymbol) ? rawSymbol : null

  const rawAsOf = singleParam(params, 'as_of') ?? singleParam(params, 'asOf')
  const asOf = isValidUx4CalendarDay(rawAsOf) ? rawAsOf : null

  const rawMode = singleParam(params, 'share_asof_mode')
  const shareAsofMode: Ux4ShareAsofMode = rawMode === 'strict_pit' ? 'strict_pit' : 'display_compat'

  const rawAdj = singleParam(params, 'adjustment')
  const adjustment: Ux4Adjustment = rawAdj === 'forward' ? 'forward' : 'none'

  const rawPit = singleParam(params, 'strict_pit')
  const strictPit = rawPit === '1' ? true : rawPit === '0' ? false : shareAsofMode === 'strict_pit'

  return { symbol, asOf, shareAsofMode, adjustment, strictPit }
}

const EXTRA_WORKSPACE_TITLES: Readonly<Record<string, string>> = {
  '/settings': '设置',
  '/help': '使用说明',
  '/etf': 'ETF 中心',
  '/news-hub-v2': '资讯工作台',
  '/dsa': '策略工作台',
}

export function resolveUx4WorkspaceTitle(
  pathname: string,
  extraNav?: ReadonlyArray<{ readonly to: string; readonly label: string }>,
): string {
  const found = extraNav?.find(item => item.to === pathname)
  return found?.label ?? EXTRA_WORKSPACE_TITLES[pathname] ?? (pathname === '/' ? '今日工作区' : pathname || '主工作区')
}

/** 视口 CSS 像素宽度（含浏览器 zoom 缩放后的 innerWidth），resize 时更新。 */
export function useUx4ViewportWidth(): number {
  const [width, setWidth] = useState<number>(() => (typeof window === 'undefined' ? 1280 : window.innerWidth))
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return width
}

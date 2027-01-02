/**
 * PR-UX4-4 图表主题响应式 hook：订阅当前 `[data-la-theme]` 并在深浅切换时更新 theme/options。
 *
 * - 仅通过 MutationObserver 观察属性变化（0 轮询、0 定时器、0 存储 / 0 网络）；
 * - 默认 OFF（无 `[data-la-theme]`）返回 null，图表保持既有默认外观（物理零差异）；
 * - 卸载时断开 observer，0 泄漏。
 */
import { useEffect, useState } from 'react'
import {
  readLaThemeModeFromDocument,
  resolveUx1cChartThemeOptions,
  type Ux1cChartThemeMode,
  type Ux1cChartThemeOptions,
} from './ux1cChartThemeOptions'

export function useUx1cChartThemeOptions(): Ux1cChartThemeOptions | null {
  const [mode, setMode] = useState<Ux1cChartThemeMode | null>(() => readLaThemeModeFromDocument())

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = () => {
      const next = readLaThemeModeFromDocument()
      setMode(prev => (prev === next ? prev : next))
    }
    sync()
    const observer = new MutationObserver(sync)
    const root = document.documentElement ?? document.body
    if (!root) return
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-la-theme'],
    })
    return () => { observer.disconnect() }
  }, [])

  return resolveUx1cChartThemeOptions(mode)
}

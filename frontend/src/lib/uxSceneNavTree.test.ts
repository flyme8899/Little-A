import { describe, expect, it } from 'vitest'
import { getS1VisibleNavTree } from './uiV9WorkspaceMap'
import {
  UX_NAV_MANIFEST,
  UX_SCENE_META,
  UX_SCENE_ORDER,
  buildUxCommandAllowlist,
  buildUxSceneNavTree,
  isSafeAnalysisMenuId,
  isUxNavItemActive,
} from './uxSceneNavTree'
import { filterUxCommands } from '@/components/layout/UxCommandPalette'

const CANONICAL_TIERS = ['primary', 'secondary', 'contextual', 'dsa_section', 'utility', 'command_only'] as const

describe('UX5-1 单一权威 Manifest 与 48/48 数学守恒', () => {
  it('精确 47 条 Manifest（45 canonical + 2 feature_gated），合并吸收后精确覆盖 S1 48/48 源 key 且 0 重复', () => {
    const s1Keys = getS1VisibleNavTree().allChildren.map(item => item.key)
    expect(s1Keys).toHaveLength(48)

    const canonical = UX_NAV_MANIFEST.filter(e => (CANONICAL_TIERS as readonly string[]).includes(e.tier))
    const gated = UX_NAV_MANIFEST.filter(e => e.tier === 'feature_gated')
    expect(UX_NAV_MANIFEST).toHaveLength(47)
    expect(canonical).toHaveLength(45)
    expect(gated).toHaveLength(2)

    const flatKeys = UX_NAV_MANIFEST.flatMap(e => e.mergedSourceKeys)
    expect(flatKeys).toHaveLength(48)
    expect(new Set(flatKeys).size).toBe(48)
    expect(new Set(flatKeys)).toEqual(new Set(s1Keys))

    const canonicalTos = canonical.map(e => e.canonicalTo)
    expect(new Set(canonicalTos).size).toBe(45)
    expect(new Set(UX_NAV_MANIFEST.map(e => e.id)).size).toBe(UX_NAV_MANIFEST.length)

    // 三个去重合并点精确落位
    expect(UX_NAV_MANIFEST.find(e => e.canonicalTo === '/fund-flow')!.mergedSourceKeys.sort()).toEqual(['0:/fund-flow', '6:/fund-flow'])
    expect(UX_NAV_MANIFEST.find(e => e.canonicalTo === '/monitor')!.mergedSourceKeys.sort()).toEqual(['2:/monitor', '2:monitor-rules'])
    expect(UX_NAV_MANIFEST.find(e => e.canonicalTo === '/dsa?section=etf')!.mergedSourceKeys.sort()).toEqual(['6:/dsa?section=etf', '7:/dsa?section=etf'])

    // 括号全称只留在 sourceLabels，label 保持 2–6 字单行短名无括号
    for (const e of UX_NAV_MANIFEST) {
      const compact = e.label.replace(/\s+/g, '')
      expect(compact.length).toBeGreaterThanOrEqual(2)
      expect(compact.length).toBeLessThanOrEqual(6)
      expect(e.label).not.toMatch(/[（(]/)
      expect(e.sourceLabels).toContain(e.label)
      for (const key of e.mergedSourceKeys) {
        const src = getS1VisibleNavTree().allChildren.find(i => i.key === key)!
        expect(e.sourceLabels).toContain(src.label)
      }
    }
  })

  it('精确分层计数：16 primary / 4 secondary / 2 contextual / 15 dsa_section / 3 utility / 5 command_only + 2 feature_gated', () => {
    const count = (tier: string) => UX_NAV_MANIFEST.filter(e => e.tier === tier).length
    expect(count('primary')).toBe(16)
    expect(count('secondary')).toBe(4)
    expect(count('contextual')).toBe(2)
    expect(count('feature_gated')).toBe(2)
    expect(count('dsa_section')).toBe(15)
    expect(count('utility')).toBe(3)
    expect(count('command_only')).toBe(5)

    const treeOff = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    expect(treeOff.scenes.map(s => s.id)).toEqual(['today', 'market', 'discover', 'review', 'execute'])
    expect(UX_SCENE_ORDER).toEqual(['today', 'market', 'discover', 'review', 'execute'])
    const byScene = (id: string, tier: string) => treeOff.scenes.find(s => s.id === id)!.items.filter(i => i.tier === tier)
    expect(byScene('today', 'primary')).toHaveLength(2)
    expect(byScene('market', 'primary')).toHaveLength(6)
    expect(byScene('discover', 'primary')).toHaveLength(2)
    expect(byScene('review', 'primary')).toHaveLength(3)
    expect(byScene('execute', 'primary')).toHaveLength(3)
    expect(treeOff.scenes.find(s => s.id === 'today')!.defaultTo).toBe(UX_SCENE_META.today.defaultTo)
  })

  it('OFF 物理拦截：/dev 永不出现；/etf 与 /news-hub-v2 在 OFF 时侧栏与命令面板双双不可达，ON 时精确放行', () => {
    const offTree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    const offCmd = buildUxCommandAllowlist(offTree)
    expect(offCmd).toHaveLength(45)
    expect(offCmd.some(c => c.to.includes('/dev'))).toBe(false)
    expect(offCmd.some(c => c.to === '/etf' || c.to === '/news-hub-v2')).toBe(false)
    expect(offTree.scenes.flatMap(s => s.items).some(i => i.to === '/etf' || i.to === '/news-hub-v2')).toBe(false)

    const onTree = buildUxSceneNavTree({ etfCenter: true, newsHubV2: true })
    const onCmd = buildUxCommandAllowlist(onTree)
    expect(onCmd).toHaveLength(47)
    expect(onCmd.some(c => c.to === '/etf')).toBe(true)
    expect(onCmd.some(c => c.to === '/news-hub-v2')).toBe(true)
    expect(onCmd.some(c => c.to.includes('/dev'))).toBe(false)

    // 15 个 DSA section 与 5 个 command_only 全部在命令 allowlist 中
    const dsaCmd = offCmd.filter(c => c.to.startsWith('/dsa?section='))
    expect(dsaCmd).toHaveLength(15)
    expect(new Set(dsaCmd.map(c => c.to)).size).toBe(15)
    const cmdOnly = UX_NAV_MANIFEST.filter(e => e.tier === 'command_only').map(e => e.canonicalTo)
    for (const to of cmdOnly) expect(offCmd.some(c => c.to === to)).toBe(true)

    // 搜索词直达验证（合并份额/规则管理保留在关键词）
    expect(filterUxCommands(offCmd, '决策仪表盘').map(c => c.to)).toContain('/dsa?section=dashboard')
    expect(filterUxCommands(offCmd, 'ETF轮动').map(c => c.to)).toContain('/dsa?section=etf')
    expect(filterUxCommands(offCmd, '份额与资金').map(c => c.to)).toContain('/fund-flow')
    expect(filterUxCommands(offCmd, '规则管理').map(c => c.to)).toContain('/monitor')
    expect(filterUxCommands(offCmd, 'kx').map(c => c.to)).toContain('/stock-analysis')
    expect(filterUxCommands(offCmd, 'fp').map(c => c.to)).toContain('/review')
  })

  it('动态 /analysis/:menuId：合法 slug 放行侧栏 discover 末尾与命令 allowlist；非法 slug / 不可见项静默拒收且不进命令', () => {
    const tree = buildUxSceneNavTree({
      etfCenter: false,
      newsHubV2: false,
      analysisMenus: [
        { id: 'my_factor-1', label: '我的因子页', visible: true },
        { id: 'hidden_menu', label: '隐藏页', visible: false },
        { id: '../etc/passwd', label: '越界', visible: true },
        { id: 'a/b', label: '斜杠', visible: true },
        { id: 'space id', label: '空格', visible: true },
        { id: '中文slug', label: '中文', visible: true },
        { id: 'bad?x=1', label: '查询注入', visible: true },
        { id: '', label: '空', visible: true },
      ],
    })
    const discover = tree.scenes.find(s => s.id === 'discover')!
    const dyn = discover.items.filter(i => i.tier === 'dynamic')
    expect(dyn.map(i => i.to)).toEqual(['/analysis/my_factor-1'])
    // discover 末尾位置
    expect(discover.items[discover.items.length - 1]!.to).toBe('/analysis/my_factor-1')

    const cmd = buildUxCommandAllowlist(tree)
    expect(cmd).toHaveLength(46)
    expect(cmd.some(c => c.to === '/analysis/my_factor-1')).toBe(true)
    for (const bad of ['../etc/passwd', 'a/b', 'space id', '中文slug', 'bad?x=1', '']) {
      expect(isSafeAnalysisMenuId(bad)).toBe(false)
      if (bad) expect(cmd.some(c => c.to.startsWith('/analysis/') && c.to.includes(encodeURIComponent(bad)))).toBe(false)
    }
    expect(cmd.some(c => c.to.includes('hidden_menu') || c.to.includes('..') || c.to.includes('%'))).toBe(false)
  })

  it('P3-1：无 tab 的 /backtest、/factors 归一化默认策略回测/因子检验，显式 tab 精确匹配不串台', () => {
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    const byTo = (to: string) => tree.allItems.find(i => i.canonicalTo === to)!

    expect(isUxNavItemActive(byTo('/backtest?tab=strategy'), '/backtest', '')).toBe(true)
    expect(isUxNavItemActive(byTo('/backtest?tab=robustness'), '/backtest', '')).toBe(false)
    expect(isUxNavItemActive(byTo('/backtest?tab=robustness'), '/backtest', '?tab=robustness')).toBe(true)
    expect(isUxNavItemActive(byTo('/backtest?tab=strategy'), '/backtest', '?tab=robustness')).toBe(false)
    // 显式 ?tab=（空值参数）也视为已指定 tab，不误归一
    expect(isUxNavItemActive(byTo('/backtest?tab=strategy'), '/backtest', '?foo=1')).toBe(true)

    expect(isUxNavItemActive(byTo('/factors?tab=inspect'), '/factors', '')).toBe(true)
    const otherFactorItems = tree.allItems.filter(i => i.canonicalTo.startsWith('/factors?') && i.canonicalTo !== '/factors?tab=inspect')
    for (const other of otherFactorItems) {
      expect(isUxNavItemActive(other, '/factors', '')).toBe(false)
    }
    expect(isUxNavItemActive(byTo('/factors?tab=inspect'), '/factors', '?tab=other')).toBe(false)
  })

  it('R3 防跨路径误判：默认 tab / focus 归一要求目标路径与当前 pathname 一致', () => {
    expect(isUxNavItemActive({ canonicalTo: '/other?tab=strategy', to: '/other?tab=strategy' }, '/backtest', '')).toBe(false)
    expect(isUxNavItemActive({ canonicalTo: '/factors?tab=strategy', to: '/factors?tab=strategy' }, '/backtest', '')).toBe(false)
    expect(isUxNavItemActive({ canonicalTo: '/other?tab=inspect', to: '/other?tab=inspect' }, '/factors', '')).toBe(false)
    expect(isUxNavItemActive({ canonicalTo: '/other?focus=concept', to: '/other?focus=concept' }, '/sector-analysis', '')).toBe(false)
    expect(isUxNavItemActive({ canonicalTo: '/sector-analysis?focus=concept', to: '/sector-analysis?focus=concept' }, '/sector-analysis', '')).toBe(true)
  })
})

import { describe, expect, it } from 'vitest'
import { buildUxCommandAllowlist, buildUxSceneNavTree } from './uxSceneNavTree'
import { getS1VisibleNavTree, isValidS1NavTarget, V9_DEFERRED_FEATURE_LABELS } from './uiV9WorkspaceMap'
import { CORE_ROUTE_PATHS } from './coreRoutes'

describe('uxSceneNavTree 五大场景单一导航树与命令 allowlist', () => {
  it('仅 5 个场景且顺序与名称严格为 今日/看盘/发现/复盘/执行', () => {
    const tree = buildUxSceneNavTree({ etfCenter: false, newsHubV2: false })
    expect(tree.scenes.map(s => s.label)).toEqual(['今日', '看盘', '发现', '复盘', '执行'])
    expect(tree.scenes.map(s => s.id)).toEqual(['today', 'market', 'discover', 'review', 'execute'])
    for (const s of tree.scenes) {
      expect(s.items.length).toBeGreaterThan(0)
      expect(s.defaultTo.startsWith('/')).toBe(true)
    }
  })

  it('完整覆盖 S1 全部 48 个可见入口且不增删改路由常量，零死链零虚构路由零 /dev 零延期标签', () => {
    const tree = buildUxSceneNavTree({ etfCenter: true, newsHubV2: true })
    const s1Keys = getS1VisibleNavTree().allChildren.map(c => c.key).sort()
    const treeS1Keys = tree.allItems.map(c => c.key).filter(k => !k.endsWith(':/etf') && k !== '0:/news-hub-v2').sort()
    expect(treeS1Keys).toEqual(s1Keys)
    expect(CORE_ROUTE_PATHS.size).toBe(39)

    for (const item of tree.allItems) {
      expect(isValidS1NavTarget(item.to)).toBe(true)
      expect(item.to.startsWith('/dev')).toBe(false)
      expect(V9_DEFERRED_FEATURE_LABELS).not.toContain(item.label)
      expect(item.to).not.toContain('chart_ws')
      expect(item.label).not.toContain('unknown')
    }
    // 除 /dsa（主仓已注册扩展路由，位于 S1 白名单内）与合法查询参数外，pathname 均属于 CORE_ROUTE_PATHS
    for (const item of tree.allItems) {
      const p = item.to.split('?')[0]
      expect(p === '/dsa' || CORE_ROUTE_PATHS.has(p)).toBe(true)
    }
  })

  it('ETF 中心与资讯工作台仅在对应派生能力开启时进入导航树与命令 allowlist', () => {
    const bothOff = buildUxCommandAllowlist(buildUxSceneNavTree({ etfCenter: false, newsHubV2: false }))
    expect(bothOff.some(c => c.to === '/etf')).toBe(false)
    expect(bothOff.some(c => c.to === '/news-hub-v2')).toBe(false)

    const onlyEtf = buildUxCommandAllowlist(buildUxSceneNavTree({ etfCenter: true, newsHubV2: false }))
    expect(onlyEtf.some(c => c.to === '/etf')).toBe(true)
    expect(onlyEtf.some(c => c.to === '/news-hub-v2')).toBe(false)

    const bothOn = buildUxCommandAllowlist(buildUxSceneNavTree({ etfCenter: true, newsHubV2: true }))
    expect(bothOn.some(c => c.to === '/etf')).toBe(true)
    expect(bothOn.some(c => c.to === '/news-hub-v2')).toBe(true)
  })

  it('命令 allowlist 按目标去重且永不包含图表工作区或 chart_ws 开关项', () => {
    const list = buildUxCommandAllowlist(buildUxSceneNavTree({ etfCenter: true, newsHubV2: true }))
    const tos = list.map(c => c.to)
    expect(new Set(tos).size).toBe(tos.length)
    for (const c of list) {
      expect(c.label).not.toContain('图表工作区')
      expect(c.to).not.toContain('chart')
      expect(c.keywords.join(' ')).not.toContain('chart_ws')
    }
  })
})

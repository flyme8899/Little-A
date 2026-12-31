import { describe, expect, it, vi } from 'vitest'
import { CORE_ROUTE_PATHS } from './coreRoutes'

const NEW_CORE_PATHS = ['/lots', '/paper', '/signals', '/news-hub-v2'] as const

describe('CORE_ROUTE_PATHS 核心路由保留与扩展冲突拦截', () => {
  it('包含新增的 4 条核心路由及原有核心路由', () => {
    for (const p of NEW_CORE_PATHS) {
      expect(CORE_ROUTE_PATHS.has(p)).toBe(true)
    }
    expect(CORE_ROUTE_PATHS.has('/backtest')).toBe(true)
    expect(CORE_ROUTE_PATHS.has('/stock-picker')).toBe(true)
  })

  it('注入 4 条同名扩展路由时 4/4 被冲突拦截并记入加载错误（不覆盖/不静默遮蔽）', async () => {
    for (const path of NEW_CORE_PATHS) {
      vi.resetModules()
      const registry = await import('../extensions/registry')
      const types = await import('../extensions/types')
      const extId = `ext-${path.slice(1).replace('-', '_')}`
      const modules: Record<string, () => Promise<import('../extensions/types').FrontendExtensionModule>> = {
        [`${extId}-module`]: async () => ({
          default: {
            id: extId,
            apiVersion: types.FRONTEND_EXTENSION_API_VERSION,
            routes: [{ id: `${extId}-route`, path, component: () => null }],
          },
        }),
      }
      await registry.loadFrontendExtensions(modules)
      registry.finalizeFrontendExtensions(CORE_ROUTE_PATHS)

      const errors = registry.getFrontendExtensionLoadErrors()
      expect(errors).toHaveLength(1)
      expect(errors[0].extensionId).toBe(extId)
      expect(errors[0].error).toContain(`试图覆盖核心路由 ${path}`)
      expect(registry.getFrontendExtensionRoutes()).toEqual([])
    }
  })

  it('4 条同名扩展合并注入时各自独立拦截 4/4，非冲突对照路由不受影响', async () => {
    vi.resetModules()
    const registry = await import('../extensions/registry')
    const types = await import('../extensions/types')
    const modules: Record<string, () => Promise<import('../extensions/types').FrontendExtensionModule>> = {}
    NEW_CORE_PATHS.forEach((path, i) => {
      const extId = `conflict-ext-${i + 1}`
      modules[`${extId}-mod`] = async () => ({
        default: {
          id: extId,
          apiVersion: types.FRONTEND_EXTENSION_API_VERSION,
          routes: [{ id: `${extId}-route`, path, component: () => null }],
        },
      })
    })
    modules['ok-ext-mod'] = async () => ({
      default: {
        id: 'ok-ext',
        apiVersion: types.FRONTEND_EXTENSION_API_VERSION,
        routes: [{ id: 'ok-ext-route', path: '/ok-extension-only', component: () => null }],
      },
    })

    await registry.loadFrontendExtensions(modules)
    registry.finalizeFrontendExtensions(CORE_ROUTE_PATHS)

    const errors = registry.getFrontendExtensionLoadErrors()
    expect(errors).toHaveLength(4)
    for (const path of NEW_CORE_PATHS) {
      expect(errors.some(e => e.error.includes(path))).toBe(true)
    }
    expect(registry.getFrontendExtensionRoutes().map(r => r.path)).toEqual(['/ok-extension-only'])
  })

  it('核心保留路径 CORE_ROUTE_PATHS=39 与 S1 导航集合 S1_REGISTERED_ROUTE_PATHS=38 分列核对', async () => {
    const { S1_REGISTERED_ROUTE_PATHS } = await import('./uiV9WorkspaceMap')
    // 39 = main 当前全部核心页面路径；38 = S1 冻结导航基线（S1 时点 37 条核心 + 扩展 /dsa，
    // 后续新增核心 /etf 与 /news-hub-v2 不改动 S1 冻结常量）。两集合职责不同，勿混用。
    expect(CORE_ROUTE_PATHS.size).toBe(39)
    expect(S1_REGISTERED_ROUTE_PATHS.length).toBe(38)
    expect(new Set(S1_REGISTERED_ROUTE_PATHS).size).toBe(38)

    const s1Set = new Set(S1_REGISTERED_ROUTE_PATHS)
    const coreOnly = [...CORE_ROUTE_PATHS].filter(p => !s1Set.has(p)).sort()
    const s1Only = S1_REGISTERED_ROUTE_PATHS.filter(p => !CORE_ROUTE_PATHS.has(p))
    expect(coreOnly).toEqual(['/etf', '/news-hub-v2'])
    expect(s1Only).toEqual(['/dsa'])
  })

  it('扩展路由静态限制：通配 *、动态 : 段、根路径拒绝单列说明，核心动态模式同样拦截具体路径覆盖', async () => {
    vi.resetModules()
    const registry = await import('../extensions/registry')
    const types = await import('../extensions/types')
    const mk = (id: string, path: `/${string}`) => ({
      [`${id}-mod`]: async () => ({
        default: {
          id,
          apiVersion: types.FRONTEND_EXTENSION_API_VERSION,
          routes: [{ id: `${id}-route`, path, component: () => null }],
        },
      }),
    })
    const modules = {
      ...mk('wild-ext', '/wild/*'),
      ...mk('dyn-ext', '/custom-dyn/:id'),
      ...mk('core-dyn-hit-ext', '/analysis/600000'),
      ...mk('root-ext', '/'),
      ...mk('ok-static-ext', '/ok-static-only'),
    }
    await registry.loadFrontendExtensions(modules)
    registry.finalizeFrontendExtensions(CORE_ROUTE_PATHS)

    const errors = registry.getFrontendExtensionLoadErrors()
    // 首版扩展仅支持非根绝对静态路径：含 ':' 或 '*' 一律拒绝
    expect(errors.some(e => e.error.includes('扩展路由首版只支持静态路径: /wild/*'))).toBe(true)
    expect(errors.some(e => e.error.includes('扩展路由首版只支持静态路径: /custom-dyn/:id'))).toBe(true)
    // 根路径不允许扩展占用（非静态绝对路径约束）
    expect(errors.some(e => e.error.includes('扩展路由必须使用非根绝对路径: /'))).toBe(true)
    // 核心动态保留模式 /analysis/:menuId 虽不能由扩展注册，但其匹配到的具体路径同样受核心保留保护
    expect(errors.some(e => e.error.includes('试图覆盖核心路由 /analysis/600000'))).toBe(true)
    expect(registry.getFrontendExtensionRoutes().map(r => r.path)).toEqual(['/ok-static-only'])
  })
})

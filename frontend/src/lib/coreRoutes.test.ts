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
})

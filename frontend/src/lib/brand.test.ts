// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { storage } from '@/lib/storage'
import { DEFAULT_BRAND, REPO_URL, formatDocumentTitle, resolveAppBrand } from './brand'

const win = window as Window & {
  __LITTLE_A_STOCK_BRAND__?: unknown
  __LITTLE_A_BRAND__?: unknown
  __TSP_BRAND__?: unknown
}

afterEach(() => {
  vi.restoreAllMocks()
  delete win.__LITTLE_A_STOCK_BRAND__
  delete win.__LITTLE_A_BRAND__
  delete win.__TSP_BRAND__
  storage.customBrand.remove()
})

describe('brand helper', () => {
  it('returns Little A Stock / 小A看盘 as the default visible brand without writing storage', () => {
    const brand = resolveAppBrand()
    expect(brand).toEqual(DEFAULT_BRAND)
    expect(brand.name).toBe('Little A Stock')
    expect(brand.zhName).toBe('小A看盘')
    expect(brand.pageTitle).toBe('Little A Stock · 小A看盘')
    expect(brand.isCustom).toBe(false)
    expect(REPO_URL).toBe('https://github.com/flyme8899/Little-A-Stock')
    expect(storage.customBrand.get(null)).toBeNull()
  })

  it('formats route document title with Little A Stock defaults', () => {
    expect(formatDocumentTitle('/')).toBe('Little A Stock · 小A看盘')
    expect(formatDocumentTitle('/fund-flow')).toBe('资金流向 · Little A Stock')
  })

  it('preserves user custom brand from localStorage JSON or plain string', () => {
    storage.customBrand.set({ name: 'My Desk', zhName: '个人看板' })
    const jsonBrand = resolveAppBrand()
    expect(jsonBrand.isCustom).toBe(true)
    expect(jsonBrand.name).toBe('My Desk')
    expect(jsonBrand.zhName).toBe('个人看板')
    expect(jsonBrand.pageTitle).toBe('My Desk · 个人看板')
    expect(formatDocumentTitle('/fund-flow', jsonBrand)).toBe('资金流向 · My Desk')

    storage.customBrand.set('Alpha Studio')
    const strBrand = resolveAppBrand()
    expect(strBrand.name).toBe('Alpha Studio')
    expect(strBrand.zhName).toBe('')
    expect(strBrand.pageTitle).toBe('Alpha Studio')
  })

  it('prefers global injected custom brand and falls back safely on malformed storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValueOnce('{not-json')
    expect(resolveAppBrand()).toEqual(DEFAULT_BRAND)

    win.__LITTLE_A_BRAND__ = { name: 'Desk Pro', pageTitle: 'Desk Pro Terminal' }
    const injected = resolveAppBrand()
    expect(injected.isCustom).toBe(true)
    expect(injected.name).toBe('Desk Pro')
    expect(injected.pageTitle).toBe('Desk Pro Terminal')

    win.__LITTLE_A_STOCK_BRAND__ = { name: 'Stock Desk', zhName: '专享端' }
    const stockInjected = resolveAppBrand()
    expect(stockInjected.isCustom).toBe(true)
    expect(stockInjected.name).toBe('Stock Desk')
    expect(stockInjected.pageTitle).toBe('Stock Desk · 专享端')
  })
})

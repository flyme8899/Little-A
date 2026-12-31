// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_BRAND, formatDocumentTitle, resolveAppBrand } from './brand'
import { getRawStorageItem, removeRawStorageItem, setRawStorageItem } from './storage'

const win = window as Window & {
  __LITTLE_A_BRAND__?: unknown
  __TSP_BRAND__?: unknown
}

afterEach(() => {
  delete win.__LITTLE_A_BRAND__
  delete win.__TSP_BRAND__
  removeRawStorageItem('tf-custom-brand')
})

describe('brand helper', () => {
  it('returns Little A / 小A看盘 as the default visible brand without writing storage', () => {
    const brand = resolveAppBrand()
    expect(brand).toEqual(DEFAULT_BRAND)
    expect(brand.name).toBe('Little A')
    expect(brand.zhName).toBe('小A看盘')
    expect(brand.pageTitle).toBe('Little A · 小A看盘')
    expect(brand.isCustom).toBe(false)
    expect(getRawStorageItem('tf-custom-brand')).toBeNull()
  })

  it('formats route document title with Little A defaults', () => {
    expect(formatDocumentTitle('/')).toBe('Little A · 小A看盘')
    expect(formatDocumentTitle('/fund-flow')).toBe('资金流向 · Little A')
  })

  it('preserves user custom brand from localStorage JSON or plain string', () => {
    setRawStorageItem(
      'tf-custom-brand',
      JSON.stringify({ name: 'My Desk', zhName: '个人看板' }),
    )
    const jsonBrand = resolveAppBrand()
    expect(jsonBrand.isCustom).toBe(true)
    expect(jsonBrand.name).toBe('My Desk')
    expect(jsonBrand.zhName).toBe('个人看板')
    expect(jsonBrand.pageTitle).toBe('My Desk · 个人看板')
    expect(formatDocumentTitle('/fund-flow', jsonBrand)).toBe('资金流向 · My Desk')

    setRawStorageItem('tf-custom-brand', JSON.stringify('Alpha Studio'))
    const strBrand = resolveAppBrand()
    expect(strBrand.name).toBe('Alpha Studio')
    expect(strBrand.zhName).toBe('')
    expect(strBrand.pageTitle).toBe('Alpha Studio')
  })

  it('prefers global injected custom brand and falls back safely on malformed storage', () => {
    setRawStorageItem('tf-custom-brand', '{not-json')
    expect(resolveAppBrand()).toEqual(DEFAULT_BRAND)

    win.__LITTLE_A_BRAND__ = { name: 'Desk Pro', pageTitle: 'Desk Pro Terminal' }
    const injected = resolveAppBrand()
    expect(injected.isCustom).toBe(true)
    expect(injected.name).toBe('Desk Pro')
    expect(injected.pageTitle).toBe('Desk Pro Terminal')
  })
})

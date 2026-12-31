/**
 * 应用可见品牌信息（Little A / 小A看盘）。
 *
 * 设计约束：
 * - 仅用于用户可见的标题、导航、登录、引导、加载、关于等展示文案；
 * - 严禁用于 localStorage 键名、API 路径、镜像名或后端契约常量（旧技术标识保持不变）；
 * - 预留只读自定义品牌覆盖入口（全局 window 注入或 localStorage['tf-custom-brand']，
 *   当前主仓默认不主动写入该键），若部署环境或用户显式配置则优先采用。
 */
import { getRawStorageItem } from './storage'

export interface AppBrand {
  /** 主品牌英文名 */
  name: string
  /** 中文品牌名 */
  zhName: string
  /** 品牌副标题 / 定位 */
  tagline: string
  /** 浏览器标签默认标题 */
  pageTitle: string
  /** 子页面标题后缀 */
  shortTitle: string
  /** 无障碍标签 */
  ariaLabel: string
  /** 是否为用户自定义品牌覆盖 */
  isCustom: boolean
}

export const DEFAULT_BRAND: AppBrand = {
  name: 'Little A',
  zhName: '小A看盘',
  tagline: '自托管的 A 股投研工作台',
  pageTitle: 'Little A · 小A看盘',
  shortTitle: 'Little A',
  ariaLabel: 'Little A（小A看盘）',
  isCustom: false,
}

export const REPO_URL = 'https://github.com/flyme8899/Little-A'

/** 可选用户自定义品牌覆盖结构（仅只读消费，不主动落盘）。 */
export interface CustomBrandOverride {
  name?: string
  zhName?: string
  tagline?: string
  pageTitle?: string
  shortTitle?: string
}

const CUSTOM_BRAND_STORAGE_KEY = 'tf-custom-brand'

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readCustomBrandOverride(): CustomBrandOverride | null {
  if (typeof window === 'undefined') return null

  const win = window as Window & {
    __LITTLE_A_BRAND__?: unknown
    __TSP_BRAND__?: unknown
  }
  const injected = win.__LITTLE_A_BRAND__ ?? win.__TSP_BRAND__
  if (injected && typeof injected === 'object') {
    return injected as CustomBrandOverride
  }

  try {
    const raw = getRawStorageItem(CUSTOM_BRAND_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'string') {
      const name = cleanText(parsed)
      return name ? { name } : null
    }
    if (parsed && typeof parsed === 'object') {
      return parsed as CustomBrandOverride
    }
  } catch {
    // 隐私模式或畸形值静默回退默认品牌
  }

  return null
}

/**
 * 解析当前生效的可见品牌：存在合法用户自定义品牌时优先保留，否则回退 Little A（小A看盘）。
 */
export function resolveAppBrand(override?: CustomBrandOverride | null): AppBrand {
  const src = override === undefined ? readCustomBrandOverride() : override
  if (!src) return DEFAULT_BRAND

  const name = cleanText(src.name)
  const zhName = cleanText(src.zhName)
  const tagline = cleanText(src.tagline)
  const pageTitle = cleanText(src.pageTitle)
  const shortTitle = cleanText(src.shortTitle)

  if (!name && !zhName && !tagline && !pageTitle && !shortTitle) {
    return DEFAULT_BRAND
  }

  const finalName = name ?? DEFAULT_BRAND.name
  const finalZhName = zhName ?? (name ? '' : DEFAULT_BRAND.zhName)
  const defaultComposedTitle = finalZhName ? `${finalName} · ${finalZhName}` : finalName

  return {
    name: finalName,
    zhName: finalZhName,
    tagline: tagline ?? DEFAULT_BRAND.tagline,
    pageTitle: pageTitle ?? defaultComposedTitle,
    shortTitle: shortTitle ?? finalName,
    ariaLabel: finalZhName ? `${finalName}（${finalZhName}）` : finalName,
    isCustom: true,
  }
}

export function formatDocumentTitle(pathname: string, brand: AppBrand = resolveAppBrand()): string {
  if (pathname === '/fund-flow') {
    return `资金流向 · ${brand.shortTitle}`
  }
  return brand.pageTitle
}

/**
 * Wave UX-4 统一预览单一 Store（PR-UX4-1 逻辑底座）。
 *
 * 冻结规范 ux4-visible-shell-and-mount-spec-v1 §规则 1：
 * - 5 个开关（master / ux1bTheme / ux1cChartWorkspace / ux2DecisionDrawer / ux3Cockpit）与深/浅模式
 *   统一由本模块持有与派生，既有 flag 文件仅作薄适配层委托；
 * - `?ux_preview=1` 仅作预览入口种子：无显式用户覆盖时派生 UX-1B / UX-1C / UX-2 / UX-3 = ON；
 * - 严格优先级：用户显式子开关 OFF > 用户显式 ON > master 预览种子 > 经典默认 OFF；
 * - 存储职责分离：sessionStorage 仅做本次导航会话保态；localStorage 只经注入的 KVStoreLike 记录
 *   用户显式覆盖，统一版本记录强制 `{ schema: 'la-ux4-preview-prefs', version: 1 }`（脏值安全回落）；
 * - URL 绝不强写 localStorage；默认 OFF（无预览、无覆盖）0 存储写入、0 模块级副作用。
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { KVStoreLike } from './uiV9Flags'
import { readUx1cWorkspaceUrlParam, stripUx1cWorkspaceParams } from './ux1cChartWorkspace'

export const UX4_PREVIEW_PREFS_STORAGE_KEY = 'la-ux4-preview-prefs'
export const UX4_PREVIEW_PREFS_SCHEMA = 'la-ux4-preview-prefs'
export const UX4_PREVIEW_PREFS_VERSION = 1

export type Ux4SwitchKey = 'master' | 'ux1bTheme' | 'ux1cChartWorkspace' | 'ux2DecisionDrawer' | 'ux3Cockpit'
export type Ux4SubSwitchKey = Exclude<Ux4SwitchKey, 'master'>
export type Ux4ThemeMode = 'dark' | 'light'

export const UX4_SWITCH_KEYS: readonly Ux4SwitchKey[] = [
  'master',
  'ux1bTheme',
  'ux1cChartWorkspace',
  'ux2DecisionDrawer',
  'ux3Cockpit',
]

export const UX4_SUB_SWITCH_KEYS: readonly Ux4SubSwitchKey[] = [
  'ux1bTheme',
  'ux1cChartWorkspace',
  'ux2DecisionDrawer',
  'ux3Cockpit',
]

export const UX4_MASTER_LOCAL_STORAGE_KEY = 'tf-ux-master-preview'
export const UX4_MASTER_SESSION_PREVIEW_KEY = 'tf-ux-master-preview-tab-preview'
export const UX4_MASTER_URL_PARAM = 'ux_preview'
export const UX4_THEME_MODE_LOCAL_STORAGE_KEY = 'tf-ux-1b-theme-mode'
export const UX4_THEME_DEFAULT_MODE: Ux4ThemeMode = 'dark'

export const UX4_SWITCH_LOCAL_KEYS: Readonly<Record<Ux4SwitchKey, string>> = Object.freeze({
  master: UX4_MASTER_LOCAL_STORAGE_KEY,
  ux1bTheme: 'tf-ux-1b-theme',
  ux1cChartWorkspace: 'tf-ui-v9-chart-workspace',
  ux2DecisionDrawer: 'tf-ux-2-decision-drawer',
  ux3Cockpit: 'tf-ux-3-cockpit-briefing',
})

export const UX4_SWITCH_SESSION_KEYS: Readonly<Record<Ux4SwitchKey, string>> = Object.freeze({
  master: UX4_MASTER_SESSION_PREVIEW_KEY,
  ux1bTheme: 'tf-ux-1b-theme',
  ux1cChartWorkspace: 'tf-ui-v9-chart-workspace-tab-preview',
  ux2DecisionDrawer: 'tf-ux-2-decision-drawer',
  ux3Cockpit: 'tf-ux-3-cockpit-briefing',
})

const THEME_URL_PARAMS = ['ux_theme', 'tf-ux-1b-theme'] as const
const DRAWER_URL_PARAMS = ['ux_drawer', 'tf-ux-2-decision-drawer'] as const
const COCKPIT_URL_PARAMS = ['ux_cockpit', 'tf-ux-3-cockpit-briefing'] as const

// ===== URL 参数解析（严格合法值，绝不写 localStorage） =====

function singleStrictParam(search: string, name: string): boolean | null {
  let values: string[]
  try {
    values = new URLSearchParams(search).getAll(name)
  } catch {
    return null
  }
  if (values.length !== 1) return null
  if (values[0] === '1') return true
  if (values[0] === '0') return false
  return null
}

export function readUx4MasterUrlParam(search: string): boolean | null {
  return singleStrictParam(search, UX4_MASTER_URL_PARAM)
}

export function resolveUx4MasterEnabled(
  search: string,
  localPref: string | null,
  sessionPreview: string | null,
): boolean {
  const fromUrl = readUx4MasterUrlParam(search)
  if (fromUrl !== null) return fromUrl
  if (sessionPreview === '1') return true
  if (sessionPreview === '0') return false
  return localPref === '1'
}

export function stripUx4MasterParam(search: string): string {
  const next = new URLSearchParams(search)
  next.delete(UX4_MASTER_URL_PARAM)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

export function readUx4ThemeUrlParam(search: string): boolean | null {
  return singleStrictParam(search, 'ux_theme')
}

export function readUx4ThemeKeyUrlParam(search: string): boolean | null {
  return singleStrictParam(search, 'tf-ux-1b-theme')
}

/** UX-1B URL 覆盖：与既有契约一致，键名参数优先于短参数（各自仅接受唯一 1|0）。 */
export function resolveUx4ThemeUrlOverride(search: string): boolean | null {
  const fromKey = readUx4ThemeKeyUrlParam(search)
  if (fromKey !== null) return fromKey
  return readUx4ThemeUrlParam(search)
}

export function readUx4DrawerUrlParam(search: string): boolean | null {
  return singleStrictParam(search, 'ux_drawer')
}

export function readUx4DrawerKeyUrlParam(search: string): boolean | null {
  return singleStrictParam(search, 'tf-ux-2-decision-drawer')
}

/** UX-2 URL 覆盖：两参数各自严格单值解析后，任一显式 0 优先。 */
export function resolveUx4DrawerUrlOverride(search: string): boolean | null {
  const fromKey = readUx4DrawerKeyUrlParam(search)
  const fromUrl = readUx4DrawerUrlParam(search)
  if (fromKey === false || fromUrl === false) return false
  if (fromKey === true || fromUrl === true) return true
  return null
}

/** UX-3 URL 覆盖：两参数所有取值中任一 `'0'` 即 false，否则任一 `'1'` 即 true。 */
export function resolveUx4CockpitUrlOverride(search: string): boolean | null {
  const params = new URLSearchParams(search)
  const allValues: string[] = []
  for (const name of COCKPIT_URL_PARAMS) {
    for (const v of params.getAll(name)) allValues.push(v)
  }
  if (allValues.includes('0')) return false
  if (allValues.includes('1')) return true
  return null
}

export function resolveUx4SwitchUrlOverride(key: Ux4SwitchKey, search: string): boolean | null {
  switch (key) {
    case 'master':
      return readUx4MasterUrlParam(search)
    case 'ux1bTheme':
      return resolveUx4ThemeUrlOverride(search)
    case 'ux1cChartWorkspace':
      return readUx1cWorkspaceUrlParam(search)
    case 'ux2DecisionDrawer':
      return resolveUx4DrawerUrlOverride(search)
    case 'ux3Cockpit':
      return resolveUx4CockpitUrlOverride(search)
  }
}

function stripNamedParams(search: string, names: readonly string[]): string {
  const next = new URLSearchParams(search)
  for (const name of names) next.delete(name)
  const qs = next.toString()
  return qs ? `?${qs}` : ''
}

export function stripUx4ThemeParams(search: string): string {
  return stripNamedParams(search, THEME_URL_PARAMS)
}

export function stripUx4DrawerParams(search: string): string {
  return stripNamedParams(search, DRAWER_URL_PARAMS)
}

export function stripUx4CockpitParams(search: string): string {
  return stripNamedParams(search, COCKPIT_URL_PARAMS)
}

export function stripUx4SwitchParams(key: Ux4SwitchKey, search: string): string {
  switch (key) {
    case 'master':
      return stripUx4MasterParam(search)
    case 'ux1bTheme':
      return stripUx4ThemeParams(search)
    case 'ux1cChartWorkspace':
      return stripUx1cWorkspaceParams(search)
    case 'ux2DecisionDrawer':
      return stripUx4DrawerParams(search)
    case 'ux3Cockpit':
      return stripUx4CockpitParams(search)
  }
}

export function stripUx4AllPreviewParams(search: string): string {
  return stripUx1cWorkspaceParams(stripNamedParams(search, [
    UX4_MASTER_URL_PARAM,
    ...THEME_URL_PARAMS,
    ...DRAWER_URL_PARAMS,
    ...COCKPIT_URL_PARAMS,
  ]))
}

/** 兼容传入 location.search（'?a=1'）或完整路径（'/path?a=1#hash'）：统一归一为 '?a=1' 形式。 */
export function normalizeUx4SearchInput(search: string): string {
  if (!search) return ''
  const qIdx = search.indexOf('?')
  if (qIdx === -1) return search.startsWith('?') ? search : ''
  const qPart = search.slice(qIdx)
  const hashIdx = qPart.indexOf('#')
  return hashIdx >= 0 ? qPart.slice(0, hashIdx) : qPart
}

// ===== 版本化 localStorage 显式覆盖记录（脏值安全回落） =====

export interface Ux4VersionedPrefs {
  readonly schema: typeof UX4_PREVIEW_PREFS_SCHEMA
  readonly version: typeof UX4_PREVIEW_PREFS_VERSION
  readonly master?: boolean
  readonly overrides: Partial<Record<Ux4SubSwitchKey, boolean>>
  readonly themeMode?: Ux4ThemeMode
}

export function createEmptyUx4Prefs(master = false): Ux4VersionedPrefs {
  return { schema: UX4_PREVIEW_PREFS_SCHEMA, version: UX4_PREVIEW_PREFS_VERSION, master, overrides: {} }
}

export function parseUx4VersionedPrefs(raw: string | null): Ux4VersionedPrefs | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (obj.schema !== UX4_PREVIEW_PREFS_SCHEMA || obj.version !== UX4_PREVIEW_PREFS_VERSION) return null
    const overrides: Partial<Record<Ux4SubSwitchKey, boolean>> = {}
    const rawOverrides = obj.overrides
    if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
      const rec = rawOverrides as Record<string, unknown>
      for (const key of UX4_SUB_SWITCH_KEYS) {
        if (typeof rec[key] === 'boolean') overrides[key] = rec[key] as boolean
      }
    }
    const clean: {
      schema: typeof UX4_PREVIEW_PREFS_SCHEMA
      version: typeof UX4_PREVIEW_PREFS_VERSION
      master?: boolean
      overrides: Partial<Record<Ux4SubSwitchKey, boolean>>
      themeMode?: Ux4ThemeMode
    } = { schema: UX4_PREVIEW_PREFS_SCHEMA, version: UX4_PREVIEW_PREFS_VERSION, overrides }
    if (typeof obj.master === 'boolean') clean.master = obj.master
    if (obj.themeMode === 'dark' || obj.themeMode === 'light') clean.themeMode = obj.themeMode
    return clean
  } catch {
    return null
  }
}

// ===== 纯派生逻辑（5 个薄适配层共享，禁止各自派生） =====

export interface Ux4SubSwitchResolveInput {
  readonly urlOverride: boolean | null
  readonly localPref: string | null
  readonly sessionPref: string | null
  readonly masterEnabled: boolean
  readonly memoryFallback?: boolean | null
}

/**
 * 单一子开关派生链：
 * 显式子开关 URL 覆盖（若存在）> 存储不可用内存兜底 > session 显式 > local 显式（OFF/ON）> master 预览种子 > 经典默认 OFF。
 * 优先级核心：`local/session 显式 OFF` 严格高于 `masterEnabled` 种子；无显式覆盖时才回落到 `masterEnabled`。
 */
export function deriveUx4SubSwitchEnabled(input: Ux4SubSwitchResolveInput): boolean {
  if (input.urlOverride !== null) return input.urlOverride
  if (input.memoryFallback !== null && input.memoryFallback !== undefined) return input.memoryFallback
  if (input.sessionPref === '0') return false
  if (input.sessionPref === '1') return true
  if (input.localPref === '0') return false
  if (input.localPref === '1') return true
  return input.masterEnabled
}

export function resolveUx4SubSwitchFromSearch(
  key: Ux4SubSwitchKey,
  search: string,
  localPref: string | null,
  sessionPref: string | null,
  masterEnabled?: boolean,
): boolean {
  const seed = masterEnabled ?? (readUx4MasterUrlParam(search) === true)
  return deriveUx4SubSwitchEnabled({
    urlOverride: resolveUx4SwitchUrlOverride(key, search),
    localPref,
    sessionPref,
    masterEnabled: seed,
  })
}

export function resolveUx4ThemeMode(raw: string | null): Ux4ThemeMode {
  return raw === 'light' ? 'light' : UX4_THEME_DEFAULT_MODE
}

// ===== 统一 Store 实例与快照 =====

export interface Ux4PreviewSnapshot {
  readonly master: boolean
  readonly ux1bTheme: boolean
  readonly ux1cChartWorkspace: boolean
  readonly ux2DecisionDrawer: boolean
  readonly ux3Cockpit: boolean
  readonly themeMode: Ux4ThemeMode
  readonly localStorageUnavailable: boolean
}

export type Ux4SwitchListener = () => void

export interface Ux4PreviewStoreInstance {
  readonly localStore: KVStoreLike | null
  getSnapshot: () => Ux4PreviewSnapshot
  subscribe: (onChange: Ux4SwitchListener) => () => void
  setSearch: (search: string) => void
  syncUrlSeed: (search: string) => void
  setSwitchEnabled: (key: Ux4SwitchKey, next: boolean) => void
  setThemeMode: (mode: Ux4ThemeMode) => void
  rollbackToClassic: () => string
}

function safeGetLocal(localStore: KVStoreLike | null, key: string): { value: string | null; ok: boolean } {
  if (!localStore) return { value: null, ok: true }
  try {
    return { value: localStore.getItem(key), ok: true }
  } catch {
    return { value: null, ok: false }
  }
}

function safeSetLocal(localStore: KVStoreLike | null, key: string, value: string): boolean {
  if (!localStore) return false
  try {
    localStore.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function safeRemoveLocal(localStore: KVStoreLike | null, key: string): boolean {
  if (!localStore) return false
  try {
    const rm = (localStore as unknown as { removeItem?: (k: string) => void }).removeItem
    if (typeof rm === 'function') {
      rm.call(localStore, key)
      return true
    }
    // KVStoreLike 最小契约无 removeItem 时写入空串（不参与 '1'/'0' 解析），清除显式覆盖效果。
    localStore.setItem(key, '')
    return true
  } catch {
    return false
  }
}

function readSessionItem(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function writeSessionItem(key: string, value: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return false
    window.sessionStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function removeSessionItem(key: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return true
    window.sessionStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

function createUx4PreviewStoreInstance(localStore: KVStoreLike | null): Ux4PreviewStoreInstance {
  let currentSearch = typeof window !== 'undefined' ? window.location.search : ''
  let writeFailed = false
  let readFailed = false
  const memoryFallback: Record<Ux4SwitchKey, boolean | null> = {
    master: null,
    ux1bTheme: null,
    ux1cChartWorkspace: null,
    ux2DecisionDrawer: null,
    ux3Cockpit: null,
  }
  const sessionSuppressed: Record<Ux4SwitchKey, boolean> = {
    master: false,
    ux1bTheme: false,
    ux1cChartWorkspace: false,
    ux2DecisionDrawer: false,
    ux3Cockpit: false,
  }
  let modeMemoryFallback: Ux4ThemeMode | null = null
  let modeSessionSuppressed = false

  const subscribers = new Set<Ux4SwitchListener>()
  let storageListener: ((e: StorageEvent) => void) | null = null
  let cached: Ux4PreviewSnapshot | null = null

  const notify = () => {
    subscribers.forEach(cb => cb())
  }

  const bump = notify

  const readVersioned = (): { prefs: Ux4VersionedPrefs | null; ok: boolean } => {
    const res = safeGetLocal(localStore, UX4_PREVIEW_PREFS_STORAGE_KEY)
    return { prefs: parseUx4VersionedPrefs(res.value), ok: res.ok }
  }

  const effectiveLocalPref = (
    key: Ux4SwitchKey,
    prefs: Ux4VersionedPrefs | null,
  ): string | null => {
    // 既有子开关键与版本化记录由 setSwitchEnabled 同步写入；外部/跨标签直接改既有键时以既有键为准，
    // 仅在既有键缺省时回落版本化记录，避免双表示不一致导致跨标签更新被旧 JSON 遮蔽。
    const raw = safeGetLocal(localStore, UX4_SWITCH_LOCAL_KEYS[key]).value
    if (raw === '1' || raw === '0') return raw
    if (key === 'master' && prefs && typeof prefs.master === 'boolean') return prefs.master ? '1' : '0'
    if (key !== 'master' && prefs && typeof prefs.overrides[key] === 'boolean') return prefs.overrides[key] ? '1' : '0'
    return null
  }

  const getSnapshot = (): Ux4PreviewSnapshot => {
    const search = currentSearch
    const versioned = readVersioned()
    if (!versioned.ok) readFailed = true
    else readFailed = false

    const masterLocalPref = effectiveLocalPref('master', versioned.prefs)
    const masterSessionRaw = sessionSuppressed.master ? null : readSessionItem(UX4_MASTER_SESSION_PREVIEW_KEY)
    let master = resolveUx4MasterEnabled(search, masterLocalPref, masterSessionRaw)
    if (readUx4MasterUrlParam(search) === null && memoryFallback.master !== null) {
      master = memoryFallback.master
    }

    const subValue = (key: Ux4SubSwitchKey): boolean => {
      const localPref = effectiveLocalPref(key, versioned.prefs)
      const sessionPref = sessionSuppressed[key] ? null : readSessionItem(UX4_SWITCH_SESSION_KEYS[key])
      return deriveUx4SubSwitchEnabled({
        urlOverride: resolveUx4SwitchUrlOverride(key, search),
        localPref,
        sessionPref,
        masterEnabled: master,
        memoryFallback: memoryFallback[key],
      })
    }

    const ux1bTheme = subValue('ux1bTheme')
    const ux1cChartWorkspace = subValue('ux1cChartWorkspace')
    const ux2DecisionDrawer = subValue('ux2DecisionDrawer')
    const ux3Cockpit = subValue('ux3Cockpit')

    const modeSession = modeSessionSuppressed ? null : readSessionItem(UX4_THEME_MODE_LOCAL_STORAGE_KEY)
    const modeLegacyRaw = safeGetLocal(localStore, UX4_THEME_MODE_LOCAL_STORAGE_KEY).value
    const modeLocal = modeLegacyRaw === 'dark' || modeLegacyRaw === 'light'
      ? modeLegacyRaw
      : (versioned.prefs?.themeMode ?? modeLegacyRaw)
    const themeMode = ux1bTheme
      ? resolveUx4ThemeMode(modeMemoryFallback ? modeMemoryFallback : (modeSession ?? modeLocal))
      : UX4_THEME_DEFAULT_MODE

    const localStorageUnavailable = writeFailed || readFailed
    if (
      cached
      && cached.master === master
      && cached.ux1bTheme === ux1bTheme
      && cached.ux1cChartWorkspace === ux1cChartWorkspace
      && cached.ux2DecisionDrawer === ux2DecisionDrawer
      && cached.ux3Cockpit === ux3Cockpit
      && cached.themeMode === themeMode
      && cached.localStorageUnavailable === localStorageUnavailable
    ) {
      return cached
    }
    cached = Object.freeze({
      master,
      ux1bTheme,
      ux1cChartWorkspace,
      ux2DecisionDrawer,
      ux3Cockpit,
      themeMode,
      localStorageUnavailable,
    })
    return cached
  }

  const handleStorageEvent = (e: StorageEvent) => {
    if (e.key === null || e.key === UX4_PREVIEW_PREFS_STORAGE_KEY) {
      for (const key of UX4_SWITCH_KEYS) {
        memoryFallback[key] = null
        sessionSuppressed[key] = !removeSessionItem(UX4_SWITCH_SESSION_KEYS[key])
      }
      modeMemoryFallback = null
      modeSessionSuppressed = !removeSessionItem(UX4_THEME_MODE_LOCAL_STORAGE_KEY)
      writeFailed = false
      bump()
      return
    }
    let matchedSwitch = false
    for (const key of UX4_SWITCH_KEYS) {
      if (e.key === UX4_SWITCH_LOCAL_KEYS[key]) {
        matchedSwitch = true
        memoryFallback[key] = null
        sessionSuppressed[key] = !removeSessionItem(UX4_SWITCH_SESSION_KEYS[key])
      }
    }
    if (e.key === UX4_THEME_MODE_LOCAL_STORAGE_KEY) {
      modeMemoryFallback = null
      modeSessionSuppressed = !removeSessionItem(UX4_THEME_MODE_LOCAL_STORAGE_KEY)
      bump()
      return
    }
    if (matchedSwitch) {
      writeFailed = false
      bump()
      return
    }
    // 其它键（如 6 大 V9 子能力显式偏好跨标签变化）：唤醒订阅者重算，自身快照未变不重渲染。
    notify()
  }

  const subscribe = (onChange: Ux4SwitchListener): (() => void) => {
    subscribers.add(onChange)
    if (subscribers.size === 1 && typeof window !== 'undefined' && !storageListener) {
      storageListener = handleStorageEvent
      window.addEventListener('storage', storageListener)
    }
    return () => {
      subscribers.delete(onChange)
      if (subscribers.size === 0 && storageListener) {
        if (typeof window !== 'undefined') window.removeEventListener('storage', storageListener)
        storageListener = null
      }
    }
  }

  const setSearch = (search: string) => {
    currentSearch = normalizeUx4SearchInput(search)
  }

  const syncUrlSeed = (search: string) => {
    currentSearch = normalizeUx4SearchInput(search)
    const normalizedSearch = currentSearch
    let touched = false
    const masterUrl = readUx4MasterUrlParam(normalizedSearch)
    if (masterUrl !== null) {
      const desired = masterUrl ? '1' : '0'
      if (readSessionItem(UX4_MASTER_SESSION_PREVIEW_KEY) !== desired || memoryFallback.master !== null || sessionSuppressed.master) {
        touched = true
        const ok = writeSessionItem(UX4_MASTER_SESSION_PREVIEW_KEY, desired)
        if (ok) sessionSuppressed.master = false
        memoryFallback.master = ok ? null : masterUrl
      }
    }
    // 仅 UX-2 保留既有 URL 参数写 session 兼容契约；UX-1B/UX-1C/UX-3 显式 URL 参数直接按 URL 覆盖生效，
    // 避免 `?chart_workspace=0` 等纯 URL 显式覆盖产生额外 sessionStorage 写入（默认 OFF 物理四零与旁路零写契约）。
    const sessionSyncedSubKeys: readonly Ux4SubSwitchKey[] = ['ux2DecisionDrawer']
    for (const key of sessionSyncedSubKeys) {
      const urlVal = resolveUx4SwitchUrlOverride(key, normalizedSearch)
      if (urlVal === null) continue
      const desired = urlVal ? '1' : '0'
      if (readSessionItem(UX4_SWITCH_SESSION_KEYS[key]) === desired && memoryFallback[key] === null && !sessionSuppressed[key]) continue
      touched = true
      const ok = writeSessionItem(UX4_SWITCH_SESSION_KEYS[key], desired)
      if (ok) sessionSuppressed[key] = false
      memoryFallback[key] = ok ? null : urlVal
    }
    if (touched) bump()
  }

  const setSwitchEnabled = (key: Ux4SwitchKey, next: boolean) => {
    const raw = next ? '1' : '0'
    const versioned = readVersioned().prefs ?? createEmptyUx4Prefs()
    const nextPrefs: Ux4VersionedPrefs = key === 'master'
      ? { ...versioned, master: next, overrides: { ...versioned.overrides } }
      : { ...versioned, overrides: { ...versioned.overrides, [key]: next } }

    const legacyOk = safeSetLocal(localStore, UX4_SWITCH_LOCAL_KEYS[key], raw)
    const versionedOk = legacyOk && safeSetLocal(localStore, UX4_PREVIEW_PREFS_STORAGE_KEY, JSON.stringify(nextPrefs))
    const localOk = legacyOk && versionedOk

    if (localOk) {
      if (key === 'master') {
        writeFailed = false
        readFailed = false
      }
      sessionSuppressed[key] = !removeSessionItem(UX4_SWITCH_SESSION_KEYS[key])
      memoryFallback[key] = null
    } else {
      writeFailed = true
      if (writeSessionItem(UX4_SWITCH_SESSION_KEYS[key], raw)) {
        sessionSuppressed[key] = false
        memoryFallback[key] = null
      } else {
        sessionSuppressed[key] = false
        memoryFallback[key] = next
      }
    }
    bump()
  }

  const setThemeMode = (mode: Ux4ThemeMode) => {
    if (mode !== 'dark' && mode !== 'light') return
    if (!getSnapshot().ux1bTheme) return
    const versioned = readVersioned().prefs ?? createEmptyUx4Prefs()
    const nextPrefs: Ux4VersionedPrefs = { ...versioned, themeMode: mode, overrides: { ...versioned.overrides } }
    const legacyOk = safeSetLocal(localStore, UX4_THEME_MODE_LOCAL_STORAGE_KEY, mode)
    const localOk = legacyOk && safeSetLocal(localStore, UX4_PREVIEW_PREFS_STORAGE_KEY, JSON.stringify(nextPrefs))
    if (localOk) {
      modeSessionSuppressed = !removeSessionItem(UX4_THEME_MODE_LOCAL_STORAGE_KEY)
      modeMemoryFallback = null
    } else if (writeSessionItem(UX4_THEME_MODE_LOCAL_STORAGE_KEY, mode)) {
      modeSessionSuppressed = false
      modeMemoryFallback = null
    } else {
      modeSessionSuppressed = false
      modeMemoryFallback = mode
    }
    bump()
  }

  const rollbackToClassic = (): string => {
    const cleanPrefs = createEmptyUx4Prefs(false)
    // 1) localStorage 显式覆盖原子清零（尽力逐项写入/清除，单键异常不中断其余清理），master 置 0。
    safeSetLocal(localStore, UX4_SWITCH_LOCAL_KEYS.master, '0')
    safeSetLocal(localStore, UX4_PREVIEW_PREFS_STORAGE_KEY, JSON.stringify(cleanPrefs))
    for (const key of UX4_SUB_SWITCH_KEYS) {
      safeRemoveLocal(localStore, UX4_SWITCH_LOCAL_KEYS[key])
    }
    safeRemoveLocal(localStore, UX4_THEME_MODE_LOCAL_STORAGE_KEY)
    // 2) sessionStorage 会话保态全部清除；删除失败时以内存屏蔽保证零残留生效。
    for (const key of UX4_SWITCH_KEYS) {
      memoryFallback[key] = key === 'master' ? false : null
      sessionSuppressed[key] = !removeSessionItem(UX4_SWITCH_SESSION_KEYS[key])
    }
    modeMemoryFallback = null
    modeSessionSuppressed = !removeSessionItem(UX4_THEME_MODE_LOCAL_STORAGE_KEY)
    // 3) 剥离预览查询参数并立即返回经典 search（同步更新实例 search 供非路由消费者立即读取）。
    const stripped = stripUx4AllPreviewParams(currentSearch)
    currentSearch = stripped
    writeFailed = false
    readFailed = false
    bump()
    return stripped
  }

  return {
    localStore,
    getSnapshot,
    subscribe,
    setSearch,
    syncUrlSeed,
    setSwitchEnabled,
    setThemeMode,
    rollbackToClassic,
  }
}

const storeByLocal = new WeakMap<KVStoreLike, Ux4PreviewStoreInstance>()
let nullLocalStoreInstance: Ux4PreviewStoreInstance | null = null

/** 按注入的 KVStoreLike 实例隔离的单例 Store（null 共享单例，均无模块加载副作用）。 */
export function getUx4PreviewStore(localStore: KVStoreLike | null): Ux4PreviewStoreInstance {
  if (!localStore) {
    if (!nullLocalStoreInstance) nullLocalStoreInstance = createUx4PreviewStoreInstance(null)
    return nullLocalStoreInstance
  }
  let instance = storeByLocal.get(localStore)
  if (!instance) {
    instance = createUx4PreviewStoreInstance(localStore)
    storeByLocal.set(localStore, instance)
  }
  return instance
}

/**
 * 共享 React 接入 hook：同步当前 location.search、在 URL 种子到达时写入 session 会话保态（绝不写 localStorage）。
 * 薄适配层统一经此订阅同一 Store，自身不再维护任何开关状态机。
 */
export function useUx4PreviewStore(localStore: KVStoreLike | null): Ux4PreviewStoreInstance {
  const location = useLocation()
  const store = useMemo(() => getUx4PreviewStore(localStore), [localStore])
  store.setSearch(location.search)
  useEffect(() => {
    store.syncUrlSeed(location.search)
  }, [store, location.search])
  return store
}

/** 订阅 Store 快照选择器：选择器结果未变（Object.is 或自定义 isEqual）时不重渲染。 */
export function useUx4StoreSelector<T>(
  store: Ux4PreviewStoreInstance,
  selector: (snapshot: Ux4PreviewSnapshot) => T,
): T {
  const getSnapshot = useMemo(() => {
    let hasLast = false
    let last: T | undefined
    return (): T => {
      const next = selector(store.getSnapshot())
      if (hasLast && Object.is(last, next)) return last as T
      hasLast = true
      last = next
      return next
    }
  }, [store, selector])
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

export interface Ux4PreviewControls {
  readonly snapshot: Ux4PreviewSnapshot
  readonly setSwitchEnabled: (key: Ux4SwitchKey, next: boolean) => void
  readonly setThemeMode: (mode: Ux4ThemeMode) => void
  readonly rollbackToClassic: () => void
}

/** 供后续体验控制台/一键回滚直接消费的统一控制 hook（含路由预览参数原子剥离）。 */
export function useUx4PreviewControls(localStore: KVStoreLike | null): Ux4PreviewControls {
  const location = useLocation()
  const navigate = useNavigate()
  const store = useUx4PreviewStore(localStore)
  const selectSnapshot = useCallback((s: Ux4PreviewSnapshot) => s, [])
  const snapshot = useUx4StoreSelector(store, selectSnapshot)

  const setSwitchEnabled = useCallback(
    (key: Ux4SwitchKey, next: boolean) => {
      store.setSwitchEnabled(key, next)
      const loc = location
      if (resolveUx4SwitchUrlOverride(key, normalizeUx4SearchInput(loc.search)) !== null) {
        navigate(
          { pathname: loc.pathname, search: stripUx4SwitchParams(key, loc.search), hash: loc.hash },
          { replace: true },
        )
      }
    },
    [store, location, navigate],
  )

  const setThemeMode = useCallback((mode: Ux4ThemeMode) => store.setThemeMode(mode), [store])

  const rollbackToClassic = useCallback(() => {
    const stripped = store.rollbackToClassic()
    navigate({ pathname: location.pathname, search: stripped, hash: location.hash }, { replace: true })
  }, [store, location.pathname, location.hash, navigate])

  return useMemo(
    () => ({ snapshot, setSwitchEnabled, setThemeMode, rollbackToClassic }),
    [snapshot, setSwitchEnabled, setThemeMode, rollbackToClassic],
  )
}

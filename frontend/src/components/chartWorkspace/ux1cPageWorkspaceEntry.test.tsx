// @vitest-environment jsdom
/**
 * PR-UX4-4 顶层入口门 / URL 收敛 / 浮层信号 纯函数与 hook 单测。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  UX1C_WORKSPACE_INTERVAL_URL_PARAM,
  buildUx1cPageWorkspaceSearch,
  readUx1cWorkspaceIntervalFromSearch,
  resolveUx1cPageWorkspaceEntry,
} from './ux1cPageWorkspaceEntry'
import { readUx1cOverlayOpen, useUx1cOverlayOpenSignal } from './useUx1cOverlayOpenSignal'
import {
  UX4_MASTER_LOCAL_STORAGE_KEY,
  UX4_MASTER_SESSION_PREVIEW_KEY,
  UX4_PREVIEW_PREFS_STORAGE_KEY,
} from '@/lib/ux4PreviewStore'

const CHART_LOCAL_KEY = 'tf-ui-v9-chart-workspace'
const CHART_SESSION_KEY = 'tf-ui-v9-chart-workspace-tab-preview'

function makeReader(entries: Record<string, string> | undefined) {
  const calls: string[] = []
  const read = (key: string): string | null => {
    calls.push(key)
    return entries ? (entries[key] ?? null) : null
  }
  return { read, calls }
}

describe('resolveUx1cPageWorkspaceEntry 顶层入口门', () => {
  it.each([
    ['chart_workspace=1', '?chart_workspace=1'],
    ['chart_workspace=0（显式 OFF 也进门，由开关裁决）', '?chart_workspace=0'],
    ['chart_ws=1', '?chart_ws=1'],
    ['tf-ui-v9-chart-workspace=1', '?tf-ui-v9-chart-workspace=1'],
    ['ux_preview=1 预览种子', '?ux_preview=1'],
    ['ux_preview=0', '?ux_preview=0'],
  ])('URL 命中 %s → 进入 WorkspaceGate', (_name, search) => {
    const local = makeReader(undefined)
    const session = makeReader(undefined)
    expect(resolveUx1cPageWorkspaceEntry(search, local.read, session.read)).toBe(true)
  })

  it('无 URL 入口且存储为空：false，且绝不读取 chart 开关键（默认 OFF 物理零读取）', () => {
    const local = makeReader(undefined)
    const session = makeReader(undefined)
    expect(resolveUx1cPageWorkspaceEntry('', local.read, session.read)).toBe(false)
    expect(local.calls).not.toContain(CHART_LOCAL_KEY)
    expect(session.calls).not.toContain(CHART_SESSION_KEY)
  })

  it('local 版本化预览记录 master=true / overrides.ux1cChartWorkspace=true → 进入', () => {
    const masterOn = makeReader({
      [UX4_PREVIEW_PREFS_STORAGE_KEY]: JSON.stringify({
        schema: 'la-ux4-preview-prefs', version: 1, master: true, overrides: {},
      }),
    })
    expect(resolveUx1cPageWorkspaceEntry('', masterOn.read, makeReader(undefined).read)).toBe(true)

    const subOn = makeReader({
      [UX4_PREVIEW_PREFS_STORAGE_KEY]: JSON.stringify({
        schema: 'la-ux4-preview-prefs', version: 1, master: false,
        overrides: { ux1cChartWorkspace: true },
      }),
    })
    expect(resolveUx1cPageWorkspaceEntry('', subOn.read, makeReader(undefined).read)).toBe(true)
  })

  it('版本化记录显式 ux1c=false 且 master=false → 不进入；脏 JSON / 旧版本安全忽略', () => {
    const off = makeReader({
      [UX4_PREVIEW_PREFS_STORAGE_KEY]: JSON.stringify({
        schema: 'la-ux4-preview-prefs', version: 1, master: false,
        overrides: { ux1cChartWorkspace: false },
      }),
    })
    expect(resolveUx1cPageWorkspaceEntry('', off.read, makeReader(undefined).read)).toBe(false)

    const dirty = makeReader({ [UX4_PREVIEW_PREFS_STORAGE_KEY]: '{not-json' })
    expect(resolveUx1cPageWorkspaceEntry('', dirty.read, makeReader(undefined).read)).toBe(false)

    const oldVer = makeReader({
      [UX4_PREVIEW_PREFS_STORAGE_KEY]: JSON.stringify({
        schema: 'la-ux4-preview-prefs', version: 99, master: true, overrides: { ux1cChartWorkspace: true },
      }),
    })
    expect(resolveUx1cPageWorkspaceEntry('', oldVer.read, makeReader(undefined).read)).toBe(false)
  })

  it('master 显式键（local / session 切页保态）= 1 → 进入', () => {
    const localMaster = makeReader({ [UX4_MASTER_LOCAL_STORAGE_KEY]: '1' })
    expect(resolveUx1cPageWorkspaceEntry('', localMaster.read, makeReader(undefined).read)).toBe(true)

    const sessionMaster = makeReader({ [UX4_MASTER_SESSION_PREVIEW_KEY]: '1' })
    expect(resolveUx1cPageWorkspaceEntry('', makeReader(undefined).read, sessionMaster.read)).toBe(true)

    const masterOff = makeReader({ [UX4_MASTER_LOCAL_STORAGE_KEY]: '0' })
    expect(resolveUx1cPageWorkspaceEntry('', masterOff.read, makeReader(undefined).read)).toBe(false)
  })
})

describe('buildUx1cPageWorkspaceSearch 单事务 URL 收敛（保留既有收敛参数）', () => {
  it('更新 symbol/as_of/share_asof_mode/adjustment 且完整保留 chart_workspace/chart_state/source_snapshot_hash/ux_preview', () => {
    const base = '?ux_preview=1&chart_workspace=1&chart_state=keep-me&source_snapshot_hash=snap-abc'
      + '&latest_bar_time=2026-06-01T10:00:00Z&interval=day'
    const next = buildUx1cPageWorkspaceSearch(base, {
      symbol: '600000.SH',
      asOf: '2026-06-01',
      shareAsofMode: 'display_compat',
      adjustment: 'forward',
      interval: 'week',
    })
    const params = new URLSearchParams(next)
    expect(params.get('ux_preview')).toBe('1')
    expect(params.get('chart_workspace')).toBe('1')
    expect(params.get('chart_state')).toBe('keep-me')
    expect(params.get('source_snapshot_hash')).toBe('snap-abc')
    expect(params.get('latest_bar_time')).toBe('2026-06-01T10:00:00Z')
    // chart_state_v1 的 interval 严格枚举不被改写；工作区周期写入独立 chart_interval
    expect(params.get('interval')).toBe('day')
    expect(params.get(UX1C_WORKSPACE_INTERVAL_URL_PARAM)).toBe('week')
    expect(params.get('symbol')).toBe('600000.SH')
    expect(params.get('as_of')).toBe('2026-06-01')
    expect(params.get('share_asof_mode')).toBe('display_compat')
    expect(params.get('adjustment')).toBe('forward')
  })

  it('as_of 清空 → 删除 as_of；adjustment=none 且原 URL 无该参数 → 不引入冗余参数；interval=day → 删 chart_interval', () => {
    const base = '?chart_workspace=1&as_of=2026-06-01&share_asof_mode=display_compat&chart_interval=week&symbol=600000.SH'
    const next = buildUx1cPageWorkspaceSearch(base, {
      symbol: '600000.SH',
      asOf: null,
      shareAsofMode: null,
      adjustment: 'none',
      interval: 'day',
    })
    const params = new URLSearchParams(next)
    expect(params.has('as_of')).toBe(false)
    expect(params.has('share_asof_mode')).toBe(false)
    expect(params.has('chart_interval')).toBe(false)
    expect(params.has('adjustment')).toBe(false)
    expect(params.get('chart_workspace')).toBe('1')
    expect(params.get('symbol')).toBe('600000.SH')
  })

  it('原 URL 显式 adjustment=none 时保留该参数（不丢显式收敛参数）', () => {
    const next = buildUx1cPageWorkspaceSearch('?chart_workspace=1&adjustment=none', {
      symbol: '600000.SH', asOf: null, shareAsofMode: null, adjustment: 'none', interval: 'day',
    })
    expect(new URLSearchParams(next).get('adjustment')).toBe('none')
  })

  it('空 search 且空上下文 → 空串（不产生 "?"）', () => {
    expect(buildUx1cPageWorkspaceSearch('', {})).toBe('')
  })
})

describe('readUx1cWorkspaceIntervalFromSearch', () => {
  it('合法七周期读取；缺失/非法值返回 null', () => {
    expect(readUx1cWorkspaceIntervalFromSearch('?chart_interval=week')).toBe('week')
    expect(readUx1cWorkspaceIntervalFromSearch('?chart_interval=1m')).toBe('1m')
    expect(readUx1cWorkspaceIntervalFromSearch('?chart_interval=year')).toBeNull()
    expect(readUx1cWorkspaceIntervalFromSearch('?interval=week')).toBeNull()
    expect(readUx1cWorkspaceIntervalFromSearch('')).toBeNull()
  })
})

describe('useUx1cOverlayOpenSignal 高层浮层信号', () => {
  let host: HTMLDivElement
  let root: Root
  let value = false
  const writes: boolean[] = []

  function Probe() {
    value = useUx1cOverlayOpenSignal()
    writes.push(value)
    return <span data-testid="overlay-open">{String(value)}</span>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    writes.length = 0
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    document.querySelectorAll('[role="dialog"], [data-ux4-overlay-open="true"]').forEach(el => el.remove())
    vi.unstubAllGlobals()
  })

  it('抽屉/弹窗（role=dialog）打开 → true；关闭 → false；默认无浮层 0 额外 DOM', async () => {
    expect(readUx1cOverlayOpen(document)).toBe(false)
    await act(async () => { root.render(<Probe />) })
    expect(host.querySelector('[data-testid="overlay-open"]')?.textContent).toBe('false')

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    await act(async () => { document.body.append(dialog) })
    expect(host.querySelector('[data-testid="overlay-open"]')?.textContent).toBe('true')

    await act(async () => { dialog.remove() })
    expect(host.querySelector('[data-testid="overlay-open"]')?.textContent).toBe('false')
  })
})

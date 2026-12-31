// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { MonitorWidget } from '@/components/dashboard/widgets'
import { Review } from './Review'
import { StockPicker } from './StockPicker'
import { useQuoteStream } from '@/lib/useQuoteStream'
import { feedReviewEvent, resetReview } from '@/lib/reviewStore'
import {
  D0,
  D1,
  D1_SENTINEL,
  createFakeEventSourceRegistry,
  createNetworkDenyGuard,
  type SyntheticMeta,
} from '@/test/item153SyntheticTestKit'

vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/lib/reviewStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/reviewStore')>(),
  startReviewGeneration: vi.fn(),
  isReviewGenerating: () => false,
}))
vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))
vi.mock('@/components/picker/SourceDropdown', () => ({
  SourceDropdown: ({ label, onToggle }: { label: string; onToggle: (id: string) => void }) =>
    label === '技术面/短线' && ['A', 'B'].map(id =>
      <button key={id} onClick={() => onToggle(id)}>选{id}</button>),
}))
vi.mock('@/components/WatchlistAddMenu', () => ({
  WatchlistAddMenu: ({ disabled, onSelect }: { disabled: boolean; onSelect: () => void }) =>
    <button disabled={disabled} onClick={() => onSelect()}>批量加自选</button>,
}))
vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: {
    ...actual.api,
    pickerSources: async () => ({ groups: [{ id: 'technical', items: ['A', 'B'].map(id => ({ id, name: id })) }] }),
    pickerRun: vi.fn(async ({ sources }: { sources: { id: string }[] }) => ({
      rows: sources.map(({ id }) => ({ symbol: id + '股', strategies: [] })),
      summary: {
        total: sources.length, combine: 'or', combine_label: '并集',
        as_of: '2026-12-28', previous_as_of: null, added: sources.length, removed: 0,
        first_snapshot: true, profit_yoy_label: '扣非增速', hot_updated_at: null, warnings: [],
      },
    })),
    watchlistBatchAdd: vi.fn(async () => ({ added: 1 })),
    preferences: async () => ({}),
    dragonTiger: async () => ({}),
    overviewMarket: vi.fn(async () => ({ as_of: '2026-12-28', emotion: { label: '亢奋' } })),
    reviewReportsList: vi.fn(),
    alertsList: vi.fn(async () => ({ alerts: [] })),
    customSignalsList: async () => ({ signals: [] }),
  } }
})

let host: HTMLDivElement
let root: Root
let client: QueryClient
const defaultPickerRun = async ({ sources }: { sources: { id: string }[] }) => ({
  rows: sources.map(({ id }) => ({ symbol: id + '股', strategies: [] })),
  summary: {
    total: sources.length, combine: 'or' as const, combine_label: '并集',
    as_of: '2026-12-28' as string | null, previous_as_of: null, added: sources.length, removed: 0,
    first_snapshot: true, profit_yoy_label: '扣非增速', hot_updated_at: null, warnings: [],
  },
})

beforeEach(() => {
  vi.mocked(api.pickerRun).mockReset().mockImplementation(defaultPickerRun as any)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  host.remove()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function Location() {
  return <output>{useLocation().search}</output>
}
async function mount(node: ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <MemoryRouter>{node}<Location /></MemoryRouter>
  </QueryClientProvider>))
}
function button(label: string) {
  const target = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  if (!target) throw Error(label)
  return target
}
async function click(label: string) {
  await act(async () => button(label).click())
}
async function waitForText(text: string) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)) })
    expect(host.textContent).toContain(text)
  })
}

async function runA() {
  await mount(<StockPicker />)
  await waitForText('选A')
  await click('选A')
  await click('运行')
  await waitForText('A股')
}

it.each(['切换策略', '运行失败', '修改参数'])('%s后锁定快照，重跑绑定 B', async reason => {
  const download = vi.fn()
  vi.stubGlobal('URL', class extends URL { static createObjectURL = download })
  await runA()
  if (reason === '运行失败') {
    vi.mocked(api.pickerRun).mockRejectedValueOnce(Error('offline'))
    await click('运行')
  } else if (reason === '修改参数') {
    await click('交集')
  } else {
    await click('选A')
    await click('选B')
  }
  await waitForText('已过期')
  for (const label of ['一键回测', '批量加自选', '导出CSV']) {
    const target = button(label)
    expect(target.disabled).toBe(true)
    // 直接调用 React 绑定的回调，绕过原生 disabled。
    const key = Object.keys(target).find(k => k.startsWith('__reactProps$'))!
    await act(async () => Reflect.get(target, key).onClick())
  }
  expect(host.querySelector('output')!.textContent).toBe('')
  expect(api.watchlistBatchAdd).not.toHaveBeenCalled()
  expect(download).not.toHaveBeenCalled()
  if (reason === '修改参数') {
    await click('并集')
    expect(button('一键回测').disabled).toBe(true)
  }
  if (reason !== '切换策略') {
    await click('选A')
    await click('选B')
  }
  await click('运行')
  await waitForText('B股')
  expect(host.textContent).not.toContain('已过期')
  await click('一键回测')
  const p = new URLSearchParams(host.querySelector('output')!.textContent!)
  expect(p.get('symbols')).toBe('B股')
  expect(p.get('strategy')).toBe('B')
  expect(p.get('source')).toBe('stock-picker')
  expect(p.get('as_of')).toBe('2026-12-28')
  expect(p.get('snapshot_ver')).toContain(JSON.stringify('["technical","B"]'))
  expect(p.get('snapshot_ver')).not.toContain(JSON.stringify('["technical","A"]'))
  expect(p.get('share_asof_mode')).toBeNull()
})

it('多来源显示完整名单并阻止首条回测', async () => {
  await runA()
  await click('选B')
  await click('运行')
  await waitForText('B股')
  expect(host.textContent).toContain('A、B')
  expect(host.textContent).toContain('单一策略')
  expect(button('一键回测').disabled).toBe(true)
  expect(button('导出CSV').disabled).toBe(false)
  await click('批量加自选')
  expect(vi.mocked(api.watchlistBatchAdd).mock.calls[0][0]).toEqual(['A股', 'B股'])
})

it('固定名单提示事后偏差', async () => {
  await runA()
  expect(host.textContent).toContain('事后/幸存者偏差')
})

function mockPickerRunWithAsOf(rows: string[], asOf: string | null): any {
  return {
    rows: rows.map(symbol => ({ symbol, strategies: [] })),
    summary: {
      total: rows.length, combine: 'or' as const, combine_label: '并集',
      as_of: asOf, previous_as_of: null, added: rows.length, removed: 0,
      first_snapshot: true, profit_yoy_label: '扣非增速', hot_updated_at: null, warnings: [],
    },
  }
}

it('PR-I1B 正常对照：D0 选股完成跳转回测携带 symbols/strategy/source/as_of/snapshot_ver（不捏造 share_asof_mode）', async () => {
  vi.mocked(api.pickerRun).mockResolvedValueOnce(mockPickerRunWithAsOf(['000001.SZ'], '2026-12-30') as Awaited<ReturnType<typeof api.pickerRun>>)
  await mount(<StockPicker />)
  await waitForText('选A')
  await click('选A')
  await click('运行')
  await waitForText('000001.SZ')
  await click('一键回测')
  const p = new URLSearchParams(host.querySelector('output')!.textContent!)
  expect(p.get('symbols')).toBe('000001.SZ')
  expect(p.get('strategy')).toBe('A')
  expect(p.get('source')).toBe('stock-picker')
  expect(p.get('as_of')).toBe('2026-12-30')
  expect(p.get('snapshot_ver')).toBeTruthy()
  expect(p.get('snapshot_ver')).toContain(JSON.stringify('["technical","A"]'))
  expect(p.get('share_asof_mode')).toBeNull()
})

it('PR-I1B 快照 as_of 为 null 时不捏造日期参数；连续重跑与晚到旧响应不混入旧 symbols/as_of', async () => {
  vi.mocked(api.pickerRun).mockReset()
    .mockResolvedValueOnce(mockPickerRunWithAsOf(['A股'], '2026-12-29') as Awaited<ReturnType<typeof api.pickerRun>>)
    .mockResolvedValueOnce(mockPickerRunWithAsOf(['B股'], null) as Awaited<ReturnType<typeof api.pickerRun>>)
    .mockResolvedValueOnce(mockPickerRunWithAsOf(['B股'], '2026-12-30') as Awaited<ReturnType<typeof api.pickerRun>>)
  await mount(<StockPicker />)
  await waitForText('选A')
  await click('选A')
  await click('运行')
  await waitForText('A股')
  // 切到单一来源 B（先取消 A 再选 B）并连续重跑：第二次响应 summary.as_of=null 时 URL 不带旧 as_of=2026-12-29
  await click('选A')
  await click('选B')
  await click('运行')
  await waitForText('B股')
  await click('一键回测')
  let p = new URLSearchParams(host.querySelector('output')!.textContent!)
  expect(p.get('symbols')).toBe('B股')
  expect(p.get('strategy')).toBe('B')
  expect(p.get('as_of')).toBeNull()
  expect(p.get('snapshot_ver')).toContain(JSON.stringify('["technical","B"]'))

  // 第三次选股 B 得到新快照 as_of=2026-12-30，严格绑定最新快照
  await click('运行')
  await flushPickerRuns()
  await click('一键回测')
  p = new URLSearchParams(host.querySelector('output')!.textContent!)
  expect(p.get('as_of')).toBe('2026-12-30')
})

async function flushPickerRuns() {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

it('PR-I1B 乱序故障注入：并发两次运行，晚到的第一次响应不覆盖第二次快照', async () => {
  const deferred: Array<(v: any) => void> = []
  vi.mocked(api.pickerRun).mockReset().mockImplementation(() => new Promise(resolve => deferred.push(resolve)) as unknown as Promise<Awaited<ReturnType<typeof api.pickerRun>>>)
  await mount(<StockPicker />)
  await waitForText('选A')
  await click('选A')
  await click('运行')
  await click('选A')
  await click('选B')
  // 原生 disabled 期间直接触发 React onClick 模拟并发重入
  const runBtn = button('运行')
  const key = Object.keys(runBtn).find(k => k.startsWith('__reactProps$'))!
  await act(async () => Reflect.get(runBtn, key).onClick())
  expect(deferred).toHaveLength(2)

  // 第二次（B）先返回；随后第一次（A）迟到返回
  await act(async () => {
    deferred[1](mockPickerRunWithAsOf(['B股'], '2026-12-30'))
    await flushPickerRuns()
  })
  await waitForText('B股')
  await act(async () => {
    deferred[0](mockPickerRunWithAsOf(['A股'], '2026-12-28'))
    await flushPickerRuns()
  })
  expect(host.textContent).toContain('B股')
  expect(host.textContent).not.toContain('已过期')

  await click('一键回测')
  const p = new URLSearchParams(host.querySelector('output')!.textContent!)
  expect(p.get('symbols')).toBe('B股')
  expect(p.get('as_of')).toBe('2026-12-30')
  expect(p.get('snapshot_ver')).toContain(JSON.stringify('["technical","B"]'))
})

it.each(['冷静', ''])('历史报告只用归档情绪 [%s]', async label => {
  vi.mocked(api.reviewReportsList).mockResolvedValueOnce({ reports: [{
    id: '1', as_of: '2024-05-10', content: '历史正文', emotion_label: label, emotion_score: 0,
  }] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
  await mount(<Review />)
  await waitForText('2026-12-28 · 情绪 亢奋')
  expect(host.textContent).toContain('亢奋')
  expect(host.textContent).toContain('情绪温度')
  const date = [...host.querySelectorAll('span')].find(s => s.textContent === '2024-05-10')!
  await act(async () => date.click())
  await click('刷新')
  await waitForText('历史正文')
  expect(api.overviewMarket).toHaveBeenCalledWith(undefined)
  expect(host.textContent).not.toContain('亢奋')
  expect(host.textContent).not.toContain('情绪温度')
  expect(host.textContent).not.toContain('2024-05-10 · 情绪 亢奋')
  expect(host.textContent).toContain('2024-05-10 · ' + (label ? '情绪 冷静 0' : '历史情绪未知'))
  await click('生成复盘')
  await waitForText('情绪温度')
  expect(host.textContent).toContain('2026-12-28 · 情绪 亢奋')
  expect(host.textContent).toContain('亢奋')
  expect(host.textContent).toContain('情绪温度')
})

it('监控首次请求中不显示空态', async () => {
  vi.mocked(api.alertsList).mockImplementationOnce(() => new Promise(() => {}))
  await mount(<MonitorWidget onStockClick={vi.fn()} />)
  expect(host.textContent).toContain('加载中')
  expect(host.textContent).not.toContain('暂无')
})

it('监控失败可重试，成功空响应才显示暂无', async () => {
  vi.mocked(api.alertsList).mockRejectedValueOnce(Error('offline'))
  await mount(<MonitorWidget onStockClick={vi.fn()} />)
  await waitForText('加载失败')
  expect(host.textContent).toContain('offline')
  expect(host.textContent).not.toContain('暂无')
  await click('重试')
  await waitForText('暂无触发记录')
  expect(api.alertsList).toHaveBeenCalledTimes(2)
  expect(host.textContent).not.toContain('加载失败')
})

// ===== Item 153 ★C1 增补：Review 归档报告与迟到 D1 SSE review_progress 隔离 =====
// 路径差异备忘（静态源码核对，基准 96aaf295）：
// 1) Review.tsx:71 写死 `const asOf: string | undefined = undefined`（复盘日期固定最新交易日，无页面日期选择器）。
// 2) Review.tsx:229-231 `viewReport` 只调本地 `setViewing(r)`（:75 useState），不改 reviewStore 的 phase/content，也不中止后台流；
//    主区域内容取 `viewing?.content ?? content`（:246），日期取 `viewing?.as_of ?? meta?.as_of ?? marketQuery.data?.as_of`（:234）。
// 3) reviewStore.ts:151-173 的 `setViewingReport`（以及 :138 `abortReviewGeneration`）在 src/ 全仓 **0 个生产调用方**；
//    它写 store `phase='done'`/content/meta，只 abort 手动流 `abortCtrl`，不重置 SSE 的 `generatingSource`，与本地 `setViewing` 是两条不同路径。
// 4) PR-I1B 起 Review.tsx 已移除 streaming 时强清 viewing 的 effect（老板 Item 159 e3190 批复）：
//    后台定时流全程保留本地 viewing 历史归档，改为非打断角标「最新复盘生成中/已生成 · 点击切换」，仅显式点击后才切回。
const REVIEW_D0_REPORT = {
  id: 'r-d0-c1',
  as_of: D0,
  content: `D0归档正文锚点-${D0}`,
  emotion_label: '冷静',
  emotion_score: 12,
}

function QuoteStreamBridge() {
  useQuoteStream(false, undefined)
  return null
}

interface ArchiveViewObservation {
  reportHeader: string | null
  d0SubtitlePresent: boolean
  prose: string | null
}

function readArchiveViewFrom(scope: ParentNode, fullText: string): ArchiveViewObservation {
  const reportHeader = Array.from(scope.querySelectorAll('span'))
    .map(s => s.textContent ?? '')
    .find(t => t.startsWith('历史复盘 · ') || t === 'AI 正在复盘…' || t === '复盘报告') ?? null
  return {
    reportHeader,
    d0SubtitlePresent: fullText.includes(`${D0} · 情绪 冷静 12`),
    prose: scope.querySelector('.prose')?.textContent ?? null,
  }
}

function assertArchiveUntouched(obs: ArchiveViewObservation) {
  if (obs.prose && (obs.prose.includes(String(D1_SENTINEL)) || obs.prose.includes('D1迟到'))) {
    throw new Error(`C1_REVIEW_D1_STREAM_OR_SENTINEL_LEAK: ${obs.prose}`)
  }
  if (obs.reportHeader !== `历史复盘 · ${D0}`) {
    throw new Error(`C1_REVIEW_HEADER_MISMATCH: ${obs.reportHeader}`)
  }
  if (!obs.d0SubtitlePresent) {
    throw new Error('C1_REVIEW_DATE_MISMATCH: D0 归档日期/情绪头被改写或消失')
  }
  if (!obs.prose?.includes(REVIEW_D0_REPORT.content)) {
    throw new Error(`C1_REVIEW_CONTENT_MISMATCH: ${obs.prose}`)
  }
}

describe('Item 153 C1 Review D1 SSE 与 D0 归档隔离', () => {
  let esRegistry: ReturnType<typeof createFakeEventSourceRegistry>
  let guard: ReturnType<typeof createNetworkDenyGuard>

  async function flushSse() {
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5)
        await Promise.resolve()
      })
    }
  }

  const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(`${D1}T07:30:00.000Z`))
    // jsdom 未实现 Element.scrollIntoView（Review 流式态自动滚动调用，纯浏览器布局 API）
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true, writable: true, value: vi.fn(),
    })
    act(() => {
      feedReviewEvent({ type: 'done' })
      feedReviewEvent({ type: 'error' })
      resetReview()
    })
    esRegistry = createFakeEventSourceRegistry()
    guard = createNetworkDenyGuard({ EventSource: esRegistry.FakeEventSource })
  })

  afterEach(() => {
    try {
      act(() => {
        feedReviewEvent({ type: 'done' })
        feedReviewEvent({ type: 'error' })
        resetReview()
      })
      expect(guard.blocked).toEqual([])
      expect(esRegistry.nonLocalUrls).toEqual([])
    } finally {
      // 即使上方断言失败也无条件还原 scrollIntoView、mock、定时器与全局 stub
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor)
      } else {
        delete (Element.prototype as Partial<Element>).scrollIntoView
      }
      vi.mocked(api.overviewMarket).mockImplementation(async () => ({
        as_of: '2026-12-28', emotion: { label: '亢奋' },
      } as Awaited<ReturnType<typeof api.overviewMarket>>))
      vi.useRealTimers()
      // 全局 unstub 由外层 afterEach 在 root.unmount() 之后执行，避免提前抹掉 IS_REACT_ACT_ENVIRONMENT
    }
  })

  it('C1 正常对照：D0 归档视图不被迟到孤立 D1 delta/done（携 77.77 内容）覆盖', async () => {
    vi.mocked(api.reviewReportsList).mockResolvedValue({ reports: [REVIEW_D0_REPORT] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    vi.mocked(api.overviewMarket).mockResolvedValue({
      as_of: D1, emotion: { label: '亢奋' },
    } as Awaited<ReturnType<typeof api.overviewMarket>>)

    await mount(<><QuoteStreamBridge /><Review /></>)
    await flushSse()
    const es = esRegistry.instances[0]
    expect(es.url).toBe('/api/intraday/stream')
    act(() => es.emitOpen())

    const dateSpan = [...host.querySelectorAll('span')].find(s => s.textContent === D0)
    expect(dateSpan).toBeTruthy()
    await act(async () => dateSpan!.click())
    await flushSse()

    const metaLog: SyntheticMeta[] = []
    const settledArchive = readArchiveViewFrom(host, host.textContent ?? '')
    assertArchiveUntouched(settledArchive)
    expect(settledArchive.prose).not.toContain(String(D1_SENTINEL))

    // 迟到孤立 delta（无对应活跃 SSE meta，generatingSource=null 被 reviewStore 忽略；content 携 77.77 哨兵）
    metaLog.push({ symbol: 'MARKET_REVIEW', trading_day: D1, event_time: `${D1}T15:05:00+08:00`, seq: 101, request_generation: 2 })
    act(() => es.emitNamed('review_progress', { type: 'delta', content: `D1迟到增量正文${D1_SENTINEL}` }))
    await flushSse()
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))

    // 迟到 done：store 忽略非 sse 来源，但 useQuoteStream 会失效 reviewReports → 列表重取后 viewing 仍指向 D0
    metaLog.push({ symbol: 'MARKET_REVIEW', trading_day: D1, event_time: `${D1}T15:06:00+08:00`, seq: 102, request_generation: 2 })
    act(() => es.emitNamed('review_progress', { type: 'done' }))
    await flushSse()
    const afterDone = readArchiveViewFrom(host, host.textContent ?? '')
    assertArchiveUntouched(afterDone)
    expect(metaLog.map(m => m.seq)).toEqual([101, 102])
    expect(api.reviewReportsList).toHaveBeenCalled()
  })

  it('C1 故障注入必捕获：归档四联校验器在真实 DOM 夹具上捕获正文、日期、标题与哨兵错配', async () => {
    vi.mocked(api.reviewReportsList).mockResolvedValue({ reports: [REVIEW_D0_REPORT] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    await mount(<Review />)
    await flushSse()
    const dateSpan = [...host.querySelectorAll('span')].find(s => s.textContent === D0)
    await act(async () => dateSpan!.click())
    await flushSse()

    const clean = readArchiveViewFrom(host, host.textContent ?? '')
    expect(() => assertArchiveUntouched(clean)).not.toThrow()

    type Result = { caseId: string; outcome: 'assertion_caught' | 'unexpected_error' | 'not_caught'; code: string }
    const results: Result[] = []
    const runDomCase = (caseId: string, build: (box: HTMLDivElement) => void, expectedCode: string) => {
      const box = document.createElement('div')
      document.body.append(box)
      try {
        build(box)
        const obs = readArchiveViewFrom(box, box.textContent ?? '')
        try {
          assertArchiveUntouched(obs)
          results.push({ caseId, outcome: 'not_caught', code: '' })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          results.push({
            caseId,
            outcome: err instanceof Error && msg.startsWith(expectedCode) ? 'assertion_caught' : 'unexpected_error',
            code: msg.split(':')[0],
          })
        }
      } finally {
        box.remove()
      }
    }

    runDomCase('D1-prose-with-77.77-overwrites-archive', box => {
      box.innerHTML = `<span>历史复盘 · ${D0}</span><div class="prose">D1迟到正文${D1_SENTINEL}</div>`
    }, 'C1_REVIEW_D1_STREAM_OR_SENTINEL_LEAK')
    runDomCase('D1-report-header-replaces-D0', box => {
      box.innerHTML = `<span>历史复盘 · ${D1}</span><div class="prose">${REVIEW_D0_REPORT.content}</div>`
    }, 'C1_REVIEW_HEADER_MISMATCH')
    runDomCase('archive-subtitle-lost', box => {
      box.innerHTML = `<span>历史复盘 · ${D0}</span><div class="prose">${REVIEW_D0_REPORT.content}</div>`
    }, 'C1_REVIEW_DATE_MISMATCH')

    expect(results.every(r => r.outcome === 'assertion_caught')).toBe(true)
  })

  const REVIEW_D0B_REPORT = {
    id: 'r-d0b-c1',
    as_of: '2024-05-09',
    content: '另一份历史归档正文锚点-D0B',
    emotion_label: '平稳',
    emotion_score: 45,
  }

  const REVIEW_D1_NEW_REPORT = {
    id: 'r-d1-new-c1',
    as_of: D1,
    content: `D1最新复盘正文锚点-${D1}`,
    emotion_label: '亢奋',
    emotion_score: 88,
    summary: '上证指数 +1.00%',
  }

  function clickArchiveDate(dateText: string) {
    const span = [...host.querySelectorAll('span')].find(s => s.textContent === dateText)
    expect(span, `history item ${dateText}`).toBeTruthy()
    return act(async () => span!.click())
  }

  function badgeButton(): HTMLButtonElement | null {
    return host.querySelector('button[data-testid="review-live-switch-badge"]')
  }

  function assertD0RetainedWithSameDom(proseNode: Element, inputNode: HTMLInputElement) {
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))
    // jsdom 可验证：报告 .prose 与关注输入容器 DOM 引用未变（未卸载重挂载），组件本地状态保留
    expect(host.querySelector('.prose')).toBe(proseNode)
    const inputNow = host.querySelector('input[placeholder*="复盘关注点"]') as HTMLInputElement
    expect(inputNow).toBe(inputNode)
    expect(inputNow.value).toBe('关注半导体持续性')
  }

  // 注：真实像素级滚动位置保持为 [真实浏览器/Playwright 证据缺口]；此处 jsdom 仅核对容器 DOM 未重挂载、本地输入状态与选中态留存。
  it('C1 老板批复 e3190 正常对照：后台流 meta/delta/done 三态保留 D0 历史正文/日期头/容器与选中项，角标提示且仅点击才切换', async () => {
    vi.mocked(api.reviewReportsList).mockResolvedValue({ reports: [REVIEW_D0_REPORT] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    vi.mocked(api.overviewMarket).mockResolvedValue({
      as_of: D1, emotion: { label: '亢奋' },
    } as Awaited<ReturnType<typeof api.overviewMarket>>)
    await mount(<><QuoteStreamBridge /><Review /></>)
    await flushSse()
    const es = esRegistry.instances[0]
    act(() => es.emitOpen())
    await clickArchiveDate(D0)
    await flushSse()
    const scrollSpy = Element.prototype.scrollIntoView as unknown as ReturnType<typeof vi.fn>
    scrollSpy.mockClear()

    const proseBefore = host.querySelector('.prose')!
    const inputBefore = host.querySelector('input[placeholder*="复盘关注点"]') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(inputBefore, '关注半导体持续性')
      inputBefore.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 选中项高亮（ring-1）保留核对
    const d0RowBefore = [...host.querySelectorAll('span')].find(s => s.textContent === D0)!.parentElement!.parentElement!.parentElement!
    expect(d0RowBefore.className).toContain('ring-1')

    // 阶段 1：后台定时流开始 meta
    act(() => es.emitNamed('review_progress', { type: 'meta', as_of: D1, emotion_score: 88, emotion_label: '亢奋' }))
    await flushSse()
    assertD0RetainedWithSameDom(proseBefore, inputBefore)
    expect(scrollSpy).not.toHaveBeenCalled()
    expect(d0RowBefore.className).toContain('ring-1')
    expect(badgeButton()?.textContent).toContain('最新复盘生成中 · 点击切换')

    // 阶段 2：增量 delta 也不污染历史正文/日期头，且不触发自动滚动
    act(() => es.emitNamed('review_progress', { type: 'delta', content: REVIEW_D1_NEW_REPORT.content }))
    await flushSse()
    assertD0RetainedWithSameDom(proseBefore, inputBefore)
    expect(host.querySelector('.prose')?.textContent).not.toContain(REVIEW_D1_NEW_REPORT.content)
    expect(scrollSpy).not.toHaveBeenCalled()
    expect(badgeButton()?.textContent).toContain('最新复盘生成中 · 点击切换')

    // 阶段 3：done 触发 reviewReports 失效重取（列表返回 [D1新报告, D0]），完成后仍停留在历史归档
    vi.mocked(api.reviewReportsList).mockResolvedValue({
      reports: [REVIEW_D1_NEW_REPORT, REVIEW_D0_REPORT],
    } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    act(() => es.emitNamed('review_progress', { type: 'done' }))
    await flushSse()
    assertD0RetainedWithSameDom(proseBefore, inputBefore)
    expect(scrollSpy).not.toHaveBeenCalled()
    expect(badgeButton()?.textContent).toContain('最新复盘已生成 · 点击切换')
    const d1HistorySpan = [...host.querySelectorAll('span')].find(s => s.textContent === D1)
    expect(d1HistorySpan, 'D1 新报告已出现在历史列表').toBeTruthy()
    expect(d1HistorySpan!.parentElement?.textContent).toContain('亢奋')

    // 晚到孤立 delta / done（77.77 哨兵）依然零污染、不抢回视图
    act(() => {
      es.emitNamed('review_progress', { type: 'delta', content: `D1迟到增量正文${D1_SENTINEL}` })
      es.emitNamed('review_progress', { type: 'done' })
    })
    await flushSse()
    assertD0RetainedWithSameDom(proseBefore, inputBefore)
    expect(scrollSpy).not.toHaveBeenCalled()

    // 仅显式点击角标后才切回最新实时视图：切回后角标消失、列表新 D1 与主区域正文一致
    await act(async () => badgeButton()!.click())
    await flushSse()
    expect(badgeButton()).toBeNull()
    expect(readArchiveViewFrom(host, host.textContent ?? '').reportHeader).not.toBe(`历史复盘 · ${D0}`)
    expect(host.querySelector('.prose')?.textContent).toContain(REVIEW_D1_NEW_REPORT.content)
    expect(host.querySelector('.prose')?.textContent).not.toContain(String(D1_SENTINEL))
    expect(host.textContent).toContain(D1)

    // 再核对历史列表中该 D1 条目正文与主区域内容一致（点击 D1 条目打开同一份内容）
    const d1SpanNow = [...host.querySelectorAll('span')].find(s => s.textContent === D1)
    expect(d1SpanNow).toBeTruthy()
    await act(async () => d1SpanNow!.click())
    await flushSse()
    expect(readArchiveViewFrom(host, host.textContent ?? '').reportHeader).toBe(`历史复盘 · ${D1}`)
    expect(host.querySelector('.prose')?.textContent).toBe(REVIEW_D1_NEW_REPORT.content)
    expect(badgeButton()).toBeNull()
  })

  it('C1 老板批复 e3190 故障注入：生成期间自由切换另一历史 D0B/D0 稳定驻留，晚到流消息零污染', async () => {
    vi.mocked(api.reviewReportsList).mockResolvedValue({
      reports: [REVIEW_D0B_REPORT, REVIEW_D0_REPORT],
    } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    await mount(<><QuoteStreamBridge /><Review /></>)
    await flushSse()
    const es = esRegistry.instances[0]
    act(() => es.emitOpen())

    // 后台流已进入 streaming（此时用户未看历史，正常显示实时流）
    act(() => {
      es.emitNamed('review_progress', { type: 'meta', as_of: D1 })
      es.emitNamed('review_progress', { type: 'delta', content: 'D1第一段实时流' })
    })
    await flushSse()

    // 生成中用户打开另一份历史 D0B → 必须打开并驻留，不被踢回流
    await clickArchiveDate(REVIEW_D0B_REPORT.as_of)
    await flushSse()
    expect(readArchiveViewFrom(host, host.textContent ?? '').reportHeader).toBe(`历史复盘 · ${REVIEW_D0B_REPORT.as_of}`)
    expect(host.querySelector('.prose')?.textContent).toContain(REVIEW_D0B_REPORT.content)
    expect(host.textContent).toContain(`${REVIEW_D0B_REPORT.as_of} · 情绪 平稳 45`)
    const d0bProse = host.querySelector('.prose')!

    act(() => es.emitNamed('review_progress', { type: 'delta', content: `继续生成${D1_SENTINEL}` }))
    await flushSse()
    expect(host.querySelector('.prose')).toBe(d0bProse)
    expect(host.querySelector('.prose')?.textContent).toContain(REVIEW_D0B_REPORT.content)
    expect(host.querySelector('.prose')?.textContent).not.toContain(String(D1_SENTINEL))

    // 生成中再切回 D0，直到 done 与迟到消息后仍驻留 D0
    await clickArchiveDate(D0)
    await flushSse()
    const d0Prose = host.querySelector('.prose')!
    act(() => {
      es.emitNamed('review_progress', { type: 'delta', content: `D0切换后的迟到增量${D1_SENTINEL}` })
      es.emitNamed('review_progress', { type: 'done' })
    })
    await flushSse()
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))
    expect(host.querySelector('.prose')).toBe(d0Prose)

    // 晚到带 meta 的新一轮脉冲若紧随 done 而来（异常重放）：即便进入 streaming 也不清历史，但用户仍可显式点角标离开
    act(() => {
      es.emitNamed('review_progress', { type: 'meta', as_of: D1 })
      es.emitNamed('review_progress', { type: 'delta', content: `D1重放${D1_SENTINEL}` })
    })
    await flushSse()
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))
    expect(host.querySelector('.prose')).toBe(d0Prose)
    expect(badgeButton()).toBeTruthy()
    act(() => es.emitNamed('review_progress', { type: 'done' }))
    await flushSse()
  })

  it('P3-2 查看历史期间后台流进入 error：角标提示「最新复盘生成失败 · 点击查看」，点击后切回错误详情并清除历史视图', async () => {
    vi.mocked(api.reviewReportsList).mockResolvedValue({ reports: [REVIEW_D0_REPORT] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    await mount(<><QuoteStreamBridge /><Review /></>)
    await flushSse()
    const es = esRegistry.instances[0]
    act(() => es.emitOpen())
    await clickArchiveDate(D0)
    await flushSse()

    act(() => {
      es.emitNamed('review_progress', { type: 'meta', as_of: D1 })
      es.emitNamed('review_progress', { type: 'delta', content: '后台流一半正文' })
    })
    await flushSse()
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))
    expect(badgeButton()?.textContent).toContain('最新复盘生成中 · 点击切换')

    act(() => es.emitNamed('review_progress', { type: 'error', message: 'AI 复盘接口超时' }))
    await flushSse()

    // 错误发生时不强行顶掉正在阅读的历史，而是显示失败角标
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))
    expect(badgeButton()?.textContent).toContain('最新复盘生成失败 · 点击查看')

    await act(async () => badgeButton()!.click())
    await flushSse()
    expect(badgeButton()).toBeNull()
    expect(host.textContent).toContain('复盘失败')
    expect(host.textContent).toContain('AI 复盘接口超时')
    expect(host.querySelector('.prose')).toBeNull()
  })

  it('33 e3224 角标稳态头部化：角标移入既有 PageHeader 固定槽位，start/delta/done/error/late/切另一历史全程同 DOM 槽位且零强制滚动', async () => {
    vi.mocked(api.reviewReportsList).mockResolvedValue({
      reports: [REVIEW_D0B_REPORT, REVIEW_D0_REPORT],
    } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    await mount(<><QuoteStreamBridge /><Review /></>)
    await flushSse()
    const es = esRegistry.instances[0]
    act(() => es.emitOpen())
    await clickArchiveDate(D0)
    await flushSse()
    const scrollSpy = Element.prototype.scrollIntoView as unknown as ReturnType<typeof vi.fn>
    scrollSpy.mockClear()

    act(() => {
      es.emitNamed('review_progress', { type: 'meta', as_of: D1 })
      es.emitNamed('review_progress', { type: 'delta', content: '第一段后台增量' })
    })
    await flushSse()
    const slot = host.querySelector('[data-testid="review-live-switch-badge-slot"]')!
    expect(slot).toBeTruthy()
    expect(slot.closest('header')).toBeTruthy()
    expect(badgeButton()!.closest('header')).toBe(slot.closest('header'))
    expect(badgeButton()?.textContent).toContain('最新复盘生成中 · 点击切换')
    const proseBefore = host.querySelector('.prose')!

    const stages: Array<{ type: string; extra?: Record<string, unknown> }> = [
      { type: 'delta', extra: { content: '第二段' } },
      { type: 'done' },
      { type: 'meta' },
      { type: 'error', extra: { message: '模拟后台生成失败' } },
      { type: 'delta', extra: { content: '迟到增量哨兵' } },
      { type: 'done' },
    ]
    for (const st of stages) {
      act(() => es.emitNamed('review_progress', { type: st.type, ...(st.extra ?? {}) }))
      await flushSse()
      expect(host.querySelector('[data-testid="review-live-switch-badge-slot"]')).toBe(slot) // 槽位 DOM 引用不变
      expect(badgeButton()!.closest('header')).toBe(slot.closest('header'))
      expect(host.querySelector('.prose')).toBe(proseBefore)
      expect(host.querySelector('.prose')?.textContent).not.toContain('迟到增量哨兵')
      expect(scrollSpy).not.toHaveBeenCalled()
    }
    expect(badgeButton()?.textContent).toContain('最新复盘生成失败 · 点击查看')

    // 主动切换另一历史 D0B：仍在头部槽位，历史正文切换正常，角标仍在
    await clickArchiveDate(REVIEW_D0B_REPORT.as_of)
    await flushSse()
    expect(host.querySelector('[data-testid="review-live-switch-badge-slot"]')).toBe(slot)
    expect(badgeButton()?.textContent).toContain('最新复盘生成失败 · 点击查看')
    expect(readArchiveViewFrom(host, host.textContent ?? '').reportHeader).toBe(`历史复盘 · ${REVIEW_D0B_REPORT.as_of}`)
    expect(scrollSpy).not.toHaveBeenCalled()
  })
})

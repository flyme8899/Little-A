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
beforeEach(() => {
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
  expect(decodeURIComponent(host.querySelector('output')!.textContent!)).toBe('?symbols=B股&strategy=B')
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
// 4) Review.tsx:169-173 effect：`phase === 'streaming' && viewing` 即 `setViewing(null)`（注释写明供「定时触发生成切回主流」），
//    无日期/序号守卫 —— 见下方 KNOWN_PRODUCT_GAP_C1_REVIEW 实测表征。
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

  it('KNOWN_PRODUCT_GAP_C1_REVIEW 表征：迟到/进行中 D1 review_progress meta 经 streaming effect 清掉本地 viewing', async () => {
    // KNOWN_PRODUCT_GAP_C1_REVIEW（真实产品行为表征，不在测试 PR 改产品）：
    // 任务期望「切到 D0 归档后迟到的 D1 review_progress 不覆盖归档」。实测当前产品：
    // 孤立 delta/done 不覆盖（上方绿灯用例）；但带 `meta` 的 D1 SSE 定时流会把 phase 置 streaming，
    // 触发 Review.tsx:169-173 `if (phase === 'streaming' && viewing) setViewing(null)`，无日期/序号守卫地解除归档覆盖。
    // 源码注释表明该 effect 本意是「定时复盘开始时切回生成流」，与 C1「归档不被迟到 D1 覆盖」验收口径存在产品策略冲突，需产品拍板。
    vi.mocked(api.reviewReportsList).mockResolvedValue({ reports: [REVIEW_D0_REPORT] } as Awaited<ReturnType<typeof api.reviewReportsList>>)
    await mount(<><QuoteStreamBridge /><Review /></>)
    await flushSse()
    const es = esRegistry.instances[0]
    act(() => es.emitOpen())

    // 场景 1：已在看 D0 归档 → 迟到 D1 meta 到达 → viewing 被 effect 清空 → 随后的 D1 delta 进入主区域
    let span = [...host.querySelectorAll('span')].find(s => s.textContent === D0)
    await act(async () => span!.click())
    await flushSse()
    assertArchiveUntouched(readArchiveViewFrom(host, host.textContent ?? ''))

    act(() => es.emitNamed('review_progress', { type: 'meta', as_of: D1 }))
    await flushSse()
    const afterMeta = readArchiveViewFrom(host, host.textContent ?? '')
    // 实测当前产品：归档标题已消失，主区域切到流式生成态
    expect(afterMeta.reportHeader).toBe('AI 正在复盘…')
    expect(afterMeta.d0SubtitlePresent).toBe(false)

    act(() => es.emitNamed('review_progress', { type: 'delta', content: `D1流式正文${D1_SENTINEL}` }))
    await flushSse()
    const afterDelta = readArchiveViewFrom(host, host.textContent ?? '')
    expect(afterDelta.prose).toContain(`D1流式正文${D1_SENTINEL}`)
    expect(afterDelta.prose).not.toContain(REVIEW_D0_REPORT.content)

    // 收尾当前 SSE 流，避免 generatingSource 泄漏
    act(() => es.emitNamed('review_progress', { type: 'done' }))
    await flushSse()

    // 场景 2：D1 SSE 已在 streaming 时用户点 D0 归档 → effect 在同一轮提交后立刻清掉 viewing，归档无法驻留
    act(() => {
      es.emitNamed('review_progress', { type: 'meta', as_of: D1 })
    })
    await flushSse()
    span = [...host.querySelectorAll('span')].find(s => s.textContent === D0)
    await act(async () => span!.click())
    await flushSse()
    expect(readArchiveViewFrom(host, host.textContent ?? '').reportHeader).toBe('AI 正在复盘…')
    act(() => es.emitNamed('review_progress', { type: 'done' }))
    await flushSse()
  })
})

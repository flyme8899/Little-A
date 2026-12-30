// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { newsHubV2Api, type ArticleResponse, type CalendarResponse, type ClustersResponse, type HealthResponse, type KlineResponse, type QuotesResponse, type SearchResponse } from '@/lib/api/newsHubV2'
import { NEWS_HUB_V2_LOCAL_STORAGE_KEY } from '@/lib/newsHubV2Flag'
import { NEWS_HUB_V2_MAIN_POOL, QUOTE_FALLBACK_NAMES } from '@/lib/newsHubV2Utils'
import { UiV9LocalStoreContext, type KVStoreLike } from '@/lib/uiV9Flags'
import { NewsHubV2Page } from './NewsHubV2Page'
import { EvidenceHubPanel } from '@/components/newsHubV2/EvidenceHubPanel'

let host: HTMLDivElement
let root: Root
let fetchSpy: ReturnType<typeof vi.fn>

let healthMock: MockInstance<typeof newsHubV2Api.health>
let quotesMock: MockInstance<typeof newsHubV2Api.quotes>
let calendarMock: MockInstance<typeof newsHubV2Api.calendar>
let clustersMock: MockInstance<typeof newsHubV2Api.clusters>
let flashMock: MockInstance<typeof newsHubV2Api.flash>
let klineMock: MockInstance<typeof newsHubV2Api.kline>
let searchMock: MockInstance<typeof newsHubV2Api.search>
let articleMock: MockInstance<typeof newsHubV2Api.article>

function nowIso(): string {
  return new Date().toISOString()
}

function baseFresh() {
  return {
    enabled: true,
    status: 'ok' as const,
    pub_time: nowIso(),
    fetched_at_cst: nowIso(),
    last_success_at: nowIso(),
    freshness_status: 'live' as const,
    source: 'jin10_mcp',
  }
}

function makeHealth(over: Partial<HealthResponse> = {}): HealthResponse {
  return {
    ...baseFresh(),
    flags: { news_hub_v2_enabled: true, jin10_mcp_enabled: true, default_off: true },
    quota: {
      day_cst: '2026-12-31',
      daily_limit: 1200,
      used_today: 12,
      tool_bucket_limits: { list_flash: 320, get_quote: 650 },
      session_daily_limit: 100,
    },
    circuit: { is_open: false, next_retry_at: null },
    tables: { flash_items: { rows: 10, bytes: 100 }, quote_snapshots: { rows: 5 } },
    evicted_count: 0,
    evicted_by_table: {},
    ...over,
  }
}

function makeQuotes(over: Partial<QuotesResponse> = {}): QuotesResponse {
  const quoteNames: Record<string, string> = {}
  const items = NEWS_HUB_V2_MAIN_POOL.map((code, idx) => {
    quoteNames[code] = QUOTE_FALLBACK_NAMES[code]
    return {
      code,
      name: QUOTE_FALLBACK_NAMES[code],
      close: (100.5 + idx).toFixed(2),
      ups_price: '0.5',
      ups_percent: '0.5%',
      volume: 1000,
      time: nowIso(),
      pub_time: nowIso(),
      fetched_at_cst: nowIso(),
      last_success_at: nowIso(),
      freshness_status: 'live',
      source: 'jin10_mcp',
    }
  })
  return {
    ...baseFresh(),
    items,
    missing_codes: [],
    refresh_errors: {},
    cached_only: true,
    main_pool: [...NEWS_HUB_V2_MAIN_POOL],
    quote_names: quoteNames,
    ...over,
  }
}

function makeCalendar(over: Partial<CalendarResponse> = {}): CalendarResponse {
  return {
    ...baseFresh(),
    entries: [
      {
        entry_key: 'e1', title: '美国非农就业人口变动', pub_time: '2026-12-31 20:30', star: 4,
        actual: null, consensus: '20.5万', previous: '18.0万', revised: null, affect_txt: '数据走强偏空贵金属',
        revision_id: 1, fetched_at_cst: nowIso(), source: 'jin10_mcp',
      },
      {
        entry_key: 'e2', title: '欧元区制造业PMI终值', pub_time: '2026-12-31 17:00', star: 3,
        actual: '49.8', consensus: '50.1', previous: '49.5', revised: null, affect_txt: '影响有限',
        revision_id: 2, fetched_at_cst: nowIso(), source: 'jin10_mcp',
      },
      {
        entry_key: 'e3', title: '中国财新制造业低星项', pub_time: '2026-12-31 09:45', star: 2,
        actual: '50.5', consensus: '50.0', previous: '50.2', revised: null, affect_txt: '中性',
        revision_id: 1, fetched_at_cst: nowIso(), source: 'jin10_mcp',
      },
      {
        entry_key: 'e4', title: '美国初请失业金人数', pub_time: '2026-12-31 20:30', star: 3,
        actual: '21.2万', consensus: '21.5万', previous: '21.0万', revised: '21.1万', affect_txt: '温和',
        revision_id: 3, fetched_at_cst: nowIso(), source: 'jin10_mcp',
      },
    ],
    is_historical: false,
    pub_time_tz_note: '推定 CST',
    affect_txt_disclaimer: '金十来源口径，不构成买卖建议',
    exchange_holidays: { '2026-01-01': { SSE: '元旦休市' } },
    ...over,
  }
}

function makeClusters(over: Partial<ClustersResponse> = {}): ClustersResponse {
  return {
    ...baseFresh(),
    clusters: [
      {
        cluster_id: 'c-100',
        first_pub_time: nowIso(),
        last_pub_time: nowIso(),
        member_count: 2,
        members: [],
        member_records: [
          { source: 'jin10', record_key: 'r-1', cluster_id: 'c-100', normalized_title: '主源事件簇标题A', normalized_url: 'https://example.com/a1' },
          { source: 'secondary_wire', record_key: 'r-2', cluster_id: 'c-100', normalized_title: '次源并列来源标题B', normalized_url: 'https://example.com/a2' },
        ],
        primary_record_key: 'r-1',
        event_type: 'macro_data',
        sources: ['jin10', 'secondary_wire'],
        source: 'jin10_mcp',
        pub_time: nowIso(),
        fetched_at_cst: nowIso(),
        last_success_at: nowIso(),
        freshness_status: 'live',
      },
      {
        cluster_id: 'c-200',
        first_pub_time: nowIso(),
        last_pub_time: nowIso(),
        member_count: 1,
        members: [],
        member_records: [
          { source: 'jin10', record_key: 'r-3', cluster_id: 'c-200', normalized_title: '第二个事件簇标题C', normalized_url: 'https://example.com/b1' },
        ],
        primary_record_key: 'r-3',
        event_type: null,
        sources: ['jin10'],
        source: 'jin10_mcp',
        pub_time: nowIso(),
        fetched_at_cst: nowIso(),
        last_success_at: nowIso(),
        freshness_status: 'live',
      },
    ],
    source_to_cluster: { 'r-1': 'c-100', 'r-2': 'c-100', 'r-3': 'c-200' },
    ...over,
  }
}

function makeFlash(over: Record<string, unknown> = {}) {
  return {
    ...baseFresh(),
    items: [
      { ...baseFresh(), kind: 'flash', source_id: 'f101', content: '现货黄金短线走高 10 美元', url: 'https://example.com/f1' },
      { ...baseFresh(), kind: 'flash', source_id: 'f102', content: '美元指数小幅回落', url: 'https://example.com/f2' },
    ],
    count: 2,
    as_of_cst: nowIso(),
    ...over,
  }
}

function makeKline(code: string, over: Partial<KlineResponse> = {}): KlineResponse {
  return {
    ...baseFresh(),
    code,
    count: 3,
    status_marker: 'OK',
    bars: [
      { time: 3, open: '99', high: '104', low: '99', close: '103.5', volume: 10 },
      { time: 1, open: '100', high: '102', low: '99', close: '100.5', volume: 5 },
      { time: 2, open: '101', high: '103', low: '100', close: '101.2', volume: 8 },
    ],
    window_note: '金十 get_kline 仅覆盖近 24 小时；已强制按 time 升序重排',
    ...over,
  }
}

function makeSearch(over: Partial<SearchResponse> = {}): SearchResponse {
  return {
    ...baseFresh(),
    keyword: '黄金',
    scope: 'all',
    count: 2,
    items: [
      { kind: 'flash', source_id: 's-1', content: '本地观点快讯参考内容', url: 'https://example.com/s1', pub_time: nowIso(), source: 'jin10_mcp', fetched_at_cst: nowIso(), last_success_at: nowIso(), freshness_status: 'live' },
      { kind: 'news', id: 'art-1', title: '黄金后市观点研报标题', url: 'https://example.com/art1', pub_time: nowIso(), source: 'jin10_mcp', fetched_at_cst: nowIso(), last_success_at: nowIso(), freshness_status: 'live' },
    ],
    ...over,
  }
}

function makeArticle(over: Partial<ArticleResponse> = {}): ArticleResponse {
  return {
    ...baseFresh(),
    article: {
      id: 'art-1',
      title: '黄金后市观点研报正文标题',
      url: 'https://example.com/art1',
      time: nowIso(),
      introduction: '引言：区间波动为主',
      content: '正文内容：关注宏观流动性变化。',
      quality_status: 'OK',
      body_available: true,
      source: 'jin10_mcp',
      pub_time: nowIso(),
      fetched_at_cst: nowIso(),
      last_success_at: nowIso(),
      freshness_status: 'live',
    },
    ...over,
  }
}

function makeMemoryStore(initial: Record<string, string> = {}): KVStoreLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial }
  return {
    data,
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = v },
  }
}

function LocationTracker() {
  const loc = useLocation()
  return <div data-testid="location-probe" className="hidden">{loc.pathname}{loc.search}</div>
}

function renderApp(options: { initialEntry?: string; store?: KVStoreLike; useProvider?: boolean } = {}) {
  const initialEntry = options.initialEntry ?? '/news-hub-v2'
  const store = options.store ?? makeMemoryStore({ [NEWS_HUB_V2_LOCAL_STORAGE_KEY]: '1' })
  const tree = (
    <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <LocationTracker />
      <Routes>
        <Route path="/news-hub-v2" element={<NewsHubV2Page localStore={options.useProvider ? undefined : store} />} />
        <Route path="/hot-events" element={<div data-testid="hot-events-page">热门事件目标页</div>} />
        <Route path="/theme-board" element={<div data-testid="theme-board-page">题材看板目标页</div>} />
      </Routes>
    </MemoryRouter>
  )
  act(() => {
    root.render(options.useProvider ? (
      <UiV9LocalStoreContext.Provider value={store}>{tree}</UiV9LocalStoreContext.Provider>
    ) : tree)
  })
  return store
}

async function flush(rounds = 5) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise<void>(resolve => { setTimeout(resolve, 0) })
    })
  }
}

function findButton(text: string, rootEl: ParentNode = document): HTMLButtonElement {
  const buttons = Array.from(rootEl.querySelectorAll('button'))
  const exact = buttons.find(b => b.textContent?.trim() === text)
  if (exact) return exact
  const partial = buttons.find(b => b.textContent?.includes(text))
  if (!partial) throw new Error(`button not found: ${text}; available: ${buttons.map(b => b.textContent).join(' | ')}`)
  return partial
}

function findTab(label: string): HTMLButtonElement {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const t = tabs.find(el => el.textContent?.includes(label))
  if (!t) throw new Error(`tab not found: ${label}`)
  return t
}

function setFieldValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype
  const desc = Object.getOwnPropertyDescriptor(proto, 'value')
  act(() => {
    desc?.set?.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
  fetchSpy = vi.fn(() => Promise.reject(new Error('unexpected real network')))
  vi.stubGlobal('fetch', fetchSpy)
  healthMock = vi.spyOn(newsHubV2Api, 'health').mockImplementation(async () => makeHealth())
  quotesMock = vi.spyOn(newsHubV2Api, 'quotes').mockImplementation(async () => makeQuotes())
  calendarMock = vi.spyOn(newsHubV2Api, 'calendar').mockImplementation(async () => makeCalendar())
  clustersMock = vi.spyOn(newsHubV2Api, 'clusters').mockImplementation(async () => makeClusters())
  flashMock = vi.spyOn(newsHubV2Api, 'flash').mockImplementation(async () => makeFlash())
  klineMock = vi.spyOn(newsHubV2Api, 'kline').mockImplementation(async (opts) => makeKline(opts.code))
  searchMock = vi.spyOn(newsHubV2Api, 'search').mockImplementation(async () => makeSearch())
  articleMock = vi.spyOn(newsHubV2Api, 'article').mockImplementation(async () => makeArticle())

  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('[role="dialog"]').forEach(el => {
    const p = el.parentElement
    if (p && p.parentElement === document.body) p.remove()
  })
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('NewsHubV2Page contract F1-F10', () => {
  it('F1: OFF deep-link redirects to /hot-events with zero API calls and clean search', async () => {
    for (const entry of ['/news-hub-v2', '/news-hub-v2?tab=calendar&news_hub_v2=0']) {
      renderApp({ initialEntry: entry, store: makeMemoryStore() })
      await flush(2)
      expect(document.querySelector('[data-testid="hot-events-page"]')).not.toBeNull()
      expect(document.querySelector('[data-testid="location-probe"]')?.textContent).toBe('/hot-events')
      expect(document.querySelector('[role="tablist"]')).toBeNull()
      for (const m of [healthMock, quotesMock, calendarMock, clustersMock, flashMock, klineMock, searchMock, articleMock]) {
        expect(m).toHaveBeenCalledTimes(0)
      }
      expect(fetchSpy).toHaveBeenCalledTimes(0)
      act(() => root.unmount())
      act(() => { root = createRoot(host) })
    }
  })

  it('backend disabled health renders calm disabled card with return link and no retry or panel mount', async () => {
    healthMock.mockResolvedValue(makeHealth({ enabled: false, status: 'disabled', freshness_status: 'error', pub_time: null }))
    renderApp()
    await flush(6)
    expect(host.textContent).toContain('后端资讯工作台未启用')
    const link = Array.from(host.querySelectorAll('a')).find(a => a.textContent === '返回热门事件')
    expect(link?.getAttribute('href')).toBe('/hot-events')
    expect(document.querySelector('[role="tablist"]')).toBeNull()
    const before = healthMock.mock.calls.length
    await flush(6)
    expect(healthMock.mock.calls.length).toBe(before)
    expect(before).toBe(1)
  })

  it('F2: URL preview activates calendar tab, persist keeps tab and strips preview param; close preview returns OFF', async () => {
    const store = makeMemoryStore()
    renderApp({ initialEntry: '/news-hub-v2?news_hub_v2=1&tab=calendar', store })
    await flush()
    expect(findTab('结构化财经日历').getAttribute('aria-selected')).toBe('true')

    act(() => findButton('保持开启（本设备）').click())
    await flush()
    expect(store.data[NEWS_HUB_V2_LOCAL_STORAGE_KEY]).toBe('1')
    const locText = document.querySelector('[data-testid="location-probe"]')?.textContent ?? ''
    expect(locText).toContain('tab=calendar')
    expect(locText).not.toContain('news_hub_v2')
    expect(findTab('结构化财经日历').getAttribute('aria-selected')).toBe('true')

    // Now remount fresh preview and close it
    act(() => root.unmount())
    act(() => { root = createRoot(host) })
    window.sessionStorage.clear()
    renderApp({ initialEntry: '/news-hub-v2?news_hub_v2=1&tab=calendar', store: makeMemoryStore() })
    await flush()
    expect(document.querySelector('[role="tablist"]')).not.toBeNull()
    act(() => findButton('关闭预览').click())
    await flush()
    expect(document.querySelector('[data-testid="hot-events-page"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="location-probe"]')?.textContent).toBe('/hot-events')
  })

  it('Tabs implement ARIA APG keyboard nav, roving tabindex, URL sync and mutually exclusive mounting', async () => {
    renderApp()
    await flush()
    const tabs = document.querySelectorAll('[role="tab"]')
    expect(tabs.length).toBe(4)
    expect(findTab('盘面快讯与事件簇').tabIndex).toBe(0)
    expect(findTab('结构化财经日历').tabIndex).toBe(-1)

    act(() => {
      findTab('盘面快讯与事件簇').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    await flush(2)
    expect(findTab('结构化财经日历').getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(findTab('结构化财经日历'))
    expect(document.querySelector('[data-testid="location-probe"]')?.textContent).toBe('/news-hub-v2?tab=calendar')

    act(() => findTab('确定性证据库').click())
    await flush()
    expect(host.textContent).toContain('公告原文为唯一确定性证据')

    act(() => {
      findTab('确定性证据库').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    await flush()
    expect(findTab('深度检索与观点参考').getAttribute('aria-selected')).toBe('true')
    expect(host.textContent).not.toContain('公告原文为唯一确定性证据')
    expect(document.querySelector('[data-layer="opinion"]')).not.toBeNull()

    act(() => {
      findTab('深度检索与观点参考').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    await flush()
    expect(findTab('盘面快讯与事件簇').getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('[data-testid="location-probe"]')?.textContent).toBe('/news-hub-v2')

    act(() => {
      findTab('盘面快讯与事件簇').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    await flush()
    expect(findTab('深度检索与观点参考').getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('[data-testid="location-probe"]')?.textContent).toContain('tab=opinion')
  })

  it('F7: EvidenceHubPanel emits zero legacy API requests and only internal router links', async () => {
    renderApp()
    await flush()
    act(() => findTab('确定性证据库').click())
    await flush()
    expect(host.textContent).toContain('公告原文为唯一确定性证据')
    expect(host.textContent).toContain('本面板仅提供只读跳转入口，不重复发起各业务页接口请求')
    const panel = document.querySelector('[data-layer="fact"][aria-label="确定性证据库"]') as HTMLElement
    const hrefs = Array.from(panel.querySelectorAll('a')).map(a => a.getAttribute('href'))
    expect(hrefs).toContain('/hot-events')
    expect(hrefs).toContain('/theme-board')
    expect(hrefs).toContain('/fund-flow')
    expect(hrefs).toContain('/monitor')
    for (const h of hrefs) expect(h?.startsWith('/')).toBe(true)

    const legacyApiCalls = fetchSpy.mock.calls.filter(c => String(c[0]).match(/^\/api\/(news|etf-center|monitor)/))
    expect(legacyApiCalls.length).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(0)

    act(() => root.unmount())
    act(() => { root = createRoot(host) })
    for (const m of [healthMock, quotesMock, calendarMock, clustersMock, flashMock, klineMock, searchMock, articleMock]) {
      m.mockClear()
    }
    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/news-hub-v2?tab=evidence']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <EvidenceHubPanel />
        </MemoryRouter>,
      )
    })
    await flush(2)
    for (const m of [healthMock, quotesMock, calendarMock, clustersMock, flashMock, klineMock, searchMock, articleMock]) {
      expect(m).toHaveBeenCalledTimes(0)
    }
    expect(fetchSpy).toHaveBeenCalledTimes(0)
  })

  it('F7: Opinion layer isolation banner, Enter/local search vs controlled network search', async () => {
    renderApp()
    await flush()
    act(() => findTab('深度检索与观点参考').click())
    await flush()
    const panel = document.querySelector('[data-layer="opinion"]') as HTMLElement
    expect(panel).not.toBeNull()
    expect(panel.textContent).toContain('观点与深度参考层')

    const input = document.getElementById('opinion-keyword') as HTMLInputElement
    setFieldValue(input, '黄金')
    setFieldValue(document.getElementById('opinion-scope') as HTMLSelectElement, 'news')
    await flush()
    expect(searchMock).toHaveBeenCalledTimes(0)

    const form = input.closest('form')!
    act(() => { form.requestSubmit() })
    await flush()
    expect(searchMock).toHaveBeenCalledTimes(1)
    expect(searchMock.mock.calls[0][0]).toMatchObject({ keyword: '黄金', scope: 'news', refresh: false })

    act(() => findButton('受控联网检索（计入额度）').click())
    await flush()
    expect(searchMock).toHaveBeenCalledTimes(2)
    expect(searchMock.mock.calls[1][0]).toMatchObject({ scope: 'news', refresh: true })

    // Empty keyword guard
    setFieldValue(input, '   ')
    act(() => form.requestSubmit())
    await flush(2)
    expect(searchMock).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('请输入检索关键词')
  })

  it('F6/F9: Article dialog loads refresh=false, sets inert, traps Escape and restores focus; placeholder hides canary body', async () => {
    renderApp()
    await flush()
    act(() => findTab('深度检索与观点参考').click())
    await flush()
    setFieldValue(document.getElementById('opinion-keyword') as HTMLInputElement, '黄金')
    act(() => (document.getElementById('opinion-keyword') as HTMLInputElement).closest('form')!.requestSubmit())
    await flush()
    const trigger = findButton('查看详情')
    act(() => trigger.click())
    await flush(6)

    expect(articleMock).toHaveBeenCalledTimes(1)
    expect(articleMock.mock.calls[0][1]?.refresh).toBe(false)
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.textContent).toContain('正文内容：关注宏观流动性变化')
    expect(host.getAttribute('inert')).toBe('')

    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await flush(3)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(host.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(trigger)

    // Placeholder branch never renders intro or body fragments
    articleMock.mockResolvedValueOnce({
      ...baseFresh(),
      quality_status: 'PLACEHOLDER_OR_EMPTY',
      article: {
        id: 'art-2', title: '占位音频提示文章', url: 'https://example.com/placeholder', time: nowIso(),
        introduction: 'CANARY_SECRET_INTRO', content: 'CANARY_SECRET_BODY',
        quality_status: 'PLACEHOLDER_OR_EMPTY', body_available: false,
        source: 'jin10_mcp', pub_time: nowIso(), fetched_at_cst: nowIso(), last_success_at: nowIso(), freshness_status: 'live',
      },
    })
    act(() => trigger.click())
    await flush(6)
    const dialog2 = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog2.textContent).toContain('原文正文不可用')
    expect(dialog2.textContent).not.toContain('CANARY_SECRET_BODY')
    expect(dialog2.textContent).not.toContain('CANARY_SECRET_INTRO')
    const ext = dialog2.querySelector('a')
    expect(ext?.getAttribute('href')).toBe('https://example.com/placeholder')
    expect(ext?.getAttribute('target')).toBe('_blank')
    expect(ext?.getAttribute('rel')).toContain('noopener')
    expect(ext?.getAttribute('rel')).toContain('noreferrer')
  })

  it('33 micro-chart: cache-first, dedup same-code clicks, manual refresh cooldown, switch abort and close abort', async () => {
    renderApp()
    await flush()
    const usdcnh = document.querySelector<HTMLButtonElement>('button[aria-label*="USDCNH"]')!
    expect(usdcnh).not.toBeNull()

    act(() => usdcnh.click())
    await flush()
    expect(klineMock).toHaveBeenCalledTimes(1)
    expect(klineMock.mock.calls[0][0]).toMatchObject({ code: 'USDCNH', refresh: false })
    expect(klineMock.mock.calls[0][0].signal).toBeDefined()
    const micro = document.querySelector('[data-testid="micro-chart-panel"]') as HTMLElement
    expect(micro).not.toBeNull()
    expect(micro.querySelector('svg[role="img"]')).not.toBeNull()
    expect(micro.textContent).toContain('近 24 小时')
    expect(micro.textContent).toContain('严禁用于回测')

    act(() => { usdcnh.click(); usdcnh.click(); usdcnh.click() })
    await flush(2)
    expect(klineMock).toHaveBeenCalledTimes(1)

    const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="刷新微图（计入额度）"]')!
    act(() => refreshBtn.click())
    await flush(2)
    expect(klineMock.mock.calls.filter(c => c[0].refresh === true).length).toBe(1)

    act(() => { refreshBtn.click(); refreshBtn.click(); refreshBtn.click() })
    await flush(2)
    expect(klineMock.mock.calls.filter(c => c[0].refresh === true).length).toBe(1)

    // Deferred race test for fast switching & late-response discard
    type PendingReq = { code: string; signal?: AbortSignal | null; resolve: (v: KlineResponse) => void }
    const pending: PendingReq[] = []
    klineMock.mockImplementation(opts => new Promise<KlineResponse>(resolve => {
      pending.push({ code: opts.code, signal: opts.signal, resolve })
    }))
    const eurusd = document.querySelector<HTMLButtonElement>('button[aria-label*="EURUSD"]')!
    const usdjpy = document.querySelector<HTMLButtonElement>('button[aria-label*="USDJPY"]')!
    act(() => eurusd.click())
    act(() => usdjpy.click())
    expect(pending.length).toBe(2)
    expect(pending[0].signal?.aborted).toBe(true)
    expect(pending.filter(p => !p.signal?.aborted).length).toBe(1)

    act(() => {
      pending[0].resolve(makeKline('EURUSD', {
        bars: [{ time: 1, open: '7', high: '8', low: '7', close: '77777.11', volume: 1 }],
      }))
    })
    await flush(3)
    act(() => {
      pending[1].resolve(makeKline('USDJPY', {
        bars: [{ time: 1, open: '1', high: '2', low: '1', close: '12345.67', volume: 1 }],
      }))
    })
    await flush(3)
    const microAfter = document.querySelector('[data-testid="micro-chart-panel"]') as HTMLElement
    expect(microAfter.getAttribute('aria-label')).toBe('USDJPY 微图')
    expect(microAfter.textContent).toContain('12345.67')
    expect(microAfter.textContent).not.toContain('77777.11')

    const xau = document.querySelector<HTMLButtonElement>('button[aria-label*="XAUUSD"]')!
    act(() => xau.click())
    expect(pending.length).toBe(3)
    const lastSignal = pending[2].signal
    act(() => findButton('关闭微图', document.querySelector('[data-testid="micro-chart-panel"]')!).click())
    expect(lastSignal?.aborted).toBe(true)
    expect(document.querySelector('[data-testid="micro-chart-panel"]')).toBeNull()
    act(() => {
      pending[2].resolve(makeKline('XAUUSD', {
        bars: [{ time: 1, open: '9', high: '9', low: '9', close: '99999.99', volume: 1 }],
      }))
    })
    await flush(3)
    expect(document.querySelector('[data-testid="micro-chart-panel"]')).toBeNull()
  })

  it('33 micro-chart: empty 24h window markers render specific degraded card without fake empty text', async () => {
    klineMock.mockImplementation(async opts => makeKline(opts.code, { status_marker: 'OUT_OF_24H_WINDOW_OR_EMPTY', bars: [], status: 'no_cache' }))
    renderApp()
    await flush()
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label*="XAUUSD"]')!.click())
    await flush()
    const micro = document.querySelector('[data-testid="micro-chart-panel"]') as HTMLElement
    expect(micro.textContent).toContain('近 24 小时无 1 分钟线数据')
    expect(micro.textContent).not.toContain('暂无数据')
    expect(findButton('刷新微图（计入额度）', micro)).not.toBeNull()
  })

  it('F4: Cluster traceability shows secondary sources and freezes browse updates until buffer clicked', async () => {
    const clusterA = makeClusters().clusters[0]
    clustersMock.mockResolvedValueOnce(makeClusters({ clusters: [clusterA] }))
    renderApp()
    await flush()
    expect(host.textContent).toContain('主源事件簇标题A')
    expect(host.textContent).not.toContain('第二个事件簇标题C')

    act(() => findButton('展开全部 2 条成员来源').click())
    await flush(1)
    expect(host.textContent).toContain('次源并列来源标题B')
    expect(host.textContent).toContain('映射簇 c-100')

    const newCluster = {
      ...clusterA,
      cluster_id: 'c-999',
      primary_record_key: 'r-new',
      member_records: [{ source: 'jin10', record_key: 'r-new', cluster_id: 'c-999', normalized_title: '全新快讯簇标题CANARY' }],
    }
    clustersMock.mockResolvedValueOnce(makeClusters({ clusters: [newCluster, clusterA] }))
    act(() => findButton('刷新快讯').click())
    await flush()

    expect(host.textContent).not.toContain('全新快讯簇标题CANARY')
    expect(host.textContent).toContain('次源并列来源标题B')
    expect(host.textContent).toContain('有 1 条新快讯 · 点击载入')
    const statusRegion = document.querySelector('[role="status"][aria-live="polite"]') as HTMLElement
    expect(statusRegion.textContent).toContain('有 1 条新快讯 · 点击载入')

    act(() => findButton('有 1 条新快讯 · 点击载入').click())
    await flush()
    expect(host.textContent).toContain('全新快讯簇标题CANARY')
    expect(host.textContent).not.toContain('有 1 条新快讯 · 点击载入')
  })

  it('F4 stream mode uses refresh=false on mount and refresh=true on manual 刷新快讯', async () => {
    renderApp()
    await flush()
    act(() => findButton('原始快讯流').click())
    await flush()
    expect(flashMock).toHaveBeenCalledTimes(1)
    expect(flashMock.mock.calls[0][0]).toMatchObject({ refresh: false, limit: 50 })
    expect(host.textContent).toContain('现货黄金短线走高 10 美元')

    act(() => findButton('刷新快讯').click())
    await flush()
    expect(flashMock).toHaveBeenCalledTimes(2)
    expect(flashMock.mock.calls[1][0]).toMatchObject({ refresh: true })
  })

  it('F6/F8/F3 calendar: local filters, historical lock, post-cutoff mask and zero refresh=true', async () => {
    renderApp({ initialEntry: '/news-hub-v2?tab=calendar' })
    await flush()
    expect(calendarMock.mock.calls.length).toBeGreaterThanOrEqual(2) // strip pulse + panel, all refresh=false
    expect(calendarMock.mock.calls.every(c => c[0]?.refresh !== true)).toBe(true)
    expect(host.textContent).not.toContain('中国财新制造业低星项')
    expect(host.textContent).toContain('欧元区制造业PMI终值')

    const callsBeforeFilter = calendarMock.mock.calls.length
    setFieldValue(document.getElementById('calendar-keyword') as HTMLInputElement, '欧元区')
    setFieldValue(document.getElementById('calendar-min-star') as HTMLSelectElement, '4')
    await flush(2)
    expect(calendarMock.mock.calls.length).toBe(callsBeforeFilter)
    setFieldValue(document.getElementById('calendar-min-star') as HTMLSelectElement, '3')
    setFieldValue(document.getElementById('calendar-keyword') as HTMLInputElement, '')

    const futureEntry = {
      entry_key: 'future-1', title: '截点后修订事件可见但值隐藏', pub_time: '2026-12-30 20:30', star: 4,
      actual: 'FUTURE_ACTUAL_99', consensus: '10', previous: '9', revised: 'FUTURE_REV_88',
      affect_txt: '测试', revision_id: 99, fetched_at_cst: '2026-12-30T15:30:00+08:00', source: 'jin10_mcp',
    }
    calendarMock.mockImplementation(async opts => makeCalendar({
      is_historical: Boolean(opts?.asOfCst),
      as_of_cst: opts?.asOfCst ?? null,
      revision_id_filter: 12,
      snapshot_identity: opts?.asOfCst ? `as_of:${opts.asOfCst}` : null,
      snapshot_label: opts?.asOfCst ? '回放快照' : null,
      entries: [futureEntry, ...makeCalendar().entries],
    }))

    setFieldValue(document.getElementById('calendar-as-of') as HTMLInputElement, '2026-12-30T14:00:00+08:00')
    act(() => (document.getElementById('calendar-as-of') as HTMLInputElement).closest('form')!.requestSubmit())
    await flush()

    const lock = document.querySelector('[aria-label="历史回放锁定"]') as HTMLElement
    expect(lock).not.toBeNull()
    expect(lock.textContent).toContain('历史回放已锁定')
    expect(lock.textContent).toContain('2026-12-30T14:00:00+08:00')
    expect(lock.textContent).toContain('as_of:2026-12-30T14:00:00+08:00')
    expect(host.textContent).toContain('截点后修订事件可见但值隐藏')
    expect(host.textContent).not.toContain('FUTURE_ACTUAL_99')
    expect(host.textContent).not.toContain('FUTURE_REV_88')
    expect(host.textContent).toContain('截点后已隐藏')
    expect(calendarMock.mock.calls.every(c => c[0]?.refresh !== true)).toBe(true)
    expect(findButton('联网刷新日历（计入额度）').disabled).toBe(true)
    expect(findButton('刷新当前页').disabled).toBe(true)
    expect(document.querySelectorAll('h1').length).toBe(1)
  })

  it('Calendar late response from superseded request is discarded', async () => {
    const deferreds: Array<{ resolve: (r: CalendarResponse) => void; signal?: AbortSignal | null }> = []
    calendarMock.mockImplementation(opts => {
      if (opts?.asOfCst) {
        return new Promise<CalendarResponse>(resolve => {
          deferreds.push({ resolve, signal: opts.signal })
        })
      }
      return Promise.resolve(makeCalendar())
    })
    renderApp({ initialEntry: '/news-hub-v2?tab=calendar' })
    await flush()
    deferreds.length = 0

    const input = document.getElementById('calendar-as-of') as HTMLInputElement
    setFieldValue(input, '2026-12-30T10:00:00+08:00')
    act(() => input.closest('form')!.requestSubmit())
    setFieldValue(input, '2026-12-30T11:00:00+08:00')
    act(() => input.closest('form')!.requestSubmit())
    expect(deferreds.length).toBe(2)
    expect(deferreds[0].signal?.aborted).toBe(true)

    act(() => deferreds[0].resolve(makeCalendar({ entries: [{ ...makeCalendar().entries[0], title: 'STALE_CANARY_TITLE' }] })))
    await flush(2)
    expect(host.textContent).not.toContain('STALE_CANARY_TITLE')

    act(() => deferreds[1].resolve(makeCalendar({ is_historical: true, entries: [{ ...makeCalendar().entries[0], title: 'FRESH_REPLAY_TITLE' }] })))
    await flush(2)
    expect(host.textContent).toContain('FRESH_REPLAY_TITLE')
    expect(calendarMock.mock.calls.every(c => c[0]?.refresh !== true)).toBe(true)
  })

  it('F6/F8: missing calendar timestamps degrade to unknown freshness even when status says live, and stale_cache with null refresh_error keeps cached rows', async () => {
    calendarMock.mockImplementation(async opts => {
      if (opts?.asOfCst) {
        return makeCalendar({ freshness_status: 'live', fetched_at_cst: null, last_success_at: null, pub_time: null })
      }
      return makeCalendar()
    })
    renderApp({ initialEntry: '/news-hub-v2?tab=calendar' })
    await flush()
    // Force panel to load null timestamps by overriding all calendar calls
    calendarMock.mockResolvedValue(makeCalendar({ freshness_status: 'live', fetched_at_cst: null, last_success_at: null, pub_time: null }))
    act(() => findButton('联网刷新日历（计入额度）').click())
    await flush()
    const calPanel = document.querySelector('#nh2-panel-calendar') as HTMLElement
    expect(calPanel.textContent).toContain('○ 未知（数据时间缺失）')
    expect(calPanel.textContent).toContain('数据时点未知')
    expect(calPanel.textContent).not.toContain('● 实时')
    expect(host.textContent?.toLowerCase()).not.toMatch(/\bunknown\b/)

    const oldIso = new Date(Date.now() - 3600 * 1000).toISOString()
    calendarMock.mockResolvedValue(makeCalendar({
      status: 'ok', freshness_status: 'stale_cache', refresh_error: null,
      pub_time: oldIso, fetched_at_cst: oldIso, last_success_at: oldIso,
    }))
    // Return to live via replay params clear or 返回实时最新
    act(() => findButton('返回实时最新').click())
    await flush()
    expect(host.textContent).toContain('当前为陈旧/延迟缓存快照')
    expect(host.textContent).toContain('欧元区制造业PMI终值')
    expect(host.textContent).not.toContain('暂无数据')
  })

  it('F5: footer five labels, missing timestamp fallback and unknown cleanup on flash content', async () => {
    renderApp()
    await flush()
    const footer = document.querySelector('article dl') as HTMLElement
    for (const label of ['来源', '原始发布', '本地抓取', '源最近成功', '新鲜度']) {
      expect(footer.textContent).toContain(label)
    }

    flashMock.mockResolvedValue(makeFlash({
      items: [{
        kind: 'flash', source_id: 'fx', content: 'macro status unknown now', url: 'javascript:alert(1)',
        pub_time: null, fetched_at_cst: null, last_success_at: null, freshness_status: 'live', source: 'jin10',
      }],
    }))
    act(() => findButton('原始快讯流').click())
    await flush()
    expect(host.textContent).toContain('status 未知 now')
    expect(host.textContent?.toLowerCase()).not.toMatch(/\bunknown\b/)
    // Non-http(s) url must not render an anchor
    const unsafeLink = Array.from(document.querySelectorAll('a')).find(a => a.getAttribute('href')?.startsWith('javascript:'))
    expect(unsafeLink).toBeUndefined()
    const flashCard = document.querySelector('section[aria-label="盘面快讯与事件簇"] article dl') as HTMLElement
    expect(flashCard.textContent).toContain('未知（数据时间缺失）')
  })

  it('F6/33 Health drawer: quota bars, buckets, tables, single-flight on 5 rapid clicks and focus restore', async () => {
    renderApp()
    await flush()
    const openBtn = document.querySelector<HTMLButtonElement>('button[aria-label="打开状态与配额抽屉"]')!
    openBtn.focus()
    const healthCallsBeforeOpen = healthMock.mock.calls.length

    let resolvePending!: (h: HealthResponse) => void
    healthMock.mockImplementationOnce(() => new Promise<HealthResponse>(resolve => { resolvePending = resolve }))
    act(() => openBtn.click())
    await flush(1)

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('状态与配额')
    const refreshBtn = findButton('刷新状态与配额', dialog)
    act(() => {
      for (let i = 0; i < 5; i++) refreshBtn.click()
    })
    expect(healthMock.mock.calls.length - healthCallsBeforeOpen).toBe(1)

    await act(async () => {
      resolvePending(makeHealth())
      await Promise.resolve()
    })
    await flush(2)

    const dialogAfter = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialogAfter.textContent).toContain('12 / 1200')
    expect(dialogAfter.textContent).toContain('熔断未开启')
    expect(dialogAfter.textContent).toContain('list_flash')
    expect(dialogAfter.textContent).toContain('flash_items')
    expect(dialogAfter.querySelector('[role="progressbar"][aria-label="全局日额度使用进度"]')).not.toBeNull()

    act(() => findButton('关闭抽屉', dialogAfter).click())
    await flush(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(openBtn)
  })

  it('X1: HTTP errors never echo secrets, tokens or raw error messages', async () => {
    searchMock.mockRejectedValue(Object.assign(new Error('401 token auth-fail super-secret-token-xyz'), { status: 401 }))
    renderApp()
    await flush()
    act(() => findTab('深度检索与观点参考').click())
    await flush()
    setFieldValue(document.getElementById('opinion-keyword') as HTMLInputElement, '原油')
    act(() => (document.getElementById('opinion-keyword') as HTMLInputElement).closest('form')!.requestSubmit())
    await flush()
    expect(host.textContent).toContain('当前会话无权限访问该数据，请先确认登录状态。')
    expect(host.textContent).not.toContain('super-secret-token-xyz')
    expect(host.textContent).not.toContain('secret')

    clustersMock.mockRejectedValue(Object.assign(new Error('500 upstream secret-canary-value'), { status: 500 }))
    act(() => findTab('盘面快讯与事件簇').click())
    await flush()
    expect(host.textContent).toContain('资讯服务暂时异常，请稍后重试。')
    expect(host.textContent).not.toContain('secret-canary-value')
  })

  it('F9 a11y & layout checks across all four tabs plus mobile macro disclosure toggle', async () => {
    renderApp()
    await flush()
    const mobileBtn = document.querySelector<HTMLButtonElement>('button[aria-controls="macro-strip-body"]')!
    expect(mobileBtn).not.toBeNull()
    expect(mobileBtn.getAttribute('aria-expanded')).toBe('false')
    const body = document.getElementById('macro-strip-body') as HTMLElement
    expect(body).not.toBeNull()
    expect(body.className).toContain('hidden')

    act(() => mobileBtn.click())
    expect(mobileBtn.getAttribute('aria-expanded')).toBe('true')
    expect(body.className).not.toContain('hidden')

    act(() => mobileBtn.click())
    expect(mobileBtn.getAttribute('aria-expanded')).toBe('false')
    expect(body.className).toContain('hidden')

    for (const label of ['盘面快讯与事件簇', '结构化财经日历', '确定性证据库', '深度检索与观点参考']) {
      act(() => findTab(label).click())
      await flush()
      expect(host.querySelectorAll('h1').length).toBe(1)
      expect(host.querySelectorAll('div[onclick]').length).toBe(0)
      expect(host.querySelectorAll('main').length).toBe(1)
      const main = host.querySelector('main') as HTMLElement
      expect(main.style.scrollPaddingBlockStart).toBe('64px')
      expect(host.querySelectorAll('.tabular-nums').length).toBeGreaterThan(0)
      host.querySelectorAll<HTMLInputElement>('input').forEach(inp => {
        expect(inp.className).toContain('text-base')
        expect(inp.className).toContain('sm:text-sm')
        expect(inp.id).toBeTruthy()
        expect(host.querySelector(`label[for="${inp.id}"]`)).not.toBeNull()
      })
      host.querySelectorAll<HTMLSelectElement>('select').forEach(sel => {
        expect(host.querySelector(`label[for="${sel.id}"]`)).not.toBeNull()
      })
    }
  })

  it('F10: no background polling timers and no scroll-driven loading over 5 simulated minutes', async () => {
    vi.useFakeTimers()
    try {
      renderApp()
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const q0 = quotesMock.mock.calls.length
      const k0 = klineMock.mock.calls.length
      const s0 = searchMock.mock.calls.length
      await act(async () => {
        vi.advanceTimersByTime(5 * 60 * 1000)
        await Promise.resolve()
      })
      act(() => {
        window.dispatchEvent(new Event('scroll'))
        document.dispatchEvent(new Event('scroll'))
      })
      expect(quotesMock.mock.calls.length).toBe(q0)
      expect(klineMock.mock.calls.length).toBe(k0)
      expect(searchMock.mock.calls.length).toBe(s0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('quotes refresh from strip button sends refresh=true only on explicit click', async () => {
    renderApp()
    await flush()
    expect(quotesMock.mock.calls.every(c => c[0]?.refresh === false)).toBe(true)
    const qBefore = quotesMock.mock.calls.length
    act(() => findButton('刷新宏观行情（计入额度）').click())
    await flush()
    expect(quotesMock.mock.calls.length).toBe(qBefore + 1)
    expect(quotesMock.mock.calls[qBefore][0]?.refresh).toBe(true)
  })
})

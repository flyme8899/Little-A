import { useCallback, useEffect, useRef, useState, type FormEvent, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { newsHubV2Api, type ArticleResponse, type SearchResponse, type SearchScope } from '@/lib/api/newsHubV2'
import {
  cleanUnknownText,
  formatApiErrorZh,
  formatTimestamp,
  getDegradedStateCopy,
  safeHttpUrl,
} from '@/lib/newsHubV2Utils'
import { FreshnessMetaFooter } from './FreshnessMetaFooter'

export interface OpinionSearchPanelProps {
  active?: boolean
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function ArticleDetailDialog({
  articleId,
  onClose,
  triggerRef,
}: {
  articleId: string
  onClose: () => void
  triggerRef: MutableRefObject<HTMLButtonElement | null>
}) {
  const [portalHost] = useState(() => document.createElement('div'))
  const [hostReady, setHostReady] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [data, setData] = useState<ArticleResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    document.body.appendChild(portalHost)
    const prevFocus = triggerRef.current ?? (document.activeElement as HTMLElement | null)
    const inerted: HTMLElement[] = []
    for (const el of Array.from(document.body.children)) {
      if (el !== portalHost && el instanceof HTMLElement && !el.hasAttribute('inert')) {
        el.setAttribute('inert', '')
        inerted.push(el)
      }
    }
    setHostReady(true)
    return () => {
      for (const el of inerted) el.removeAttribute('inert')
      if (portalHost.parentNode) portalHost.parentNode.removeChild(portalHost)
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) prevFocus.focus()
    }
  }, [portalHost, triggerRef])

  useEffect(() => {
    if (!hostReady) return
    dialogRef.current?.focus()
  }, [hostReady])

  useEffect(() => {
    if (!hostReady) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current()
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const nodes = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
          .filter(el => !el.hasAttribute('disabled'))
        if (nodes.length === 0) {
          e.preventDefault()
          dialogRef.current.focus()
          return
        }
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (e.shiftKey && (active === first || active === dialogRef.current)) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [hostReady])

  useEffect(() => {
    const ctrl = new AbortController()
    let cancelled = false
    setLoading(true)
    setError(null)
    newsHubV2Api.article(articleId, { refresh: false, signal: ctrl.signal })
      .then(res => {
        if (cancelled || ctrl.signal.aborted) return
        setData(res)
        setError(null)
        setLoading(false)
      })
      .catch(err => {
        if (cancelled || ctrl.signal.aborted) return
        setError(formatApiErrorZh(err))
        setLoading(false)
      })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [articleId])

  const article = data?.article ?? null
  const isPlaceholder = Boolean(article && (article.quality_status === 'PLACEHOLDER_OR_EMPTY' || article.body_available === false))
  const placeholderCopy = getDegradedStateCopy('STATE_ARTICLE_PLACEHOLDER')
  const noCacheCopy = getDegradedStateCopy('STATE_NO_CACHE')

  const content = (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="news-article-dialog-title"
        tabIndex={-1}
        style={{ overscrollBehavior: 'contain' }}
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto overscroll-contain rounded-btn border border-border bg-base p-4 text-foreground focus-visible:ring-2 focus-visible:ring-accent"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 id="news-article-dialog-title" className="min-w-0 break-words text-base font-semibold text-foreground">
            {article ? cleanUnknownText(article.title) : '文章详情'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-btn border border-border px-2.5 py-1 text-xs text-foreground hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
          >
            关闭详情
          </button>
        </div>

        {loading ? <p role="status" className="mt-3 text-sm text-muted">正在读取文章快照…</p> : null}

        {!loading && error ? (
          <div role="alert" className="mt-3 rounded-btn border border-rose-300 bg-rose-50/40 p-3 text-sm text-rose-700">
            {error}
          </div>
        ) : null}

        {!loading && !error && (data?.status === 'no_cache' || !article) ? (
          <div className="mt-3 rounded-btn border border-border bg-elevated/30 p-3 text-sm">
            <h3 className="font-medium text-foreground">{noCacheCopy.title}</h3>
            <p className="mt-1 text-xs text-secondary">{noCacheCopy.description}</p>
          </div>
        ) : null}

        {!loading && !error && article && isPlaceholder ? (
          <div className="mt-3 space-y-2 text-sm">
            <div className="rounded-btn border border-amber-300/60 bg-amber-50/30 p-3">
              <h3 className="font-medium text-foreground">{placeholderCopy.title}</h3>
              <p className="mt-1 text-xs text-secondary">{placeholderCopy.description}</p>
            </div>
            <p className="text-xs text-muted tabular-nums">发布时间 {formatTimestamp(article.time || article.pub_time)}</p>
            {safeHttpUrl(article.url) ? (
              <a
                href={safeHttpUrl(article.url)!}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-block rounded-btn border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
              >
                前往原文查看
              </a>
            ) : (
              <p className="text-xs text-muted">原文外链不可用</p>
            )}
          </div>
        ) : null}

        {!loading && !error && article && !isPlaceholder ? (
          <div className="mt-3 space-y-3">
            <p className="text-xs text-muted tabular-nums">
              发布时间 {formatTimestamp(article.time || article.pub_time)} · 质量状态 {cleanUnknownText(article.quality_status)}
            </p>
            {article.introduction && article.introduction.trim() !== '' ? (
              <p className="rounded bg-elevated/40 p-2 text-sm text-secondary">{cleanUnknownText(article.introduction)}</p>
            ) : null}
            <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">{cleanUnknownText(article.content)}</p>
            {safeHttpUrl(article.url) ? (
              <a
                href={safeHttpUrl(article.url)!}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-block text-xs text-accent hover:underline focus-visible:ring-2 focus-visible:ring-accent"
              >
                查看原文
              </a>
            ) : null}
            <FreshnessMetaFooter
              compact
              source={article.source || data?.source}
              pubTime={article.pub_time || article.time}
              fetchedAtCst={article.fetched_at_cst || data?.fetched_at_cst}
              lastSuccessAt={article.last_success_at || data?.last_success_at}
              freshnessStatus={article.freshness_status || data?.freshness_status}
            />
          </div>
        ) : null}
      </div>
    </div>
  )

  return hostReady ? createPortal(content, portalHost) : null
}

export function OpinionSearchPanel(_props: OpinionSearchPanelProps = {}) {
  const [keyword, setKeyword] = useState('')
  const [scope, setScope] = useState<SearchScope>('all')
  const [result, setResult] = useState<SearchResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null)

  const ctrlRef = useRef<AbortController | null>(null)
  const seqRef = useRef(0)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => () => {
    ctrlRef.current?.abort()
    ctrlRef.current = null
    seqRef.current += 1
  }, [])

  const runSearch = useCallback((refresh: boolean) => {
    const kw = keyword.trim()
    if (!kw) {
      setHint('请输入检索关键词')
      return
    }
    setHint(null)
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)

    newsHubV2Api.search({ keyword: kw, scope, limit: 20, refresh, signal: ctrl.signal })
      .then(res => {
        if (ctrl.signal.aborted || seq !== seqRef.current) return
        setResult(res)
        setError(null)
        setLoading(false)
      })
      .catch(err => {
        if (ctrl.signal.aborted || seq !== seqRef.current) return
        setError(formatApiErrorZh(err))
        setLoading(false)
      })
  }, [keyword, scope])

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    runSearch(false)
  }

  const items = result?.items ?? []
  const disabledCopy = getDegradedStateCopy('STATE_BACKEND_DISABLED')
  const circuitCopy = getDegradedStateCopy('STATE_CIRCUIT_OPEN')
  const noCacheCopy = getDegradedStateCopy('STATE_NO_CACHE')
  const isDisabled = Boolean(result && (result.enabled === false || result.status === 'disabled'))
  const isCircuit = Boolean(result?.freshness_status === 'circuit_open' && !isDisabled)
  const isNoCache = Boolean(result && !isDisabled && !isCircuit && (result.status === 'no_cache' || items.length === 0))

  return (
    <section data-layer="opinion" aria-label="深度检索与观点参考" className="space-y-4">
      <div className="rounded-btn border-2 border-purple-300/60 bg-purple-50/30 p-4">
        <h2 className="text-sm font-semibold text-foreground">深度检索与观点参考</h2>
        <p className="mt-2 text-sm font-medium text-foreground">
          观点与深度参考层 · 与事实快讯/公告物理隔离，不构成买卖建议
        </p>
        <p className="mt-1 text-xs text-secondary">本层内容仅为来源观点与检索参考，不得覆盖公告原文或作为确定性交易信号。</p>
      </div>

      <form onSubmit={handleSubmit} className="rounded-btn border border-border bg-base p-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="min-w-0 sm:col-span-2">
            <label htmlFor="opinion-keyword" className="block text-xs text-secondary">检索关键词</label>
            <input
              id="opinion-keyword"
              type="text"
              maxLength={100}
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2.5 py-1.5 text-base sm:text-sm text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="opinion-scope" className="block text-xs text-secondary">检索范围</label>
            <select
              id="opinion-scope"
              value={scope}
              onChange={e => setScope(e.target.value as SearchScope)}
              className="mt-1 w-full rounded-btn border border-border bg-base px-2 py-1.5 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-accent"
            >
              <option value="all">全部</option>
              <option value="flash">快讯</option>
              <option value="news">文章</option>
            </select>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="submit"
            className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            搜本地快照
          </button>
          <button
            type="button"
            onClick={() => runSearch(true)}
            className="rounded-btn border border-border bg-base px-3 py-1.5 text-xs text-secondary hover:bg-elevated focus-visible:ring-2 focus-visible:ring-accent"
          >
            受控联网检索（计入额度）
          </button>
          <span className="text-xs text-muted">联网检索调用金十搜索接口，计入当日额度</span>
        </div>
        {hint ? <p role="status" className="mt-2 text-xs text-amber-700">{hint}</p> : null}
      </form>

      {loading ? <p role="status" className="text-xs text-muted">正在读取检索快照…</p> : null}

      {error ? (
        <div role="alert" className="rounded-btn border border-rose-300 bg-rose-50/40 p-3 text-sm text-rose-700">
          {error}
        </div>
      ) : null}

      {!loading && !error && result && isDisabled ? (
        <div className="rounded-btn border border-border bg-elevated/40 p-4 text-sm">
          <h3 className="font-semibold text-foreground">{disabledCopy.title}</h3>
          <p className="mt-1 text-secondary">{disabledCopy.description}</p>
          <Link to="/hot-events" className="mt-3 inline-block text-xs text-accent hover:underline">返回热门事件</Link>
        </div>
      ) : null}

      {!loading && !error && result && isCircuit ? (
        <div className="rounded-btn border border-amber-300/60 bg-amber-50/30 p-3 text-sm">
          <h3 className="font-medium text-foreground">{circuitCopy.title}</h3>
          <p className="mt-1 text-xs text-secondary">{circuitCopy.description}</p>
        </div>
      ) : null}

      {!loading && !error && result && isNoCache ? (
        <div className="rounded-btn border border-border bg-elevated/30 p-4 text-sm">
          <h3 className="font-medium text-foreground">{noCacheCopy.title}</h3>
          <p className="mt-1 text-xs text-secondary">{noCacheCopy.description} 本地未命中时可显式触发受控联网检索。</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => runSearch(true)}
              className="rounded-btn border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
            >
              立即受控联网检索（计入额度）
            </button>
          </div>
        </div>
      ) : null}

      {!error && result && !isDisabled && !isCircuit && !isNoCache && result.refresh_error ? (
        <p className="text-xs text-amber-700">上游刷新未完全成功，以下保留已返回的本地检索快照供核对。</p>
      ) : null}

      {!isDisabled && !isCircuit && items.length > 0 ? (
        <div className="space-y-3">
          {items.map((item, idx) => {
            const isFlash = item.kind === 'flash'
            return (
              <article key={`${item.id ?? item.url ?? idx}-${idx}`} className="rounded-btn border border-border bg-base p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`shrink-0 rounded px-2 py-0.5 text-xs ${isFlash ? 'bg-elevated text-secondary' : 'bg-purple-100 text-purple-800'}`}>
                    {isFlash ? '快讯' : '文章观点'}
                  </span>
                  <span className="text-xs text-muted tabular-nums">{formatTimestamp(item.pub_time || item.time)}</span>
                </div>
                {isFlash ? (
                  <p className="mt-2 text-sm text-foreground">{cleanUnknownText(item.content)}</p>
                ) : (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{cleanUnknownText(item.title)}</h3>
                    <button
                      type="button"
                      onClick={e => {
                        triggerRef.current = e.currentTarget
                        setSelectedArticleId(String(item.id ?? ''))
                      }}
                      className="shrink-0 rounded-btn border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      查看详情
                    </button>
                  </div>
                )}
                <FreshnessMetaFooter
                  compact
                  source={item.source || result?.source}
                  pubTime={item.pub_time || item.time || result?.pub_time}
                  fetchedAtCst={item.fetched_at_cst || result?.fetched_at_cst}
                  lastSuccessAt={item.last_success_at || result?.last_success_at}
                  freshnessStatus={item.freshness_status || result?.freshness_status}
                />
              </article>
            )
          })}
        </div>
      ) : null}

      {selectedArticleId !== null ? (
        <ArticleDetailDialog
          articleId={selectedArticleId}
          onClose={() => setSelectedArticleId(null)}
          triggerRef={triggerRef}
        />
      ) : null}
    </section>
  )
}

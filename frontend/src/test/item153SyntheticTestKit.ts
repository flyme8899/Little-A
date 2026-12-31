/**
 * Item 153 离线行为补测共享合成夹具（仅测试代码使用，不导出到任何生产模块）。
 *
 * 合成口径（验收地图 v1.1）：
 * - 交易日 D0 < D1；标的 A 报价 11.11，标的 B 报价 22.22；D1 专用哨兵 77.77。
 * - 每条合成事件在测试侧记录 symbol / trading_day / event_time / seq / request_generation；
 *   向产品 API 与真实 SSE 事件结构只传接口本身支持的字段。
 * - 新鲜度阈值 τ = 待定：产品尚未定义连续交易推送新鲜度 τ，本夹具不提供也不暗示任何 τ 数值。
 */
import { vi } from 'vitest'

export const D0 = '2026-12-29'
export const D1 = '2026-12-30'
export const SYMBOL_A = 'A'
export const SYMBOL_B = 'B'
export const PRICE_A = 11.11
export const PRICE_B = 22.22
export const D1_SENTINEL = 77.77

export interface SyntheticMeta {
  symbol: string
  trading_day: string
  event_time: string
  seq: number
  request_generation: number
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * 默认拒绝一切真实外联：fetch / WebSocket / XMLHttpRequest / EventSource。
 * 未显式注册的 EventSource 直接抛错并记入 blocked；即使调用方内部 catch 了异常，
 * 测试仍可通过 expect(guard.blocked).toEqual([]) 发现任何真实外联尝试（不依赖单接口 mock 充当隔离）。
 */
export function createNetworkDenyGuard(options?: { EventSource?: unknown }) {
  const blocked: string[] = []
  const deny = (kind: string, detail: string): never => {
    blocked.push(`${kind}:${detail}`)
    throw new Error(`ITEM153_EXTERNAL_NETWORK_DENIED ${kind} ${detail}`)
  }

  vi.stubGlobal('fetch', (input: unknown) =>
    deny('fetch', typeof input === 'string' ? input : String(input)),
  )
  vi.stubGlobal('WebSocket', class {
    constructor(url: unknown) {
      deny('WebSocket', String(url))
    }
  })
  vi.stubGlobal('XMLHttpRequest', class {
    constructor() {
      deny('XMLHttpRequest', '')
    }
  })
  vi.stubGlobal('EventSource', options?.EventSource ?? class {
    constructor(url: unknown) {
      deny('EventSource', String(url))
    }
  })

  return { blocked }
}

type MessageListener = (event: MessageEvent) => void

/**
 * 进程内可控 FakeEventSource：不产生任何网络连接，按动作逐帧释放 open/error/命名事件。
 * closed 后不再派发事件（模拟真实浏览器关闭语义），只允许本地相对路径 `/` 开头的 URL。
 */
export function createFakeEventSourceRegistry() {
  const instances: FakeEventSource[] = []
  const nonLocalUrls: string[] = []

  class FakeEventSource {
    readonly url: string
    readyState = 0
    closed = false
    onopen: ((ev: Event) => void) | null = null
    onerror: ((ev: Event) => void) | null = null
    onmessage: ((ev: MessageEvent) => void) | null = null
    private readonly listeners = new Map<string, Set<MessageListener>>()

    constructor(url: string | URL) {
      this.url = String(url)
      if (!this.url.startsWith('/')) nonLocalUrls.push(this.url)
      instances.push(this)
    }

    addEventListener(type: string, fn: MessageListener) {
      let bucket = this.listeners.get(type)
      if (!bucket) {
        bucket = new Set()
        this.listeners.set(type, bucket)
      }
      bucket.add(fn)
    }

    removeEventListener(type: string, fn: MessageListener) {
      this.listeners.get(type)?.delete(fn)
    }

    close() {
      this.closed = true
      this.readyState = 2
    }

    emitOpen() {
      if (this.closed) return
      this.readyState = 1
      this.onopen?.(new Event('open'))
    }

    emitError() {
      if (this.closed) return
      this.onerror?.(new Event('error'))
    }

    emitNamed(type: string, payload: unknown) {
      if (this.closed) return
      const ev = new MessageEvent(type, { data: JSON.stringify(payload) })
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
      if (type === 'message') this.onmessage?.(ev)
    }
  }

  return { FakeEventSource, instances, nonLocalUrls }
}

// @vitest-environment jsdom
/**
 * Item 164 A2 复盘生成状态机离线行为补测（纯测试，0 业务源码改动）。
 *
 * 覆盖：
 * - 手动流与 SSE 定时流并发隔离、孤立事件拒写、错误恢复与失败不归档；
 * - SSE 定时流 retry/done 状态迁移与后端已归档不重复回调；
 * - KNOWN_PRODUCT_GAP_*：真实复现 reviewStream 未接 AbortSignal / 未 quiet、
 *   挂起流中止未同步释放锁，以及旧流 finally 无条件清空新流控制器导致取消后正文复活。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/components/Toast'
import { api } from '@/lib/api'
import { D0, D1 } from '@/test/item153SyntheticTestKit'
import {
  cancelReviewGeneration,
  feedReviewEvent,
  getReviewState,
  isReviewGenerating,
  resetReview,
  startReviewGeneration,
  abortReviewGeneration,
} from './reviewStore'

vi.mock('@/components/Toast', () => ({ toast: vi.fn(), ToastContainer: () => null }))

interface ReviewEvt {
  type: string
  as_of?: string
  content?: string
  message?: string
}

function createControlledStream() {
  const buffer: ReviewEvt[] = []
  let wake: (() => void) | null = null
  let closed = false
  let failure: unknown = null
  const notify = () => {
    const w = wake
    wake = null
    w?.()
  }
  return {
    async *stream(): AsyncGenerator<ReviewEvt> {
      for (;;) {
        if (buffer.length > 0) {
          yield buffer.shift() as ReviewEvt
          continue
        }
        if (failure) throw failure
        if (closed) return
        await new Promise<void>(resolve => { wake = resolve })
      }
    },
    push(item: ReviewEvt) {
      buffer.push(item)
      notify()
    },
    end() {
      closed = true
      notify()
    },
    fail(err: unknown) {
      failure = err
      notify()
    },
  }
}

async function tick(times = 5) {
  for (let i = 0; i < times; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

const liveStreams: Array<ReturnType<typeof createControlledStream>> = []
function trackedStream() {
  const s = createControlledStream()
  liveStreams.push(s)
  return s
}

beforeEach(() => {
  window.sessionStorage.clear()
  vi.clearAllMocks()
})

afterEach(async () => {
  for (const s of liveStreams.splice(0)) s.end()
  cancelReviewGeneration()
  feedReviewEvent({ type: 'done' })
  resetReview()
  await tick()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Item 164 A2 reviewStore 离线状态机契约', () => {
  it('A2 正契约：手动流优先于 SSE，完成后仅归档一次，孤立 delta/done 与迟到 SSE 不改写结果', async () => {
    const manual = trackedStream()
    const onDone = vi.fn()
    const spy = vi.spyOn(api, 'reviewStream').mockImplementation(() => manual.stream() as never)

    const p = startReviewGeneration(D0, '关注量能', onDone)
    expect(getReviewState().phase).toBe('loading')

    manual.push({ type: 'meta', as_of: D0 })
    manual.push({ type: 'delta', content: '手动甲' })
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: '手动甲' })

    // 手动流进行中，SSE meta/delta/done 一律忽略
    feedReviewEvent({ type: 'meta', as_of: D1 })
    feedReviewEvent({ type: 'delta', content: 'SSE哨兵77.77' })
    feedReviewEvent({ type: 'done', archived: true })
    expect(getReviewState().content).toBe('手动甲')
    expect(getReviewState().meta?.as_of).toBe(D0)

    manual.push({ type: 'delta', content: '手动乙' })
    manual.push({ type: 'done' })
    manual.end()
    await p
    await tick()

    expect(getReviewState()).toMatchObject({ phase: 'done', content: '手动甲手动乙', error: '' })
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith('手动甲手动乙', expect.objectContaining({ as_of: D0 }))
    expect(spy).toHaveBeenCalledTimes(1)

    // 完成后无归属来源：孤立 SSE delta/done 不污染已完成内容
    feedReviewEvent({ type: 'delta', content: '迟到孤立77.77' })
    feedReviewEvent({ type: 'done' })
    expect(getReviewState().content).toBe('手动甲手动乙')
    expect(getReviewState().phase).toBe('done')
  })

  it('A2 正契约：手动 error 事件与断流异常均进 error 态且不归档半途正文，随后重试成功恢复', async () => {
    const onDone = vi.fn()
    const s1 = trackedStream()
    const spy = vi.spyOn(api, 'reviewStream').mockImplementationOnce(() => s1.stream() as never)

    const p1 = startReviewGeneration(D0, '', onDone)
    s1.push({ type: 'delta', content: '未完成的半截正文' })
    await tick()
    s1.push({ type: 'error', message: '模型上游超时' })
    await p1
    await tick()

    expect(getReviewState()).toMatchObject({ phase: 'error', error: '模型上游超时' })
    expect(isReviewGenerating()).toBe(false)
    expect(onDone).not.toHaveBeenCalled()

    // 断流 reject：friendlyStreamError 翻译为中文可操作提示
    spy.mockImplementationOnce(async function* () {
      throw new Error('Failed to fetch')
    })
    await startReviewGeneration(D0, '', onDone)
    await tick()
    expect(getReviewState().phase).toBe('error')
    expect(getReviewState().error).toContain('网络连接中断')
    expect(getReviewState().error.toLowerCase()).not.toContain('failed to fetch')
    expect(onDone).not.toHaveBeenCalled()

    // 第三次重试成功（流结束无显式 done 但有正文，按完成处理并归档）
    const s3 = trackedStream()
    spy.mockImplementationOnce(() => s3.stream() as never)
    const p3 = startReviewGeneration(D1, '修复后重试', onDone)
    s3.push({ type: 'meta', as_of: D1 })
    s3.push({ type: 'delta', content: '恢复后的完整复盘' })
    s3.end()
    await p3
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'done', content: '恢复后的完整复盘', error: '' })
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('A2 正契约：SSE 定时流 meta→delta→retry 清空→delta→done 迁移完整，归档由后端完成不再回调', async () => {
    feedReviewEvent({ type: 'delta', content: '缺 meta 孤立包' })
    expect(getReviewState().phase).toBe('idle')

    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: '' })
    feedReviewEvent({ type: 'delta', content: '第一轮草稿' })
    expect(getReviewState().content).toBe('第一轮草稿')

    feedReviewEvent({ type: 'retry' })
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: '' })

    feedReviewEvent({ type: 'delta', content: '重试后正文' })
    feedReviewEvent({ type: 'done', archived: true })
    expect(getReviewState()).toMatchObject({ phase: 'done', content: '重试后正文' })

    feedReviewEvent({ type: 'delta', content: '77.77' })
    expect(getReviewState().content).toBe('重试后正文')
  })

  it('KNOWN_PRODUCT_GAP_A2_reviewStream_未把AbortSignal接到fetch且非quiet_取消不断网与HTTP失败双通道报错', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'AI 网关故障' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    // 与 startReviewGeneration 相同的调用方式（api.reviewStream 内部请求参数）
    await expect((async () => {
      for await (const _evt of api.reviewStream(D1, '取消测试')) void _evt
    })()).rejects.toMatchObject({ status: 500 })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    // 期望契约（修复目标）：init.signal 应接入可取消的 AbortSignal，且请求 quiet 不弹全局 toast。
    // 当前缺陷事实：timeoutMs:null 且未传 signal -> fetch init.signal 为 undefined；非 quiet -> 全局 toast 已弹 1 次。
    expect(init.signal).toBeUndefined()
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith('AI 网关故障', 'error')
  })

  it('KNOWN_PRODUCT_GAP_A2_挂起手动流abortReview后未同步释放锁且cancel后SSE仍被generatingSource阻断', async () => {
    const hung = trackedStream()
    const spy = vi.spyOn(api, 'reviewStream').mockImplementation(() => hung.stream() as never)
    const onDone = vi.fn()

    const p = startReviewGeneration(D0, '', onDone)
    hung.push({ type: 'delta', content: '挂起前正文' })
    await tick()
    expect(getReviewState().phase).toBe('streaming')

    // 主动中止：仅调用 abortCtrl.abort()，挂起的 for-await 未醒，finally 未执行
    abortReviewGeneration()
    await tick()
    expect(isReviewGenerating()).toBe(true) // 期望 false（已中止却仍占生成锁）
    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState().phase).toBe('streaming')

    // 即使点取消按钮把面板重置回 idle，generatingSource 仍为 'manual'，SSE 定时流仍被吞
    cancelReviewGeneration()
    expect(getReviewState().phase).toBe('idle')
    expect(isReviewGenerating()).toBe(false)
    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState().phase).toBe('idle') // 期望 streaming（idle 下 SSE 被旧 manual 标记阻断）

    // 在挂起未结束前，手动也无法重新启动（generatingSource 未清且 abort 后 isReviewGenerating 残留时更直接）
    expect(spy).toHaveBeenCalledTimes(1)
    expect(onDone).not.toHaveBeenCalled()

    // 清理：底层流最终结束才释放全部锁，此后 SSE 才恢复
    hung.end()
    await p
    await tick()
    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState().phase).toBe('streaming')
    feedReviewEvent({ type: 'done' })
    resetReview()
  })

  it('KNOWN_PRODUCT_GAP_A2_旧流finally清空新流abortCtrl_取消后正文复活且用户取消的复盘仍被自动归档', async () => {
    const s1 = trackedStream()
    const s2 = trackedStream()
    const onDone1 = vi.fn()
    const onDone2 = vi.fn()
    vi.spyOn(api, 'reviewStream')
      .mockImplementationOnce(() => s1.stream() as never)
      .mockImplementationOnce(() => s2.stream() as never)

    // 第 1 轮：流出 1 段后挂起
    const p1 = startReviewGeneration(D0, '', onDone1)
    s1.push({ type: 'delta', content: 'R1正文' })
    await tick()
    expect(getReviewState().content).toBe('R1正文')

    // 用户取消第 1 轮并立即发起第 2 轮（isReviewGenerating 已因 cancel 重置为 false）
    cancelReviewGeneration()
    const p2 = startReviewGeneration(D0, '', onDone2)
    s2.push({ type: 'delta', content: 'R2正文' })
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: 'R2正文' })

    // 第 1 轮底层连接此刻才真正结束：旧流 finally 无条件 abortCtrl=null / generatingSource=null，抹掉第 2 轮句柄
    s1.end()
    await p1
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: 'R2正文' })

    // 用户点击取消第 2 轮：模块 abortCtrl 已被旧流置 null -> 第 2 轮 signal 未被 abort
    cancelReviewGeneration()
    expect(getReviewState().phase).toBe('idle')

    // 第 2 轮后续 delta 到达：signal.aborted 仍为 false -> 已取消正文复活
    s2.push({ type: 'delta', content: '+取消后迟到段' })
    await tick()
    expect(getReviewState().phase).toBe('streaming') // 期望 idle
    expect(getReviewState().content).toBe('R2正文+取消后迟到段') // 期望空串

    // 更严重后果：这条「已被用户取消」的流结束后仍触发 onDone 自动归档
    s2.end()
    await p2
    await tick()
    expect(onDone1).not.toHaveBeenCalled()
    expect(onDone2).toHaveBeenCalledWith('R2正文+取消后迟到段', null) // 期望 onDone2 0 次调用
  })
})

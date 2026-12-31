// @vitest-environment jsdom
/**
 * Item 164 A2 复盘生成状态机离线行为补测（纯测试，0 业务源码改动）。
 *
 * 覆盖：
 * - 手动流与 SSE 定时流并发隔离、孤立事件拒写、错误恢复与失败不归档；
 * - SSE 定时流 retry/done 状态迁移与后端已归档不重复回调；
 * - 回归契约（原 KNOWN_PRODUCT_GAP_A2 三项已修复翻转）：reviewStream 接入 AbortSignal 且 quiet、
 *   挂起流中止同步释放锁与 generatingSource、跨代 finally 与晚到回调不污染新代且取消后绝不复活/归档。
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

  it('A2 回归契约：reviewStream 接入 AbortSignal 且 quiet，取消透传到 fetch 且 HTTP 失败仅内联报错不弹全局 toast', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ detail: 'AI 网关故障' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    // 直接调用透传自定义 signal
    const ctl = new AbortController()
    await expect((async () => {
      for await (const _evt of api.reviewStream(D1, '取消测试', ctl.signal)) void _evt
    })()).rejects.toMatchObject({ status: 500 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal).toBe(ctl.signal)
    expect(toast).not.toHaveBeenCalled()

    // startReviewGeneration 内部同样把本代 signal 传给 api.reviewStream，500 只进 error 态且不双弹/不归档
    const onDone = vi.fn()
    await startReviewGeneration(D1, '', onDone)
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const autoSignal = (fetchMock.mock.calls[1]![1] as RequestInit).signal
    expect(autoSignal).toBeInstanceOf(AbortSignal)
    expect(getReviewState()).toMatchObject({ phase: 'error', error: 'AI 网关故障' })
    expect(isReviewGenerating()).toBe(false)
    expect(toast).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
  })

  it('A2 回归契约：挂起手动流 abortReview/cancel 立即释放锁与 generatingSource，SSE 与手动重启均不被旧流阻断', async () => {
    const hung1 = trackedStream()
    const hung2 = trackedStream()
    const next = trackedStream()
    let firstSignal: AbortSignal | undefined
    let secondSignal: AbortSignal | undefined
    const spy = vi.spyOn(api, 'reviewStream')
      .mockImplementationOnce((_a, _f, sig) => { firstSignal = sig; return hung1.stream() as never })
      .mockImplementationOnce((_a, _f, sig) => { secondSignal = sig; return hung2.stream() as never })
      .mockImplementationOnce(() => next.stream() as never)
    const onDone = vi.fn()

    const p1 = startReviewGeneration(D0, '', onDone)
    hung1.push({ type: 'delta', content: '挂起前正文' })
    await tick()
    expect(getReviewState().phase).toBe('streaming')

    // abortReviewGeneration：即使底层挂起流尚未醒来，也立即释放生成锁并允许 SSE 接管
    abortReviewGeneration()
    expect(firstSignal?.aborted).toBe(true)
    expect(isReviewGenerating()).toBe(false)
    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState().phase).toBe('streaming')
    feedReviewEvent({ type: 'done' })
    expect(getReviewState().phase).toBe('done')

    // 重置后再启动挂起手动流，点取消按钮：立即回 idle 且 SSE 不再被 manual 标记吞掉
    resetReview()
    const p2 = startReviewGeneration(D0, '', onDone)
    await tick()
    cancelReviewGeneration()
    expect(secondSignal?.aborted).toBe(true)
    expect(getReviewState()).toMatchObject({ phase: 'idle', content: '' })
    expect(isReviewGenerating()).toBe(false)
    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState().phase).toBe('streaming')
    feedReviewEvent({ type: 'done' })
    resetReview()

    // 旧挂起流未结束前即可手动重启新一代
    const p3 = startReviewGeneration(D1, '重启', onDone)
    expect(spy).toHaveBeenCalledTimes(3)
    expect(isReviewGenerating()).toBe(true)

    hung1.end()
    hung2.end()
    await Promise.all([p1, p2])
    next.push({ type: 'delta', content: '第三代正文' })
    next.end()
    await p3
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'done', content: '第三代正文' })
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith('第三代正文', null)
  })

  it('A2 回归契约：跨代 finally 不误清新流 abortCtrl，取消第2轮后晚到 delta/done 不复活正文且绝不触发归档', async () => {
    const s1 = trackedStream()
    const s2 = trackedStream()
    const onDone1 = vi.fn()
    const onDone2 = vi.fn()
    let s2Signal: AbortSignal | undefined
    vi.spyOn(api, 'reviewStream')
      .mockImplementationOnce(() => s1.stream() as never)
      .mockImplementationOnce((_a, _f, sig) => { s2Signal = sig; return s2.stream() as never })

    const p1 = startReviewGeneration(D0, '', onDone1)
    s1.push({ type: 'delta', content: 'R1正文' })
    await tick()
    expect(getReviewState().content).toBe('R1正文')

    cancelReviewGeneration()
    const p2 = startReviewGeneration(D0, '', onDone2)
    s2.push({ type: 'delta', content: 'R2正文' })
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: 'R2正文' })

    // 第 1 轮晚到事件与底层结束（触发旧流 finally）：均不得污染或解开第 2 轮句柄
    s1.push({ type: 'delta', content: 'R1迟到幽灵段' })
    s1.push({ type: 'done' })
    s1.end()
    await p1
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: 'R2正文' })

    cancelReviewGeneration()
    expect(s2Signal?.aborted).toBe(true) // 第 2 轮句柄未被旧 finally 抹掉，真实断网
    expect(getReviewState()).toMatchObject({ phase: 'idle', content: '' })

    s2.push({ type: 'delta', content: '+取消后迟到段' })
    s2.push({ type: 'done' })
    await tick()
    s2.end()
    await p2
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'idle', content: '' })
    expect(onDone1).not.toHaveBeenCalled()
    expect(onDone2).not.toHaveBeenCalled()

    // 取消后 generatingSource 已释放，SSE 可正常进入
    feedReviewEvent({ type: 'meta', as_of: D1 })
    expect(getReviewState().phase).toBe('streaming')
    feedReviewEvent({ type: 'done' })
    resetReview()
  })

  it('A2 回归契约：双代竞态晚到 error/断流 reject 不污染新一代 error 态，新一代正常完成仅归档本代一次', async () => {
    const s1 = trackedStream()
    const s2 = trackedStream()
    const onDone1 = vi.fn()
    const onDone2 = vi.fn()
    vi.spyOn(api, 'reviewStream')
      .mockImplementationOnce(() => s1.stream() as never)
      .mockImplementationOnce(() => s2.stream() as never)

    const p1 = startReviewGeneration(D0, '', onDone1)
    s1.push({ type: 'delta', content: '旧代草稿' })
    await tick()
    cancelReviewGeneration()

    const p2 = startReviewGeneration(D1, '新代', onDone2)
    s2.push({ type: 'meta', as_of: D1 })
    s2.push({ type: 'delta', content: '新代正文' })
    await tick()

    // 旧流以 error 事件收尾（先进入终态/异常分支再 finally）
    s1.push({ type: 'error', message: '旧流迟到错误' })
    s1.end()
    await p1
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'streaming', content: '新代正文', error: '' })

    s2.end()
    await p2
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'done', content: '新代正文', error: '' })
    expect(onDone1).not.toHaveBeenCalled()
    expect(onDone2).toHaveBeenCalledTimes(1)
    expect(onDone2).toHaveBeenCalledWith('新代正文', expect.objectContaining({ as_of: D1 }))

    // 旧流 reject 路径（abort 后断流 reject）同样不污染 idle
    const s3 = trackedStream()
    vi.spyOn(api, 'reviewStream').mockImplementationOnce(() => s3.stream() as never)
    const p3 = startReviewGeneration(D0, '', vi.fn())
    await tick()
    cancelReviewGeneration()
    s3.fail(new Error('旧流取消后网络 reject'))
    await p3
    await tick()
    expect(getReviewState()).toMatchObject({ phase: 'idle', error: '' })
  })
})

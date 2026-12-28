// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlanGuardModal } from './PlanGuardModal'
import { createAuditEntry, type PaperPlanAuditEntry } from '@/lib/paperPlanGuard'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  act(() => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function confirmBtn() {
  return host.querySelector<HTMLButtonElement>('[data-testid="guard-confirm"]')!
}

const fees = { commission_pct: 0.00025, stamp_tax_pct: 0.0005, slippage_bps: 5 }

describe('PlanGuardModal 护栏弹窗', () => {
  it('submit-order 正常定价：展示费率/滑点/T+1/物理隔离声明，确认直接回调原流程', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="模拟委托护栏确认"
          subjectLabel="买入 600519.SH"
          detailLines={['委托规模：200 股']}
          fees={fees}
          side="buy"
          orderType="market"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      )
    })
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    const feeBox = host.querySelector('[data-testid="guard-fee-assumptions"]')!
    expect(feeBox.textContent).toContain('最低 5 元')
    expect(feeBox.textContent).toContain('T+1')
    expect(feeBox.textContent).toContain('物理隔离')
    expect(host.querySelector('[data-testid="guard-price-warning"]')).toBeNull()
    expect(confirmBtn().disabled).toBe(false)
    act(() => confirmBtn().click())
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith('')
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('异常定价：必须勾选确认并填写定价依据才可继续，依据传入回调', () => {
    const onConfirm = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="模拟委托护栏确认"
          subjectLabel="买入 600519.SH"
          fees={fees}
          priceCheck={{ abnormal: true, reasons: ['委托价偏离参考现价 +20.00%，超出 ±10% 阈值'], deviationPct: 20, refStatus: 'valid' }}
          onConfirm={onConfirm}
          onCancel={() => {}}
        />,
      )
    })
    expect(host.querySelector('[data-testid="guard-price-warning"]')).not.toBeNull()
    expect(confirmBtn().disabled).toBe(true)

    // 只勾选不填依据仍禁用
    const ack = host.querySelector<HTMLInputElement>('[data-testid="guard-abnormal-ack"]')!
    act(() => ack.click())
    expect(ack.checked).toBe(true)
    expect(confirmBtn().disabled).toBe(true)
    act(() => confirmBtn().click())
    expect(onConfirm).not.toHaveBeenCalled()

    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="guard-basis-input"]')!
    setNativeValue(input, '  人工核对盘口深度后确认  ')
    expect(confirmBtn().disabled).toBe(false)
    act(() => confirmBtn().click())
    expect(onConfirm).toHaveBeenCalledWith('人工核对盘口深度后确认')
  })

  it('快捷定价依据按钮可填充说明；取消按钮只回调 onCancel', () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="异常定价确认"
          subjectLabel="卖出 000001.SZ"
          priceCheck={{ abnormal: true, reasons: ['参考报价为 0 或非有限数值（报价异常）'], deviationPct: null, refStatus: 'invalid' }}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      )
    })
    const chip = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '按参考中间价人工核价')!
    act(() => chip.click())
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="guard-basis-input"]')!.value).toBe('按参考中间价人工核价')
    const ack = host.querySelector<HTMLInputElement>('[data-testid="guard-abnormal-ack"]')!
    act(() => ack.click())
    expect(confirmBtn().disabled).toBe(false)
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="guard-cancel"]')!.click())
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('cancel-order / delete-rule 二次确认展示对象与影响范围；取消完整中止', () => {
    for (const kind of ['cancel-order', 'delete-rule'] as const) {
      const onConfirm = vi.fn()
      const onCancel = vi.fn()
      act(() => {
        root.render(
          <PlanGuardModal
            kind={kind}
            title={kind === 'cancel-order' ? '撤销订单确认' : '删除规则确认'}
            subjectLabel={kind === 'cancel-order' ? '订单 o1（600519.SH）' : '规则 r1（突破策略）'}
            impactText="影响范围：仅作用于该条服务端记录，取消则原状保留"
            onConfirm={onConfirm}
            onCancel={onCancel}
          />,
        )
      })
      expect(host.querySelector('[data-testid="guard-impact"]')!.textContent).toContain('影响范围')
      expect(host.textContent).toContain(kind === 'cancel-order' ? '订单 o1' : '规则 r1')
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="guard-cancel"]')!.click())
      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(onConfirm).not.toHaveBeenCalled()

      act(() => confirmBtn().click())
      expect(onConfirm).toHaveBeenCalledTimes(1)
    }
  })

  it('clear-draft 明确区分本地草案与服务端计划；留痕展示与清空按钮可用', () => {
    const onClearAudit = vi.fn()
    const entries: PaperPlanAuditEntry[] = [
      createAuditEntry({
        account: 'acc_a', symbol: '600519.SH', side: 'buy', orderType: 'market',
        orderPrice: 12, refPrice: 10, refStatus: 'valid', deviationPct: 20,
        reasons: ['偏离超阈值'], basisNote: '依据甲',
      }, new Date('2026-12-28T08:00:00Z')),
    ]
    act(() => {
      root.render(
        <PlanGuardModal
          kind="clear-draft"
          title="清空本地草案"
          subjectLabel="本地输入草案"
          auditEntries={entries}
          onClearAudit={onClearAudit}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      )
    })
    const boundary = host.querySelector('[data-testid="guard-draft-boundary"]')!
    expect(boundary.textContent).toContain('本地输入草案')
    expect(boundary.textContent).toContain('服务端已保存计划')
    expect(boundary.textContent).toContain('不影响服务端已保存')
    expect(host.querySelector('[data-testid="guard-audit-list"]')!.textContent).toContain('依据甲')
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="guard-clear-audit"]')!.click())
    expect(onClearAudit).toHaveBeenCalledTimes(1)
  })
})

describe('R2 对抗测试：P2-1 同步锁 / P1-1 信息提示 / P2-3 非阻断提醒', () => {
  it('P2-1 同一同步回合连续两次点击确认仅触发 1 次 onConfirm', () => {
    const onConfirm = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="模拟委托护栏确认"
          subjectLabel="买入 600519.SH"
          fees={fees}
          onConfirm={onConfirm}
          onCancel={() => {}}
        />,
      )
    })
    const btn = confirmBtn()
    act(() => {
      btn.click()
      btn.click()
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('P2-1 异常定价确认同样防同帧双击双提交', () => {
    const onConfirm = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="异常确认"
          subjectLabel="买入 600519.SH"
          priceCheck={{ abnormal: true, reasons: ['偏离超限'], deviationPct: 30, refStatus: 'valid' }}
          onConfirm={onConfirm}
          onCancel={() => {}}
        />,
      )
    })
    act(() => { host.querySelector<HTMLInputElement>('[data-testid="guard-abnormal-ack"]')!.click() })
    setNativeValue(host.querySelector<HTMLTextAreaElement>('[data-testid="guard-basis-input"]')!, '依据')
    const btn = confirmBtn()
    expect(btn.disabled).toBe(false)
    act(() => { btn.click(); btn.click() })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('P1-1 无核价缺参考价降级为信息提示且确认可直接点击通过', () => {
    const onConfirm = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="模拟委托护栏确认"
          subjectLabel="买入 000001.SZ"
          priceCheck={{
            abnormal: false, reasons: [], deviationPct: null, refStatus: 'missing',
            notices: ['未获取到参考现价，按所选撮合价模拟成交'],
          }}
          onConfirm={onConfirm}
          onCancel={() => {}}
        />,
      )
    })
    expect(host.querySelector('[data-testid="guard-price-warning"]')).toBeNull()
    expect(host.querySelector('[data-testid="guard-info-notice"]')?.textContent).toContain('未获取到参考现价，按所选撮合价模拟成交')
    expect(confirmBtn().disabled).toBe(false)
    act(() => confirmBtn().click())
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('P2-3 按金额临界不足一手 warnings 在弹窗展示且不阻断确认', () => {
    const onConfirm = vi.fn()
    act(() => {
      root.render(
        <PlanGuardModal
          kind="submit-order"
          title="金额单确认"
          subjectLabel="买入 600519.SH"
          warnings={['按当前参考价预估不足一手（100 股），后端将按最近收盘价折算']}
          onConfirm={onConfirm}
          onCancel={() => {}}
        />,
      )
    })
    expect(host.querySelector('[data-testid="guard-draft-warnings"]')?.textContent).toContain('不足一手')
    expect(confirmBtn().disabled).toBe(false)
    act(() => confirmBtn().click())
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })
})

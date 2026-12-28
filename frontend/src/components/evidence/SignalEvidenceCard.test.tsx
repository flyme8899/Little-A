// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EvidenceCardV1 } from '@/lib/api/monitor'
import { SignalEvidenceCard } from './SignalEvidenceCard'

const BASE_CARD: EvidenceCardV1 = {
  schema_version: 'evidence_card_v1',
  read_only: true,
  rule_id: 'mr_1',
  rule_version: 'rv1:0123456789abcdef',
  market_asof_ts: 1_700_000_000_000,
  observation_mode: 'intraday_forming',
  evidence_schema_version: 'evidence_snapshot_v1',
  sample_purpose: '样本内观察',
  pool: '全A',
  time_window: '2020-01-01~2025-12-31',
  executable_at: '信号次日开盘',
  blocks_and_missing: { blocks: [], missing: [] },
  cost_assumption: '双边 0.1%',
  benchmark_comparison: '相对沪深300',
  status: 'PASS',
  expires_at: 1_700_000_900_000,
  validation_status: 'reference_only',
  validation_note: '历史未证实，仅供参考',
  episode: 2,
  episode_id: 'mr_1:000001.SH:signal_demo:e2',
  event_ts: 1_700_000_000_000,
  stale: false,
}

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
  vi.restoreAllMocks()
})

async function renderCard(card: EvidenceCardV1) {
  await act(async () => {
    root.render(createElement(SignalEvidenceCard, { card }))
  })
  return host.querySelector('[data-testid="signal-evidence-card"]')
}

describe('SignalEvidenceCard', () => {
  it('渲染只读标记、状态与六个证据字段', async () => {
    const el = await renderCard(BASE_CARD)
    expect(el).not.toBeNull()
    expect(el!.getAttribute('data-status')).toBe('PASS')
    const text = el!.textContent ?? ''
    expect(text).toContain('信号证据卡')
    expect(text).toContain('只读')
    expect(text).toContain('通过')
    expect(text).toContain('盘中形成中')
    expect(text).toContain('样本内观察')
    expect(text).toContain('全A')
    expect(text).toContain('双边 0.1%')
    expect(text).toContain('相对沪深300')
    expect(text).toContain('仅供参考')
    expect(text).toContain('#2')
  })

  it('缺失字段显示未知而不是 0 或空', async () => {
    const card: EvidenceCardV1 = {
      ...BASE_CARD,
      status: 'INDETERMINATE',
      sample_purpose: 'unknown',
      pool: 'unknown',
      time_window: 'unknown',
      executable_at: 'unknown',
      cost_assumption: 'unknown',
      benchmark_comparison: 'unknown',
      rule_version: 'unknown',
      market_asof_ts: 'unknown',
      expires_at: 'unknown',
      validation_status: 'unknown',
      episode: 'unknown',
      blocks_and_missing: { blocks: [], missing: ['sample_purpose', 'rule_version_mismatch'] },
    }
    const el = await renderCard(card)
    const text = el!.textContent ?? ''
    expect(el!.getAttribute('data-status')).toBe('INDETERMINATE')
    expect(text).toContain('不可判')
    expect(text).toContain('未知')
    expect(text).toContain('缺·样本用途')
    expect(text).toContain('缺·规则参数已变更')
    expect(text).not.toContain('NaN')
    // 后端契约的 'unknown' 字面量一律显示中文「未知」, 不得把英文标记透给用户
    expect(text.toLowerCase()).not.toContain('unknown')
  })

  it('阻断/缺失码渲染为中文, 不泄露内部英文键', async () => {
    const card: EvidenceCardV1 = {
      ...BASE_CARD,
      status: 'BLOCK',
      stale: true,
      blocks_and_missing: {
        blocks: ['stale_market_data', 'evidence_expired', 'unknown_block_code'],
        missing: ['unknown_missing_field'],
      },
    }
    const el = await renderCard(card)
    const text = el!.textContent ?? ''
    expect(text).toContain('阻断·行情陈旧')
    expect(text).toContain('阻断·证据已过期')
    expect(text).toContain('阻断·其他')
    expect(text).toContain('缺·其他')
    expect(text).not.toContain('stale_market_data')
    expect(text).not.toContain('unknown_missing_field')
  })
})

import { useContext } from 'react'
import { Link } from 'react-router-dom'
import { UiV9LocalStoreContext, useEtfCenterFlag, type KVStoreLike } from '@/lib/uiV9Flags'
import { useUxDerivedSubFlagEnabled } from '@/lib/uxMasterPreviewFlag'

export interface EvidenceHubPanelProps {
  localStore?: KVStoreLike | null
}

export function EvidenceHubPanel({ localStore }: EvidenceHubPanelProps) {
  const ctxStore = useContext(UiV9LocalStoreContext)
  const etfStore = localStore !== undefined ? localStore : ctxStore
  const etfFlag = useEtfCenterFlag(etfStore)
  const etfEnabled = useUxDerivedSubFlagEnabled('etfCenter', etfFlag.enabled, etfStore)
  const etfTarget = etfEnabled ? '/etf' : '/fund-flow'

  return (
    <section data-layer="fact" aria-label="确定性证据库" className="space-y-4">
      <div className="rounded-btn border-2 border-accent/50 bg-accent/5 p-4">
        <h2 className="text-base font-semibold text-foreground">确定性证据库</h2>
        <p className="mt-2 text-sm font-medium text-foreground">
          公告原文为唯一确定性证据，任何快讯摘要均不得覆盖或替代交易所/巨潮公告原文。
        </p>
        <p className="mt-2 text-xs text-muted">本面板仅提供只读跳转入口，不重复发起各业务页接口请求。</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <article className="rounded-btn border border-border bg-base p-4">
          <h3 className="text-sm font-semibold text-foreground">热门事件</h3>
          <p className="mt-1 text-xs text-secondary">前往交易所公告与事件证据聚合页查看原文核对。</p>
          <Link
            to="/hot-events"
            className="mt-3 inline-block rounded-btn border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            前往热门事件核对公告
          </Link>
        </article>

        <article className="rounded-btn border border-border bg-base p-4">
          <h3 className="text-sm font-semibold text-foreground">题材看板</h3>
          <p className="mt-1 text-xs text-secondary">前往题材板块工作台核对板块事实数据。</p>
          <Link
            to="/theme-board"
            className="mt-3 inline-block rounded-btn border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            前往题材看板
          </Link>
        </article>

        <article className="rounded-btn border border-border bg-base p-4">
          <h3 className="text-sm font-semibold text-foreground">
            {etfEnabled ? 'ETF 中心' : 'ETF 中心（未开启时跳转资金流）'}
          </h3>
          <p className="mt-1 text-xs text-secondary">
            {etfEnabled
              ? 'ETF 开关已开启，可前往 /etf 查看 ETF 中心日频事实数据。'
              : 'ETF 开关未开启（默认关闭），本入口跳转至 /fund-flow 资金流页面。'}
          </p>
          <Link
            to={etfTarget}
            className="mt-3 inline-block rounded-btn border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            {etfEnabled ? '前往 ETF 中心' : '前往资金流（ETF 未开启）'}
          </Link>
        </article>

        <article className="rounded-btn border border-border bg-base p-4">
          <h3 className="text-sm font-semibold text-foreground">监控中心</h3>
          <p className="mt-1 text-xs text-secondary">前往监控告警中心查看规则触发记录。</p>
          <Link
            to="/monitor"
            className="mt-3 inline-block rounded-btn border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs text-accent focus-visible:ring-2 focus-visible:ring-accent"
          >
            前往监控中心
          </Link>
        </article>
      </div>
    </section>
  )
}

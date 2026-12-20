import Link from "next/link";
import { ReviewReport } from "./review-report";
import { getOverview } from "@/lib/dashboard/queries";
import { formatDateTime } from "@/lib/dashboard/presenters";
import { EmptyState, MetricCard, PageHeader, StatusBadge } from "./dashboard-ui";

export default async function DashboardPage() {
  const overview = await getOverview();
  const statusTone = overview.systemStatus === "正常" ? "success" : overview.systemStatus === "需关注" ? "warning" : "neutral";
  const reviewPerformanceNote = overview.reviewMetrics.hasValidSample ? "基于已结算正式信号的理论 R 表现" : "暂无已结算 TP / SL 复盘样本";
  return (
    <>
      <PageHeader eyebrow="TradePulse / 总览" title="总览" description="以已闭合K线为基础，查看信号检测、发送与复盘状态。" />

      <section className="status-strip" aria-label="系统状态">
        <div><span className="section-kicker">系统状态</span><StatusBadge tone={statusTone}>{overview.systemStatus}</StatusBadge></div>
        <div><span className="section-kicker">当前策略</span><strong>{overview.currentStrategy}</strong></div>
        <div><span className="section-kicker">最近扫描时间</span><strong>{formatDateTime(overview.latestScanTime)}</strong></div>
        <div><span className="section-kicker">最近成功时间</span><strong>{formatDateTime(overview.latestSuccessfulScanTime)}</strong></div>
        <div><span className="section-kicker">数据状态</span><strong>{overview.dataStatus}</strong></div>
      </section>

      <section className="dashboard-section" aria-labelledby="today-title">
        <div className="section-heading"><div><p className="eyebrow">今日运行</p><h2 id="today-title">扫描与信号</h2></div><span className="section-note">时间显示：Asia/Shanghai</span></div>
        <div className="metric-grid">
          <MetricCard label="今日扫描次数" value={String(overview.todayScans)} />
          <MetricCard label="今日检测次数" value={String(overview.todayEvaluations)} />
          <MetricCard label="今日正式信号" value={String(overview.todayFormalSignals)} tone={overview.todayFormalSignals > 0 ? "positive" : "neutral"} />
          <MetricCard label="今日发送邮件" value={String(overview.todaySentEmails)} tone={overview.todaySentEmails > 0 ? "positive" : "neutral"} />
          <MetricCard label="累计已发邮件" value={String(overview.actualEmails)} detail={`包含 ${overview.totalSentAdvisories} 条已发送候选，按邮件 ID 去重`} />
          <MetricCard label="同批合并模拟" value={`${overview.shadowEmails} 封`} detail={overview.totalSentAdvisories
            ? `相对逐条发送可少 ${((1 - overview.shadowEmails / overview.totalSentAdvisories) * 100).toFixed(1)}%，不含重试拆分`
            : "暂无已发送样本"} />
          <MetricCard label="近 24 小时投递结果未知" value={String(overview.recentUnknown)} detail={`历史累计 ${overview.unknownDeliveries} 条，可能已发送，暂停自动重发`} tone={overview.recentUnknown > 0 ? "warning" : "neutral"} />
          <MetricCard label="近24小时缺失扫描" value={String(overview.missingScanHours)} detail="最近 24 个应到小时中没有扫描记录的小时数" tone={overview.missingScanHours > 0 ? "warning" : "neutral"} />
          <MetricCard label="应到扫描未确认" value={String(overview.incompleteHours)} detail="包括缺失、评估异常及投递未完成" tone={overview.incompleteHours ? "warning" : "neutral"} />
          <MetricCard label="超时待发" value={String(overview.stalePending)} detail="全历史已过租约或无租约的待发记录" tone={overview.stalePending ? "warning" : "neutral"} />
          <MetricCard label="最近应到复盘" value={overview.currentReviewIssue === null ? "已核实" : overview.currentReviewIssue === "LATE" ? "迟到后完成" : "待核查"} detail={overview.currentReviewIssue ? "查看运行对账中的复盘明细" : "已核对实际行情覆盖时间"} />
          <MetricCard label="未完成复盘" value={String(overview.pendingReviews)} detail="待首次复盘、待入场或观察中的正式信号" tone={overview.pendingReviews > 0 ? "warning" : "neutral"} />
        </div>
        <Link prefetch={false} className="report-link" href="/dashboard/coverage">核对近 31 天的 744 个小时与 31 次日复盘</Link>
      </section>

      <section className="dashboard-section" aria-labelledby="performance-title">
        <div className="section-heading"><div><p className="eyebrow">只读统计</p><h2 id="performance-title">策略表现</h2></div><span className="section-note">{reviewPerformanceNote}</span></div>
        <ReviewReport overview={overview} compact />
      </section>

      <section className="dashboard-two-column">
        <article className="panel-card">
          <div className="section-heading"><div><p className="eyebrow">运行状态</p><h2>最近系统事件</h2></div></div>
          {overview.latestEvent ? <dl className="detail-list"><div><dt>时间</dt><dd>{formatDateTime(overview.latestEvent.eventTime)}</dd></div><div><dt>级别</dt><dd>{overview.latestEvent.level}</dd></div><div><dt>状态</dt><dd>{overview.latestEvent.status}</dd></div><div><dt>错误代码</dt><dd>{overview.latestEvent.errorCode ?? "—"}</dd></div></dl> : <EmptyState title="暂无系统事件" detail="扫描完成后，这里会显示最近运行记录。" />}
        </article>
        <article className="panel-card">
          <div className="section-heading"><div><p className="eyebrow">研究数据</p><h2>研究 / 回测表现</h2></div></div>
          {overview.backtestRunCount > 0 ? <dl className="detail-list"><div><dt>回测运行次数</dt><dd>{overview.backtestRunCount}</dd></div><div><dt>回测信号数</dt><dd>{overview.backtestSignalCount}</dd></div></dl> : <EmptyState title="Round-006 尚未生成正式验证结果" detail="研究结果不会由 Dashboard 推算或虚构。" />}
        </article>
      </section>

      <div className="safety-note"><strong>人工决策模式</strong><span>TradePulse 只发送信号提醒，系统不会自动下单、自动加杠杆或管理仓位。策略结果尚未验证时，不显示误导性的收益率。</span></div>
    </>
  );
}

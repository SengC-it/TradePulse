import Link from "next/link";
import { Expiry } from "./expiry";
import { readingCost } from "@/lib/signal-advisory/reading-cost";

import { directionLabel, evaluationStatusLabel, formatDateTime, formatNumber, formatPercent, formatR, formatScore, reasonLabel, regimeLabel, reviewStatusLabel } from "@/lib/dashboard/presenters";

export function MetricCard(props: Readonly<{ label: string; value: string; detail?: string; tone?: "neutral" | "positive" | "warning" }>) {
  return (
    <article className={`metric-card metric-card-${props.tone ?? "neutral"}`}>
      <p className="metric-label">{props.label}</p>
      <p className="metric-value">{props.value}</p>
      {props.detail ? <p className="metric-detail">{props.detail}</p> : null}
    </article>
  );
}

export function StatusBadge(props: Readonly<{ children: React.ReactNode; tone?: "success" | "warning" | "danger" | "neutral"; title?: string }>) {
  return <span className={`status-badge status-${props.tone ?? "neutral"}`} title={props.title}>{props.children}</span>;
}

export function EmptyState(props: Readonly<{ title: string; detail?: string }>) {
  return (
    <div className="empty-state">
      <strong>{props.title}</strong>
      {props.detail ? <span>{props.detail}</span> : null}
    </div>
  );
}

export function PageHeader(props: Readonly<{ eyebrow: string; title: string; description: string }>) {
  return (
    <header className="page-header">
      <p className="eyebrow">{props.eyebrow}</p>
      <h1>{props.title}</h1>
      <p className="page-description">{props.description}</p>
    </header>
  );
}

export function DirectionBadge(props: Readonly<{ direction: "LONG" | "SHORT" | "UNKNOWN" }>) {
  return <StatusBadge tone="neutral">{directionLabel(props.direction)}</StatusBadge>;
}

export function EvaluationTable(props: Readonly<{ rows: readonly import("@/lib/dashboard/types").DashboardEvaluation[] }>) {
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>检测时间</th>
            <th>币种</th>
            <th>方向</th>
            <th>检测结果</th>
            <th>规则匹配度</th>
            <th>等级</th>
            <th>交易方向</th>
            <th>BTC环境</th>
            <th>未通过原因</th>
            <th>参考进场</th>
            <th>止损</th>
            <th>止盈</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => (
            <tr key={row.id}>
              <td>{formatDateTime(row.evaluatedAt)}</td>
              <td className="strong-cell">{row.symbol}</td>
              <td><DirectionBadge direction={row.direction} /></td>
              <td><StatusBadge tone={row.status === "FORMAL_SIGNAL" ? "success" : row.status === "INVALID" ? "danger" : "neutral"}>{evaluationStatusLabel(row.status)}</StatusBadge></td>
              <td>{formatScore(row.score)}</td>
              <td>{row.grade ?? "—"}</td>
              <td>{regimeLabel(row.symbolRegime)}</td>
              <td>{regimeLabel(row.btcRegime)}</td>
              <td title={row.reasonCode ?? undefined}>{reasonLabel(row.reasonCode)}</td>
              <td>{formatNumber(row.entryReference, 8)}</td>
              <td>{formatNumber(row.stopReference, 8)}</td>
              <td>{formatNumber(row.takeProfitReference, 8)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AdvisoryTable(props: Readonly<{ rows: readonly (import("@/lib/dashboard/types").DashboardAdvisory | import("@/lib/dashboard/types").DashboardReview)[]; review?: boolean }>) {
  return (
    <div className="table-wrap">
      <table className="data-table responsive-table advisory-table">
        <thead>
          <tr>
            <th>币种与方向</th><th>入场参考截止</th><th>收盘 / 邮件接受</th>
            <th>{props.review ? "理论触价" : "投递状态"}</th>
            <th>参考进场</th><th>止损 / 止盈</th><th>往返成本估算<br />每边 10 / 15 bp</th><th>规则匹配度</th>
            {props.review ? <><th>理论入场 / 退出</th><th>退出参考 / 理论 R</th><th>开盘穿越止损</th><th>最近检查</th><th>复盘说明</th></> : <th>人工记录</th>}
          </tr>
        </thead>
        <tbody>
          {props.rows.map(row => (
            <tr key={row.signalId}>
              <td data-label="币种与方向" className="strong-cell">
                <span>{row.symbol} <DirectionBadge direction={row.direction} />
                  <small className="snapshot-note">{row.strategyVersion} · {row.hasSnapshot ? "有快照" : "缺快照"}</small>
                </span>
              </td>
              <td data-label="入场参考截止"><Expiry until={row.signalValidUntil} /></td>
              <td data-label="收盘 / 邮件接受"><span>{formatDateTime(row.signalTime)}<br />{formatDateTime(row.sentAt)}</span></td>
              <td data-label={props.review ? "理论触价" : "投递状态"}>{props.review && "reviewStatus" in row ?
                <StatusBadge title={row.reviewReason ?? undefined} tone={row.reviewStatus === "SL" || row.reviewStatus === "AMBIGUOUS" ? "warning" : "neutral"}>{reviewStatusLabel(row.reviewStatus)}</StatusBadge>
                : row.deliveryStatus === "SENT" ? <StatusBadge tone="success">已发送</StatusBadge>
                : row.deliveryStatus === "UNKNOWN" ? <StatusBadge tone="warning" title="可能已发送，暂停自动重发，请核对邮箱">投递结果未知</StatusBadge>
                : row.deliveryStatus === "FAILED" ? <StatusBadge tone="danger">发送失败</StatusBadge> : <StatusBadge tone="warning">待发送</StatusBadge>}</td>
              <td data-label="参考进场">{formatNumber(row.suggestedEntryReference, 8)}</td>
              <td data-label="止损 / 止盈">{formatNumber(row.stopLoss, 8)} / {formatNumber(row.takeProfit, 8)}</td>
              <td data-label="成本估算 10 / 15 bp">{readingCost(row.suggestedEntryReference, row.stopLoss)}</td>
              <td data-label="规则匹配度"><span>{formatScore(row.score)} · {row.grade ? row.grade + " 级" : "未知"}</span></td>
              {props.review && "reviewStatus" in row ? <>
                <td data-label="理论入场 / 退出"><span>{formatDateTime(row.entryCandleTime)}<br />{formatDateTime(row.exitCandleTime)}</span></td>
                <td data-label="退出参考 / 理论 R">{formatNumber(row.exitReference, 8)} / {formatR(row.resultR)}</td>
                <td data-label="开盘穿越止损">{row.reviewStatus !== "SL" ? "—" : row.stopGapR === null ? "未知" :
                  row.stopGapR > 0 ? "穿越 " + formatNumber(row.stopGapR, 4) + "R" : "未穿越"}</td>
                <td data-label="最近检查">{formatDateTime(row.lastEvaluatedCandleTime)}</td>
                <td data-label="复盘说明">{row.reviewReason ?? "—"}</td>
              </> : <td data-label="人工记录">{row.deliveryStatus === "SENT" ? <Link href={`/dashboard/signals/${row.signalId}/feedback`}>记录反馈</Link> : "—"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Pagination(props: Readonly<{ page: number; pageCount: number; query?: Record<string, string | undefined> }>) {
  if (props.pageCount <= 1) return null;
  const hrefFor = (page: number) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...props.query, page: String(page) })) {
      if (value) params.set(key, value);
    }
    return `?${params.toString()}`;
  };
  return (
    <nav className="pagination" aria-label="分页">
      {props.page > 1 ? <Link href={hrefFor(props.page - 1)}>上一页</Link> : <span className="disabled-link">上一页</span>}
      <span>第 {props.page} / {props.pageCount} 页</span>
      {props.page < props.pageCount ? <Link href={hrefFor(props.page + 1)}>下一页</Link> : <span className="disabled-link">下一页</span>}
    </nav>
  );
}

export function ReviewMetricGrid(props: Readonly<{ metrics: import("@/lib/dashboard/types").ReviewMetrics }>) {
  const metrics = props.metrics;
  if (!metrics.hasValidSample) {
    return <EmptyState title="暂无已结算 TP / SL 复盘样本" detail="策略盈利能力尚未验证，不根据信号数量推算收益。" />;
  }
  return (
    <>
      <p className="section-note">仅统计已结算 TP / SL 的理论参考结果；未扣手续费、滑点和资金费，也不模拟跳价成交。累计 R 与最大回落均不是账户收益或账户回撤。</p>
      <div className="metric-grid compact-grid">
        <MetricCard label="已结算信号" value={String(metrics.reviewedSignals)} />
        <MetricCard label="理论止盈次数" value={String(metrics.wins)} tone="positive" />
        <MetricCard label="理论止损次数" value={String(metrics.losses)} tone="warning" />
        <MetricCard label="参考胜率" value={formatPercent(metrics.winRate)} />
        <MetricCard label="累计理论 R" value={formatR(metrics.cumulativeR)} tone={metrics.cumulativeR !== null && metrics.cumulativeR >= 0 ? "positive" : "warning"} />
        <MetricCard label="平均理论 R" value={formatR(metrics.averageR)} />
        <MetricCard label="理论盈利因子" value={metrics.profitFactor === Number.POSITIVE_INFINITY ? "∞" : formatNumber(metrics.profitFactor)} />
        <MetricCard label="理论最大回落 R" value={formatR(metrics.maxDrawdownR)} detail="同一退出分钟合并" tone="warning" />
      </div>
    </>
  );
}

export function ReviewStateSummary(props: Readonly<{ total: number; counts: Readonly<Record<import("@/lib/dashboard/types").DashboardReviewStatus, number>> }>) {
  return <p className="section-note">已发送 {props.total} 条：{Object.entries(props.counts).map(([status, count]) => `${reviewStatusLabel(status as import("@/lib/dashboard/types").DashboardReviewStatus)} ${count}`).join(" · ")}。未完成样本不推算收益。</p>;
}

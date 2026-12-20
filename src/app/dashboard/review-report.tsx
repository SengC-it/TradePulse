import Link from "next/link";
import type { DashboardOverview } from "@/lib/dashboard/types";
import { directionLabel, formatDateTime, formatPercent, formatR } from "@/lib/dashboard/presenters";
import { ReviewMetricGrid, ReviewStateSummary } from "./dashboard-ui";

export function ReviewReport({ overview, compact = false }: { overview: DashboardOverview; compact?: boolean }) {
  const { report } = overview;
  const all = report.groups[0]!;
  const groups = compact ? report.groups.filter(g => g.month === "全部") : report.groups;
  return <>
    <p className="report-note">{report.strategy} · {report.review} · 复盘覆盖至 {formatDateTime(overview.lastReviewThrough)}（北京时间）<br />
      已发 {overview.totalSentAdvisories} 条，纳入 {report.total} 条，独立前向封存 {report.sealed} 条，其他版本或时间不明 {report.excluded} 条。
      {report.locked && "封存期内不展示中期经济检验。"}
    </p>
    <div className="table-wrap">
      <table className="data-table responsive-table">
        <thead><tr>
          <th>信号月 UTC / 方向</th><th>已发</th><th>已结算</th><th>未触及</th><th>未成熟</th><th>未知</th><th>歧义</th>
          <th>10 bp 均值 / 最大回落</th><th>15 bp 均值 / 最大回落</th>
        </tr></thead>
        <tbody>{groups.map(g => <tr key={g.month + "/" + g.direction}>
          <td data-label="信号月 UTC / 方向" className="strong-cell">{g.month === "全部" ? "全期" : g.month} · {g.direction === "全部" ? "全方向" : directionLabel(g.direction as "LONG" | "SHORT" | "UNKNOWN")}</td>
          <td data-label="已发">{g.total}</td><td data-label="已结算">{g.settled}</td>
          <td data-label="未触及">{g.noEntry}</td><td data-label="未成熟">{g.immature}</td>
          <td data-label="未知">{g.unknown}</td><td data-label="歧义">{g.ambiguous}</td>
          <td data-label="10 bp 均值 / 最大回落">{formatR(g.base.averageR)} / {formatR(g.base.maxDrawdownR)}</td>
          <td data-label="15 bp 均值 / 最大回落">{formatR(g.stress.averageR)} / {formatR(g.stress.maxDrawdownR)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p className="report-note">理论触价只统计 TP / SL。按进出参考价各扣 10 或 15 bp，未计资金费和人工延迟。回落按退出分钟合并，不含浮亏。缺数显示 —。不同分组不能相加。</p>
    {compact ? <Link className="report-link" href="/dashboard/performance">查看各月、重叠与样本口径</Link> : <>
      <p className="report-note">未触及指参考期结束仍未触及进场价。未成熟包括等待复盘、等待触价或仍在观察。未知包括缺失复盘和无效结果。歧义保留原状态。{all.missingSnapshots} 条缺历史快照。</p>
      <p className="report-note">止损开盘穿越 {all.crossed} 条，另有 {all.missingGap} 条止损缺开盘诊断。穿越可能增加成本，触价不保证成交。延迟观察按独立协议评估，人工反馈仅记录自愿判断。</p>
      <details>
        <summary>理论触价明细与未扣成本的复合指数</summary>
        <ReviewStateSummary total={report.total} counts={report.counts} />
        <ReviewMetricGrid metrics={report.metrics} />
        <p className="report-note">逐笔连乘会重复计入同时段信号。已结算周期最多同分钟重叠 {report.peak ?? "未知"} 个，未计仓位、成本和资金占用，不能解释为账户收益。</p>
        <p>理论复合指数涨跌　{report.index.status === "AVAILABLE" ? formatPercent(report.index.rate) : "—"}</p>
        <p>累计理论净 R　每边 10 bp {formatR(all.base.cumulativeR)}　每边 15 bp {formatR(all.stress.cumulativeR)}</p>
      </details>
    </>}
  </>;
}

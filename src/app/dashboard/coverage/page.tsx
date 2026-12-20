import Link from "next/link";
import { getCoverage } from "@/lib/dashboard/queries";
import { formatDateTime } from "@/lib/dashboard/presenters";
import type { ScanEvidence, ReviewEvidence } from "@/lib/scanning/coverage";
import { EmptyState, MetricCard, PageHeader, Pagination, StatusBadge } from "../dashboard-ui";

const reasons: Record<string, string> = {
  MISSING: "缺少运行记录", RUNNING: "尚未完成", PARTIAL: "部分完成", FAILED: "执行失败",
  ABANDONED: "执行租约已过期", SLOT_MISMATCH: "执行时段错位", INVALID_EVALUATIONS: "十项评估不完整或无效",
  STALE_PENDING: "投递租约已过期", PENDING: "等待投递", UNKNOWN: "投递结果未知",
  FAILED_DELIVERY: "投递失败", DELIVERY_MISMATCH: "候选与投递证据不符", SCAN_MISMATCH: "扫描摘要不符",
  MISSING_WATERMARK: "缺少覆盖时间", STALE_WATERMARK: "覆盖时间不足", LATE: "迟到后完成",
  UNCONFIRMED: "暂不能核实",
};

function Result({ row }: { row: ScanEvidence | ReviewEvidence }) {
  const error = row.error_code && /^[A-Z0-9_]{1,80}$/.test(row.error_code) ? row.error_code : null;
  return <span>
    <StatusBadge tone={row.issue ? "warning" : "neutral"}>{row.issue ? reasons[row.issue] ?? "待核实" : "已核实"}</StatusBadge>
    {error && <><br />{error}</>}
  </span>;
}

export default async function CoveragePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const { scans, reviews } = await getCoverage();
  const issues = scans.filter(row => row.issue);
  const reviewIssues = reviews.filter(row => row.issue);
  const showAll = params.mode === "all";
  const rows = showAll ? scans : issues;
  const daily = showAll ? reviews : reviewIssues;
  const pageCount = Math.ceil(rows.length / 24);
  const requested = Number(params.page);
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, pageCount || 1) : 1;
  return <>
    <PageHeader eyebrow="TradePulse / 运行对账" title="近 31 天运行对账"
      description="按独立计划逐项核实。以下均为北京时间（UTC+8）。历史异常不会补发提醒。" />
    <section className="dashboard-section">
      <div className="metric-grid compact-grid">
        <MetricCard label="已核实完整小时" value={String(744 - issues.length) + " / 744"} />
        <MetricCard label="扫描待查" value={String(issues.length)} tone={issues.length ? "warning" : "neutral"} />
        <MetricCard label="按时且覆盖已核实" value={String(31 - reviewIssues.length) + " / 31"} />
        <MetricCard label="复盘待查或迟到" value={String(reviewIssues.length)} tone={reviewIssues.length ? "warning" : "neutral"} />
      </div>
      <p className="report-note">小时扫描核对五币双向、策略版本、交易所时间、正式候选与邮件去向。日复盘在 00:30 后纳入，旧记录缺覆盖时间时保留未知。</p>
      <Link className="report-link" prefetch={false} href={showAll ? "/dashboard/coverage" : "/dashboard/coverage?mode=all"}>
        {showAll ? "仅看异常" : "查看全部时段"}
      </Link>
    </section>
    <section className="dashboard-section">
      <h2>小时扫描</h2>
      <p className="report-note">每小时第 5 分钟计划扫描。尝试数包含接管。邮件接受时间按候选列出，同批合并时可相同，不表示已读。</p>
      {!rows.length ? <EmptyState title="744 个完整小时均已核实" /> : <div className="table-wrap">
        <table className="data-table responsive-table">
          <thead><tr><th>计划</th><th>核对结果</th><th>尝试</th><th>最后开始</th><th>交易所时间</th><th>结束</th>
            <th>评估 / 正式</th><th>登记 / 已发</th><th>失败 / 待发 / 未知</th><th>邮件接受时间</th></tr></thead>
          <tbody>{rows.slice((page - 1) * 24, page * 24).map(row => <tr key={row.slot}>
            <td data-label="计划">{formatDateTime(row.planned)}</td><td data-label="核对结果"><Result row={row} /></td>
            <td data-label="尝试">{row.attempts ?? "—"}</td><td data-label="最后开始">{formatDateTime(row.started)}</td>
            <td data-label="交易所时间">{formatDateTime(row.observed)}</td><td data-label="结束">{formatDateTime(row.completed)}</td>
            <td data-label="评估 / 正式">{row.evaluations ? row.evaluations + " / " + row.formal_candidates : "未知"}</td>
            <td data-label="登记 / 已发">{row.scan_status === "MISSING" ? "—" : row.registered + " / " + row.sent}</td>
            <td data-label="失败 / 待发 / 未知">{row.scan_status === "MISSING" ? "—" : [row.failed, row.pending, row.uncertain].join(" / ")}</td>
            <td data-label="邮件接受时间"><span>{row.accepted_at?.length ?
              row.accepted_at.map((at, i) => <span key={i}>{i > 0 && <br />}{formatDateTime(at)}</span>) : "—"}</span></td>
          </tr>)}</tbody>
        </table>
      </div>}
      <Pagination page={page} pageCount={pageCount} query={{ mode: showAll ? "all" : undefined }} />
    </section>
    <section className="dashboard-section">
      <h2>每日复盘</h2>
      {!daily.length ? <EmptyState title="31 次到期复盘均已核实" /> : <div className="table-wrap">
        <table className="data-table responsive-table">
          <thead><tr><th>计划</th><th>核对结果</th><th>尝试</th><th>最后开始</th><th>结束</th><th>行情覆盖至</th></tr></thead>
          <tbody>{daily.map(row => <tr key={row.review_key}>
            <td data-label="计划">{formatDateTime(row.planned)}</td><td data-label="核对结果"><Result row={row} /></td>
            <td data-label="尝试">{row.attempts ?? "—"}</td><td data-label="最后开始">{formatDateTime(row.started)}</td>
            <td data-label="结束">{formatDateTime(row.completed)}</td><td data-label="行情覆盖至">{formatDateTime(row.coverage_through)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </section>
  </>;
}

import { getReviews } from "@/lib/dashboard/queries";
import { AdvisoryTable, EmptyState, PageHeader, Pagination } from "../dashboard-ui";

export default async function ReviewsPage({ searchParams }: Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  const requested = (await searchParams).page;
  const page = await getReviews(Number(Array.isArray(requested) ? requested[0] : requested));
  return (
    <>
      <PageHeader eyebrow="TradePulse / 复盘" title="信号复盘" description="北京时间（UTC+8）。日复盘只记录理论触价。参考到期不要求平仓。" />
      <section className="panel-card table-card">
        <div className="section-heading"><div><p className="eyebrow">复盘队列</p><h2>已发送信号</h2></div><span className="section-note">共 {page.total} 条 · 每页 {page.pageSize} 条</span></div>
        <p className="section-note">触价不保证成交。开盘穿越仅列距离，保留原理论 R。延迟观察与自愿反馈各自独立。</p>
        {page.rows.length > 0 ? <AdvisoryTable rows={page.rows} review /> : <EmptyState title="暂无已发送信号" detail="没有符合本页范围的已发送记录。" />}
        <Pagination page={page.page} pageCount={page.pageCount} />
      </section>
      <div className="safety-note"><strong>复盘边界</strong><span>往返成本按原进场价每边 10 / 15 bp 估算。1R 为进场到止损的价差。规则匹配度不代表胜率。</span></div>
    </>
  );
}

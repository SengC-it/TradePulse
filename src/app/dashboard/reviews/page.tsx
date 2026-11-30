import { getReviews } from "@/lib/dashboard/queries";
import { AdvisoryTable, EmptyState, PageHeader, Pagination } from "../dashboard-ui";

export default async function ReviewsPage({ searchParams }: Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  const requested = (await searchParams).page;
  const page = await getReviews(Number(Array.isArray(requested) ? requested[0] : requested));
  return (
    <>
      <PageHeader eyebrow="TradePulse / 复盘" title="信号复盘" description="仅基于已发送的正式提醒与独立复盘账本展示状态，不从当前价格推算结果。" />
      <section className="panel-card table-card">
        <div className="section-heading"><div><p className="eyebrow">复盘队列</p><h2>已发送信号</h2></div><span className="section-note">共 {page.total} 条 · 每页 {page.pageSize} 条</span></div>
        <p className="section-note">只有 TP / SL 会进入表现统计；待首次复盘、待入场、观察中、未入场失效和结果不确定均不推算 R。</p>
        {page.rows.length > 0 ? <AdvisoryTable rows={page.rows} review /> : <EmptyState title="暂无已发送信号" detail="没有符合本页范围的已发送记录。" />}
        <Pagination page={page.page} pageCount={page.pageCount} />
      </section>
      <div className="safety-note"><strong>复盘边界</strong><span>复盘只读取 tp_advisory_reviews，不使用 legacy tp_signal_results，也不把未验证结果换算为 USDT 盈亏。</span></div>
    </>
  );
}

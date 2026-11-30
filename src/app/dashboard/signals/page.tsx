import { getSignalAdvisories } from "@/lib/dashboard/queries";
import { AdvisoryTable, EmptyState, PageHeader, Pagination } from "../dashboard-ui";

export default async function SignalsPage({ searchParams }: Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  const requested = (await searchParams).page;
  const page = await getSignalAdvisories(Number(Array.isArray(requested) ? requested[0] : requested));
  return (
    <>
      <PageHeader eyebrow="TradePulse / 发送" title="信号发送" description="以 tp_signal_advisories 为生产事实源，查看提醒发送状态与信号参数。" />
      <section className="panel-card table-card">
        <div className="section-heading"><div><p className="eyebrow">提醒登记</p><h2>发送记录</h2></div><span className="section-note">共 {page.total} 条 · 每页 {page.pageSize} 条</span></div>
        {page.rows.length > 0 ? <AdvisoryTable rows={page.rows} /> : <EmptyState title="暂无信号发送记录" detail="没有符合本页范围的记录；NO_SIGNAL 不会发送邮件。" />}
        <Pagination page={page.page} pageCount={page.pageCount} />
      </section>
      <div className="safety-note"><strong>隐私保护</strong><span>页面不会显示 SMTP 配置、完整收件邮箱、email message id、CRON_SECRET 或异常堆栈。</span></div>
    </>
  );
}

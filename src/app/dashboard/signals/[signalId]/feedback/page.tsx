import { notFound } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getDashboardAccess } from "@/lib/dashboard/access";
import { directionLabel, formatDateTime, hasFeedbackConflict } from "@/lib/dashboard/presenters";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

const labels = { SEEN: "看到提醒", ADOPTED: "采用", SKIPPED: "跳过" } as const;
const reasons = { PRICE_MOVED: "参考价格已变化", RELATED_SIGNAL: "已有同向提醒", TIMING: "时机不合适", OTHER: "其他" } as const;

async function loadSent(signalId: string) {
  const access = await getDashboardAccess();
  if (!access.authorized || !access.userId || !/^[a-f0-9]{64}$/.test(signalId)) notFound();
  const client = createSupabaseAdminClient();
  const { data, error } = await client.from("tp_signal_advisories").select("symbol,direction,sent_at")
    .eq("signal_id", signalId).eq("delivery_status", "SENT").maybeSingle();
  if (error) throw new Error("提醒读取失败");
  if (!data) notFound();
  return { client, userId: access.userId, alert: data };
}

export default async function FeedbackPage({ params }: { params: Promise<{signalId: string}> }) {
  const { signalId } = await params;
  const { client, userId, alert } = await loadSent(signalId);
  const { data, error } = await client.from("tp_advisory_feedback").select("event,reason,recorded_at")
    .eq("user_id", userId).eq("signal_id", signalId).order("recorded_at");
  if (error) throw new Error("人工反馈读取失败");
  async function record(form: FormData) {
    "use server";
    const { client, userId } = await loadSent(signalId);
    const event = String(form.get("event")), reason = String(form.get("reason") || "");
    if (!Object.hasOwn(labels, event) || (reason && !Object.hasOwn(reasons, reason))) throw new Error("反馈选项无效");
    const { error } = await client.from("tp_advisory_feedback").insert({ signal_id: signalId, user_id: userId, event, reason: reason || null });
    if (error && error.code !== "23505") throw new Error("人工反馈保存失败");
    revalidatePath("/dashboard/signals/" + signalId + "/feedback");
  }
  return <section className="panel-card">
    <h1>{alert.symbol} · {directionLabel(alert.direction)}提醒反馈</h1>
    <p>发送于 {formatDateTime(alert.sent_at)}（北京时间）。自愿反馈按提交时间记录，不能证明实际交易或收益。</p>
    {hasFeedbackConflict(data ?? []) && <p role="alert">反馈冲突，采用和跳过均有记录。保留两项，不推断最终决定。</p>}
    <ul>{data?.map(row => <li key={row.event}>{labels[row.event as keyof typeof labels]} · {formatDateTime(row.recorded_at)} {reasons[row.reason as keyof typeof reasons]}</li>)}</ul>
    <form action={record}><label>原因（可选） <select name="reason"><option value="">请选择</option>{Object.entries(reasons).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      {Object.entries(labels).map(([k,v]) => <button key={k} name="event" value={k} disabled={data?.some(row => row.event === k)}>{v}</button>)}</form>
  </section>;
}

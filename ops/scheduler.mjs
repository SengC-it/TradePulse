const origin = "https://tradepulse-coral.vercel.app";

export async function runScheduled(event, env, request = fetch) {
  const review = event.cron === "15 16 * * *";
  if (!review && !["5 * * * *", "10 * * * *"].includes(event.cron)) throw new Error("UNKNOWN_SCHEDULE");
  if (!env.CRON_SECRET) throw new Error("MISSING_CRON_SECRET");
  const job = review ? "signal-review" : "signal-advisory";
  const slot = new Date(event.scheduledTime).toISOString();
  const response = await request(origin + "/api/cron/" + job, {
    method: review ? "POST" : "GET", redirect: "manual",
    headers: { Authorization: "Bearer " + env.CRON_SECRET },
    signal: AbortSignal.timeout(120_000),
  });
  const result = await response.json().catch(() => ({}));
  const allowed = review ? ["SUCCEEDED", "SKIPPED"] : ["SUCCESS", "NO_SIGNAL", "SKIPPED"];
  const ok = response.ok && allowed.includes(result?.outcome)
    && !result.errors?.length && (result.outcome !== "NO_SIGNAL" || result.dataFreshness === "FRESH");
  console.log(JSON.stringify({ job, slot, http: response.status, ok }));
  if (!ok) throw new Error("ORIGIN_JOB_UNCONFIRMED");
}
const scheduler = { scheduled: (event, env) => runScheduled(event, env) };
export default scheduler;

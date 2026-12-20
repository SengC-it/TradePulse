const origin = "https://tradepulse-coral.vercel.app";

export async function runScheduled(event, env, request = fetch) {
  // Accept prior single-minute triggers while Cloudflare propagates the grouped schedules.
  const review = ["15,27 16 * * *", "15 16 * * *", "27 16 * * *"].includes(event.cron);
  if (!review && !["5,10,22 * * * *", "5 * * * *", "10 * * * *", "22 * * * *"].includes(event.cron)) {
    throw new Error("UNKNOWN_SCHEDULE");
  }
  if (!env.CRON_SECRET) throw new Error("MISSING_CRON_SECRET");
  const time = new Date(event.scheduledTime);
  const minutes = event.cron.split(" ")[0].split(",").map(Number);
  if (!Number.isSafeInteger(event.scheduledTime) || !minutes.includes(time.getUTCMinutes())
      || (review && time.getUTCHours() !== 16)) throw new Error("INVALID_SCHEDULE_SLOT");

  const job = review ? "signal-review" : "signal-advisory";
  const slot = time.toISOString();
  const expectedKey = review ? "daily-review:" + new Date(event.scheduledTime + 8 * 3600000).toISOString().slice(0, 10)
    : "hourly-1h:" + slot.slice(0, 13) + ":00:00.000Z";
  const log = { job, slot, expectedKey, started: new Date().toISOString(), http: null, ok: false, pending: false };
  try {
    const response = await request(origin + "/api/cron/" + job, {
      method: review ? "POST" : "GET", redirect: "manual",
      headers: { Authorization: "Bearer " + env.CRON_SECRET, "X-TradePulse-Scheduled": slot },
      signal: AbortSignal.timeout(120_000),
    });
    log.http = response.status;
    const result = await response.json().catch(() => null);
    log.pending = result?.outcome === "SKIPPED" && result.skipReason === "SKIP_IN_PROGRESS";
    const confirmed = result?.outcome === "SKIPPED" ? result.skipReason === "SKIP_COMPLETED"
      : review ? result?.outcome === "SUCCEEDED" && result.ok === true
      : ["SUCCESS", "NO_SIGNAL"].includes(result?.outcome) && result.dataFreshness === "FRESH";
    log.ok = response.ok && confirmed && result.runKey === expectedKey
      && Array.isArray(result.errors) && result.errors.length === 0;
    if (!log.ok) throw new Error("ORIGIN_JOB_UNCONFIRMED");
  } finally {
    console.log(JSON.stringify({ ...log, finished: new Date().toISOString() }));
  }
}

const scheduler = { scheduled: (event, env) => runScheduled(event, env) };
export default scheduler;

import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { runScheduled } from "../ops/scheduler.mjs";

const event = {cron:"5 * * * *",scheduledTime:300000};
it.each([[401,{}],[503,{outcome:"PARTIAL"}],[200,{outcome:"NO_SIGNAL",dataFreshness:"NO_SIGNAL"}],[200,{outcome:"NO_SIGNAL",errors:["DB_FAILURE"]}]])("rejects unconfirmed scans",async(status,body)=>{
  await expect(runScheduled(event,{CRON_SECRET:"fixture"},async()=>Response.json(body,{status}))).rejects.toThrow("ORIGIN_JOB_UNCONFIRMED");
});
it("routes the daily review separately and propagates a timeout",async()=>{
 const request=vi.fn(async()=>Response.json({outcome:"SUCCEEDED",ok:true,runKey:"daily-review:1970-01-02",errors:[]}));
 await runScheduled({scheduledTime:Date.parse("1970-01-01T16:15Z"),cron:"15 16 * * *"},{CRON_SECRET:"fixture"},request);
 expect(request.mock.calls[0][0]).toMatch(/signal-review$/);
 expect(request.mock.calls[0][1].method).toBe("POST");
 expect(request.mock.calls[0][1].redirect).toBe("manual");
 await expect(runScheduled(event,{CRON_SECRET:"fixture"},async()=>new Response(null,{status:307}))).rejects.toThrow("ORIGIN_JOB_UNCONFIRMED");
 await expect(runScheduled(event,{CRON_SECRET:"fixture"},async()=>{throw new Error("timeout");})).rejects.toThrow("timeout");
});

it("checks every UTC trigger against the proper same-hour and Shanghai daily key", async () => {
  const { triggers } = JSON.parse(readFileSync("ops/wrangler.json", "utf8"));
  expect(triggers.crons).toEqual(["5,10,22 * * * *", "15,27 16 * * *"]);
  for (const cron of triggers.crons) for (const min of cron.split(" ")[0].split(",").map(Number)) {
    const scheduledTime = Date.UTC(2026, 9, 18, 16, min);
    const daily = cron.includes(" 16 ");
    const runKey = daily ? "daily-review:2026-10-19" : "hourly-1h:2026-10-18T16:00:00.000Z";
    const response = { runKey, outcome: "SKIPPED", errors: [], skipReason: "SKIP_COMPLETED" };
    const request = vi.fn(async () => Response.json(response));
    await runScheduled({ cron, scheduledTime }, { CRON_SECRET: "fake" }, request);
    expect(request.mock.calls[0][1].headers["X-TradePulse-Scheduled"]).toBe(new Date(scheduledTime).toISOString());
    expect(request.mock.calls[0][1].method).toBe(daily ? "POST" : "GET");
    for (const body of [{ ...response, skipReason: "SKIP_IN_PROGRESS" }, { ...response, skipReason: null },
      { ...response, runKey: "wrong" }, { ...response, errors: ["PENDING"] }]) {
      await expect(runScheduled({ cron, scheduledTime }, { CRON_SECRET: "fake" }, async () => Response.json(body)))
        .rejects.toThrow("ORIGIN_JOB_UNCONFIRMED");
    }
  }
});

it("preserves old single-minute events during propagation and rejects other minutes and hours", async () => {
  const request = vi.fn(async () => Response.json({ outcome: "SKIPPED", skipReason: "SKIP_COMPLETED",
    runKey: "hourly-1h:1970-01-01T00:00:00.000Z", errors: [] }));
  for (const minute of [5, 10, 22]) {
    await runScheduled({ cron: minute + " * * * *", scheduledTime: minute * 60000 }, { CRON_SECRET: "fixture" }, request);
  }
  for (const [cron, hour, minute] of [["5,10,22 * * * *", 8, 15], ["15,27 16 * * *", 15, 27], ["15,27 16 * * *", 16, 22]]) {
    await expect(runScheduled({ cron, scheduledTime: Date.UTC(2026, 9, 18, hour, minute) },
      { CRON_SECRET: "fixture" }, request)).rejects.toThrow("INVALID_SCHEDULE_SLOT");
  }
  await expect(runScheduled({ ...event, cron: "5,10,20 * * * *" }, { CRON_SECRET: "fixture" }, request))
    .rejects.toThrow("UNKNOWN_SCHEDULE");
  expect(request).toHaveBeenCalledTimes(3);
});

it("does not invoke a mismatched trigger and logs failed attempts without credentials", async () => {
  const request = vi.fn();
  await expect(runScheduled({ ...event, scheduledTime: 0 }, { CRON_SECRET: "fixture" }, request)).rejects.toThrow("INVALID_SCHEDULE_SLOT");
  await expect(runScheduled(event, {}, request)).rejects.toThrow("MISSING_CRON_SECRET");
  expect(request).not.toHaveBeenCalled();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(runScheduled(event, { CRON_SECRET: "fixture" }, async () => { throw new Error("timeout"); })).rejects.toThrow("timeout");
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ ok: false, pending: false, http: null });
    expect(log.mock.calls[0][0]).not.toContain("fixture");
  } finally { log.mockRestore(); }
});

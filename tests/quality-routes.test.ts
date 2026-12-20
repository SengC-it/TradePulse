import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as scan } from "@/app/api/cron/signal-advisory/route";
import { POST as review } from "@/app/api/cron/signal-review/route";

const calls = vi.hoisted(() => ({ scan: vi.fn(), review: vi.fn(), create: vi.fn() }));
vi.mock("@/lib/signal-advisory", () => ({
  runSignalAdvisoryScan: calls.scan, createDefaultSignalAdvisoryScanDependencies: calls.create,
}));
vi.mock("@/lib/signal-review", () => ({
  runDailySignalReview: calls.review, createDefaultSignalReviewRunDependencies: calls.create,
}));

const now = "2026-10-18T16:27:10.000Z";
function request(scheduled?: string, authorized = true) {
  const headers = new Headers();
  if (authorized) headers.set("Authorization", "Bearer test-only");
  if (scheduled !== undefined) headers.set("X-TradePulse-Scheduled", scheduled);
  return new Request("https://test.invalid", { headers });
}

describe("authenticated scheduler-to-origin clock contract", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "test-only");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  it.each([false, true])("authenticates before reading headers or invoking a runner (daily %s)", async daily => {
    const run = daily ? review : scan;
    expect((await run(request("invalid", false))).status).toBe(401);
    for (const slot of ["invalid", "2026-10-18T15:05:00.000Z", "2026-10-18T16:58:00.000Z",
      "2026-10-18T16:55:00.000Z", "2026-10-18T16:04:00.000Z",
      daily ? "2026-10-18T16:22:00.000Z" : "2026-10-18T16:27:00.000Z"]) {
      expect((await run(request(slot))).status).toBe(409);
    }
    expect(calls.create).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves the requested slot on recovery and distinguishes running from complete (%s)", async daily => {
    const run = daily ? review : scan;
    const handler = daily ? calls.review : calls.scan;
    const slot = daily ? "2026-10-18T16:27:00.000Z" : "2026-10-18T16:22:00.000Z";
    handler.mockResolvedValueOnce({ outcome: "SKIPPED", skipReason: "SKIP_IN_PROGRESS" });
    const pending = await run(request(slot));
    expect(pending.status).toBe(202);
    expect(pending.headers.get("Cache-Control")).toBe("no-store");
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ scheduledFor: new Date(slot) }));
    handler.mockResolvedValueOnce({ outcome: "SKIPPED", skipReason: "SKIP_COMPLETED" });
    expect((await run(request(slot))).status).toBe(200);
    handler.mockResolvedValueOnce({ outcome: "PARTIAL" });
    expect((await run(request())).status).toBe(503);
    expect(handler.mock.calls.at(-1)?.[0]).not.toHaveProperty("scheduledFor");
    handler.mockRejectedValueOnce(new Error("sensitive database details"));
    const failed = await run(request(slot));
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("sensitive");
  });
});

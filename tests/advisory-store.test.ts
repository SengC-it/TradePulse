import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { SupabaseSignalAdvisoryStore } from "@/lib/signal-advisory/store";
import { SupabaseSignalReviewStore } from "@/lib/signal-review/store";
import { DAILY_REVIEW_VERSION, type ReviewAdvisory } from "@/lib/signal-review/types";
import { createHealthPayload } from "@/lib/health";

function setup(body: unknown = [], status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const client = createClient("https://sq-test.invalid", "test-key-not-a-credential", {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch },
  });
  return { store: new SupabaseSignalAdvisoryStore(client), review: new SupabaseSignalReviewStore(client), fetch };
}

describe("fenced advisory persistence HTTP contract", () => {
  it("detects missing slots, incomplete directions, old reviews and uncertain deliveries", async () => {
    const { store, fetch } = setup();
    const now = Date.parse("2026-12-12T16:31:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const slots = Array.from({ length: 24 }, (_, i) => ({
        slot: new Date(now - 31 * 60000 - i * 3600000).toISOString(),
        scan_status: "SUCCEEDED", evaluations: 10, issue: null as string | null,
      }));
      fetch.mockImplementation(async (url, init) => {
        if (init?.method === "HEAD") return new Response(null, { headers: { "content-range": "*/0" } });
        if (String(url).includes("/rpc/tp_review_coverage")) return Response.json([{
          planned: "2026-12-12T16:15Z", review_status: "SUCCEEDED", issue: null,
          coverage_through: "2026-12-12T16:14:59.999Z", completed: "2026-12-12T16:16Z",
        }]);
        return Response.json(String(url).includes("/rpc/tp_scan_coverage") ? slots : [{
          completed_at: "2026-12-12T16:16:00Z", coverage_through: "2026-12-12T16:14:59.999Z", event_time: "2026-08-26T00:00:00Z", error_code: "SMTP_DELIVERY_FAILED",
        }]);
      });
      const advisory = await store.getHealth();
      const status = (overrides = {}) => createHealthPayload({ environment: "production", version: "test",
        databaseConfigured: true, advisory: { ...advisory, ...overrides } }).status;
      expect(status()).toBe("ok");
      expect(status({ recentUnknown: 1 })).toBe("degraded");
      expect(status({ lastReview: "2026-12-11T16:15:00Z" })).toBe("degraded");
      slots.pop();
      slots[0]!.issue = "INVALID_EVALUATIONS";
      expect(status({ stalePending: 1 })).toBe("degraded");
      expect(status({ lastReviewThrough: null })).toBe("degraded");
      expect((await store.getHealth()).incompleteHours).toBe(2);
    } finally { clock.mockRestore(); }
  });

  it("keeps active and since-review counts distinct and never invents a watermark", async () => {
    const context = { through: "2025-10-18T16:14:59Z", counts: { BTCUSDTLONG: { active: 2, recent: 1 } } };
    const { store, fetch } = setup(context);
    expect(await store.alertContext("2025-10-18T23:00Z")).toEqual(context);
    expect(String(fetch.mock.calls[0]![0])).toContain("/rpc/tp_alert_context");
    fetch.mockImplementation(async () => Response.json({ through: null, counts: {} }));
    expect(await store.alertContext("2025-10-18T23:00Z")).toBeUndefined();
  });

  it("rejects empty completion and delivery writes, using execution and status predicates", async () => {
    const { store, fetch } = setup();
    await expect(store.completeScanRun({ scanId: "scan", executionToken: "owner", status: "SUCCEEDED", symbolsRequested: 5, symbolsCompleted: 5, signalsGenerated: 0, signalsSent: 0, signalsSkipped: 0, completedAt: "2026-10-18T00:06Z" })).rejects.toThrow("SCAN_OWNERSHIP_LOST");
    const url = new URL(String(fetch.mock.calls[0]![0]));
    expect(url.searchParams.get("execution_token")).toBe("eq.owner");
    expect(url.searchParams.get("status")).toBe("eq.RUNNING");
    expect(url.searchParams.get("lease_expires_at")).toBe("gt.2026-10-18T00:06Z");
    await expect(store.markSignalSent({ signalId: "signal", executionToken: "owner", sentAt: "2026-10-18T00:06Z", emailMessageId: "<id>" })).rejects.toThrow("DELIVERY_OWNERSHIP_LOST");
    const sent = new URL(String(fetch.mock.calls[1]![0]));
    expect(sent.pathname).toContain("/rpc/tp_confirm_delivery");
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({
      p_signal_id: "signal", p_token: "owner", p_sent_at: "2026-10-18T00:06Z", p_message_id: "<id>",
    });
    await expect(store.markSignalFailed({ signalId: "signal", executionToken: "owner", failedAt: "2026-10-18T00:06Z", failureReason: "SMTP_AUTH_FAILED" })).rejects.toThrow("DELIVERY_OWNERSHIP_LOST");
    expect(new URL(String(fetch.mock.calls[2]![0])).searchParams.get("delivery_status")).toBe("eq.PENDING");
  });

  it("never downgrades SENT or another owner to UNKNOWN", async () => {
    const { store, fetch } = setup();
    await store.markSignalUnknown({ signalId: "signal", executionToken: "owner", failureReason: "SMTP_DELIVERY_UNKNOWN" });
    const url = new URL(String(fetch.mock.calls[0]![0]));
    expect(url.searchParams.get("delivery_status")).toBe("eq.PENDING");
    expect(url.searchParams.get("delivery_token")).toBe("eq.owner");
  });

  it("passes the execution token and time to the atomic delivery-start RPC", async () => {
    const { store, fetch } = setup(false);
    expect(await store.startSignalDelivery({ signalId: "signal", scanId: "scan", executionToken: "owner", now: "2026-10-18T00:06Z" })).toBe(false);
    expect(String(fetch.mock.calls[0]![0])).toContain("/rpc/tp_start_advisory_delivery");
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({ p_signal_id: "signal", p_scan_id: "scan", p_token: "owner", p_now: "2026-10-18T00:06Z" });
  });

  it("recovers only expired started deliveries before claiming a new scan with its returned token", async () => {
    const { store, fetch } = setup();
    fetch.mockImplementation(async (url, init) => {
      if (String(url).includes("/rpc/")) {
        const input = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ action: "RUN", scanId: "scan", executionToken: input.p_token }));
      }
      return new Response("[]");
    });
    const begin = await store.beginScanRun({ runKey: "hourly-1h:test", scheduledFor: "2026-10-18T00:05Z", now: "2026-10-18T00:05Z" });
    expect(begin).toMatchObject({ action: "RUN", scanId: "scan" });
    const recovery = new URL(String(fetch.mock.calls[0]![0]));
    expect(recovery.searchParams.get("delivery_status")).toBe("eq.PENDING");
    expect(recovery.searchParams.get("delivery_started_at")).toBe("not.is.null");
    expect(recovery.searchParams.get("delivery_lease_expires_at")).toBe("lte.2026-10-18T00:05Z");
    expect(String(fetch.mock.calls[1]![0])).toContain("/rpc/tp_begin_advisory_scan");
  });

  it("inserts content-addressed evidence without updating an existing snapshot", async () => {
    const { store, fetch } = setup();
    await store.persistStrategySnapshot({ id: "0".repeat(64), strategyVersion: "baseline-001", payload: "{}" });
    const options = fetch.mock.calls[0]![1]!;
    expect(new Headers(options.headers).get("Prefer")).toContain("resolution=ignore-duplicates");
    expect(options.method).toBe("POST");
  });
});

describe("daily review persistence HTTP contract", () => {
  const owner = { runId: "run", attempt: 2 };
  const row: ReviewAdvisory = {
    signalId: "signal", symbol: "BTCUSDT", direction: "LONG", strategyVersion: "baseline-001",
    signalTime: "2026-10-17T23:59:59.999Z", signalValidUntil: "2026-10-18T00:59:59.999Z",
    sentAt: "2026-10-18T00:05Z", suggestedEntryReference: 100, stopLoss: 98, takeProfit: 104,
  };
  it("seeds only the selected IDs in bounded owner-fenced batches", async () => {
    const { review, fetch } = setup();
    const rows = Array.from({ length: 401 }, (_, i) => ({ ...row, signalId: "s" + i }));
    const batches: string[][] = [];
    fetch.mockImplementation(async (url, options) => {
      expect(String(url)).toContain("/rpc/tp_seed_reviews");
      const args = JSON.parse(String(options?.body));
      expect(args).toMatchObject({ p_run_id: "run", p_attempt: 2 });
      batches.push(args.p_ids);
      return Response.json(args.p_ids.length);
    });
    expect(await review.ensureReviewRows(rows, owner)).toBe(401);
    expect(batches.map(b => b.length)).toEqual([200, 200, 1]);
    expect(batches.flat()).toEqual(rows.map(r => r.signalId));
    expect(await review.ensureReviewRows([], owner)).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    await expect(setup(2).review.ensureReviewRows([row], owner)).rejects.toMatchObject({ code: "INVALID_SEED_COUNT" });
  });

  it("treats stale review writes and unconfirmed completions as failures", async () => {
    const { review } = setup(false);
    await expect(review.saveReviewState({
      signalId: "signal", reviewVersion: DAILY_REVIEW_VERSION, status: "WAITING_ENTRY",
      entryCandleTime: null, exitCandleTime: null, exitReference: null, resultR: null,
      lastEvaluatedCandleTime: row.sentAt, reason: null,
    }, "2026-10-18T01:00Z", owner)).rejects.toMatchObject({ code: "REVIEW_WRITE_REJECTED" });
    await expect(review.completeDailyReviewRun({
      ...owner, status: "FAILED", completedAt: "2026-10-18T01:00Z",
      advisoriesConsidered: 1, reviewsCreated: 0, reviewsUpdated: 0, reviewsResolved: 0,
    })).rejects.toMatchObject({ code: "REVIEW_OWNERSHIP_LOST" });
  });

  it.each([
    ["REVIEW_COVERAGE_INCOMPLETE", "REVIEW_COVERAGE_INCOMPLETE"],
    ["REVIEW_OWNERSHIP_LOST", "REVIEW_OWNERSHIP_LOST"],
    ["private row details", "REVIEW_PERSISTENCE_FAILED"],
  ])("only surfaces safe database reasons (%s)", async (message, code) => {
    const { review } = setup({ code: "P0001", message }, 400);
    const error = await review.ensureReviewRows([row], owner).catch(e => e);
    expect(error).toMatchObject({ code });
    expect(error.message).not.toContain("private row");
  });
});

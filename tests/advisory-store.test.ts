import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { SupabaseSignalAdvisoryStore } from "@/lib/signal-advisory/store";
import { createHealthPayload } from "@/lib/health";
import { RESEARCH_SYMBOLS } from "@/lib/config/constants";

function setup(body: unknown = [], status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const client = createClient("https://sq-test.invalid", "test-key-not-a-credential", {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch },
  });
  return { store: new SupabaseSignalAdvisoryStore(client), fetch };
}

describe("fenced advisory persistence HTTP contract", () => {
  it("detects missing slots, incomplete directions, old reviews and uncertain deliveries", async () => {
    const { store, fetch } = setup();
    const now = Date.parse("2026-12-12T16:31:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const slots = Array.from({ length: 24 }, (_, i) => ({
        run_key: "hourly-1h:" + new Date(now - 31 * 60000 - i * 3600000).toISOString(),
        tp_signal_evaluations: RESEARCH_SYMBOLS.flatMap(symbol => ["LONG", "SHORT"].map(direction => ({ symbol, direction }))),
      }));
      fetch.mockImplementation(async (url, init) => {
        if (init?.method === "HEAD") return new Response(null, { headers: { "content-range": "*/0" } });
        return Response.json(String(url).includes("run_key=") ? slots : [{
          completed_at: "2026-12-12T16:16:00Z", event_time: "2026-08-26T00:00:00Z", error_code: "SMTP_DELIVERY_FAILED",
        }]);
      });
      const advisory = await store.getHealth();
      const status = (overrides = {}) => createHealthPayload({ environment: "production", version: "test",
        databaseConfigured: true, advisory: { ...advisory, ...overrides } }).status;
      expect(status()).toBe("ok");
      expect(status({ recentUnknown: 1 })).toBe("degraded");
      expect(status({ lastReview: "2026-12-11T16:15:00Z" })).toBe("degraded");
      slots.pop();
      slots[0]!.tp_signal_evaluations.pop();
      expect((await store.getHealth()).incompleteHours).toBe(2);
    } finally { clock.mockRestore(); }
  });

  it("counts only open reviews by symbol and direction", async () => {
    const { store, fetch } = setup();
    fetch.mockImplementation(async url => {
      expect(new URL(String(url)).searchParams.get("status")).toBe("eq.OPEN");
      return Response.json(["LONG", "SHORT", "LONG"].map(direction => ({
        tp_signal_advisories: { symbol: "BTCUSDT", direction },
      })), { headers: { "content-range": "0-2/3" } });
    });
    expect(await store.openCounts()).toEqual(new Map([["BTCUSDTLONG", 2], ["BTCUSDTSHORT", 1]]));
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
    expect(sent.searchParams.get("delivery_token")).toBe("eq.owner");
    expect(sent.searchParams.get("delivery_status")).toBe("in.(PENDING,SENT)");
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

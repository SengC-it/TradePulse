import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { calculateCompletedCycleReturn, loadCompletedCycleReturn } from "@/lib/signal-advisory/completed-cycle-return";

const AS_OF = "2026-10-24T00:00:00.000Z";
const row = (direction: string, entry: number | string | null, exit: number | string | null) => ({
  exit_reference: exit, tp_signal_advisories: { direction, suggested_entry_reference: entry },
});

describe("completed-cycle theoretical compounded return", () => {
  it("compounds LONG and SHORT price returns instead of adding percentages or R", () => {
    expect(calculateCompletedCycleReturn([row("LONG", 100, 110), row("SHORT", "200", "180")], "baseline-001", AS_OF))
      .toMatchObject({ status: "AVAILABLE", cycles: 2, rate: expect.closeTo(0.21), strategyVersion: "baseline-001", asOf: AS_OF });
    expect(calculateCompletedCycleReturn([row("LONG", 100, 90), row("SHORT", 100, 110)], "baseline-001", AS_OF))
      .toMatchObject({ rate: expect.closeTo(-0.19) });
  });

  it("distinguishes no samples, a flat result, and total loss", () => {
    expect(calculateCompletedCycleReturn([], "baseline-001", AS_OF)).toEqual({ status: "NO_COMPLETED_CYCLES" });
    expect(calculateCompletedCycleReturn([row("LONG", 100, 100)], "baseline-001", AS_OF)).toMatchObject({ rate: 0, cycles: 1 });
    expect(calculateCompletedCycleReturn([row("SHORT", 100, 200), row("LONG", 100, 110)], "baseline-001", AS_OF)).toMatchObject({ rate: -1 });
  });

  it.each([
    row("LONG", 0, 100), row("LONG", null, 100), row("LONG", 100, null),
    row("LONG", "", 100), row("LONG", 100, Number.NaN), row("LONG", 100, Infinity),
    row("invalid", 100, 110), row("SHORT", 100, 201),
  ])("refuses incomplete or invalid completed prices: %j", input => {
    expect(() => calculateCompletedCycleReturn([input], "baseline-001", AS_OF)).toThrow("COMPLETED_CYCLE_RETURN_");
  });

  it("refuses an unrepresentable cumulative result", () => {
    expect(() => calculateCompletedCycleReturn([row("LONG", 1, 1e200), row("LONG", 1, 1e200)], "baseline-001", AS_OF)).toThrow("OVERFLOW");
  });

  it("reads all pages with the real SDK query builder and applies strategy, delivery, review and cutoff filters", async () => {
    const records = Array.from({ length: 1205 }, (_, i) => ({
      signal_id: String(i).padStart(5, "0"), ...row("LONG", 100, 100.01),
    }));
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.pathname).toBe("/rest/v1/tp_advisory_reviews");
      expect(url.searchParams.get("select")).toContain("tp_signal_advisories!inner(direction,suggested_entry_reference)");
      expect(url.searchParams.get("tp_signal_advisories.strategy_version")).toBe("eq.baseline-001");
      expect(url.searchParams.get("tp_signal_advisories.delivery_status")).toBe("eq.SENT");
      expect(url.searchParams.get("review_version")).toBe("eq.daily-review-001");
      expect(url.searchParams.get("status")).toBe("in.(TP,SL)");
      expect(url.searchParams.get("exit_candle_time")).toBe(`lte.${AS_OF}`);
      expect(url.searchParams.get("order")).toBe("exit_candle_time.asc,signal_id.asc");
      expect(new Headers(init?.headers).get("prefer")).toContain("count=exact");
      expect(init?.signal).toBeDefined();
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const page = records.slice(offset, offset + Math.min(127, Number(url.searchParams.get("limit"))));
      return new Response(JSON.stringify(page), { headers: {
        "content-type": "application/json", "content-range": `${offset}-${offset + page.length - 1}/${records.length}`,
      } });
    });
    const client = createClient("https://test.invalid", "test-key", { global: { fetch }, auth: { persistSession: false } });
    const result = await loadCompletedCycleReturn("baseline-001", AS_OF, client);
    expect(result).toMatchObject({ status: "AVAILABLE", cycles: 1205, rate: expect.closeTo(Math.pow(1.0001, 1205) - 1, 10) });
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it("does not convert a database read error into zero performance", async () => {
    const client = createClient("https://test.invalid", "test-key", { global: {
      fetch: async () => new Response(JSON.stringify({ code: "42501", message: "test-only database failure" }), { status: 403 }),
    }, auth: { persistSession: false } });
    await expect(loadCompletedCycleReturn("baseline-001", AS_OF, client)).rejects.toBeDefined();
  });

  it("rejects a truncated read rather than returning partial compounded performance", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(fetch.mock.calls.length === 1 ? [row("LONG", 100, 110)] : []), {
      headers: { "content-type": "application/json", "content-range": "0-0/2" },
    }));
    const client = createClient("https://test.invalid", "test-key", { global: { fetch }, auth: { persistSession: false } });
    await expect(loadCompletedCycleReturn("baseline-001", AS_OF, client)).rejects.toThrow("DATA_READ_INCOMPLETE");
  });
});

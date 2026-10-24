import { DAILY_REVIEW_VERSION } from "../signal-review/types.ts";
import { createSupabaseAdminClient } from "../supabase/admin.ts";
import { readCompleteRange } from "../supabase/read-pages.ts";

export type CompletedCycleReturn =
  | Readonly<{ status: "AVAILABLE"; strategyVersion: string; rate: number; cycles: number; asOf: string }>
  | Readonly<{ status: "NO_COMPLETED_CYCLES" | "UNAVAILABLE" }>;

export type CompletedCycleRow = Readonly<{
  exit_reference: number | string | null;
  tp_signal_advisories: Readonly<{
    direction: string;
    suggested_entry_reference: number | string | null;
  }>;
}>;

// Price-return compounding is a theoretical index, not account or portfolio PnL.
export function calculateCompletedCycleReturn(
  rows: readonly CompletedCycleRow[], strategyVersion: string, asOf: string,
): CompletedCycleReturn {
  if (rows.length === 0) return { status: "NO_COMPLETED_CYCLES" };
  let wealth = 1;
  for (const row of rows) {
    const advisory = row.tp_signal_advisories;
    const entry = Number(advisory?.suggested_entry_reference);
    const exit = Number(row.exit_reference);
    if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(exit) || exit <= 0
      || !["LONG", "SHORT"].includes(advisory?.direction)) {
      throw new Error("COMPLETED_CYCLE_RETURN_INVALID_DATA");
    }
    const rate = (advisory.direction === "LONG" ? exit - entry : entry - exit) / entry;
    if (rate < -1) throw new Error("COMPLETED_CYCLE_RETURN_INVALID_FACTOR");
    wealth *= 1 + rate;
    if (!Number.isFinite(wealth)) throw new Error("COMPLETED_CYCLE_RETURN_OVERFLOW");
  }
  return { status: "AVAILABLE", strategyVersion, rate: wealth - 1, cycles: rows.length, asOf };
}

export async function loadCompletedCycleReturn(
  strategyVersion: string, asOf: string, client = createSupabaseAdminClient(),
): Promise<CompletedCycleReturn> {
  // One deadline covers every page; this optional statistic must not delay an alert indefinitely.
  const signal = AbortSignal.timeout(5_000);
  const { rows } = await readCompleteRange((offset, size) => client
    .from("tp_advisory_reviews")
    .select("signal_id,exit_reference,exit_candle_time,tp_signal_advisories!inner(direction,suggested_entry_reference)", { count: "exact" })
    .eq("review_version", DAILY_REVIEW_VERSION)
    .in("status", ["TP", "SL"])
    .eq("tp_signal_advisories.strategy_version", strategyVersion)
    .eq("tp_signal_advisories.delivery_status", "SENT")
    .lte("exit_candle_time", asOf)
    .order("exit_candle_time").order("signal_id")
    .range(offset, offset + size - 1)
    .abortSignal(signal)
    .returns<CompletedCycleRow[]>());
  return calculateCompletedCycleReturn(rows, strategyVersion, asOf);
}

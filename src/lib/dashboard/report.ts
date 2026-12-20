import { STRATEGY_VERSION } from "../config/constants.ts";
import { calculateCompletedCycleReturn, type CompletedCycleReturn } from "../signal-advisory/completed-cycle-return.ts";
import { DAILY_REVIEW_VERSION } from "../signal-review/types.ts";
import { calculateReviewMetrics, costScenarios } from "./metrics.ts";
import type { DashboardReview, DashboardReviewStatus } from "./types.ts";

// Display exclusion only. Do not run or import the independent comparison here.
const START = Date.parse("2026-12-01T00:00:00Z");
const END = Date.parse("2027-03-01T00:00:00Z");
const RELEASE = Date.parse("2027-03-03T00:00:00Z");

function peakOverlap(rows: readonly DashboardReview[]) {
  if (!rows.length) return null;
  const events: { time: number; change: number }[] = [];
  for (const row of rows) {
    const start = Date.parse(row.entryCandleTime ?? ""), end = Date.parse(row.exitCandleTime ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
    events.push({ time: start, change: 1 }, { time: end, change: -1 });
  }
  // Count both intervals if they share a minute. Intraminute order is unknown.
  events.sort((a, b) => a.time - b.time || b.change - a.change);
  let peak = 0, active = 0;
  for (const { change } of events) {
    active += change;
    peak = Math.max(active, peak);
  }
  return peak;
}

function summary(rows: readonly DashboardReview[], month: string, direction: string, through: number) {
  let noEntry = 0, immature = 0, unknown = 0, ambiguous = 0;
  const resolved: DashboardReview[] = [];
  for (const row of rows) {
    const status = row.reviewStatus;
    if (status === "NO_ENTRY") noEntry++;
    else if (status === "AMBIGUOUS") ambiguous++;
    else if (status === "OPEN" || status === "WAITING_ENTRY" ||
      (status === "NO_REVIEW" && Date.parse(row.sentAt ?? "") > through)) immature++;
    else if ((status === "SL" || status === "TP") && row.resultR !== null && Number.isFinite(row.resultR)) resolved.push(row);
    else unknown++;
  }
  const costs = costScenarios(resolved.map(row => ({
    direction: row.direction, entry: row.suggestedEntryReference, stop: row.stopLoss,
    exit: row.exitReference, resultR: row.resultR, exitCandleTime: row.exitCandleTime,
  })));
  const { base, stress } = costs[0]!;
  const group = {
    month, direction, total: rows.length, settled: resolved.length, noEntry, immature, unknown, ambiguous,
    base, stress, missingSnapshots: rows.filter(r => !r.hasSnapshot).length,
    crossed: resolved.filter(r => r.reviewStatus === "SL" && (r.stopGapR ?? 0) > 0).length,
    missingGap: resolved.filter(r => r.reviewStatus === "SL" && r.stopGapR === null).length,
  };
  return { group, costs, resolved };
}

export function reviewReport(sent: readonly DashboardReview[], through: string | null, now = Date.now()) {
  const observed: DashboardReview[] = [];
  let sealed = 0, excluded = 0;
  const counts: Record<DashboardReviewStatus, number> =
    { NO_REVIEW: 0, WAITING_ENTRY: 0, OPEN: 0, TP: 0, SL: 0, NO_ENTRY: 0, AMBIGUOUS: 0 };
  const buckets = new Map<string, DashboardReview[]>();
  for (const row of sent) {
    const t = Date.parse(row.signalTime);
    if (row.deliveryStatus !== "SENT" || !Number.isFinite(t) || row.strategyVersion !== STRATEGY_VERSION) {
      excluded++;
      continue;
    }
    if (t >= START && t < END && now < RELEASE) {
      sealed++;
      continue;
    }
    counts[row.reviewStatus]++;
    observed.push(row);
    const month = new Date(t).toISOString().slice(0, 7);
    for (const key of ["全部/" + row.direction, month + "/全部", month + "/" + row.direction]) {
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
  }
  const watermark = Date.parse(through ?? "");
  const { group, costs, resolved } = summary(observed, "全部", "全部", watermark);
  const groups = [group, ...[...buckets.keys()].sort((a, b) => {
    const [am, ad] = a.split("/"), [bm, bd] = b.split("/");
    if (am !== bm) return am === "全部" ? -1 : bm === "全部" ? 1 : bm!.localeCompare(am!);
    return ad === "全部" ? -1 : bd === "全部" ? 1 : ad!.localeCompare(bd!);
  }).map(key => {
    const [month, direction] = key.split("/");
    return summary(buckets.get(key)!, month!, direction!, watermark).group;
  })];
  let index: CompletedCycleReturn;
  try {
    index = calculateCompletedCycleReturn(resolved.map(row => ({
      exit_reference: row.exitReference,
      tp_signal_advisories: { direction: row.direction, suggested_entry_reference: row.suggestedEntryReference },
    })), STRATEGY_VERSION, new Date(now).toISOString());
  } catch {
    index = { status: "UNAVAILABLE" };
  }
  return { strategy: STRATEGY_VERSION, review: DAILY_REVIEW_VERSION, total: observed.length,
    sealed, excluded, counts, groups, costs, metrics: calculateReviewMetrics(resolved),
    index, peak: peakOverlap(resolved), locked: now < RELEASE };
}

import type { ReviewMetrics } from "./types.ts";

const COMPLETED_REVIEW_STATUSES = new Set(["TP", "SL", "NO_ENTRY", "AMBIGUOUS"]);

type ResolvedResult = Readonly<{
  resultR: number | null;
  exitCandleTime?: string | null;
}>;

export function countPendingReviews(
  sentSignalIds: readonly string[],
  reviews: readonly Readonly<{ signalId: string; status: string }>[],
): number {
  const statusBySignalId = new Map(reviews.map((review) => [review.signalId, review.status]));
  return sentSignalIds.filter((signalId) => !COMPLETED_REVIEW_STATUSES.has(statusBySignalId.get(signalId) ?? "")).length;
}

export function costScenarios(rows: readonly {
  direction: string; entry: number | null; stop: number | null; exit: number | null;
  resultR: number | null; exitCandleTime: string | null;
}[]) {
  return ["全部", "LONG", "SHORT"].map(direction => {
    const sample = rows.filter(row => direction === "全部" || direction === row.direction);
    const invalid = sample.some(row => !row.entry || !row.stop || !row.exit ||
      Math.min(row.entry, row.stop, row.exit) <= 0 || row.entry === row.stop ||
      row.resultR === null || !Number.isFinite(Date.parse(row.exitCandleTime ?? "")));
    const metrics = (bp: number) => calculateReviewMetrics(invalid ? [] : sample.map(row => ({
      resultR: row.resultR! - bp * (row.entry! + row.exit!) / (10000 * Math.abs(row.entry! - row.stop!)),
      exitCandleTime: row.exitCandleTime,
    })));
    return { direction, count: sample.length, base: metrics(10), stress: metrics(15) };
  });
}

export function calculateReviewMetrics(rows: readonly ResolvedResult[]): ReviewMetrics {
  const ordered = rows
    .map((row, index) => ({
      index,
      value: row.resultR,
      exitTime: row.exitCandleTime ? Date.parse(row.exitCandleTime) : Number.NaN,
    }))
    .filter((row): row is typeof row & { value: number } => row.value !== null && Number.isFinite(row.value))
    .sort((left, right) => {
      const leftHasTime = Number.isFinite(left.exitTime);
      const rightHasTime = Number.isFinite(right.exitTime);
      if (leftHasTime && rightHasTime && left.exitTime !== right.exitTime) {
        return left.exitTime - right.exitTime;
      }
      if (leftHasTime !== rightHasTime) {
        return leftHasTime ? -1 : 1;
      }
      return left.index - right.index;
    });
  const values = ordered.map((row) => row.value);

  if (values.length === 0) {
    return {
      hasValidSample: false,
      reviewedSignals: 0,
      wins: 0,
      losses: 0,
      winRate: null,
      cumulativeR: null,
      averageR: null,
      profitFactor: null,
      maxDrawdownR: null,
    };
  }

  const wins = values.filter((value) => value > 0).length;
  const losses = values.filter((value) => value < 0).length;
  const cumulativeR = values.reduce((total, value) => total + value, 0);
  let runningR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    const row = ordered[index]!;
    let change = row.value;
    if (Number.isFinite(row.exitTime)) {
      const minute = Math.floor(row.exitTime / 60_000);
      while (index + 1 < ordered.length && Math.floor(ordered[index + 1]!.exitTime / 60_000) === minute) {
        change += ordered[++index]!.value;
      }
    }
    runningR += change;
    peakR = Math.max(peakR, runningR);
    maxDrawdownR = Math.min(maxDrawdownR, runningR - peakR);
  }

  const positiveR = values.filter((value) => value > 0).reduce((total, value) => total + value, 0);
  const negativeR = Math.abs(values.filter((value) => value < 0).reduce((total, value) => total + value, 0));

  return {
    hasValidSample: true,
    reviewedSignals: values.length,
    wins,
    losses,
    winRate: wins / values.length,
    cumulativeR,
    averageR: cumulativeR / values.length,
    profitFactor: negativeR > 0 ? positiveR / negativeR : positiveR > 0 ? Number.POSITIVE_INFINITY : null,
    maxDrawdownR,
  };
}

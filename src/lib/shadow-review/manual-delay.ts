import type { ReviewCandle } from "../signal-review/types.ts";
import type { HistoricalFundingRecord } from "../historical-data/types.ts";

export const SHADOW_VERSION = "manual-delay-001";
export const MINUTE = 60_000;
export const DELAYS = [0, 5, 15] as const;
export const HORIZONS = [1, 4, 24] as const;

export type ShadowAlert = {
  signal_id: string; symbol: string; direction: "LONG" | "SHORT"; signal_time: string;
  sent_at: string; signal_valid_until: string; score: number;
  suggested_entry_reference: number; stop_loss: number;
};

export function evaluateDelay(alert: ShadowAlert, delay: number, hours: number, asOf: number,
  candles: readonly ReviewCandle[], funding: readonly HistoricalFundingRecord[] | null) {
  const start = Math.ceil(Date.parse(alert.sent_at) / MINUTE) * MINUTE + delay * MINUTE;
  const end = start + hours * 60 * MINUTE;
  const expiry = Date.parse(alert.signal_valid_until);
  const risk = Math.abs(alert.suggested_entry_reference - alert.stop_loss);
  const cell = { delay, hours, start, end };
  if (start >= expiry) return { ...cell, status: "EXPIRED" };
  if (end > asOf) return { ...cell, status: "IMMATURE" };
  const bars = candles.filter(b => b.openTime >= start && b.openTime < end);
  if (bars.length !== hours * 60 || bars.some((b, i) => b.openTime !== start + i * MINUTE ||
      b.closeTime !== b.openTime + MINUTE - 1 || b.symbol !== alert.symbol)) return { ...cell, status: "MARKET_DATA_MISSING" };
  const entry = bars[0].open, exit = bars[bars.length - 1].close;
  const sign = alert.direction === "LONG" ? 1 : -1;
  const grossR = sign * (exit - entry) / risk;
  const perBp = (entry + exit) / (10_000 * risk);
  const moves = bars.flatMap(b => [sign * (b.high - entry) / risk, sign * (b.low - entry) / risk]);
  const touched = bars.some(b => b.closeTime <= expiry && b.low <= alert.suggested_entry_reference && b.high >= alert.suggested_entry_reference);
  const reference = { ...cell, entry, exit, grossR, favorableR: Math.max(0, ...moves), adverseR: Math.min(0, ...moves),
    referenceRetouched: touched, entryDeviationR: sign * (entry - alert.suggested_entry_reference) / risk };
  if (funding === null) return { ...reference, status: "FUNDING_UNVERIFIED" };
  const settlements = funding.filter(f => f.fundingTime > start && f.fundingTime < end);
  // The five baseline perpetuals use UTC 8h anchors. Extra settlements also enter the sum.
  // Retain source timestamps; never move a payment across a position boundary.
  const stride = 8 * 60 * MINUTE;
  for (let t = Math.floor(start / stride) * stride + stride; t < end; t += stride) {
    if (!settlements.some(f => Math.abs(f.fundingTime - t) < MINUTE)) return { ...reference, status: "FUNDING_UNVERIFIED" };
  }
  if (new Set(settlements.map(f => f.fundingTime)).size !== settlements.length ||
      settlements.some(f => f.symbol !== alert.symbol || !(Number(f.directMarkPrice) > 0) || !Number.isFinite(f.fundingRate))) {
    return { ...reference, status: "FUNDING_UNVERIFIED" };
  }
  const fundingR = settlements.reduce((r, f) => r - sign * f.fundingRate * Number(f.directMarkPrice) / risk, 0);
  return { ...reference, status: "READY", fundingR, modeledNetR: grossR + fundingR - 10 * perBp,
    stressedNetR: grossR + fundingR - 15 * perBp };
}

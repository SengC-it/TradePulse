import { createHash } from "node:crypto";
import { STRATEGY_VERSION } from "../config/constants.ts";
import type { MarketSnapshot } from "../market-data/types.ts";
import frozenStrategy from "./baseline-001-evidence.json";

export type AdvisorySnapshot = Readonly<{ id: string; strategyVersion: string; payload: string }>;

export function buildAdvisorySnapshot(market: MarketSnapshot): AdvisorySnapshot {
  const payload = JSON.stringify({ strategyVersion: STRATEGY_VERSION, frozenStrategy, market });
  return Object.freeze({ id: createHash("sha256").update(payload).digest("hex"), strategyVersion: STRATEGY_VERSION, payload });
}

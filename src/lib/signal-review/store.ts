import { RESEARCH_SYMBOLS, type ResearchSymbol } from "../config/constants.ts";
import { createSupabaseAdminClient } from "../supabase/admin.ts";
import { readCompleteRange } from "../supabase/read-pages.ts";

import { DAILY_REVIEW_VERSION, type ReviewAdvisory, type ReviewRunCompletion, type ReviewOwner, type ReviewState, type SignalReviewStore } from "./types.ts";

type SupabaseLikeClient = ReturnType<typeof createSupabaseAdminClient>;

const REVIEW_STATE_SELECT =
  "signal_id,review_version,status,entry_candle_time,exit_candle_time,exit_reference,result_r,last_evaluated_candle_time,reason";

const REVIEW_ERROR_CODES = new Set([
  "INVALID_CLAIM_RESULT", "INVALID_SEED_COUNT", "REVIEW_OWNERSHIP_LOST", "REVIEW_BATCH_TOO_LARGE",
  "REVIEW_WRITE_REJECTED", "REVIEW_COVERAGE_INCOMPLETE",
]);

function persistenceError(operation: string, error: { code?: string | null; message?: string }): Error {
  const reason = error.code === "P0001" ? error.message : error.code;
  const code = reason && REVIEW_ERROR_CODES.has(reason) ? reason : "REVIEW_PERSISTENCE_FAILED";
  return Object.assign(new Error("Signal review persistence failed during " + operation + " (" + code + ")."), { code });
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Signal review row has an invalid " + field + ".");
  }
  return value;
}

function numberValue(value: unknown, field: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new Error("Signal review row has an invalid " + field + ".");
  }
  return parsed;
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function reviewAdvisory(row: Record<string, unknown>): ReviewAdvisory {
  const symbol = requiredString(row.symbol, "symbol");
  if (!(RESEARCH_SYMBOLS as readonly string[]).includes(symbol)) {
    throw new Error("Signal review row has an unapproved symbol.");
  }
  const direction = row.direction === "SHORT" ? "SHORT" : row.direction === "LONG" ? "LONG" : null;
  if (!direction) {
    throw new Error("Signal review row has an invalid direction.");
  }
  return {
    signalId: requiredString(row.signal_id, "signal_id"),
    symbol: symbol as ResearchSymbol,
    direction,
    strategyVersion: requiredString(row.strategy_version, "strategy_version"),
    signalTime: requiredString(row.signal_time, "signal_time"),
    signalValidUntil: requiredString(row.signal_valid_until, "signal_valid_until"),
    sentAt: requiredString(row.sent_at, "sent_at"),
    suggestedEntryReference: numberValue(row.suggested_entry_reference, "suggested_entry_reference"),
    stopLoss: numberValue(row.stop_loss, "stop_loss"),
    takeProfit: numberValue(row.take_profit, "take_profit"),
  };
}

const REVIEW_STATUSES = ["WAITING_ENTRY", "OPEN"] as const;

function reviewState(row: Record<string, unknown>): ReviewState {
  const status = row.status;
  if (
    status !== "WAITING_ENTRY" &&
    status !== "OPEN" &&
    status !== "TP" &&
    status !== "SL" &&
    status !== "NO_ENTRY" &&
    status !== "AMBIGUOUS"
  ) {
    throw new Error("Signal review row has an invalid status.");
  }
  return {
    signalId: requiredString(row.signal_id, "signal_id"),
    reviewVersion: requiredString(row.review_version, "review_version"),
    status,
    entryCandleTime: row.entry_candle_time ? String(row.entry_candle_time) : null,
    exitCandleTime: row.exit_candle_time ? String(row.exit_candle_time) : null,
    exitReference: optionalNumber(row.exit_reference),
    resultR: optionalNumber(row.result_r),
    lastEvaluatedCandleTime: row.last_evaluated_candle_time
      ? String(row.last_evaluated_candle_time)
      : null,
    reason: row.reason ? String(row.reason) : null,
  };
}

export class SupabaseSignalReviewStore implements SignalReviewStore {
  constructor(private readonly client: SupabaseLikeClient) {}

  async claimDailyReviewRun(input: {
    runKey: string;
    scheduledFor: string;
    now: string;
    leaseExpiresAt: string;
  }) {
    const result = await this.client.rpc("tp_claim_review_attempt", {
      p_run_key: input.runKey,
      p_scheduled_for: input.scheduledFor,
      p_now: input.now,
      p_lease_expires_at: input.leaseExpiresAt,
    });
    if (result.error) {
      throw persistenceError("claimDailyReviewRun", result.error);
    }
    const claim = Array.isArray(result.data) ? result.data[0] : result.data;
    if (
      !claim ||
      (claim.action !== "RUN" &&
        claim.action !== "SKIP_COMPLETED" &&
        claim.action !== "SKIP_IN_PROGRESS") ||
      typeof claim.runId !== "string" || (claim.action === "RUN" && (!Number.isSafeInteger(claim.attempt) || claim.attempt < 1))
    ) {
      throw persistenceError("claimDailyReviewRun", { code: "INVALID_CLAIM_RESULT" });
    }
    return { action: claim.action, runId: claim.runId, attempt: claim.attempt } as const;
  }

  async completeDailyReviewRun(input: ReviewRunCompletion): Promise<void> {
    const result = await this.client.rpc("tp_finish_review", {
      p_run_id: input.runId, p_attempt: input.attempt,
      p_summary: {
        status: input.status, completed_at: input.completedAt, coverage_through: input.coverageThrough,
        advisories_considered: input.advisoriesConsidered, reviews_created: input.reviewsCreated,
        reviews_updated: input.reviewsUpdated, reviews_resolved: input.reviewsResolved, error_code: input.errorCode ?? null,
      },
    });
    if (result.error || result.data !== true) {
      throw persistenceError("completeDailyReviewRun", result.error ?? { code: "REVIEW_OWNERSHIP_LOST" });
    }
  }

  async loadSentAdvisories(): Promise<readonly ReviewAdvisory[]> {
    const result = await readCompleteRange(async (offset, size) => {
      const { data, error, count } = await this.client
        .rpc("tp_review_inputs", {}, { count: "exact" })
        .select(
          "signal_id,symbol,direction,strategy_version,signal_time,signal_valid_until,sent_at,suggested_entry_reference,stop_loss,take_profit",
        )
        .eq("delivery_status", "SENT")
        .not("sent_at", "is", null)
        .order("signal_id", { ascending: true })
        .range(offset, offset + size - 1);
      if (data !== null && !Array.isArray(data)) throw new Error("REVIEW_INPUTS_INVALID");
      return { data, error, count };
    });
    return Object.freeze(result.rows.map((row: Record<string, unknown>) => reviewAdvisory(row)));
  }

  async ensureReviewRows(advisories: readonly ReviewAdvisory[], owner: ReviewOwner): Promise<number> {
    let total = 0;
    for (let i = 0; i < advisories.length; i += 200) {
      const result = await this.client.rpc("tp_seed_reviews", {
        p_run_id: owner.runId, p_attempt: owner.attempt,
        p_ids: advisories.slice(i, i + 200).map(a => a.signalId),
      });
      if (result.error || !Number.isSafeInteger(result.data) || result.data < 0 || result.data > Math.min(200, advisories.length - i)) {
        throw persistenceError("ensureReviewRows", result.error ?? { code: "INVALID_SEED_COUNT" });
      }
      total += result.data;
    }
    return total;
  }

  async loadActiveReviews(): Promise<readonly ReviewState[]> {
    const result = await readCompleteRange((offset, size) => this.client
      .from("tp_advisory_reviews")
      .select(REVIEW_STATE_SELECT, { count: "exact" })
      .eq("review_version", DAILY_REVIEW_VERSION)
      .in("status", [...REVIEW_STATUSES])
      .order("signal_id", { ascending: true })
      .range(offset, offset + size - 1));
    return Object.freeze(result.rows.map((row: Record<string, unknown>) => reviewState(row)));
  }

  async saveReviewState(state: ReviewState, updatedAt: string, owner: ReviewOwner): Promise<void> {
    const result = await this.client.rpc("tp_save_review", {
      p_run_id: owner.runId, p_attempt: owner.attempt, p_at: updatedAt,
      p_state: {
        signal_id: state.signalId, review_version: state.reviewVersion, status: state.status,
        entry_candle_time: state.entryCandleTime, exit_candle_time: state.exitCandleTime,
        exit_reference: state.exitReference, result_r: state.resultR, stop_gap_r: state.stopGapR ?? null,
        last_evaluated_candle_time: state.lastEvaluatedCandleTime, reason: state.reason,
      },
    });
    if (result.error || result.data !== true) {
      throw persistenceError("saveReviewState", result.error ?? { code: "REVIEW_WRITE_REJECTED" });
    }
  }
}

export function createSignalReviewStore(): SignalReviewStore {
  return new SupabaseSignalReviewStore(createSupabaseAdminClient());
}

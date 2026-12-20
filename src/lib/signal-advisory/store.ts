import { currentEvidence } from "../scanning/coverage.ts";
import { randomUUID } from "node:crypto";
import type { AdvisorySnapshot } from "./snapshot.ts";
import { createSupabaseAdminClient } from "../supabase/admin.ts";
import { STRATEGY_VERSION } from "../config/constants.ts";

import type {
  AdvisoryHealth,
  AlertContext,
  ScanRunBeginResult,
  ScanRunCompletion,
  SignalAdvisory,
  SignalEvaluationRecord,
  SignalAdvisoryStore,
  SignalClaimResult,
  SystemEventInput,
} from "./types.ts";

type SupabaseLikeClient = ReturnType<typeof createSupabaseAdminClient>;

function persistenceError(operation: string, error: { code?: string | null }): Error {
  return new Error(`Signal advisory persistence failed during ${operation}${error.code ? ` (${error.code})` : ""}.`);
}

function advisoryRow(advisory: SignalAdvisory, scanId: string, now: string) {
  return {
    signal_id: advisory.signalId,
    symbol: advisory.symbol,
    direction: advisory.direction,
    strategy_id: advisory.strategyId,
    strategy_version: advisory.strategyVersion,
    strategy_snapshot_id: advisory.strategySnapshotId,
    signal_time: advisory.signalTime,
    signal_valid_until: advisory.signalValidUntil,
    current_reference_price: advisory.currentReferencePrice,
    suggested_entry_reference: advisory.suggestedEntryReference,
    stop_loss: advisory.stopLoss,
    take_profit: advisory.takeProfit,
    risk_reward: advisory.riskReward,
    score: advisory.score,
    grade: advisory.grade,
    market_regime: advisory.marketRegime,
    data_freshness: advisory.dataFreshness,
    recipient: advisory.recipient,
    scan_run_id: scanId,
    delivery_status: "PENDING",
    attempt_count: 1,
    last_attempt_at: now,
  };
}

export class SupabaseSignalAdvisoryStore implements SignalAdvisoryStore {
  constructor(private readonly client: SupabaseLikeClient) {}

  async beginScanRun(input: {
    runKey: string;
    scheduledFor: string;
    now: string;
  }): Promise<ScanRunBeginResult> {
    // Recover ambiguous crashed sends in a separate transaction, before taking scan locks.
    const recovered = await this.client.from("tp_signal_advisories")
      .update({ delivery_status: "UNKNOWN", failure_reason: "DELIVERY_LEASE_EXPIRED_AFTER_START" })
      .eq("delivery_status", "PENDING").not("delivery_started_at", "is", null)
      .lte("delivery_lease_expires_at", input.now);
    if (recovered.error) throw persistenceError("recoverDelivery", recovered.error);
    const executionToken = randomUUID();
    const result = await this.client.rpc("tp_begin_advisory_scan", {
      p_run_key: input.runKey, p_scheduled_for: input.scheduledFor, p_now: input.now, p_token: executionToken,
    });
    if (result.error) throw persistenceError("beginScanRun", result.error);
    const row = result.data as ScanRunBeginResult | null;
    if (!row?.scanId || !["RUN", "SKIP_COMPLETED", "SKIP_IN_PROGRESS"].includes(row.action)
      || (row.action === "RUN" && row.executionToken !== executionToken)) {
      throw persistenceError("beginScanRun", { code: "INVALID_SCAN_RESULT" });
    }
    return row;
  }

  async completeScanRun(input: ScanRunCompletion): Promise<void> {
    const result = await this.client
      .from("tp_scan_runs")
      .update({
        status: input.status,
        symbols_requested: input.symbolsRequested,
        symbols_completed: input.symbolsCompleted,
        signals_generated: input.signalsGenerated,
        signals_sent: input.signalsSent,
        signals_skipped: input.signalsSkipped,
        completed_at: input.completedAt,
        lease_expires_at: null,
        error_code: input.errorCode ?? null,
        error_message: input.errorMessage ?? null,
      })
      .eq("id", input.scanId).eq("execution_token", input.executionToken)
      .eq("status", "RUNNING").gt("lease_expires_at", input.completedAt).select("id").maybeSingle();

    if (result.error || !result.data) {
      throw persistenceError("completeScanRun", result.error ?? { code: "SCAN_OWNERSHIP_LOST" });
    }
  }

  async persistStrategySnapshot(snapshot: AdvisorySnapshot): Promise<void> {
    const result = await this.client.from("tp_advisory_snapshots").upsert({
      id: snapshot.id, strategy_version: snapshot.strategyVersion, payload: snapshot.payload,
    }, { onConflict: "id", ignoreDuplicates: true });
    if (result.error) throw persistenceError("persistStrategySnapshot", result.error);
  }

  async claimSignal(advisory: SignalAdvisory, scanId: string, now: string, executionToken: string): Promise<SignalClaimResult> {
    const result = await this.client.rpc("tp_claim_advisory", {
      p_advisory: advisoryRow(advisory, scanId, now), p_scan_id: scanId, p_token: executionToken, p_now: now,
    });
    if (result.error) throw persistenceError("claimSignal", result.error);
    const claim = result.data as SignalClaimResult;
    if (!["CLAIMED", "RETRY_CLAIMED", "SKIPPED_DUPLICATE", "SKIPPED_EXPIRED", "SKIPPED_UNKNOWN", "SKIPPED_CHANGED"].includes(claim)) {
      throw persistenceError("claimSignal", { code: "UNKNOWN_CLAIM_RESULT" });
    }
    return claim;
  }

  async startSignalDelivery(input: { signalId: string; scanId: string; executionToken: string; now: string }): Promise<boolean> {
    const result = await this.client.rpc("tp_start_advisory_delivery", {
      p_signal_id: input.signalId, p_scan_id: input.scanId, p_token: input.executionToken, p_now: input.now,
    });
    if (result.error) throw persistenceError("startSignalDelivery", result.error);
    if (typeof result.data !== "boolean") throw persistenceError("startSignalDelivery", { code: "INVALID_START_RESULT" });
    return result.data;
  }

  async markSignalSent(input: { signalId: string; executionToken: string; sentAt: string; emailMessageId: string }): Promise<void> {
    const result = await this.client.rpc("tp_confirm_delivery", {
      p_signal_id: input.signalId, p_token: input.executionToken,
      p_sent_at: input.sentAt, p_message_id: input.emailMessageId,
    });
    if (result.error || result.data !== true) throw persistenceError("markSignalSent", result.error ?? { code: "DELIVERY_OWNERSHIP_LOST" });
  }

  async markSignalFailed(input: { signalId: string; executionToken: string; failedAt: string; failureReason: string }): Promise<void> {
    const result = await this.client.from("tp_signal_advisories").update({
      delivery_status: "FAILED", failure_reason: input.failureReason, last_failure_at: input.failedAt,
    }).eq("signal_id", input.signalId).eq("delivery_token", input.executionToken)
      .eq("delivery_status", "PENDING").select("signal_id").maybeSingle();
    if (result.error || !result.data) throw persistenceError("markSignalFailed", result.error ?? { code: "DELIVERY_OWNERSHIP_LOST" });
  }

  async markSignalUnknown(input: { signalId: string; executionToken: string; failureReason: string; emailMessageId?: string }): Promise<void> {
    const result = await this.client.from("tp_signal_advisories").update({
      delivery_status: "UNKNOWN", failure_reason: input.failureReason,
      ...(input.emailMessageId ? { email_message_id: input.emailMessageId } : {}),
    }).eq("signal_id", input.signalId).eq("delivery_token", input.executionToken).eq("delivery_status", "PENDING");
    if (result.error) throw persistenceError("markSignalUnknown", result.error);
  }

  async recordStrategyEvaluations(rows: readonly SignalEvaluationRecord[], executionToken: string): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    const result = await this.client.rpc("tp_record_evaluations", {
      p_scan: rows[0]!.scanRunId, p_token: executionToken,
      p_rows: rows.map((row) => ({
        scan_run_id: row.scanRunId,
        strategy_version: row.strategyVersion,
        evaluated_at: row.evaluatedAt,
        symbol: row.symbol,
        direction: row.direction,
        status: row.status,
        reason_code: row.reasonCode,
        symbol_regime: row.symbolRegime,
        btc_regime: row.btcRegime,
        score: row.score,
        grade: row.grade,
        formal_signal: row.formalSignal,
        entry_reference: row.entryReference,
        stop_reference: row.stopReference,
        take_profit_reference: row.takeProfitReference,
        score_breakdown: row.scoreBreakdown,
      })),
    });

    if (result.error || result.data !== rows.length) {
      throw persistenceError("recordStrategyEvaluations", result.error ?? { code: "INCOMPLETE_EVALUATIONS" });
    }
  }

  async recordSystemEvent(input: SystemEventInput): Promise<void> {
    const result = await this.client.from("tp_system_events").insert({
      level: input.level,
      operation: input.operation,
      status: input.status,
      error_code: input.errorCode ?? null,
      scan_id: input.scanId ?? null,
      symbol: input.symbol ?? null,
      message: input.message ?? null,
      metadata: input.metadata ?? {},
    });

    if (result.error) {
      throw persistenceError("recordSystemEvent", result.error);
    }
  }

  async previousSent(signalTime: string) {
    const result = await this.client.from("tp_signal_advisories").select("symbol,direction")
      .eq("strategy_version", STRATEGY_VERSION).eq("delivery_status", "SENT")
      .eq("signal_time", new Date(Date.parse(signalTime) - 3600000).toISOString())
      .abortSignal(AbortSignal.timeout(2000));
    if (result.error || !result.data) throw new Error("PREVIOUS_SENT_UNAVAILABLE");
    return new Set(result.data.map(row => row.symbol + row.direction));
  }

  async alertContext(signalTime: string): Promise<AlertContext | undefined> {
    const response = await this.client.rpc("tp_alert_context", {
      p_version: STRATEGY_VERSION, p_signal_time: signalTime,
    }).abortSignal(AbortSignal.timeout(1500));
    const data = response.data as AlertContext | null;
    if (response.error || !data || !Number.isFinite(Date.parse(data.through)) ||
        Date.parse(data.through) > Date.now() || !data.counts || typeof data.counts !== "object" ||
        Array.isArray(data.counts) || Object.values(data.counts).some(row =>
          !Number.isSafeInteger(row.active) || row.active < 0 || !Number.isSafeInteger(row.recent) || row.recent < 0)) return;
    return data;
  }

  async checkCoverage(scheduledFor: string) {
    const response = await this.client.rpc("tp_scan_coverage", {
      p_last: scheduledFor, p_hours: 1, p_version: STRATEGY_VERSION,
    });
    if (response.error || response.data?.length !== 1 || response.data[0].scan_status !== "RUNNING") {
      throw persistenceError("checkCoverage", response.error ?? { code: "COVERAGE_UNAVAILABLE" });
    }
    return response.data[0].issue as string | null;
  }

  async getHealth(): Promise<AdvisoryHealth> {
    const [evidence, review, scan, sent, error] = await Promise.all([
      currentEvidence(this.client),
      this.client.from("tp_review_runs").select("completed_at,coverage_through,run_key").eq("status", "SUCCEEDED")
        .order("completed_at", { ascending: false }).limit(1).maybeSingle(),
      this.client
        .from("tp_scan_runs")
        .select("completed_at")
        .eq("status", "SUCCEEDED")
        .order("completed_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      this.client
        .from("tp_signal_advisories")
        .select("sent_at")
        .eq("delivery_status", "SENT")
        .order("sent_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      this.client
        .from("tp_system_events")
        .select("event_time,error_code")
        .eq("level", "ERROR")
        .order("event_time", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    const failure = scan.error ?? sent.error ?? error.error ?? review.error;
    if (failure) throw persistenceError("getHealth", failure);
    return {
      ...evidence,
      lastSuccessfulScan: scan.data?.completed_at ?? null,
      lastEmailSent: sent.data?.sent_at ?? null,
      lastError: error.data?.error_code ?? null,
      lastErrorAt: error.data?.event_time ?? null,
      lastReview: review.data?.completed_at ?? null,
      lastReviewThrough: review.data?.coverage_through ?? null,
      strategyVersion: STRATEGY_VERSION,
    };
  }
}

export function createSignalAdvisoryStore(): SignalAdvisoryStore {
  return new SupabaseSignalAdvisoryStore(createSupabaseAdminClient());
}

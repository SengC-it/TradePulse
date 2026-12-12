import { randomUUID } from "node:crypto";
import type { AdvisorySnapshot } from "./snapshot.ts";
import { createSupabaseAdminClient } from "../supabase/admin.ts";
import { RESEARCH_SYMBOLS, STRATEGY_VERSION } from "../config/constants.ts";
import { DAILY_REVIEW_VERSION } from "../signal-review/types.ts";
import { readCompleteRange } from "../supabase/read-pages.ts";
import type {
  AdvisoryHealth,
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
    // Also accepts an identical SENT retry if the first database response was lost.
    const result = await this.client.from("tp_signal_advisories").update({
      delivery_status: "SENT", sent_at: input.sentAt, email_message_id: input.emailMessageId, failure_reason: null,
    }).eq("signal_id", input.signalId).eq("delivery_token", input.executionToken)
      .in("delivery_status", ["PENDING", "SENT"]).select("signal_id").maybeSingle();
    if (result.error || !result.data) throw persistenceError("markSignalSent", result.error ?? { code: "DELIVERY_OWNERSHIP_LOST" });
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

  async recordStrategyEvaluations(rows: readonly SignalEvaluationRecord[]): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    const result = await this.client
      .from("tp_signal_evaluations")
      .upsert(
        rows.map((row) => ({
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
        { onConflict: "scan_run_id,symbol,direction" },
      );

    if (result.error) {
      throw persistenceError("recordStrategyEvaluations", result.error);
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

  async openCounts() {
    const signal = AbortSignal.timeout(2000);
    const { rows } = await readCompleteRange((offset, size) => this.client
      .from("tp_advisory_reviews")
      .select("signal_id,tp_signal_advisories!inner(symbol,direction)", { count: "exact" })
      .eq("review_version", DAILY_REVIEW_VERSION).eq("status", "OPEN")
      .eq("tp_signal_advisories.strategy_version", STRATEGY_VERSION)
      .eq("tp_signal_advisories.delivery_status", "SENT")
      .order("signal_id").range(offset, offset + size - 1).abortSignal(signal)
      .returns<{ tp_signal_advisories: { symbol: string; direction: string } }[]>());
    const counts = new Map<string, number>();
    for (const { tp_signal_advisories: a } of rows) {
      const key = a.symbol + a.direction;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  async getHealth(): Promise<AdvisoryHealth> {
    const hour = 3600000;
    // Allow the :05 scan and :10 retry to finish before requiring this hour.
    const latest = Math.floor((Date.now() - 15 * 60000) / hour) * hour;
    const keys = Array.from({ length: 24 }, (_, i) => "hourly-1h:" + new Date(latest - i * hour).toISOString());
    const [review, unknown, hours, scan, sent, error] = await Promise.all([
      this.client.from("tp_review_runs").select("completed_at").eq("status", "SUCCEEDED")
        .order("completed_at", { ascending: false }).limit(1).maybeSingle(),
      this.client.from("tp_signal_advisories").select("signal_id", { count: "exact", head: true })
        .eq("delivery_status", "UNKNOWN").gte("last_attempt_at", new Date(Date.now() - 24 * hour).toISOString()),
      this.client.from("tp_scan_runs").select("run_key,tp_signal_evaluations(symbol,direction)")
        .in("run_key", keys).eq("status", "SUCCEEDED"),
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

    const failure = scan.error ?? sent.error ?? error.error ?? review.error ?? unknown.error ?? hours.error;
    if (failure) throw persistenceError("getHealth", failure);
    const complete = new Set((hours.data ?? []).filter(row => {
      const evaluations = row.tp_signal_evaluations;
      return evaluations.length === 10 && RESEARCH_SYMBOLS.every(symbol =>
        ["LONG", "SHORT"].every(direction => evaluations.some(e => e.symbol === symbol && e.direction === direction)));
    }).map(row => row.run_key));

    return {
      lastSuccessfulScan: scan.data?.completed_at ?? null,
      lastEmailSent: sent.data?.sent_at ?? null,
      lastError: error.data?.error_code ?? null,
      lastErrorAt: error.data?.event_time ?? null,
      lastReview: review.data?.completed_at ?? null,
      incompleteHours: keys.filter(key => !complete.has(key)).length,
      recentUnknown: unknown.count ?? undefined,
      strategyVersion: STRATEGY_VERSION,
    };
  }
}

export function createSignalAdvisoryStore(): SignalAdvisoryStore {
  return new SupabaseSignalAdvisoryStore(createSupabaseAdminClient());
}

// Server-only module. Do not import this file from a Client Component.
import { RESEARCH_SYMBOLS, STRATEGY_VERSION, type ResearchSymbol } from "../config/constants.ts";
import { createSupabaseAdminClient } from "../supabase/admin.ts";
import { readCompleteRange } from "../supabase/read-pages.ts";
import { hasDashboardAccess } from "./access.ts";
import { currentEvidence, rollingEvidence } from "../scanning/coverage.ts";
import { reviewReport } from "./report.ts";
import { DAILY_REVIEW_VERSION } from "../signal-review/types.ts";
import { digestKey } from "../signal-advisory/digest.ts";
import { calculateReviewMetrics, costScenarios, countPendingReviews } from "./metrics.ts";
import type {
  DashboardAdvisory,
  DashboardBacktestSummary,
  DashboardEvaluation,
  DashboardFilters,
  DashboardOverview,
  DashboardPage,
  DashboardReview,
  DashboardReviewStatus,
} from "./types.ts";

type DashboardClient = ReturnType<typeof createSupabaseAdminClient>;

const PAGE_SIZE = 20;
const SCAN_STALE_MS = 75 * 60 * 1000;

function pageNumber(value = 1): number {
  return Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * PAGE_SIZE) ? value : 1;
}

function finiteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : null;
}

function price(value: unknown): number | null {
  const result = finiteNumber(value);
  return result !== null && result > 0 ? result : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toEvaluation(row: Record<string, unknown>): DashboardEvaluation {
  return {
    id: String(row.id ?? ""),
    evaluatedAt: String(row.evaluated_at ?? ""),
    symbol: String(row.symbol ?? ""),
    direction: row.direction === "SHORT" || row.direction === "LONG" ? row.direction : "UNKNOWN",
    status: (row.status ?? "INVALID") as DashboardEvaluation["status"],
    reasonCode: stringValue(row.reason_code),
    symbolRegime: stringValue(row.symbol_regime),
    btcRegime: stringValue(row.btc_regime),
    score: finiteNumber(row.score),
    grade: row.grade === "A" || row.grade === "B" || row.grade === "C" ? row.grade : null,
    formalSignal: row.formal_signal === true,
    entryReference: price(row.entry_reference),
    stopReference: price(row.stop_reference),
    takeProfitReference: price(row.take_profit_reference),
    scoreBreakdown: asObject(row.score_breakdown),
  };
}

function toAdvisory(row: Record<string, unknown>): DashboardAdvisory {
  return {
    signalId: String(row.signal_id ?? ""),
    symbol: String(row.symbol ?? ""),
    direction: row.direction === "SHORT" || row.direction === "LONG" ? row.direction : "UNKNOWN",
    strategyVersion: String(row.strategy_version ?? "未知"),
    signalTime: String(row.signal_time ?? ""),
    signalValidUntil: String(row.signal_valid_until ?? ""),
    score: finiteNumber(row.score),
    hasSnapshot: Boolean(stringValue(row.strategy_snapshot_id)),
    grade: row.grade === "A" || row.grade === "B" || row.grade === "C" ? row.grade : null,
    currentReferencePrice: price(row.current_reference_price),
    suggestedEntryReference: price(row.suggested_entry_reference),
    stopLoss: price(row.stop_loss),
    takeProfit: price(row.take_profit),
    riskReward: price(row.risk_reward),
    deliveryStatus: row.delivery_status === "SENT" || row.delivery_status === "FAILED" || row.delivery_status === "UNKNOWN" ? row.delivery_status : row.delivery_status === "PENDING" ? "PENDING" : "UNKNOWN",
    sentAt: stringValue(row.sent_at),
    dataFreshness: asObject(row.data_freshness),
  };
}

function localDayBounds(now = new Date()): Readonly<{ start: string; end: string }> {
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const start = new Date(`${localDate}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

function dateFilter(value: string | undefined, endOfDay = false): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const date = new Date(`${value}T00:00:00+08:00`);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return endOfDay
    ? new Date(date.getTime() + 24 * 60 * 60 * 1000).toISOString()
    : date.toISOString();
}

async function withDashboardClient<T>(query: (client: DashboardClient) => Promise<T>): Promise<T> {
  if (!(await hasDashboardAccess())) {
    throw new Error("DASHBOARD_ACCESS_DENIED");
  }
  try {
    return await query(createSupabaseAdminClient());
  } catch {
    throw new Error("DASHBOARD_DATA_UNAVAILABLE");
  }
}

export async function getDetectionPage(filters: DashboardFilters = {}): Promise<DashboardPage<DashboardEvaluation>> {
  const page = pageNumber(filters.page);
  return withDashboardClient(async (client) => {
    const result = await readCompleteRange((offset, size) => {
      let query = client
        .from("tp_signal_evaluations")
        .select(
          "id,evaluated_at,symbol,direction,status,reason_code,symbol_regime,btc_regime,score,grade,formal_signal,entry_reference,stop_reference,take_profit_reference,score_breakdown",
          { count: "exact" },
        )
        .order("evaluated_at", { ascending: false })
        .order("id", { ascending: false });

      if (filters.symbol && RESEARCH_SYMBOLS.includes(filters.symbol as ResearchSymbol)) {
        query = query.eq("symbol", filters.symbol);
      }
      if (filters.direction) {
        query = query.eq("direction", filters.direction);
      }
      if (filters.status) {
        query = query.eq("status", filters.status);
      }
      if (filters.grade) {
        query = query.eq("grade", filters.grade);
      }
      const dateFrom = dateFilter(filters.dateFrom);
      const dateTo = dateFilter(filters.dateTo, true);
      if (dateFrom) query = query.gte("evaluated_at", dateFrom);
      if (dateTo) query = query.lt("evaluated_at", dateTo);

      return query.range(offset, offset + size - 1);
    }, (page - 1) * PAGE_SIZE, PAGE_SIZE);
    const total = result.total;
    return {
      rows: result.rows.map((row) => toEvaluation(row as Record<string, unknown>)),
      page,
      pageSize: PAGE_SIZE,
      total,
      pageCount: Math.ceil(total / PAGE_SIZE),
    };
  });
}

const advisorySelect = "signal_id,strategy_snapshot_id,symbol,direction,strategy_version,signal_time,signal_valid_until,score,grade,current_reference_price,suggested_entry_reference,stop_loss,take_profit,risk_reward,delivery_status,sent_at,data_freshness";
const reviewSelect = "signal_id,review_version,stop_gap_r,status,entry_candle_time,exit_candle_time,exit_reference,result_r,last_evaluated_candle_time,reason";

export async function getSignalAdvisories(requestedPage = 1): Promise<DashboardPage<DashboardAdvisory>> {
  const page = pageNumber(requestedPage);
  return withDashboardClient(async (client) => {
    const result = await readCompleteRange((offset, size) => client
      .from("tp_signal_advisories")
      .select(advisorySelect, { count: "exact" })
      .order("signal_time", { ascending: false })
      .order("signal_id", { ascending: false })
      .range(offset, offset + size - 1), (page - 1) * PAGE_SIZE, PAGE_SIZE);
    return { rows: result.rows.map((row) => toAdvisory(row as Record<string, unknown>)), page, pageSize: PAGE_SIZE, total: result.total, pageCount: Math.ceil(result.total / PAGE_SIZE) };
  });
}

function toReview(advisory: DashboardAdvisory, review?: Record<string, unknown>): DashboardReview {
  const status = review?.status;
  const reviewStatus: DashboardReviewStatus =
    status === "WAITING_ENTRY" ||
    status === "OPEN" ||
    status === "TP" ||
    status === "SL" ||
    status === "NO_ENTRY" ||
    status === "AMBIGUOUS"
      ? status
      : "NO_REVIEW";
  return {
    ...advisory,
    reviewStatus,
    stopGapR: finiteNumber(review?.stop_gap_r),
    resultR: reviewStatus === "TP" || reviewStatus === "SL" ? finiteNumber(review?.result_r) : null,
    entryCandleTime: stringValue(review?.entry_candle_time),
    exitCandleTime: stringValue(review?.exit_candle_time),
    exitReference: price(review?.exit_reference),
    lastEvaluatedCandleTime: stringValue(review?.last_evaluated_candle_time),
    reviewReason: stringValue(review?.reason),
  };
}

export async function getReviews(requestedPage = 1): Promise<DashboardPage<DashboardReview>> {
  const page = pageNumber(requestedPage);
  return withDashboardClient(async (client) => {
    const advisories = await readCompleteRange((offset, size) => client
        .from("tp_signal_advisories")
        .select(advisorySelect, { count: "exact" })
        .eq("delivery_status", "SENT")
        .order("signal_time", { ascending: false })
        .order("signal_id", { ascending: false })
        .range(offset, offset + size - 1), (page - 1) * PAGE_SIZE, PAGE_SIZE);
    const ids = advisories.rows.map((row) => String(row.signal_id));
    const reviews = ids.length === 0 ? { rows: [] } : await readCompleteRange((offset, size) => client
        .from("tp_advisory_reviews")
        .select(reviewSelect, { count: "exact" })
        .eq("review_version", DAILY_REVIEW_VERSION)
        .in("signal_id", ids)
        .order("signal_id", { ascending: true })
        .range(offset, offset + size - 1));

    const reviewBySignalId = new Map(
      reviews.rows.map((row) => [String(row.signal_id), row as Record<string, unknown>]),
    );
    const rows = advisories.rows
      .map((row) => toAdvisory(row as Record<string, unknown>))
      .filter((advisory) => advisory.deliveryStatus === "SENT")
      .map((advisory) => {
        const review = reviewBySignalId.get(advisory.signalId);
        return toReview(advisory, review);
      });
    return { rows, page, pageSize: PAGE_SIZE, total: advisories.total, pageCount: Math.ceil(advisories.total / PAGE_SIZE) };
  });
}

export async function getOverview(): Promise<DashboardOverview> {
  const fallback: DashboardOverview = {
    systemStatus: "暂无数据",
    currentStrategy: process.env.STRATEGY_VERSION ?? STRATEGY_VERSION,
    latestScanTime: null,
    latestSuccessfulScanTime: null,
    dataStatus: "暂无数据",
    todayScans: 0,
    todayEvaluations: 0,
    todayFormalSignals: 0,
    todaySentEmails: 0,
    shadowEmails: 0,
    actualEmails: 0,
    pendingReviews: 0,
    totalSentAdvisories: 0,
    report: reviewReport([], null),
    lastReviewThrough: null,
    recentUnknown: 0,
    unknownDeliveries: 0,
    missingScanHours: 0,
    incompleteHours: 0,
    stalePending: 0,
    currentReviewIssue: null,
    reviewStateCounts: { NO_REVIEW: 0, WAITING_ENTRY: 0, OPEN: 0, TP: 0, SL: 0, NO_ENTRY: 0, AMBIGUOUS: 0 },
    reviewMetrics: calculateReviewMetrics([]),
    costs: costScenarios([]),
    lastReviewTime: null,
    latestEvent: null,
    backtestRunCount: 0,
    backtestSignalCount: 0,
  };

  return withDashboardClient(async (client) => {
    const day = localDayBounds();
    const [lastReview, scans, evaluations, formalSignals, sentAdvisoriesForPending, reviewRows, latestRun, latestSuccess, latestEvent, backtestRuns, backtestSignals, unknownDeliveries, evidence] = await Promise.all([
      client.from("tp_review_runs").select("completed_at,coverage_through").eq("status", "SUCCEEDED").order("completed_at", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_scan_runs").select("id", { count: "exact", head: true }).gte("scheduled_for", day.start).lt("scheduled_for", day.end),
      client.from("tp_signal_evaluations").select("id", { count: "exact", head: true }).gte("evaluated_at", day.start).lt("evaluated_at", day.end),
      client.from("tp_signal_evaluations").select("id", { count: "exact", head: true }).eq("status", "FORMAL_SIGNAL").gte("evaluated_at", day.start).lt("evaluated_at", day.end),
      readCompleteRange((offset, size) => client.from("tp_signal_advisories").select("signal_id,direction,suggested_entry_reference,stop_loss,signal_time,strategy_version,email_message_id,sent_at,delivery_status,strategy_snapshot_id", { count: "exact" }).eq("delivery_status", "SENT").order("signal_id").range(offset, offset + size - 1)),
      readCompleteRange((offset, size) => client.from("tp_advisory_reviews").select(reviewSelect, { count: "exact" }).eq("review_version", DAILY_REVIEW_VERSION).order("signal_id").range(offset, offset + size - 1)),
      client.from("tp_scan_runs").select("status,completed_at,started_at,lease_expires_at").order("started_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_scan_runs").select("completed_at").eq("status", "SUCCEEDED").order("completed_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_system_events").select("event_time,level,status,error_code").order("event_time", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_backtest_runs").select("id", { count: "exact", head: true }),
      client.from("tp_backtest_signals").select("id", { count: "exact", head: true }),
      client.from("tp_signal_advisories").select("signal_id", { count: "exact", head: true }).eq("delivery_status", "UNKNOWN"),
      currentEvidence(client),
    ]);

    const queryError = [scans, evaluations, formalSignals, latestRun, latestSuccess, latestEvent, backtestRuns, backtestSignals, unknownDeliveries].find((result) => result.error);
    if (queryError?.error) throw queryError.error;
    if (unknownDeliveries.count === null) throw new Error("DASHBOARD_COUNT_UNAVAILABLE");
    const needsAttention = evidence.recentUnknown > 0 || evidence.incompleteHours > 0 || evidence.stalePending > 0
      || (evidence.currentReviewIssue !== null && evidence.currentReviewIssue !== "LATE") || Boolean(lastReview.error);

    const status = latestRun.data?.status as string | undefined;
    const latestScanTime = stringValue(latestRun.data?.completed_at) ?? stringValue(latestRun.data?.started_at);
    const age = Date.now() - Date.parse(latestScanTime ?? "");
    const lease = Date.parse(stringValue(latestRun.data?.lease_expires_at) ?? "");
    const stale = !Number.isFinite(age) || age < 0 || age > SCAN_STALE_MS || (status === "RUNNING" && (!Number.isFinite(lease) || lease <= Date.now()));
    const dataStatus: DashboardOverview["dataStatus"] = !latestRun.data ? "暂无数据" : stale ? "已过期" : status === "SUCCEEDED" ? "正常" : status === "RUNNING" ? "运行中" : status === "PARTIAL" ? "部分完成" : "失败";
    const systemStatus: DashboardOverview["systemStatus"] = !latestRun.data ? "暂无数据" : stale || status === "FAILED" || status === "PARTIAL" ? "需关注" : status === "RUNNING" ? "扫描中" : status === "SUCCEEDED" ? "正常" : "需关注";
    const reviewsById = new Map(reviewRows.rows.map((row) => [String(row.signal_id), row]));
    const messages = new Set<string>();
    const today = new Set<string>();
    const batches = new Set<string>();
    for (const a of sentAdvisoriesForPending.rows) {
      const message = String(a.email_message_id || a.signal_id);
      messages.add(message);
      const sent = Date.parse(a.sent_at);
      if (sent >= Date.parse(day.start) && sent < Date.parse(day.end)) today.add(message);
      batches.add(digestKey(a.strategy_version, a.signal_time, a.direction));
    }
    const lastReviewThrough = lastReview.error ? null : stringValue(lastReview.data?.coverage_through);
    const report = reviewReport(sentAdvisoriesForPending.rows.map(row =>
      toReview(toAdvisory(row), reviewsById.get(String(row.signal_id)))), lastReviewThrough);

    return {
      ...fallback,
      report,
      lastReviewThrough,
      ...evidence,
      systemStatus: needsAttention ? "需关注" : systemStatus,
      latestScanTime,
      latestSuccessfulScanTime: stringValue(latestSuccess.data?.completed_at),
      dataStatus,
      todayScans: scans.count ?? 0,
      todayEvaluations: evaluations.count ?? 0,
      todayFormalSignals: formalSignals.count ?? 0,
      todaySentEmails: today.size,
      actualEmails: messages.size,
      shadowEmails: batches.size,
      pendingReviews: countPendingReviews(
        sentAdvisoriesForPending.rows.map((row) => String(row.signal_id)),
        reviewRows.rows.map((row) => ({ signalId: String(row.signal_id), status: String(row.status) })),
      ),
      totalSentAdvisories: sentAdvisoriesForPending.total,
      unknownDeliveries: unknownDeliveries.count,
      missingScanHours: evidence.missingHours,
      reviewStateCounts: report.counts,
      lastReviewTime: lastReview.error ? null : stringValue(lastReview.data?.completed_at),
      costs: report.costs,
      reviewMetrics: report.metrics,
      latestEvent: latestEvent.data
        ? {
            eventTime: String(latestEvent.data.event_time ?? ""),
            level: String(latestEvent.data.level ?? ""),
            status: String(latestEvent.data.status ?? ""),
            errorCode: stringValue(latestEvent.data.error_code),
          }
        : null,
      backtestRunCount: backtestRuns.count ?? 0,
      backtestSignalCount: backtestSignals.count ?? 0,
    };
  });
}

export async function getCoverage() {
  return withDashboardClient(client => rollingEvidence(client));
}

export async function getBacktestSummary(): Promise<DashboardBacktestSummary> {
  return withDashboardClient<DashboardBacktestSummary>(async (client) => {
    const [runs, signals, latest] = await Promise.all([
      client.from("tp_backtest_runs").select("id", { count: "exact", head: true }),
      client.from("tp_backtest_signals").select("id", { count: "exact", head: true }),
      client.from("tp_backtest_runs").select("status,completed_at").order("started_at", { ascending: false }).limit(1).maybeSingle(),
    ]);
    const queryError = [runs, signals, latest].find((result) => result.error);
    if (queryError?.error) throw queryError.error;
    return {
      runCount: runs.count ?? 0,
      signalCount: signals.count ?? 0,
      latestRun: latest.data
        ? { status: String(latest.data.status ?? ""), completedAt: stringValue(latest.data.completed_at) }
        : null,
    };
  });
}

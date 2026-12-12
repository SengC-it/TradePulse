// Server-only module. Do not import this file from a Client Component.
import { RESEARCH_SYMBOLS, STRATEGY_VERSION, type ResearchSymbol } from "../config/constants.ts";
import { createSupabaseAdminClient } from "../supabase/admin.ts";
import { readCompleteRange } from "../supabase/read-pages.ts";
import { hasDashboardAccess } from "./access.ts";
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
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : null;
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
    direction: row.direction === "SHORT" ? "SHORT" : "LONG",
    status: (row.status ?? "INVALID") as DashboardEvaluation["status"],
    reasonCode: stringValue(row.reason_code),
    symbolRegime: stringValue(row.symbol_regime),
    btcRegime: stringValue(row.btc_regime),
    score: finiteNumber(row.score),
    grade: row.grade === "A" || row.grade === "B" || row.grade === "C" ? row.grade : null,
    formalSignal: row.formal_signal === true,
    entryReference: finiteNumber(row.entry_reference),
    stopReference: finiteNumber(row.stop_reference),
    takeProfitReference: finiteNumber(row.take_profit_reference),
    scoreBreakdown: asObject(row.score_breakdown),
  };
}

function toAdvisory(row: Record<string, unknown>): DashboardAdvisory {
  return {
    signalId: String(row.signal_id ?? ""),
    symbol: String(row.symbol ?? ""),
    direction: row.direction === "SHORT" ? "SHORT" : "LONG",
    strategyVersion: String(row.strategy_version ?? STRATEGY_VERSION),
    signalTime: String(row.signal_time ?? ""),
    signalValidUntil: String(row.signal_valid_until ?? ""),
    score: finiteNumber(row.score) ?? 0,
    grade: row.grade === "A" || row.grade === "B" || row.grade === "C" ? row.grade : "C",
    currentReferencePrice: finiteNumber(row.current_reference_price) ?? 0,
    suggestedEntryReference: finiteNumber(row.suggested_entry_reference) ?? 0,
    stopLoss: finiteNumber(row.stop_loss) ?? 0,
    takeProfit: finiteNumber(row.take_profit) ?? 0,
    riskReward: finiteNumber(row.risk_reward) ?? 0,
    deliveryStatus: row.delivery_status === "SENT" || row.delivery_status === "FAILED" || row.delivery_status === "UNKNOWN" ? row.delivery_status : "PENDING",
    sentAt: stringValue(row.sent_at),
    dataFreshness: asObject(row.data_freshness),
  };
}

function localDayBounds(now = new Date()): Readonly<{ start: string; end: string }> {
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: process.env.APP_TIMEZONE ?? "Asia/Shanghai",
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

const advisorySelect = "signal_id,symbol,direction,strategy_version,signal_time,signal_valid_until,score,grade,current_reference_price,suggested_entry_reference,stop_loss,take_profit,risk_reward,delivery_status,sent_at,data_freshness";
const reviewSelect = "signal_id,status,entry_candle_time,exit_candle_time,exit_reference,result_r,last_evaluated_candle_time,reason";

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
          resultR: reviewStatus === "TP" || reviewStatus === "SL" ? finiteNumber(review?.result_r) : null,
          entryCandleTime: stringValue(review?.entry_candle_time),
          exitCandleTime: stringValue(review?.exit_candle_time),
          exitReference: finiteNumber(review?.exit_reference),
          lastEvaluatedCandleTime: stringValue(review?.last_evaluated_candle_time),
          reviewReason: stringValue(review?.reason),
        };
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
    unknownDeliveries: 0,
    missingScanHours: 0,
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
    const hourEnd = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const hourStart = hourEnd - 24 * 3_600_000;
    const [lastReview, scans, evaluations, formalSignals, sentAdvisoriesForPending, reviewRows, latestRun, latestSuccess, latestEvent, backtestRuns, backtestSignals, unknownDeliveries, scanHours] = await Promise.all([
      client.from("tp_review_runs").select("completed_at").eq("status", "SUCCEEDED").order("completed_at", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_scan_runs").select("id", { count: "exact", head: true }).gte("scheduled_for", day.start).lt("scheduled_for", day.end),
      client.from("tp_signal_evaluations").select("id", { count: "exact", head: true }).gte("evaluated_at", day.start).lt("evaluated_at", day.end),
      client.from("tp_signal_evaluations").select("id", { count: "exact", head: true }).eq("status", "FORMAL_SIGNAL").gte("evaluated_at", day.start).lt("evaluated_at", day.end),
      readCompleteRange((offset, size) => client.from("tp_signal_advisories").select("signal_id,direction,suggested_entry_reference,stop_loss,signal_time,strategy_version,email_message_id,sent_at", { count: "exact" }).eq("delivery_status", "SENT").order("signal_id").range(offset, offset + size - 1)),
      readCompleteRange((offset, size) => client.from("tp_advisory_reviews").select("signal_id,status,result_r,exit_candle_time,exit_reference", { count: "exact" }).order("signal_id").range(offset, offset + size - 1)),
      client.from("tp_scan_runs").select("status,completed_at,started_at,lease_expires_at").order("started_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_scan_runs").select("completed_at").eq("status", "SUCCEEDED").order("completed_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_system_events").select("event_time,level,status,error_code").order("event_time", { ascending: false }).limit(1).maybeSingle(),
      client.from("tp_backtest_runs").select("id", { count: "exact", head: true }),
      client.from("tp_backtest_signals").select("id", { count: "exact", head: true }),
      client.from("tp_signal_advisories").select("signal_id", { count: "exact", head: true }).eq("delivery_status", "UNKNOWN"),
      readCompleteRange((offset, size) => client.from("tp_scan_runs").select("id,run_key", { count: "exact" }).gte("scheduled_for", new Date(hourStart).toISOString()).lt("scheduled_for", new Date(hourEnd).toISOString()).order("id").range(offset, offset + size - 1)),
    ]);

    const queryError = [scans, evaluations, formalSignals, latestRun, latestSuccess, latestEvent, backtestRuns, backtestSignals, unknownDeliveries].find((result) => result.error);
    if (queryError?.error) throw queryError.error;
    if (unknownDeliveries.count === null) throw new Error("DASHBOARD_COUNT_UNAVAILABLE");
    const observedHours = new Set(scanHours.rows.map(row => String(row.run_key)));
    const missingScanHours = Array.from({ length: 24 }, (_, i) => `hourly-1h:${new Date(hourStart + i * 3_600_000).toISOString()}`)
      .filter(key => !observedHours.has(key)).length;

    const status = latestRun.data?.status as string | undefined;
    const latestScanTime = stringValue(latestRun.data?.completed_at) ?? stringValue(latestRun.data?.started_at);
    const age = Date.now() - Date.parse(latestScanTime ?? "");
    const lease = Date.parse(stringValue(latestRun.data?.lease_expires_at) ?? "");
    const stale = !Number.isFinite(age) || age > SCAN_STALE_MS || (status === "RUNNING" && (!Number.isFinite(lease) || lease <= Date.now()));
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
    const sentReviews = sentAdvisoriesForPending.rows.map((row) => reviewsById.get(String(row.signal_id)));
    const reviewStateCounts = { ...fallback.reviewStateCounts };
    for (const row of sentReviews) {
      const key = row?.status as DashboardReviewStatus | undefined;
      if (key && Object.hasOwn(reviewStateCounts, key)) reviewStateCounts[key] += 1;
      else reviewStateCounts.NO_REVIEW += 1;
    }

    return {
      ...fallback,
      systemStatus: unknownDeliveries.count > 0 ? "需关注" : systemStatus,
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
      missingScanHours,
      reviewStateCounts,
      lastReviewTime: lastReview.error ? null : stringValue(lastReview.data?.completed_at),
      costs: costScenarios(sentReviews.flatMap((row, i) => {
        if (row?.status !== "TP" && row?.status !== "SL") return [];
        const advisory = sentAdvisoriesForPending.rows[i]!;
        return [{ direction: String(advisory.direction), entry: finiteNumber(advisory.suggested_entry_reference),
          stop: finiteNumber(advisory.stop_loss), exit: finiteNumber(row.exit_reference),
          resultR: finiteNumber(row.result_r), exitCandleTime: stringValue(row.exit_candle_time) }];
      })),
      reviewMetrics: calculateReviewMetrics(sentReviews.filter((row): row is NonNullable<typeof row> => row?.status === "TP" || row?.status === "SL").map((row) => ({
        resultR: finiteNumber(row.result_r),
        exitCandleTime: stringValue(row.exit_candle_time),
      }))),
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

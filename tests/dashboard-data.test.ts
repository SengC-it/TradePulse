import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { hasDashboardAccess } from "@/lib/dashboard/access";
import { getCoverage, getDetectionPage, getOverview, getReviews, getSignalAdvisories } from "@/lib/dashboard/queries";
import { calculateReviewMetrics } from "@/lib/dashboard/metrics";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { readCompleteRange } from "@/lib/supabase/read-pages";
import { SupabaseSignalReviewStore } from "@/lib/signal-review/store";
import SignalsPage from "@/app/dashboard/signals/page";
import ReviewsPage from "@/app/dashboard/reviews/page";
import OverviewPage from "@/app/dashboard/page";
import CoveragePage from "@/app/dashboard/coverage/page";
import { hasFeedbackConflict } from "@/lib/dashboard/presenters";
import { ReviewReport } from "@/app/dashboard/review-report";
import DashboardError from "@/app/dashboard/error";
import { ReviewMetricGrid, ReviewStateSummary } from "@/app/dashboard/dashboard-ui";

vi.mock("@/lib/dashboard/access", () => ({ hasDashboardAccess: vi.fn(async () => true) }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdminClient: vi.fn() }));

type Row = Record<string, unknown>;
const NOW = "2026-10-18T00:00:00.000Z";

// Exercise the installed Supabase HTTP query builder against a capped, local
// in-memory Data API, rather than mocking the pagination implementation.
function database(tables: Record<string, Row[]>, cap = 127, failTable?: string) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const table = url.pathname.split("/").at(-1)!;
    if (table === failTable) return new Response(JSON.stringify({ message: "private database error details" }), { status: 500 });
    let rows = [...(tables[table] ?? [])];
    if (table === "tp_advisory_reviews") rows = rows.map(row => ({ review_version: "daily-review-001", ...row }));
    for (const [column, condition] of url.searchParams) {
      if (["select", "order", "limit", "offset"].includes(column)) continue;
      const dot = condition.indexOf(".");
      const op = condition.slice(0, dot), value = condition.slice(dot + 1);
      rows = rows.filter(row => {
        if (column === "or") return row.delivery_lease_expires_at == null || Date.parse(String(row.delivery_lease_expires_at)) <= Date.now();
        if (op === "eq") return String(row[column]) === value;
        if (op === "gte") return row[column] != null && String(row[column]) >= value;
        if (op === "lt") return String(row[column]) < value;
        if (op === "in") return value.slice(1, -1).split(",").map(v => v.replaceAll('"', "")).includes(String(row[column]));
        if (op === "not" && value === "is.null") return row[column] !== null;
        throw new Error(`Unsupported test filter: ${column} ${condition}`);
      });
    }
    const ordering = (url.searchParams.get("order") ?? "").split(",").filter(Boolean);
    rows.sort((a, b) => {
      for (const order of ordering) {
        const [key, direction] = order.split(".");
        const cmp = String(a[key!]).localeCompare(String(b[key!]));
        if (cmp) return direction === "desc" ? -cmp : cmp;
      }
      return 0;
    });
    const total = rows.length;
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Math.min(cap, Number(url.searchParams.get("limit") ?? cap));
    rows = rows.slice(offset, offset + limit);
    return new Response(init?.method === "HEAD" ? null : JSON.stringify(rows), {
      status: 200,
      headers: { "content-type": "application/json", "content-range": `${offset}-${offset + rows.length - 1}/${total}` },
    });
  });
  const client = createClient("https://sq-test.invalid", "test-key-not-a-credential", {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch },
  });
  vi.mocked(createSupabaseAdminClient).mockReturnValue(client);
  return { client, fetch };
}

  it("separates direction and applies costs to both reference notionals", async () => {
    const rows = advisories(2);
    rows[1]!.direction = "SHORT";
    rows[1]!.stop_loss = 102;
    database({ tp_signal_advisories: rows, tp_advisory_reviews: rows.map((a,i) => ({
      signal_id: a.signal_id, status: i ? "SL" : "TP", exit_candle_time: NOW,
      result_r: i ? -1 : 2, exit_reference: i ? 102 : 104,
    })) });
    const [all, long, short] = (await getOverview()).costs;
    expect(all?.base.cumulativeR).toBeCloseTo(.797);
    expect(long?.base.averageR).toBeCloseTo(1.898);
    expect(short?.stress.maxDrawdownR).toBeCloseTo(-1.1515);
  });

function slots(hours = 24) {
  const time = Date.parse(NOW);
  return {
    tp_scan_coverage: Array.from({ length: hours }, (_, i) => ({
      slot: new Date(time - (i + 1) * 3600000).toISOString(),
      planned: new Date(time - (i + 1) * 3600000 + 300000).toISOString(),
      issue: null as string | null, scan_status: "SUCCEEDED", evaluations: 10,
      formal_candidates: 0, pending: 0, registered: 0, sent: 0, failed: 0, uncertain: 0,
    })),
    tp_review_coverage: Array.from({ length: 31 }, (_, i) => {
      const t = Date.parse("2026-10-17T16:15:00Z") - i * 86400000;
      return {
        review_key: "daily-review:" + new Date(t + 8 * 3600000).toISOString().slice(0,10),
        planned: new Date(t).toISOString(), completed: new Date(t + 5000).toISOString(),
        issue: null as string | null, review_status: "SUCCEEDED", coverage_through: new Date(t - 1).toISOString(),
      };
    }),
  };
}

function advisories(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    signal_id: `signal-${String(i).padStart(4, "0")}`, symbol: "BTCUSDT", direction: "LONG", strategy_version: "baseline-001",
    signal_time: "2026-10-17T00:59:59.999Z", signal_valid_until: "2026-10-17T01:59:59.999Z", sent_at: "2026-10-17T01:05:00.000Z",
    delivery_status: "SENT", suggested_entry_reference: 100, current_reference_price: 100, stop_loss: 98, take_profit: 104, score: 85, grade: "A", risk_reward: 2,
  }));
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); vi.mocked(hasDashboardAccess).mockResolvedValue(true); });

describe("complete, authorized dashboard reads", () => {
  it("counts physical messages separately from candidates and simulated digests", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    const rows = advisories(4).map((row,i) => ({
      ...row, sent_at: NOW, email_message_id: i < 2 ? "one" : String(i),
      direction: i === 3 ? "SHORT" : "LONG",
    }));
    database({ tp_signal_advisories: rows }, 2);
    expect(await getOverview()).toMatchObject({
      todaySentEmails: 3, actualEmails: 3, totalSentAdvisories: 4, shadowEmails: 2,
    });
  });

  it("discloses unknown deliveries and distinct missing hourly slots without counting them as settled performance", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    const rows = advisories(2);
    rows[1] = { ...rows[1], delivery_status: "UNKNOWN", last_attempt_at: "2026-09-01T00:00Z" };
    const evidence = slots();
    for (const row of evidence.tp_scan_coverage.slice(1, 23)) {
      Object.assign(row, { scan_status: "MISSING", issue: "MISSING", evaluations: 0 });
    }
    database({ ...evidence, tp_signal_advisories: rows, tp_scan_runs: [
      { id: "s1", run_key: "hourly-1h:2026-10-17T00:00:00.000Z", scheduled_for: "2026-10-17T00:05:00.000Z", started_at: "2026-10-17T00:05:00.000Z" },
      { id: "s2", run_key: "hourly-1h:2026-10-17T23:00:00.000Z", scheduled_for: "2026-10-17T23:05:00.000Z", started_at: "2026-10-17T23:05:00.000Z" },
      { id: "s3", run_key: "manual-other", scheduled_for: "2026-10-17T23:15:00.000Z", started_at: "2026-10-17T23:15:00.000Z" },
    ] });
    expect(await getOverview()).toMatchObject({ unknownDeliveries: 1, recentUnknown: 0, missingScanHours: 22, totalSentAdvisories: 1 });
    const signals = renderToStaticMarkup(await SignalsPage({ searchParams: Promise.resolve({}) }));
    expect(signals).toContain("投递结果未知");
    expect(signals).toContain("暂停自动重发");
    const overview = renderToStaticMarkup(await OverviewPage());
    expect(overview).toContain("近24小时缺失扫描");
    expect(overview).toContain("投递结果未知");
  });
  it("keeps pages beyond the old 100-row boundary complete even when the API cap is below the UI page size", async () => {
    database({ tp_signal_advisories: advisories(125) }, 7);
    const page = await getSignalAdvisories(6);
    expect(page).toMatchObject({ total: 125, page: 6, pageCount: 7, pageSize: 20 });
    expect(page.rows.map(r => r.signalId)).toEqual(Array.from({ length: 20 }, (_, i) => `signal-${String(24 - i).padStart(4, "0")}`));
    const markup = renderToStaticMarkup(await SignalsPage({ searchParams: Promise.resolve({ page: "6" }) }));
    expect(markup).toContain("125");
    expect(markup).toContain("?page=7");
    expect(markup).not.toContain("最多显示最近 100 条");
  });

  it("paginates sent advisories before joining review states and includes every matching review row", async () => {
    const rows: Row[] = advisories(125).map((r, i) => ({ ...r, delivery_status: i >= 105 ? "FAILED" : "SENT" }));
    const reviews = rows.map(r => ({ signal_id: r.signal_id, status: "SL", result_r: -1 }));
    database({ tp_signal_advisories: rows, tp_advisory_reviews: reviews }, 7);
    const page = await getReviews(6);
    expect(page.total).toBe(105);
    expect(page.rows).toHaveLength(5);
    expect(page.rows.every(r => r.deliveryStatus === "SENT" && r.reviewStatus === "SL" && r.resultR === -1)).toBe(true);
    const markup = renderToStaticMarkup(await ReviewsPage({ searchParams: Promise.resolve({ page: "6" }) }));
    expect(markup).toContain("105");
    expect(markup).toContain("?page=5");
  });

  it("paginates detections with a unique tie-break key", async () => {
    database({ tp_signal_evaluations: Array.from({ length: 25 }, (_, i) => ({ id: String(i).padStart(3, "0"), evaluated_at: NOW })) }, 7);
    const page = await getDetectionPage({ page: 2 });
    expect(page.total).toBe(25);
    expect(page.rows.map(r => r.id)).toEqual(["004", "003", "002", "001", "000"]);
  });

  it("includes more than 1,000 results and excludes reviews of non-sent advisories", async () => {
    const rows = advisories(1205);
    const reviews = rows.map((r, i) => ({ signal_id: r.signal_id, status: i === 1204 ? "TP" : "SL", result_r: i === 1204 ? 2 : -1, exit_candle_time: "2026-10-17T12:00:00.000Z" }));
    database({ tp_signal_advisories: [...rows, { ...rows[0], signal_id: "failed", delivery_status: "FAILED" }], tp_advisory_reviews: [...reviews, { signal_id: "failed", status: "TP", result_r: 2 }] });
    const overview = await getOverview();
    expect(overview.totalSentAdvisories).toBe(1205);
    expect(overview.reviewMetrics).toMatchObject({ reviewedSignals: 1205, wins: 1, losses: 1204, cumulativeR: -1202 });
    expect(overview.reviewStateCounts).toMatchObject({ TP: 1, SL: 1204, NO_REVIEW: 0 });
    expect(Object.values(overview.reviewStateCounts).reduce((a, b) => a + b, 0)).toBe(1205);
  });

  it("discloses maturity states rather than treating pending samples as losses or wins", async () => {
    const rows = advisories(7);
    const statuses = ["TP", "SL", "OPEN", "WAITING_ENTRY", "NO_ENTRY", "AMBIGUOUS"];
    database({ tp_signal_advisories: rows, tp_advisory_reviews: statuses.map((status, i) => ({ signal_id: rows[i]!.signal_id, status, result_r: status === "TP" ? 2 : status === "SL" ? -1 : null })) }, 3);
    const overview = await getOverview();
    expect(overview.pendingReviews).toBe(3);
    expect(overview.reviewMetrics).toMatchObject({ reviewedSignals: 2, cumulativeR: 1 });
    expect(Object.values(overview.reviewStateCounts)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    const markup = renderToStaticMarkup(createElement(ReviewMetricGrid, { metrics: overview.reviewMetrics }));
    expect(markup).toContain("未扣手续费、滑点和资金费");
    expect(markup).toContain("不是账户收益或账户回撤");
    expect(renderToStaticMarkup(createElement(ReviewStateSummary, { total: 7, counts: overview.reviewStateCounts }))).toContain("待首次复盘 1");
  });

  it("shows read failure separately from empty data without exposing database details", async () => {
    database({}, 7, "tp_signal_advisories");
    await expect(getSignalAdvisories()).rejects.toThrow("DASHBOARD_DATA_UNAVAILABLE");
    const markup = renderToStaticMarkup(createElement(DashboardError, { reset: () => undefined }));
    expect(markup).toContain("数据读取失败");
    expect(markup).toContain("重新读取");
    expect(markup).not.toContain("private database error details");
    database({});
    expect((await getSignalAdvisories()).total).toBe(0);
  });

  it("checks authorization before constructing the admin client", async () => {
    vi.mocked(hasDashboardAccess).mockResolvedValue(false);
    await expect(getOverview()).rejects.toThrow("DASHBOARD_ACCESS_DENIED");
    await expect(getCoverage()).rejects.toThrow("DASHBOARD_ACCESS_DENIED");
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it.each([
    ["SUCCEEDED", "2026-10-17T23:55:00.000Z", null, "正常", "正常"],
    ["SUCCEEDED", "2026-10-17T22:00:00.000Z", null, "需关注", "已过期"],
    ["RUNNING", "2026-10-17T23:59:00.000Z", "2026-10-18T00:09:00.000Z", "扫描中", "运行中"],
    ["RUNNING", "2026-10-17T23:40:00.000Z", "2026-10-17T23:50:00.000Z", "需关注", "已过期"],
    ["FAILED", "2026-10-17T23:55:00.000Z", null, "需关注", "失败"],
  ])("reports %s scan freshness without treating old success or expired execution as healthy", async (status, time, lease, systemStatus, dataStatus) => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    database({ ...slots(), tp_scan_runs: [{ id: "scan-1", status, started_at: time, completed_at: status === "RUNNING" ? null : time, lease_expires_at: lease }] });
    const overview = await getOverview();
    expect(overview).toMatchObject({ systemStatus, dataStatus });
  });

  it("does not accept a successful task without hourly and daily evidence", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    const success = [{ status: "SUCCEEDED", completed_at: NOW, started_at: NOW }];
    database({ tp_scan_runs: success });
    expect(await getOverview()).toMatchObject({ systemStatus: "需关注", incompleteHours: 24, currentReviewIssue: "UNCONFIRMED" });
    const current = slots();
    current.tp_scan_coverage[10]!.issue = "INVALID_EVALUATIONS";
    database({ ...current, tp_scan_runs: success });
    expect(await getOverview()).toMatchObject({ systemStatus: "需关注", incompleteHours: 1, missingScanHours: 0 });
    database({ ...slots(), tp_scan_runs: success, tp_signal_advisories: [{ delivery_status: "PENDING", delivery_lease_expires_at: null }] });
    expect(await getOverview()).toMatchObject({ systemStatus: "需关注", stalePending: 1 });
    database({ ...slots(), tp_scan_runs: success, tp_signal_advisories: [{ delivery_status: "UNKNOWN", last_attempt_at: "2025-01-01T00:00Z" }] });
    expect(await getOverview()).toMatchObject({ systemStatus: "正常", recentUnknown: 0, unknownDeliveries: 1 });
  });

  it("fetches the bounded monthly scan report once when the server does not cap it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    const { fetch } = database(slots(744), 1000);
    const window = await getCoverage();
    expect(window.scans).toHaveLength(744);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("/rpc/tp_scan_coverage"))).toHaveLength(1);
    database(slots(745), 1000);
    await expect(getCoverage()).rejects.toThrow("DASHBOARD_DATA_UNAVAILABLE");
  });

  it("checks 744 + 31 independent plans through capped RPC pages and rejects truncated or repeated slots", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    const data = slots(744);
    for (const row of data.tp_scan_coverage.slice(33, 90)) Object.assign(row, { scan_status: "MISSING", issue: "MISSING", evaluations: 0 });
    data.tp_review_coverage[0]!.issue = "MISSING_WATERMARK";
    database(data, 43);
    const window = await getCoverage();
    expect(window.scans.filter(row => row.issue)).toHaveLength(57);
    expect(window.reviews.filter(row => row.issue)).toHaveLength(1);
    const markup = renderToStaticMarkup(await CoveragePage({ searchParams: Promise.resolve({}) }));
    expect(markup).toContain("687 / 744");
    expect(markup).toContain("30 / 31");
    expect(markup).toContain("缺少覆盖时间");
    expect(markup).not.toContain("email_message_id");
    data.tp_scan_coverage[0] = { ...data.tp_scan_coverage[1]! };
    await expect(getCoverage()).rejects.toThrow("DASHBOARD_DATA_UNAVAILABLE");
    data.tp_review_coverage.pop();
    await expect(getCoverage()).rejects.toThrow("DASHBOARD_DATA_UNAVAILABLE");
  });

  it("isolates versions, UTC signal months and sealed cohorts before computing group returns", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2027-01-02T00:00Z");
    const rows = advisories(26);
    const reviews = rows.map((row,i) => ({
      signal_id: row.signal_id, status: "SL", result_r: -1, exit_reference: 98,
      entry_candle_time: "2026-10-17T01:07Z", exit_candle_time: "2026-10-17T02:15Z",
      stop_gap_r: i === 0 ? 1.5 : null, review_version: i === 24 ? "other" : "daily-review-001",
    }));
    rows[22]!.signal_time = "2026-11-30T23:59:59.999Z";
    rows[22]!.direction = "SHORT";
    rows[22]!.stop_loss = 102;
    reviews[22]!.exit_reference = 102;
    reviews[22]!.entry_candle_time = "2026-12-01T00:08Z";
    reviews[22]!.exit_candle_time = "2026-12-01T00:15Z";
    rows[23]!.signal_time = "2026-12-01T00:00:00Z";
    rows[25]!.strategy_version = "different";
    database({ tp_signal_advisories: rows, tp_advisory_reviews: reviews });
    const overview = await getOverview();
    expect(overview.report).toMatchObject({ sealed: 1, excluded: 1, total: 24, peak: 22 });
    expect(overview.report.groups[0]).toMatchObject({ total: 24, settled: 23, unknown: 1, crossed: 1, missingGap: 22, missingSnapshots: 24 });
    expect(overview.report.groups.find(g => g.month === "2026-11" && g.direction === "SHORT")).toMatchObject({ settled: 1 });
    expect(overview.report.groups.some(g => g.month === "2026-12")).toBe(false);
    expect(overview.report.index).toMatchObject({ cycles: 23 });
    const markup = renderToStaticMarkup(createElement(ReviewReport, { overview }));
    expect(markup).toContain("封存期内不展示中期经济检验");
    expect(markup).toContain("重叠 22 个");
    expect(markup.indexOf("<details>")).toBeLessThan(markup.indexOf("理论复合指数涨跌"));
    expect(markup).not.toContain("2026-12");
  });

  it("renders missing references, invalid directions and conflicting feedback conservatively", async () => {
    const broken = { ...advisories(1)[0], direction: null, grade: null, score: "", stop_loss: -1,
      take_profit: 0, suggested_entry_reference: "bad", signal_valid_until: null };
    database({ tp_signal_advisories: [broken], tp_signal_evaluations: [broken] });
    const page = await getSignalAdvisories();
    expect(page.rows[0]).toMatchObject({ direction: "UNKNOWN", grade: null, score: null, stopLoss: null,
      suggestedEntryReference: null, takeProfit: null, hasSnapshot: false });
    expect((await getDetectionPage()).rows[0]?.direction).toBe("UNKNOWN");
    const markup = renderToStaticMarkup(await SignalsPage({ searchParams: Promise.resolve({}) }));
    for (const label of ["方向未知", "截止未知", "缺快照", "规则匹配度"]) expect(markup).toContain(label);
    expect(markup).not.toContain("做多");
    expect(hasFeedbackConflict([{ event: "SEEN" }, { event: "ADOPTED" }])).toBe(false);
    expect(hasFeedbackConflict([{ event: "SKIPPED" }, { event: "ADOPTED" }])).toBe(true);
  });

  it("loads all review inputs so older signals are not starved by the API cap", async () => {
    const rows = advisories(1205);
    const { client } = database({ tp_review_inputs: rows, tp_advisory_reviews: rows.map(r => ({ signal_id: r.signal_id, status: "OPEN", review_version: "daily-review-001" })) });
    const store = new SupabaseSignalReviewStore(client);
    expect(await store.loadSentAdvisories()).toHaveLength(1205);
    expect(await store.loadActiveReviews()).toHaveLength(1205);
  });

  it("fails closed when a page cannot be completed or the count changes during a read", async () => {
    await expect(readCompleteRange(async () => ({ data: [], count: 3, error: null }))).rejects.toThrow("DATA_READ_INCOMPLETE");
    await expect(readCompleteRange(async offset => ({ data: [offset], count: offset === 0 ? 2 : 3, error: null }))).rejects.toThrow("DATA_CHANGED_DURING_READ");
  });

  it("groups simultaneous exits before measuring theoretical drawdown", () => {
    const rows = [{ resultR: 2, exitCandleTime: NOW }, { resultR: -1, exitCandleTime: NOW }];
    expect(calculateReviewMetrics(rows).maxDrawdownR).toBe(0);
    expect(calculateReviewMetrics([...rows].reverse()).maxDrawdownR).toBe(0);
  });
});

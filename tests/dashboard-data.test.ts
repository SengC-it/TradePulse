import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { hasDashboardAccess } from "@/lib/dashboard/access";
import { getDetectionPage, getOverview, getReviews, getSignalAdvisories } from "@/lib/dashboard/queries";
import { calculateReviewMetrics } from "@/lib/dashboard/metrics";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { readCompleteRange } from "@/lib/supabase/read-pages";
import { SupabaseSignalReviewStore } from "@/lib/signal-review/store";
import SignalsPage from "@/app/dashboard/signals/page";
import ReviewsPage from "@/app/dashboard/reviews/page";
import OverviewPage from "@/app/dashboard/page";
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
    for (const [column, condition] of url.searchParams) {
      if (["select", "order", "limit", "offset"].includes(column)) continue;
      const dot = condition.indexOf(".");
      const op = condition.slice(0, dot), value = condition.slice(dot + 1);
      rows = rows.filter(row => {
        if (op === "eq") return String(row[column]) === value;
        if (op === "gte") return String(row[column]) >= value;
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
    rows[1] = { ...rows[1], delivery_status: "UNKNOWN" };
    database({ tp_signal_advisories: rows, tp_scan_runs: [
      { id: "s1", run_key: "hourly-1h:2026-10-17T00:00:00.000Z", scheduled_for: "2026-10-17T00:05:00.000Z", started_at: "2026-10-17T00:05:00.000Z" },
      { id: "s2", run_key: "hourly-1h:2026-10-17T23:00:00.000Z", scheduled_for: "2026-10-17T23:05:00.000Z", started_at: "2026-10-17T23:05:00.000Z" },
      { id: "s3", run_key: "manual-other", scheduled_for: "2026-10-17T23:15:00.000Z", started_at: "2026-10-17T23:15:00.000Z" },
    ] }, 1);
    expect(await getOverview()).toMatchObject({ unknownDeliveries: 1, missingScanHours: 22, totalSentAdvisories: 1 });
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
    database({ tp_scan_runs: [{ id: "scan-1", status, started_at: time, completed_at: status === "RUNNING" ? null : time, lease_expires_at: lease }] });
    const overview = await getOverview();
    expect(overview).toMatchObject({ systemStatus, dataStatus });
  });

  it("loads all review inputs so older signals are not starved by the API cap", async () => {
    const rows = advisories(1205);
    const { client } = database({ tp_signal_advisories: rows, tp_advisory_reviews: rows.map(r => ({ signal_id: r.signal_id, status: "OPEN", review_version: "daily-review-001" })) });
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

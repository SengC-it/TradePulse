import { STRATEGY_VERSION } from "../config/constants.ts";
import type { createSupabaseAdminClient } from "../supabase/admin.ts";
import { readCompleteRange } from "../supabase/read-pages.ts";

type Client = ReturnType<typeof createSupabaseAdminClient>;
const hour = 3_600_000;
const day = 24 * hour;

type Evidence = {
  planned: string; attempts: number | null; started: string | null; completed: string | null;
  issue: string | null; error_code: string | null;
};
export type ScanEvidence = Evidence & {
  slot: string; observed: string | null; scan_status: string; evaluations: number;
  formal_candidates: number; registered: number; sent: number; failed: number;
  pending: number; uncertain: number; accepted_at: string[] | null;
};
export type ReviewEvidence = Evidence & {
  review_key: string; review_status: string; coverage_through: string | null;
};

function lastReviewDue(now: number) {
  return Math.floor((now - 16.5 * hour) / day) * day + 16.25 * hour;
}

export function scanIssue(row: ScanEvidence): string | null {
  if (row.issue) return row.issue;
  if (row.scan_status !== "SUCCEEDED") return row.scan_status || "UNCONFIRMED";
  if (row.issue !== null || row.evaluations !== 10) return "INVALID_EVALUATIONS";
  return null;
}

export function reviewIssue(row: ReviewEvidence | undefined, planned: number): string | null {
  if (!row || Date.parse(row.planned) !== planned) return "UNCONFIRMED";
  if (row.issue) return row.issue;
  if (row.review_status !== "SUCCEEDED") return row.review_status || "UNCONFIRMED";
  const through = Date.parse(row.coverage_through ?? "");
  const completed = Date.parse(row.completed ?? "");
  return row.issue === null && through >= planned - 1 && through <= completed ? null : "STALE_WATERMARK";
}

// Both the public health response and the authorized view use this due-time check.
export async function currentEvidence(client: Client, now = Date.now()) {
  const last = Math.floor((now - 15 * 60_000) / hour) * hour;
  const [hours, due, pending, unknown] = await Promise.all([
    client.rpc("tp_scan_coverage", { p_last: new Date(last).toISOString(), p_hours: 24, p_version: STRATEGY_VERSION }),
    client.rpc("tp_review_coverage", { p_as_of: new Date(now).toISOString() }).order("planned", { ascending: false }).limit(1),
    client.from("tp_signal_advisories").select("signal_id", { count: "exact", head: true })
      .eq("delivery_status", "PENDING")
      .or("delivery_lease_expires_at.is.null,delivery_lease_expires_at.lte." + new Date(now).toISOString()),
    client.from("tp_signal_advisories").select("signal_id", { count: "exact", head: true })
      .eq("delivery_status", "UNKNOWN").gte("last_attempt_at", new Date(now - day).toISOString()),
  ]);
  if (hours.error || due.error || pending.error || unknown.error || unknown.count === null || pending.count === null
      || !Array.isArray(hours.data) || !Array.isArray(due.data)) throw new Error("COVERAGE_UNAVAILABLE");
  const confirmed = new Set<number>();
  const seen = new Set<number>();
  for (const row of hours.data as ScanEvidence[]) {
    const slot = Date.parse(row.slot);
    if (row.scan_status !== "MISSING") seen.add(slot);
    if (!scanIssue(row)) confirmed.add(slot);
  }
  const expected = Array.from({ length: 24 }, (_, i) => last - i * hour);
  return {
    incompleteHours: expected.filter(t => !confirmed.has(t)).length,
    missingHours: expected.filter(t => !seen.has(t)).length,
    currentReviewIssue: reviewIssue(due.data[0], lastReviewDue(now)),
    stalePending: pending.count, recentUnknown: unknown.count,
  };
}

// Order and count every page. Never interpret a truncated API response as a clean window.
export async function rollingEvidence(client: Client, now = Date.now()) {
  const last = Math.floor(now / hour) * hour - hour;
  const due = lastReviewDue(now);
  const [scans, reviews] = await Promise.all([
    readCompleteRange<ScanEvidence>((offset, size) => client.rpc("tp_scan_coverage", {
      p_last: new Date(last).toISOString(), p_hours: 744, p_version: STRATEGY_VERSION,
    }, { count: "exact" }).order("slot", { ascending: false }).range(offset, offset + size - 1), 0, 744),
    readCompleteRange<ReviewEvidence>((offset, size) => client.rpc("tp_review_coverage", {
      p_as_of: new Date(now).toISOString(),
    }, { count: "exact" }).order("planned", { ascending: false }).range(offset, offset + size - 1)),
  ]);
  if (scans.total !== 744 || scans.rows.length !== 744 || reviews.rows.length !== 31 ||
      scans.rows.some((s, i) => Date.parse(s.slot) !== last - i * hour || Date.parse(s.planned) !== last - i * hour + 300000) ||
      reviews.rows.some((r, i) => Date.parse(r.planned) !== due - i * day)) throw new Error("INCOMPLETE_SLOT_WINDOW");
  return {
    scans: scans.rows.map(row => ({ ...row, issue: scanIssue(row) })),
    reviews: reviews.rows.map((row, i) => ({ ...row, issue: reviewIssue(row, due - i * day) })),
  };
}

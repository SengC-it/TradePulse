import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";

const minute = 60000;
const health = "https://tradepulse-coral.vercel.app/api/health";
const actions = "https://api.github.com/repos/SengC-it/TradePulse/actions/workflows/scan-freshness.yml/runs?branch=main&event=schedule&status=success&per_page=1";

export function serviceCheck(body, now) {
  const a = body?.advisory;
  if (body?.service !== "tradepulse" || body.environment !== "production" || body.trading?.enabled !== false) return "INVALID_SERVICE";
  if (body.database?.connectivity !== "ok") return "DATABASE";
  const age = now - Date.parse(a?.lastSuccessfulScan);
  if (!(age >= 0 && age <= 75 * minute)) return "SCAN_STALE";
  const due = Math.floor((now - 990 * minute) / 86400000) * 86400000 + 975 * minute;
  const reviewed = Date.parse(a.lastReview);
  if (!(reviewed >= due && reviewed <= now)) return "REVIEW_OVERDUE";
  const through = Date.parse(a.lastReviewThrough);
  if (!(through >= due - 1 && through <= reviewed) ||
      (a.currentReviewIssue !== null && a.currentReviewIssue !== "LATE")) return "REVIEW_UNVERIFIED";
  if (a.stalePending !== 0) return "DELIVERY_PENDING";
  if (a.incompleteHours !== 0) return "SCAN_INCOMPLETE";
  if (a.recentUnknown !== 0) return "DELIVERY_UNKNOWN";
  return body.status === "ok" ? null : "DEGRADED";
}

export function workflowCheck(body, now) {
  const run = body?.workflow_runs?.[0];
  if (!run) return "NO_SCHEDULE_SUCCESS";
  const age = now - Date.parse(run.updated_at);
  if (run.event !== "schedule" || run.conclusion !== "success" || run.head_branch !== "main"
      || !Number.isFinite(age) || age < 0) return "INVALID_WORKFLOW";
  return age <= 120 * minute ? null : "WORKFLOW_STALE";
}

const day = 86400000;
const unknownReason = /^(PROBE_|CURL_|INVALID_JSON|INVALID_SERVICE|INVALID_WORKFLOW|NETWORK|NO_SCHEDULE_SUCCESS)/;
const resultOf = reason => !reason ? "OK" : unknownReason.test(reason) ? "UNKNOWN" : "FAULT";

// Presence of a poll is distinct from a successful observation. Never infer observations
// between consecutive samples, including when the local machine has been asleep.
export function recordCheck(state, channel, reason, now, sourceAt = null) {
  const last = state.history?.findLast(row => row.channel === channel) ?? state[channel];
  const observation = {
    channel, at: now, result: resultOf(reason), reason,
    sourceAt: Number.isFinite(sourceAt) ? sourceAt : null,
    gapMs: last && now - last.at > 7.5 * minute ? now - last.at : null,
  };
  state.history ??= [];
  state.history.push(observation);
  state.history = state.history.filter(row => row.at >= now - 31 * day);
  observe(state, channel, reason, now);
  return observation;
}

export function watchSummary(state, now) {
  return Object.fromEntries(["service", "workflow"].map(channel => {
    const rows = (state.history ?? []).filter(r => r.channel === channel && r.at >= now - 31 * day);
    const last = rows.at(-1);
    const fresh = last && now >= last.at && now - last.at <= 10 * minute;
    return [channel, {
      result: fresh ? last.result : "UNKNOWN",
      lastCheck: last?.at ?? null, sourceAt: last?.sourceAt ?? null,
      firstCheck: rows[0]?.at ?? null, observations: rows.length,
      failures: rows.filter(r => r.result === "FAULT").length,
      unreadable: rows.filter(r => r.result === "UNKNOWN").length,
      gaps: rows.filter(r => r.gapMs).length,
      longestGapMs: rows.reduce((max, r) => Math.max(max, r.gapMs ?? 0), 0),
    }];
  }));
}

// Only consecutive observations count. An open incident survives a restart or sleep.
export function observe(state, channel, reason, now) {
  const last = state[channel];
  if (last && now - last.at < 4 * minute) return;
  const result = resultOf(reason);
  const failedTwice = reason && last?.reason && result === resultOf(last.reason) && now - last.at <= 10 * minute;
  const open = Boolean(reason && (last?.open || failedTwice));
  const scope = result === "UNKNOWN" ? "monitor" : channel;
  const changed = open && last?.open && last.scope && scope !== last.scope && failedTwice;
  if (open !== Boolean(last?.open) || changed) {
    state.events.push({ id: channel + "-" + now, channel, type: open ? "FAULT" : "RECOVERED",
      at: new Date(now).toISOString(), reason: reason ?? last.reason, scope: open ? scope : last.scope ?? channel });
  }
  state[channel] = {
    at: now, reason, open,
    scope: open && last?.open && !changed ? last.scope ?? scope : scope,
  };
}

async function probe(url, check) {
  const result = (reason, sourceAt = null) => ({ reason, at: Date.now(), sourceAt });
  try {
    const curl = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "curl.exe") : "curl";
    const { stdout } = await promisify(execFile)(curl, ["-q","-fsS","--max-time","35","--proto","=https",url],
      { windowsHide:true, timeout:45000 });
    const body = JSON.parse(stdout);
    const timestamp = check === workflowCheck ? body?.workflow_runs?.[0]?.updated_at : body?.advisory?.lastSuccessfulScan;
    return result(check(body, Date.now()), Date.parse(timestamp));
  } catch (error) {
    if (error.killed || error.code === 28) return result("PROBE_TIMEOUT");
    if (error instanceof SyntaxError) return result("INVALID_JSON");
    return result(Number.isInteger(error.code) ? "CURL_" + error.code : "PROBE_UNAVAILABLE");
  }
}

async function main(mode, directory) {
  if (mode === "github") {
    for (let i = 0; i < 2; i++) {
      const { reason, at, sourceAt } = await probe(health, serviceCheck);
      console.log(JSON.stringify({ channel: "service", checkedAt: new Date(at), sourceAt, result: resultOf(reason), reason }));
      if (!reason) return;
      if (!i) await wait(minute);
    }
    process.exitCode = 1;
    return;
  }
  if (!directory || !["poll","claim","status","history"].includes(mode)) throw new Error("Expected poll|claim|status|history and a state directory");
  const path = join(directory,"watch.json");
  const state = existsSync(path) ? JSON.parse(readFileSync(path,"utf8")) : { events:[] };
  if (mode === "poll") {
    const [service,workflow] = await Promise.all([probe(health,serviceCheck),probe(actions,workflowCheck)]);
    recordCheck(state, "service", service.reason, service.at, service.sourceAt);
    recordCheck(state, "workflow", workflow.reason, workflow.at, workflow.sourceAt);
    writeFileSync(path+".tmp", JSON.stringify(state));
    renameSync(path+".tmp",path);
  }
  if (mode === "claim") {
    const claimed = [];
    for (const event of state.events) {
      if (!/^(service|workflow)-\d+$/.test(event.id)) throw new Error("Invalid event");
      try {
        writeFileSync(join(directory,event.id+".claimed"),event.at,{flag:"wx"});
        claimed.push(event);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    console.log(JSON.stringify({ claimed, lastPoll:state.service?.at ?? null, summary: watchSummary(state, Date.now()) }));
  } else if (mode === "history") {
    console.log(JSON.stringify((state.history ?? []).filter(row => row.at >= Date.now() - 31 * day)));
  } else {
    console.log(JSON.stringify({ service: state.service, workflow: state.workflow, events: state.events, summary: watchSummary(state, Date.now()) }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2],process.argv[3]);
}

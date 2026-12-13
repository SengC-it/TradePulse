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
  if (a.incompleteHours !== 0) return "SCAN_INCOMPLETE";
  if (a.recentUnknown !== 0) return "DELIVERY_UNKNOWN";
  return body.status === "ok" ? null : "DEGRADED";
}

export function workflowCheck(body, now) {
  const run = body?.workflow_runs?.[0];
  if (!run) return "NO_SCHEDULE_SUCCESS";
  const age = now - Date.parse(run.updated_at);
  return run.event === "schedule" && run.conclusion === "success" && run.head_branch === "main"
    && age >= 0 && age <= 120 * minute ? null : "WORKFLOW_STALE";
}

// Only consecutive observations count. An open incident survives a restart or sleep.
export function observe(state, channel, reason, now) {
  const last = state[channel];
  if (last && now - last.at < 4 * minute) return;
  const failedTwice = reason && last?.reason && now - last.at <= 10 * minute;
  const open = Boolean(reason && (last?.open || failedTwice));
  if (open !== Boolean(last?.open)) {
    state.events.push({ id: channel + "-" + now, channel, type: open ? "FAULT" : "RECOVERED",
      at: new Date(now).toISOString(), reason: reason ?? last.reason });
  }
  state[channel] = { at: now, reason, open };
}

async function probe(url, check) {
  try {
    const curl = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "curl.exe") : "curl";
    const { stdout } = await promisify(execFile)(curl, ["-q","-fsS","--max-time","35","--proto","=https",url],
      { windowsHide:true, timeout:45000 });
    return check(JSON.parse(stdout), Date.now());
  } catch (error) {
    if (error.killed || error.code === 28) return "PROBE_TIMEOUT";
    if (error instanceof SyntaxError) return "INVALID_JSON";
    return Number.isInteger(error.code) ? "CURL_" + error.code : "PROBE_UNAVAILABLE";
  }
}

async function main(mode, directory) {
  if (mode === "github") {
    for (let i = 0; i < 2; i++) {
      const reason = await probe(health, serviceCheck);
      if (!reason) return;
      console.log(reason);
      if (!i) await wait(minute);
    }
    process.exitCode = 1;
    return;
  }
  if (!directory || !["poll","claim","status"].includes(mode)) throw new Error("Expected poll|claim|status and a state directory");
  const path = join(directory,"watch.json");
  const state = existsSync(path) ? JSON.parse(readFileSync(path,"utf8")) : { events:[] };
  if (mode === "poll") {
    const [service,workflow] = await Promise.all([probe(health,serviceCheck),probe(actions,workflowCheck)]);
    const now = Date.now();
    observe(state,"service",service,now);
    observe(state,"workflow",workflow,now);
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
    console.log(JSON.stringify({ claimed, lastPoll:state.service?.at ?? null }));
  } else {
    console.log(JSON.stringify(state));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2],process.argv[3]);
}

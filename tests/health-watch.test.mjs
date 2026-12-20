import { describe, expect, it } from "vitest";
import { recordCheck, watchSummary, observe, serviceCheck, workflowCheck } from "../ops/health-watch.mjs";

const now = Date.parse("2026-12-12T16:30:00Z");
const minute = 60000;
const advisory = {
  lastSuccessfulScan: new Date(now-75*minute).toISOString(), lastReview:"2026-12-12T16:15:00Z",
  lastReviewThrough:"2026-12-12T16:14:59.999Z", currentReviewIssue:null, stalePending:0,
  lastError:"SMTP_DELIVERY_FAILED", incompleteHours:0, recentUnknown:0,
};
const body = { service:"tradepulse", environment:"production", status:"ok",
  trading:{enabled:false}, database:{connectivity:"ok"}, advisory };

describe("independent monitoring", () => {
  it("ignores historical errors and requires the current scan, review, coverage and delivery checks", () => {
    expect(serviceCheck(body,now)).toBeNull();
    expect(serviceCheck(body,now+1)).toBe("SCAN_STALE");
    for (const changes of [{ lastReview:"2026-12-11T16:15:00Z" }, { incompleteHours:1 },
      { recentUnknown:1 }, { lastSuccessfulScan:null }, { currentReviewIssue:"MISSING" }, { stalePending:1 }, { lastReviewThrough:null }]) {
      expect(serviceCheck({ ...body,advisory:{...advisory,...changes} },now)).toBeTruthy();
    }
    for (const bad of [null,{}, { ...body, database:{} }, { ...body,environment:"preview" }, { ...body,status:"degraded" }]) {
      expect(serviceCheck(bad,now)).toBeTruthy();
    }
  });
  it("uses the most recent scheduled success across commits, not a manual or failed run", () => {
    const run = {event:"schedule",head_branch:"main",conclusion:"success",updated_at:new Date(now-120*minute).toISOString()};
    expect(workflowCheck({workflow_runs:[run]},now)).toBeNull();
    expect(workflowCheck({workflow_runs:[run]},now+1)).toBe("WORKFLOW_STALE");
    expect(workflowCheck({workflow_runs:[{...run,event:"workflow_dispatch"}]},now)).toBeTruthy();
    expect(workflowCheck({workflow_runs:[]},now)).toBeTruthy();
  });
  it("debounces independent incidents and records one recovery after restart", () => {
    let state = { events:[] };
    for (const [i,reason] of ["NETWORK",null,"NETWORK","DATABASE","DATABASE",null,null].entries()) {
      observe(state,"service",reason,now+i*5*minute);
      observe(state,"workflow","WORKFLOW_STALE",now+i*5*minute);
      state = JSON.parse(JSON.stringify(state));
    }
    expect(state.events.map(x=>[x.channel,x.type])).toEqual([["workflow","FAULT"],["service","FAULT"],["service","RECOVERED"]]);
  });
  it("keeps bounded evidence of missed checks and unknown probes separately from production incidents", () => {
    const state = { events: [] };
    expect(watchSummary(state, now).service.result).toBe("UNKNOWN");
    recordCheck(state, "service", null, now - 32*86400000);
    recordCheck(state, "service", null, now, now - minute);
    recordCheck(state, "workflow", "WORKFLOW_STALE", now);
    recordCheck(state, "service", "PROBE_TIMEOUT", now+20*minute);
    recordCheck(state, "workflow", "WORKFLOW_STALE", now+5*minute);
    recordCheck(state, "service", "CURL_28", now+25*minute);
    expect(state.events.map(e=>[e.scope,e.channel])).toEqual([["workflow","workflow"],["monitor","service"]]);
    const summary = watchSummary(state, now+25*minute);
    expect(summary.service).toMatchObject({result:"UNKNOWN",unreadable:2,failures:0,observations:3});
    expect(summary.workflow).toMatchObject({result:"UNKNOWN",failures:2});
    expect(state.history.some(r=>r.gapMs===20*minute)).toBe(true);
    recordCheck(state,"service","SCAN_STALE",now+30*minute);
    recordCheck(state,"service","SCAN_STALE",now+35*minute);
    recordCheck(state,"service",null,now+40*minute);
    expect(state.events.slice(-2).map(e=>[e.scope,e.type])).toEqual([["service","FAULT"],["service","RECOVERED"]]);
  });
  it("does not count an unreadable probe as proof of a service outage, or vice versa", () => {
    for (const [first, next, scope] of [["NETWORK", "DATABASE", "service"], ["DATABASE", "PROBE_TIMEOUT", "monitor"]]) {
      const state = { events: [] };
      recordCheck(state, "service", first, now);
      recordCheck(state, "service", next, now + 5 * minute);
      expect(state.events).toHaveLength(0);
      recordCheck(state, "service", next, now + 10 * minute);
      expect(state.events).toMatchObject([{ scope, type: "FAULT" }]);
    }
  });
  it("labels malformed and future workflow timestamps as unknown and measures actual probe gaps", () => {
    const state = { events: [] };
    for (const updated_at of ["invalid", new Date(now + 60000).toISOString()]) {
      const run = { event: "schedule", head_branch: "main", conclusion: "success", updated_at };
      expect(recordCheck(state, "workflow", workflowCheck({ workflow_runs: [run] }, now), now).result).toBe("UNKNOWN");
    }
    recordCheck(state, "service", null, now);
    recordCheck(state, "service", null, now + 3 * minute);
    recordCheck(state, "service", null, now + 9 * minute);
    expect(watchSummary(state, now + 9 * minute).service.gaps).toBe(0);
  });
  it("does not count rapid retries or a sleep gap as consecutive failures", () => {
    const state = {events:[]};
    for (const i of [0,1,60,65]) observe(state,"service","NETWORK",now+i*minute);
    expect(state.events.map(e=>e.at)).toEqual([new Date(now+65*minute).toISOString()]);
  });
});

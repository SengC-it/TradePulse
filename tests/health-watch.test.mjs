import { describe, expect, it } from "vitest";
import { observe, serviceCheck, workflowCheck } from "../ops/health-watch.mjs";

const now = Date.parse("2026-12-12T16:30:00Z");
const minute = 60000;
const advisory = {
  lastSuccessfulScan: new Date(now-75*minute).toISOString(), lastReview:"2026-12-12T16:15:00Z",
  lastError:"SMTP_DELIVERY_FAILED", incompleteHours:0, recentUnknown:0,
};
const body = { service:"tradepulse", environment:"production", status:"ok",
  trading:{enabled:false}, database:{connectivity:"ok"}, advisory };

describe("independent monitoring", () => {
  it("ignores historical errors and requires the current scan, review, coverage and delivery checks", () => {
    expect(serviceCheck(body,now)).toBeNull();
    expect(serviceCheck(body,now+1)).toBe("SCAN_STALE");
    for (const changes of [{ lastReview:"2026-12-11T16:15:00Z" }, { incompleteHours:1 },
      { recentUnknown:1 }, { lastSuccessfulScan:null }]) {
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
  it("does not count rapid retries or a sleep gap as consecutive failures", () => {
    const state = {events:[]};
    for (const i of [0,1,60,65]) observe(state,"service","NETWORK",now+i*minute);
    expect(state.events.map(e=>e.at)).toEqual([new Date(now+65*minute).toISOString()]);
  });
});

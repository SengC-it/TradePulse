import { expect, it, vi } from "vitest";
import { runScheduled } from "../ops/scheduler.mjs";

const event = {cron:"5 * * * *",scheduledTime:0};
it.each([[401,{}],[503,{outcome:"PARTIAL"}],[200,{outcome:"NO_SIGNAL",dataFreshness:"NO_SIGNAL"}],[200,{outcome:"NO_SIGNAL",errors:["DB_FAILURE"]}]])("rejects unconfirmed scans",async(status,body)=>{
  await expect(runScheduled(event,{CRON_SECRET:"fixture"},async()=>Response.json(body,{status}))).rejects.toThrow("ORIGIN_JOB_UNCONFIRMED");
});
it("routes the daily review separately and propagates a timeout",async()=>{
 const request=vi.fn(async()=>Response.json({outcome:"SUCCEEDED",errors:[]}));
 await runScheduled({...event,cron:"15 16 * * *"},{CRON_SECRET:"fixture"},request);
 expect(request.mock.calls[0][0]).toMatch(/signal-review$/);
 expect(request.mock.calls[0][1].method).toBe("POST");
 expect(request.mock.calls[0][1].redirect).toBe("manual");
 await expect(runScheduled(event,{CRON_SECRET:"fixture"},async()=>new Response(null,{status:307}))).rejects.toThrow("ORIGIN_JOB_UNCONFIRMED");
 await expect(runScheduled(event,{CRON_SECRET:"fixture"},async()=>{throw new Error("timeout");})).rejects.toThrow("timeout");
});

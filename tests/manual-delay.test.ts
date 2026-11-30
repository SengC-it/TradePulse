import { describe, it, expect } from "vitest";
import { MINUTE, evaluateDelay, type ShadowAlert } from "../src/lib/shadow-review/manual-delay.ts";
const epoch = Date.UTC(2026,11,1,7), sent = epoch + 1234;
const alert: ShadowAlert = { signal_id:"a".repeat(64),symbol:"BTCUSDT",direction:"LONG",sent_at:new Date(sent).toISOString(),
 signal_time:new Date(epoch-1).toISOString(),signal_valid_until:new Date(epoch+60*MINUTE-1).toISOString(),score:81,suggested_entry_reference:100,stop_loss:98 };
const bars = Array.from({length:1450},(_,i)=>({symbol:"BTCUSDT" as const,openTime:epoch+(i+1)*MINUTE,closeTime:epoch+(i+2)*MINUTE-1,
 open:100,close:101,high:102,low:99,volume:1,quoteVolume:100,tradeCount:1,takerBuyBaseVolume:0,takerBuyQuoteVolume:0}));
const settlement={symbol:"BTCUSDT" as const,fundingTime:epoch+60*MINUTE,fundingRate:.001,directMarkPrice:100};
const later=epoch+2*86400000;
describe("manual-delay-001",()=>{
 it("starts on the next minute and applies signed funding, both sides of costs and excursions",()=>{
  const long=evaluateDelay(alert,5,1,later,bars,[settlement]);
  expect(long).toMatchObject({status:"READY",start:epoch+6*MINUTE,grossR:.5,fundingR:-.05,favorableR:1,adverseR:-.5,referenceRetouched:true});
  expect("modeledNetR" in long && long.modeledNetR).toBeCloseTo(.3495);
  expect(evaluateDelay({...alert,direction:"SHORT",stop_loss:102},5,1,later,bars,[settlement])).toMatchObject({grossR:-.5,fundingR:.05});
 });
 it("preserves expired, immature, missing price and missing funding outcomes",()=>{
  expect(evaluateDelay({...alert,signal_valid_until:alert.sent_at},5,1,later,bars,[]).status).toBe("EXPIRED");
  expect(evaluateDelay(alert,15,24,epoch+3600000,bars,[]).status).toBe("IMMATURE");
  expect(evaluateDelay(alert,5,1,later,[],[]).status).toBe("MARKET_DATA_MISSING");
  expect(evaluateDelay(alert,5,1,later,bars,[]).status).toBe("FUNDING_UNVERIFIED");
 });
});

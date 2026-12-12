import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { RESEARCH_SYMBOLS as symbols } from "../src/lib/config/constants.ts";
import { evaluateDelay, MINUTE, DELAYS } from "../src/lib/shadow-review/manual-delay.ts";

const hour = 60 * MINUTE, from = Date.parse("2026-08-01T00:00Z"), until = Date.parse("2026-12-01T00:00Z");
const file = name => readFileSync(".tmp/b2/" + name);
const hash = data => createHash("sha256").update(data).digest("hex");
const rows = JSON.parse(file("cohort.json"));
const sources = {};
assert.equal(rows.length, 641);
const prior = new Map();
for (const a of rows) {
  assert(symbols.includes(a.symbol) && ["LONG","SHORT"].includes(a.direction));
  assert(a.t >= Date.parse("2026-08-23T00:00Z") && a.t < until && a.sent >= a.t && a.sent < a.expiry);
  assert(a.entry > 0 && a.stop > 0 && a.entry !== a.stop && a.expiry === a.t + hour);
  const last = prior.get(a.symbol + a.direction);
  assert(!last || a.t > last.t);
  a.run = last && a.t === last.t + hour ? last.run + 1 : 1;
  prior.set(a.symbol + a.direction, a);
}
function csv(name) {
  const sha = hash(file(name + ".zip"));
  assert.equal(sha, file(name + ".sha").toString().split(/\s/)[0]);
  const data = file(name + ".csv");
  sources[name] = { zip: sha, csv: hash(data) };
  return data.toString().trim().split(/\r?\n/).slice(1);
}
const results = [];
for (const symbol of symbols) {
  const bars = [], funding = [];
  for (const month of ["08","09","10","11"]) {
    const prefix = symbol + "-2026-" + month + "-";
    const marks = csv(prefix + "markPriceKlines");
    const klines = csv(prefix + "klines");
    assert.equal(marks.length, klines.length);
    const offset = bars.length;
    klines.forEach((line,i) => {
      const [openTime,open,high,low,close,,closeTime] = line.split(",").map(Number);
      assert.equal(openTime, from + bars.length * MINUTE);
      assert.equal(closeTime, openTime + MINUTE - 1);
      assert(low > 0 && low <= Math.min(open,close) && high >= Math.max(open,close) && Number.isFinite(high));
      assert.equal(Number(marks[i].split(",",1)[0]), openTime);
      bars.push({ symbol,openTime,open,high,low,close,closeTime });
    });
    for (const line of csv(prefix + "fundingRate")) {
      const [fundingTime,interval,fundingRate] = line.split(",").map(Number);
      assert.equal(interval,8);
      const slot = from + funding.length * 8 * hour;
      assert(fundingTime >= slot && fundingTime < slot + MINUTE && Number.isFinite(fundingRate));
      const directMarkPrice = Number(marks[(slot-from)/MINUTE-offset].split(",")[1]);
      assert(directMarkPrice > 0 && Number.isFinite(directMarkPrice));
      // Adapter for the existing shadow evaluator. This is a minute-open proxy.
      funding.push({ symbol,fundingTime,fundingRate,directMarkPrice });
    }
  }
  assert.equal(bars.length * MINUTE, until-from);
  assert.equal(funding.length * 8 * hour, until-from);
  for (const a of rows.filter(r => r.symbol === symbol)) {
    const alert = { ...a, sent_at:new Date(a.sent).toISOString(), signal_valid_until:new Date(a.expiry).toISOString(),
      suggested_entry_reference:a.entry, stop_loss:a.stop };
    const i = Math.ceil((a.sent-from)/MINUTE);
    for (const delay of DELAYS) {
      const cell = evaluateDelay(alert, delay, 4, until, bars.slice(i+delay,i+delay+240), funding);
      if (cell.status !== "READY") {
        assert.equal(cell.status,"IMMATURE");
        continue;
      }
      results.push({ ...a, ...cell, risk:Math.abs(a.entry-a.stop), batch:a.t+"|"+a.direction });
    }
  }
}

function summarize(sample) {
  const exits = new Map();
  let stress = 0, peak = 0, total = 0, drawdown = 0;
  for (const x of sample) {
    exits.set(x.end,(exits.get(x.end) ?? 0)+x.modeledNetR);
    stress += x.stressedNetR;
  }
  for (const [,change] of [...exits].sort(([a],[b])=>a-b)) {
    total += change;
    peak = Math.max(peak,total);
    drawdown = Math.max(drawdown,peak-total);
  }
  return { n:sample.length, total, mean:sample.length ? total/sample.length : null,
    stressMean:sample.length ? stress/sample.length : null, drawdown };
}
function capital(sample, field) {
  let equity = 100, peak = 100, drawdown = 0, accepted = 0;
  const slots = new Map();
  for (const t of [...new Set(sample.flatMap(x=>[x.start,x.end]))].sort((a,b)=>a-b)) {
    for (const [symbol,slot] of slots) if (slot.end === t) {
      equity += slot.pnl;
      slots.delete(symbol);
    }
    peak = Math.max(peak,equity);
    drawdown = Math.max(drawdown,1-equity/peak);
    for (const x of sample.filter(r=>r.start===t)) {
      if (slots.has(x.symbol)) continue;
      const free = equity - [...slots.values()].reduce((s,v)=>s+v.amount,0);
      const amount = Math.min(free,equity/5);
      if (amount <= 0) continue;
      slots.set(x.symbol,{ end:x.end, amount, pnl:amount*x[field]*x.risk/x.entry });
      accepted++;
    }
  }
  return { accepted, changePct:equity-100, drawdownPct:100*drawdown };
}
const report = { cohort:hash(JSON.stringify(JSON.parse(file("cohort.json")))), sources, delays:{} };
for (const delay of DELAYS) {
  const sample = results.filter(x=>x.delay===delay);
  const groups = Object.groupBy(sample,x=>x.batch);
  const policies = {};
  for (const policy of ["all","first","2h","4h"]) {
    const kept = new Map();
    const selected = new Set(rows.filter(a=>{
      if (policy==="first") return a.run===1;
      const key = a.symbol+a.direction;
      if (policy!=="all" && a.t-kept.get(key) < parseInt(policy)*hour) return false;
      kept.set(key,a.t);
      return true;
    }).map(a=>a.symbol+a.direction+a.t));
    const subset = sample.filter(x=>selected.has(x.symbol+x.direction+x.t));
    policies[policy] = { ...summarize(subset), candidates:selected.size, batches:new Set(subset.map(r=>r.batch)).size,
      base:capital(subset,"modeledNetR"), stress:capital(subset,"stressedNetR") };
  }
  const split = key => Object.fromEntries(Object.entries(Object.groupBy(sample,key)).map(([k,v])=>[k,summarize(v)]));
  report.delays[delay] = { missing:rows.length-sample.length, policies,
    batchMean:Object.values(groups).reduce((s,v)=>s+summarize(v).mean,0)/Object.keys(groups).length,
    direction:split(x=>x.direction), run:split(x=>Math.min(3,x.run)), directionRun:split(x=>x.direction+Math.min(3,x.run)),
    symbol:split(x=>x.symbol), grade:split(x=>x.grade), month:split(x=>new Date(x.t).toISOString().slice(0,7)) };
}
console.log(JSON.stringify(report,null,2));

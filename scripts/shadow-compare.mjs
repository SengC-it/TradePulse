import { readFile } from "node:fs/promises";

const [cohortFile, resultsFile] = process.argv.slice(2);
if (!cohortFile || !resultsFile) throw new Error("Supply the full SQL cohort JSON and shadow-review NDJSON");
const cohort = JSON.parse(await readFile(cohortFile, "utf8"));
const rows = (await readFile(resultsFile, "utf8")).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const ids = new Map(cohort.map(r => [r.signal_id, r]));
if (ids.size !== cohort.length || rows.length !== ids.size || new Set(rows.map(r => r.signalId)).size !== ids.size) throw new Error("Cohort reconciliation failed");
const groups = new Map();
const first = Date.parse("2026-12-01T00:00:00Z"), cutoff = Date.parse("2027-03-01T00:00:00Z");
const dayMs = 86_400_000;
const symbolOrder = ["BTCUSDT","ETHUSDT","SOLUSDT","XRPUSDT","BNBUSDT"];
for (const row of rows) {
  const expected = ids.get(row.signalId);
  const t = Date.parse(row.signalTime);
  if (!expected || row.version !== "manual-delay-001" || expected.score !== row.score || expected.direction !== row.direction ||
      expected.symbol !== row.symbol || !Number.isFinite(t) || Date.parse(expected.signal_time) !== t || t < first || t >= cutoff) throw new Error("Cohort identity mismatch");
  const k = t + "|" + row.direction;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(row);
}
const daily = Array.from({length:(cutoff-first)/dayMs}, () => ({n:0,gain:0,net:0}));
let paired=0, eligible=0, stressed=0, totalNet=0, totalGain=0;
let lateCount=0, lateStress=0, wins=0, losses=0;
const byDirection = {}, byMonth = {};
for (const group of groups.values()) {
  if (group.length < 2) continue;
  eligible++;
  group.sort((a,b)=>b.score-a.score || symbolOrder.indexOf(a.symbol)-symbolOrder.indexOf(b.symbol));
  const cells=group.map(r=>r.cells.find(c=>c.delay===5 && c.hours===4));
  if (cells.some(c=>c?.status!=="READY" || !Number.isFinite(c.modeledNetR) || !Number.isFinite(c.stressedNetR))) continue;
  const top=cells[0], gain=top.modeledNetR-cells.slice(1).reduce((sum,c)=>sum+c.modeledNetR,0)/(cells.length-1);
  const t=Date.parse(group[0].signalTime);
  const day=daily[Math.floor((t-first)/dayMs)];
  day.n++; day.gain+=gain; day.net+=top.modeledNetR;
  for (const [obj,key] of [[byDirection,group[0].direction],[byMonth,new Date(t).toISOString().slice(0,7)]]) {
    obj[key] ??= {n:0,totalNetR:0,totalIncrementR:0};
    obj[key].n++; obj[key].totalNetR+=top.modeledNetR; obj[key].totalIncrementR+=gain;
  }
  paired++; totalGain+=gain; totalNet+=top.modeledNetR; stressed+=top.stressedNetR;
  wins+=Math.max(0,top.modeledNetR); losses+=Math.max(0,-top.modeledNetR);
  const late=group[0].cells.find(c=>c.delay===15 && c.hours===4);
  if(late?.status==="READY" && Number.isFinite(late.stressedNetR)){lateCount++;lateStress+=late.stressedNetR;}
}
let seed=20261129;
const proportions=[[],[]];
if (paired) for(let rep=0;rep<10000;rep++){
  let n=0,gain=0,net=0;
  for(let i=0;i<daily.length;i+=7){
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    const j=Math.floor(daily.length*seed/4294967296);
    for(let d=0;d<Math.min(7,daily.length-i);d++){
      const sample=daily[(j+d)%daily.length]; n+=sample.n; gain+=sample.gain; net+=sample.net;
    }
  }
  if(n){proportions[0].push(net/n);proportions[1].push(gain/n);}
}
const intervals=proportions.map(v=>{v.sort((a,b)=>a-b);return v.length ? [v[Math.floor(.025*(v.length-1))],v[Math.floor(.975*(v.length-1))]] : null;});
const mature=Date.now()>=cutoff+2*dayMs && rows.every(r=>r.asOf>=cutoff+2*dayMs);
const sufficient=mature && paired>=100 && paired>=.95*eligible && ["LONG","SHORT"].every(d=>(byDirection[d]?.n??0)>=20) && Object.keys(byMonth).length===3;
let cumulative=0,peak=0,drawdown=0;
for(const day of daily){cumulative+=day.net;peak=Math.max(peak,cumulative);drawdown=Math.max(drawdown,peak-cumulative);}
const passes=sufficient && totalGain/paired>=.05 && intervals.every(v=>v && v[0]>0) && stressed>0 &&
 lateCount>=.95*paired && lateStress>0 && drawdown<=20 && Object.values(byMonth).every(v=>v.totalNetR>0);
console.log(JSON.stringify({eligibleGroups:eligible,pairedGroups:paired,meanTopNetR:paired?totalNet/paired:null,
 meanIncrementR:paired?totalGain/paired:null,meanTopStressR:paired?stressed/paired:null,intervals,byDirection,byMonth,
 profitFactor:losses?wins/losses:null,dailyDrawdownR:drawdown,lateCount,lateStressMeanR:lateCount?lateStress/lateCount:null,
 status:!sufficient?"INSUFFICIENT":passes?"REVIEW_CANDIDATE":"NO_ADVANCE"},null,2));

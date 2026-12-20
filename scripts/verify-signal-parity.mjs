// Local-only parity gate. Inputs end before manual-delay-001. No SMTP or service clients.
import { createServer } from "vite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

if (!process.argv[2]) throw new Error("Pass the frozen reference checkout with .tmp/b2 archives");
const reference = resolve(process.argv[2]);
assert.notEqual(reference, process.cwd());
const hour = 3_600_000, start = Date.UTC(2026, 7, 1), end = Date.UTC(2026, 11, 1);
const hash = input => createHash("sha256").update(input).digest("hex");
const manifest = JSON.parse(readFileSync(resolve(reference, "docs/evidence/B2_REPEAT_001.json"), "utf8"));
const baseline = await load(reference);
const current = await load(process.cwd());

async function load(root) {
  const loader = await createServer({ root, configFile: false, envDir: false, server: {
    middlewareMode: true, hmr: false, watch: null,
  }, optimizeDeps: { noDiscovery: true } });
  const lib = file => loader.ssrLoadModule("/src/lib/" + file + ".ts");
  try {
    const { RESEARCH_SYMBOLS, STRATEGY_VERSION } = await lib("config/constants");
    const { runSignalAdvisoryScan } = await lib("signal-advisory/scan");
    const review = await lib("signal-review/engine");
    const { buildHistoricalIndexes, buildStrategyInputFromIndexes } = await lib("backtest/windows");
    assert.equal(STRATEGY_VERSION, "baseline-001");
    return { symbols: RESEARCH_SYMBOLS, scan: runSignalAdvisoryScan, review, buildHistoricalIndexes, buildStrategyInputFromIndexes };
  } finally { await loader.close(); }
}

function seriesFor(symbol) {
  const bars = [];
  for (const month of ["08", "09", "10", "11"]) {
    const name = symbol + "-2026-" + month + "-klines";
    const csv = readFileSync(resolve(reference, ".tmp/b2", name + ".csv"));
    assert.equal(hash(csv), manifest.sources[name].csv);
    for (const line of csv.toString().trim().split(/\r?\n/).slice(1)) {
      const [openTime, open, high, low, close, volume, closeTime, quoteVolume, tradeCount,
        takerBuyBaseVolume, takerBuyQuoteVolume] = line.split(",").map(Number);
      assert.equal(openTime, start + bars.length * 60_000);
      assert.equal(closeTime, openTime + 59_999);
      assert(closeTime < end);
      bars.push({ symbol, openTime, open, high, low, close, volume, closeTime, quoteVolume, tradeCount,
        takerBuyBaseVolume, takerBuyQuoteVolume });
    }
  }
  assert.equal(start + bars.length * 60_000, end);
  const aggregate = (step, timeframe) => {
    const result = [];
    for (let i = 0; i < bars.length; i += step) {
      const block = bars.slice(i, i + step);
      const candle = { ...block[0], timeframe, closeTime: block.at(-1).closeTime, close: block.at(-1).close,
        high: Math.max(...block.map(b => b.high)), low: Math.min(...block.map(b => b.low)) };
      for (const field of ["volume", "quoteVolume", "tradeCount", "takerBuyBaseVolume", "takerBuyQuoteVolume"]) {
        candle[field] = block.reduce((sum, b) => sum + b[field], 0);
      }
      result.push(candle);
    }
    return result;
  };
  return { candles1h: aggregate(60, "1h"), candles4h: aggregate(240, "4h") };
}

function makeSnapshot(datasets, time) {
  const symbols = {};
  for (const [symbol, data] of Object.entries(datasets)) {
    const pack = (timeframe, candles) => ({ symbol, timeframe, serverTime: time,
      expectedLatestOpenTime: candles.at(-1).openTime, candles });
    symbols[symbol] = { symbol, status: "VALID",
      datasets: { "1h": pack("1h", data.candles1h), "4h": pack("4h", data.candles4h) } };
  }
  return { status: "VALID", provider: "binance-usdm-public", generatedAt: time + 10,
    serverTime: { serverTime: time, operationStartedAt: time, attemptStartedAt: time,
      attemptCompletedAt: time + 10, roundTripMs: 10, estimatedClockOffsetMs: 0 },
    symbols, diagnostics: { operationStartedAt: time, operationCompletedAt: time + 10, roundTripMs: 10,
      requestCount: 12, requestWeightHeaders: [] } };
}

async function simulate(scan, snapshot, time) {
  const evidence = { evaluations: [], claims: [], snapshots: [], messages: [], sent: [] };
  const store = {
    beginScanRun: async () => ({ action: "RUN", scanId: "fixture", executionToken: "fixture" }),
    recordStrategyEvaluations: async rows => { evidence.evaluations.push(...rows); },
    persistStrategySnapshot: async row => {
      assert.equal(hash(row.payload), row.id);
      evidence.snapshots.push(row.id);
    },
    claimSignal: async row => { evidence.claims.push(row); return "CLAIMED"; },
    startSignalDelivery: async () => true,
    markSignalSent: async row => { evidence.sent.push(row.signalId); },
    recordSystemEvent: async () => {},
    completeScanRun: async completion => { assert.equal(completion.status, "SUCCEEDED"); },
  };
  const result = await scan({ scheduledFor: new Date(time), dependencies: {
    marketData: { getMarketSnapshot: async () => snapshot }, store,
    recipient: "test@example.invalid", now: () => time,
    sendSignalEmail: async (first, _unused, ...peers) => {
      evidence.messages.push([first, ...peers].map(item => item.signalId));
      return { emailMessageId: "<mock>" };
    },
  } });
  assert.deepEqual(result.errors, []);
  assert.equal(evidence.evaluations.length, 10);
  assert.equal(evidence.sent.length, evidence.claims.length);
  assert.equal(evidence.messages.length, evidence.sent.length);
  return evidence;
}

// The daily ledger needs to remain identical even on gap opens and ambiguous bars.
// Supply three synthetic minutes through entry expiry. Also test with the last bar forming.
function checkDailyReview() {
  const sent = Date.UTC(2026, 9, 18, 0, 57);
  const iso = ms => new Date(ms).toISOString();
  const shapes = [[100, 100, 100], [101, 101, 101], [97, 97, 97], [103, 103, 103],
    [100, 105, 95], [105, 105, 104], [95, 96, 95], [100, 100, 98]];
  const statuses = new Set();
  let cases = 0;
  for (const direction of ["LONG", "SHORT"]) {
    const advisory = {
      signalId: "fixture", symbol: "BTCUSDT", direction, strategyVersion: "baseline-001",
      signalTime: iso(sent - 57 * 60_000 - 1), sentAt: iso(sent), signalValidUntil: iso(sent + 180_000 - 1),
      suggestedEntryReference: 100, stopLoss: direction === "LONG" ? 98 : 102, takeProfit: direction === "LONG" ? 104 : 96,
    };
    for (const first of shapes) for (const second of shapes) for (const third of shapes) {
      const candles = [first, second, third].map(([open, high, low], i) => ({
        symbol: advisory.symbol, openTime: sent + i * 60_000, closeTime: sent + i * 60_000 + 59_999,
        open, high, low, close: open, volume: 1, quoteVolume: 100, tradeCount: 1, takerBuyBaseVolume: 0, takerBuyQuoteVolume: 0,
      }));
      for (const now of [sent + 150_000, sent + 180_000]) {
        const run = engine => engine.evaluateReview({ advisory, candles, now, state: engine.createInitialReviewState(advisory.signalId) });
        const before = run(baseline.review);
        const { stopGapR, ...after } = run(current.review);
        assert.deepEqual(after, before);
        if (before.status === "SL") assert(Number.isFinite(stopGapR) && stopGapR >= 0);
        else assert.equal(stopGapR, undefined);
        statuses.add(before.status);
        cases++;
      }
    }
  }
  assert.deepEqual([...statuses].sort(), ["AMBIGUOUS", "NO_ENTRY", "OPEN", "SL", "TP", "WAITING_ENTRY"]);
  return cases;
}

assert.deepEqual(baseline.symbols, current.symbols);
const reviewCases = checkDailyReview();
const series = Object.fromEntries(baseline.symbols.map(s => [s, seriesFor(s)]));
const indexes = current.buildHistoricalIndexes(series);
const stats = { slots: 0, evaluations: 0, snapshots: 0, candidates: 0, messages: 0, grades: {}, directions: {} };
const fingerprint = createHash("sha256");
for (let slot = start + 250 * 4 * hour; slot <= end; slot += hour) {
  const time = slot + 5 * 60_000;
  const input = current.buildStrategyInputFromIndexes(indexes, slot);
  const snapshot = makeSnapshot(input.datasets, time);
  const before = await simulate(baseline.scan, snapshot, time);
  const after = await simulate(current.scan, snapshot, time);
  assert.deepEqual(after, before, "Different records for slot " + new Date(slot).toISOString());
  fingerprint.update(JSON.stringify(after));
  stats.slots++;
  stats.evaluations += after.evaluations.length;
  stats.snapshots += after.snapshots.length;
  stats.candidates += after.claims.length;
  stats.messages += after.messages.length;
  for (const { direction, grade } of after.claims) {
    stats.grades[grade] = (stats.grades[grade] ?? 0) + 1;
    stats.directions[direction] = (stats.directions[direction] ?? 0) + 1;
  }
}
assert.equal(stats.slots, 1929);
assert.equal(stats.candidates, 510);
const evidence = fingerprint.digest("hex");
assert.equal(evidence, "5c7fd6747a92e9922be91ceb7cbeba2602f1a07bcff2b28fba9cb2344a58e231");
console.log(JSON.stringify({ ...stats, reviewCases, equal: true, evidence }));

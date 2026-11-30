import { readFile } from "node:fs/promises";
import { RESEARCH_SYMBOLS, type ResearchSymbol } from "../src/lib/config/constants.ts";
import { BinancePublicClient } from "../src/lib/market-data/binance/client.ts";
import { BinanceReviewMarketDataProvider } from "../src/lib/signal-review/market-data.ts";
import { parseBinanceFundingRateHistory } from "../src/lib/historical-data/binance/parser.ts";
import { DELAYS, HORIZONS, MINUTE, SHADOW_VERSION, evaluateDelay, type ShadowAlert } from "../src/lib/shadow-review/manual-delay.ts";

const file = process.argv[2];
if (!file) throw new Error("Supply a JSON array exported with scripts/shadow-input.sql");
const input: ShadowAlert[] = JSON.parse(await readFile(file, "utf8"));
if (!Array.isArray(input)) throw new Error("Expected an array of sent advisories");
const seen = new Set<string>();
for (const row of input) {
  const times = [row.signal_time, row.sent_at, row.signal_valid_until].map(v => typeof v === "string" && /(?:Z|[+-]\d{2}:\d{2})$/i.test(v) ? Date.parse(v) : NaN);
  if (!RESEARCH_SYMBOLS.includes(row.symbol as ResearchSymbol) || !["LONG","SHORT"].includes(row.direction)
      || !/^[a-f0-9]{64}$/.test(row.signal_id) || seen.has(row.signal_id) || times.some(t => !Number.isFinite(t))
      || times[1] < times[0] || times[2] <= times[0] || !Number.isFinite(row.score)
      || ![row.suggested_entry_reference,row.stop_loss].every(n => Number.isFinite(n) && n > 0)
      || (row.direction === "LONG" ? row.suggested_entry_reference <= row.stop_loss : row.suggested_entry_reference >= row.stop_loss)) {
    throw new Error("Invalid or duplicate shadow advisory");
  }
  seen.add(row.signal_id);
}
const client = new BinancePublicClient();
const market = new BinanceReviewMarketDataProvider(client);
const asOf = input.length ? await market.getServerTime() : Date.now();
for (const row of input) {
  const symbol = row.symbol as ResearchSymbol;
  const start = Math.ceil(Date.parse(row.sent_at) / MINUTE) * MINUTE;
  const end = Math.min(Math.floor(asOf / MINUTE) * MINUTE, start + (24 * 60 + 15) * MINUTE) - 1;
  let bars: Awaited<ReturnType<typeof market.getClosedCandles>> = [];
  let funding: ReturnType<typeof parseBinanceFundingRateHistory> | null = null;
  if (end >= start && start < Date.parse(row.signal_valid_until)) {
    try { bars = await market.getClosedCandles(symbol, start, end, asOf); } catch { /* report missing market data */ }
    try { funding = parseBinanceFundingRateHistory((await client.getFundingRateHistory(symbol, start, end)).data, symbol); }
    catch { /* retain a missing funding flag */ }
  }
  const cells = DELAYS.flatMap(d => HORIZONS.map(h => evaluateDelay(row, d, h, asOf, bars, funding)));
  console.log(JSON.stringify({ version: SHADOW_VERSION, asOf, signalId: row.signal_id, signalTime: row.signal_time,
    symbol, direction: row.direction, score: row.score, cells }));
}

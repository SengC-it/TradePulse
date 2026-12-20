import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import nodemailer from "nodemailer";

import { RESEARCH_SYMBOLS, STRATEGY_VERSION, type ResearchSymbol } from "@/lib/config/constants";
import {
  getSmtpConfiguration,
  createDefaultTransport,
  renderSignalAdvisoryEmail,
  sendSignalEmail,
  SmtpConfigurationError,
  type SmtpConfiguration,
} from "@/lib/signal-advisory/email";
import { buildAdvisorySnapshot, type AdvisorySnapshot } from "@/lib/signal-advisory/snapshot";
import { readFileSync } from "node:fs";
import frozenStrategy from "@/lib/signal-advisory/baseline-001-evidence.json";
import { buildDeterministicSignalId } from "@/lib/signal-advisory/identity";
import { runSignalAdvisoryScan } from "@/lib/signal-advisory/scan";
import { DIGEST_FROM, deliveryGroups } from "@/lib/signal-advisory/digest";
import { createDefaultSignalAdvisoryScanDependencies } from "@/lib/signal-advisory/scan";
import { sendSmtpSmokeEmail } from "@/lib/signal-advisory/smtp-smoke";
import type {
  AdvisoryHealth,
  ScanRunBeginResult,
  ScanRunCompletion,
  SignalAdvisory,
  SignalEvaluationRecord,
  SignalAdvisoryStore,
  SignalClaimResult,
  SystemEventInput,
} from "@/lib/signal-advisory/types";
import type { Candle, MarketSnapshot } from "@/lib/market-data/types";

beforeEach(() => { vi.stubEnv("VERCEL_ENV", "production"); });
afterEach(() => { vi.unstubAllEnvs(); });

const HOUR_MS = 3_600_000;
const FOUR_HOUR_MS = 14_400_000;
const EVALUATION_TIME = Date.parse("2026-08-23T00:05:00Z");

async function withSmtpEnvironment<T>(
  alertEmailFrom: string | undefined,
  callback: () => Promise<T>,
): Promise<T> {
  const names = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_APP_PASSWORD", "ALERT_EMAIL_TO", "ALERT_EMAIL_FROM"];
  const original = new Map(names.map((name) => [name, process.env[name]]));
  process.env.SMTP_HOST = "smtp.gmail.com";
  process.env.SMTP_PORT = "587";
  process.env.SMTP_USER = "zunxian.chi@gmail.com";
  process.env.SMTP_APP_PASSWORD = "test-only-not-real";
  process.env.ALERT_EMAIL_TO = "sheng.chi@qq.com";
  if (alertEmailFrom === undefined) {
    delete process.env.ALERT_EMAIL_FROM;
  } else {
    process.env.ALERT_EMAIL_FROM = alertEmailFrom;
  }

  try {
    return await callback();
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

function makeCandle(
  symbol: ResearchSymbol,
  timeframe: "1h" | "4h",
  index: number,
  close: number,
  high = close + 1,
  low = close - 1,
  quoteVolume = 100,
): Candle {
  const interval = timeframe === "1h" ? HOUR_MS : FOUR_HOUR_MS;
  return {
    symbol,
    timeframe,
    openTime: index * interval,
    closeTime: index * interval + interval - 1,
    open: close,
    high,
    low,
    close,
    volume: quoteVolume / 10,
    quoteVolume,
    tradeCount: 10,
    takerBuyBaseVolume: quoteVolume / 20,
    takerBuyQuoteVolume: quoteVolume / 20,
  };
}

function makeTrendCandles(symbol: ResearchSymbol): Candle[] {
  return Array.from({ length: 205 }, (_, index) => {
    const close = 100 + index;
    return makeCandle(symbol, "4h", index, close, close + 1, close - 1);
  });
}

function makeSignalCandles(symbol: ResearchSymbol): Candle[] {
  const closes = Array.from({ length: 55 }, (_, index) => 100 + index * 0.4);
  const controlledCloses: Record<number, number> = {
    40: 115,
    41: 117,
    42: 114,
    43: 116,
    44: 113,
    45: 115,
    46: 112,
    47: 114,
    48: 111,
    49: 113,
    50: 114,
    51: 115,
    52: 114,
    53: 117,
    54: 121,
  };
  for (const [index, close] of Object.entries(controlledCloses)) {
    closes[Number(index)] = close;
  }

  return closes.map((close, index) =>
    makeCandle(symbol, "1h", index, close, close + 3, close - 3, index === 54 ? 200 : 100),
  );
}

function alignCandles(candles: readonly Candle[], targetCloseTime: number): Candle[] {
  const lastCloseTime = candles.at(-1)?.closeTime ?? 0;
  const offset = targetCloseTime - lastCloseTime;
  return candles.map((candle) => ({
    ...candle,
    openTime: candle.openTime + offset,
    closeTime: candle.closeTime + offset,
  }));
}

function makeSnapshot(
  options: Readonly<{ status?: "VALID" | "PARTIAL"; stale?: boolean; evaluationTime?: number }> = {},
): MarketSnapshot {
  const evaluationTime = options.evaluationTime ?? EVALUATION_TIME;
  const symbols = Object.fromEntries(
    RESEARCH_SYMBOLS.map((symbol) => {
      const candles1h = alignCandles(makeSignalCandles(symbol), Math.floor(evaluationTime / HOUR_MS) * HOUR_MS - 1);
      const candles4h = alignCandles(makeTrendCandles(symbol), Math.floor(evaluationTime / FOUR_HOUR_MS) * FOUR_HOUR_MS - 1);
      const serverTime = evaluationTime + (options.stale ? HOUR_MS : 0);
      return [
        symbol,
        {
          symbol,
          status: "VALID",
          datasets: {
            "1h": {
              symbol,
              timeframe: "1h",
              serverTime,
              expectedLatestOpenTime: candles1h.at(-1)?.openTime ?? 0,
              candles: candles1h,
            },
            "4h": {
              symbol,
              timeframe: "4h",
              serverTime,
              expectedLatestOpenTime: candles4h.at(-1)?.openTime ?? 0,
              candles: candles4h,
            },
          },
        },
      ];
    }),
  );

  return {
    status: options.status ?? "VALID",
    provider: "binance-usdm-public",
    generatedAt: evaluationTime,
    serverTime: {
      serverTime: evaluationTime + (options.stale ? HOUR_MS : 0),
      operationStartedAt: evaluationTime,
      attemptStartedAt: evaluationTime,
      attemptCompletedAt: evaluationTime + 10,
      roundTripMs: 10,
      estimatedClockOffsetMs: 0,
    },
    symbols: symbols as unknown as MarketSnapshot["symbols"],
    diagnostics: {
      operationStartedAt: evaluationTime,
      operationCompletedAt: evaluationTime + 10,
      roundTripMs: 10,
      requestCount: 12,
      requestWeightHeaders: [],
    },
  };
}

class MemoryStore implements SignalAdvisoryStore {
  readonly runs = new Map<string, { id: string; status: string }>();
  readonly advisories = new Map<
    string,
    SignalAdvisory & { deliveryStatus: string; attemptCount: number; lastAttemptAt: string }
  >();
  readonly completions: ScanRunCompletion[] = [];
  readonly events: SystemEventInput[] = [];
  readonly evaluations: SignalEvaluationRecord[] = [];
  evaluationPersistenceFailure = false;
  private nextId = 1;

  async beginScanRun(input: { runKey: string; scheduledFor: string; now: string }): Promise<ScanRunBeginResult> {
    const existing = this.runs.get(input.runKey);
    if (existing?.status === "SUCCEEDED") {
      return { action: "SKIP_COMPLETED", scanId: existing.id };
    }
    if (existing?.status === "RUNNING") {
      return { action: "SKIP_IN_PROGRESS", scanId: existing.id };
    }
    const scanId = `scan-${this.nextId++}`;
    this.runs.set(input.runKey, { id: scanId, status: "RUNNING" });
    return { action: "RUN", scanId, executionToken: scanId };
  }

  async completeScanRun(input: ScanRunCompletion): Promise<void> {
    const run = [...this.runs.values()].find((value) => value.id === input.scanId);
    if (run) {
      run.status = input.status;
    }
    this.completions.push(input);
  }

  readonly snapshots: AdvisorySnapshot[] = [];
  async persistStrategySnapshot(snapshot: AdvisorySnapshot): Promise<void> { this.snapshots.push(snapshot); }
  async startSignalDelivery(): Promise<boolean> { return true; }
  async markSignalUnknown(input: { signalId: string }): Promise<void> {
    const row = this.advisories.get(input.signalId);
    if (row && row.deliveryStatus !== "SENT") row.deliveryStatus = "UNKNOWN";
  }

  async claimSignal(advisory: SignalAdvisory, _scanId: string, now: string): Promise<SignalClaimResult> {
    const existing = this.advisories.get(advisory.signalId);
    if (!existing) {
      this.advisories.set(advisory.signalId, {
        ...advisory,
        deliveryStatus: "PENDING",
        attemptCount: 1,
        lastAttemptAt: now,
      });
      return "CLAIMED";
    }

    if (
      existing.deliveryStatus === "FAILED" &&
      Date.parse(now) < Date.parse(existing.signalValidUntil) &&
      existing.attemptCount < 2
    ) {
      existing.deliveryStatus = "PENDING";
      existing.attemptCount += 1;
      existing.lastAttemptAt = now;
      return "RETRY_CLAIMED";
    }

    if (existing.deliveryStatus === "FAILED" && Date.parse(now) >= Date.parse(existing.signalValidUntil)) {
      return "SKIPPED_EXPIRED";
    }

    return existing.deliveryStatus === "UNKNOWN" ? "SKIPPED_UNKNOWN" : "SKIPPED_DUPLICATE";
  }

  async markSignalSent(input: { signalId: string; sentAt: string; emailMessageId: string }): Promise<void> {
    const advisory = this.advisories.get(input.signalId);
    if (advisory) {
      advisory.deliveryStatus = "SENT";
    }
  }

  async markSignalFailed(input: { signalId: string; failedAt: string; failureReason: string }): Promise<void> {
    const advisory = this.advisories.get(input.signalId);
    if (advisory && advisory.deliveryStatus !== "SENT") {
      advisory.deliveryStatus = "FAILED";
    }
  }

  async recordStrategyEvaluations(rows: readonly SignalEvaluationRecord[]): Promise<void> {
    if (this.evaluationPersistenceFailure) {
      throw new Error("evaluation persistence unavailable");
    }
    this.evaluations.push(...rows);
  }

  async recordSystemEvent(input: SystemEventInput): Promise<void> {
    this.events.push(input);
  }

  async getHealth(): Promise<AdvisoryHealth> {
    return {
      lastSuccessfulScan: null,
      lastEmailSent: null,
      lastError: null,
      strategyVersion: STRATEGY_VERSION,
    };
  }
}

function dependencies(input: {
  store: MemoryStore;
  snapshot?: MarketSnapshot;
  send?: (advisory: SignalAdvisory) => Promise<{ emailMessageId: string }>;
  now?: () => number;
}) {
  return {
    marketData: {
      getMarketSnapshot: async () => input.snapshot ?? makeSnapshot(),
    },
    store: input.store,
    sendSignalEmail: input.send ?? (async () => ({ emailMessageId: "<test-message-id>" })),
    now: input.now ?? (() => EVALUATION_TIME),
    recipient: "owner@example.test",
  };
}

describe("same-close advisory delivery", () => {
  const clock = DIGEST_FROM + HOUR_MS;
  function setup() {
    const store = Object.assign(new MemoryStore(), { previousSent: async () => new Set(["BTCUSDTLONG"]) });
    const send = vi.fn<(first: SignalAdvisory, performance?: unknown, ...peers: SignalAdvisory[]) => Promise<{ emailMessageId: string }>>()
      .mockResolvedValue({ emailMessageId: "<digest>" });
    const run = () => runSignalAdvisoryScan({ dependencies: dependencies({
      store, send, snapshot: makeSnapshot({ evaluationTime: clock }), now: () => clock,
    }) });
    return { store, send, run };
  }

  it("keeps A3 timestamps independent and isolates close, version, recipient and direction", () => {
    const a = { ...exampleAdvisory("LONG"), signalTime: new Date(DIGEST_FROM).toISOString() };
    const b = { ...a, signalId: "second" };
    const before = new Date(DIGEST_FROM - 1).toISOString();
    expect(deliveryGroups([{ ...a, signalTime: before }, { ...b, signalTime: before }])).toHaveLength(2);
    expect(deliveryGroups([a,b])).toHaveLength(1);
    for (const other of [{ ...b, recipient: "test@example.com" }, { ...b, strategyVersion: "v2" },
      { ...b, direction: "SHORT" as const }, { ...b, signalTime: new Date(clock).toISOString() }]) {
      expect(deliveryGroups([a, other])).toHaveLength(2);
    }
  });

  it("sends one email, preserves every ID, price and feedback link and never replays success", async () => {
    const { run, store, send } = setup();
    const write = vi.spyOn(store, "markSignalSent");
    const result = await run();
    expect(result.signalsSent).toBe(5);
    expect(send).toHaveBeenCalledTimes(1);
    const [first, , ...rest] = send.mock.calls[0]!;
    const mail = renderSignalAdvisoryEmail(first, undefined, new Date(clock), rest);
    expect(mail.text).toContain("连续提醒");
    expect(mail.text).toContain("本轮首次提醒");
    expect(mail.text.match(/参考进场：/g)).toHaveLength(5);
    for (const id of store.advisories.keys()) expect(mail.text).toContain("/" + id + "/feedback");
    const sendMail = vi.fn().mockResolvedValue({ messageId: "<digest>" });
    await withSmtpEnvironment(undefined, () => sendSignalEmail(first, { peers: rest, transport: { sendMail } }));
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0]![0].headers["X-TradePulse-Signal-IDs"]).toBe([...store.advisories.keys()].join(", "));
    expect(write).toHaveBeenCalledTimes(5);
    expect(write.mock.calls.every(([row]) => row.emailMessageId === "<digest>" && row.sentAt === new Date(clock).toISOString())).toBe(true);
    await run();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("excludes members without a delivery lease and keeps the other signal IDs", async () => {
    const { run, send, store } = setup();
    vi.spyOn(store, "startSignalDelivery").mockResolvedValueOnce(false);
    const result = await run();
    expect(result.signalsSkipped).toBe(1);
    expect(result.signalsSent).toBe(4);
    const [first, , ...peers] = send.mock.calls[0]!;
    expect([first,...peers].map(a=>a.signalId)).toEqual([...store.advisories.keys()].slice(1));
  });

  it("does not send a batch if the last delivery claim crosses expiry", async () => {
    const { store, send } = setup();
    let time = clock;
    let starts = 0;
    vi.spyOn(store, "startSignalDelivery").mockImplementation(async () => {
      if (++starts === 5) time += HOUR_MS;
      return true;
    });
    await runSignalAdvisoryScan({ dependencies: dependencies({
      store, send, snapshot: makeSnapshot({ evaluationTime: clock }), now: () => time,
    }) });
    expect(starts).toBe(5);
    expect(send).not.toHaveBeenCalled();
    expect([...store.advisories.values()].every(a => a.deliveryStatus === "FAILED")).toBe(true);
  });

  it("isolates a lost database acknowledgement without resending its peers", async () => {
    const { run, store, send } = setup();
    vi.spyOn(store, "markSignalSent").mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
    expect((await run()).signalsSent).toBe(4);
    await run();
    expect(send).toHaveBeenCalledTimes(1);
    expect([...store.advisories.values()].filter(a => a.deliveryStatus === "UNKNOWN")).toHaveLength(1);
  });

  it.each([true, false])("retries only confirmed rejections, rejected=%s", async rejected => {
    const { run, send, store } = setup();
    send.mockRejectedValueOnce(rejected ? { responseCode: 451, command: "DATA" } : new Error("timeout"));
    await run();
    expect([...store.advisories.values()].every(a => a.deliveryStatus === (rejected ? "FAILED" : "UNKNOWN"))).toBe(true);
    await run();
    expect(send).toHaveBeenCalledTimes(rejected ? 2 : 1);
  });
});

it("warns about correlated alerts without promoting a compounded index", () => {
  const email = renderSignalAdvisoryEmail({ ...exampleAdvisory("LONG"), sameDirectionPeers: ["ETHUSDT"], openSameDirection: 22 });
  expect(email.text).toContain("未结束周期：22");
  expect(email.text).toContain("风险集中");
  expect(email.text).not.toContain("理论复合收益");
});

function exampleAdvisory(direction: "LONG" | "SHORT"): SignalAdvisory {
  return {
    signalId: buildDeterministicSignalId({
      symbol: "BTCUSDT",
      direction,
      signalTime: "2026-08-23T00:00:00.000Z",
      strategyVersion: STRATEGY_VERSION,
    }),
    symbol: "BTCUSDT",
    direction,
    strategyId: "baseline-001",
    strategySnapshotId: "0".repeat(64),
    strategyVersion: STRATEGY_VERSION,
    signalTime: "2026-08-23T00:00:00.000Z",
    signalValidUntil: "2026-08-23T01:00:00.000Z",
    currentReferencePrice: 100,
    suggestedEntryReference: 100,
    stopLoss: 98,
    takeProfit: 104,
    riskReward: 2,
    score: 85,
    grade: "A",
    marketRegime: { btcRegime: "BTC_NEUTRAL", symbolRegime: "LONG_ONLY" },
    dataFreshness: {
      status: "FRESH",
      sourceServerTime: "2026-08-23T00:00:05.000Z",
      candleCloseTime: "2026-08-23T00:00:00.000Z",
      ageMs: 5_000,
    },
    recipient: "owner@example.test",
    scanRunKey: "hourly-1h:2026-08-23T00:00:00.000Z",
  };
}

describe("signal advisory identity and email", () => {
  it("keeps the gross index off reminders even when a legacy caller provides it", () => {
    const advisory = exampleAdvisory("LONG");
    const generated = new Date("2026-08-23T00:59:59Z");
    const rendered = renderSignalAdvisoryEmail(advisory, {
      status: "AVAILABLE", strategyVersion: STRATEGY_VERSION, rate: 0.1443, cycles: 273, asOf: "2026-10-24T00:00:00Z",
    }, generated);
    expect(rendered.text).toBe(renderSignalAdvisoryEmail(advisory, undefined, generated).text);
    expect(rendered.text).toContain("不足 1 分钟");
    expect(rendered.text).not.toMatch(/复合收益|14\.43%/);
    expect(renderSignalAdvisoryEmail(advisory, undefined, new Date(advisory.signalValidUntil)).text).toContain("生成时剩余：已过期");
    const broken = renderSignalAdvisoryEmail({ ...advisory, suggestedEntryReference: NaN, signalValidUntil: "bad" });
    expect(broken.text).toContain("参考进场：未知");
    expect(broken.text).toContain("15 bp）：未知");
    expect(broken.text).toContain("生成时剩余：未知");
  });

  it("ends a stalled SMTP call after 45 seconds and closes the transport", async () => {
    vi.useFakeTimers();
    try {
      const close = vi.fn();
      const promise = withSmtpEnvironment(undefined, () => sendSignalEmail(exampleAdvisory("LONG"), {
        transport: { sendMail: vi.fn(() => new Promise<never>(() => {})), close },
      }));
      const rejected = expect(promise).rejects.toThrow("SMTP_SEND_DEADLINE_EXCEEDED");
      await vi.advanceTimersByTimeAsync(45_000);
      await rejected;
      expect(close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("blocks non-production Vercel SMTP before creating dependencies or using an injected transport", async () => {
    const sendMail = vi.fn();
    try {
      for (const env of ["preview", "development", "", undefined]) {
        vi.stubEnv("VERCEL_ENV", env);
        expect(() => createDefaultSignalAdvisoryScanDependencies()).toThrow("EMAIL_ENVIRONMENT_BLOCKED");
        await withSmtpEnvironment(undefined, async () => {
          await expect(sendSignalEmail(exampleAdvisory("LONG"), { transport: { sendMail } })).rejects.toThrow("EMAIL_ENVIRONMENT_BLOCKED");
          await expect(sendSmtpSmokeEmail({ transport: { sendMail } })).rejects.toThrow("EMAIL_ENVIRONMENT_BLOCKED");
        });
      }
      expect(sendMail).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("sets explicit SMTP connection, DNS, greeting and idle timeouts", () => {
    const create = vi.spyOn(nodemailer, "createTransport");
    const transport = createDefaultTransport({ host: "smtp.example.test", port: 587, user: "test", appPassword: "test-only", to: "test" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ connectionTimeout: 10_000, dnsTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000, requireTLS: true }));
    (transport as { close?: () => void }).close?.();
    create.mockRestore();
  });
  it("uses only symbol, direction, signal time, and strategy version for deterministic identity", () => {
    const input = {
      symbol: "BTCUSDT",
      direction: "LONG" as const,
      signalTime: "2026-08-23T00:00:00.000Z",
      strategyVersion: STRATEGY_VERSION,
    };
    expect(buildDeterministicSignalId(input)).toBe(buildDeterministicSignalId(input));
    expect(buildDeterministicSignalId(input)).not.toBe(
      buildDeterministicSignalId({ ...input, direction: "SHORT" }),
    );
  });

  it("renders the concise Chinese LONG and SHORT advisory template", () => {
    for (const direction of ["LONG", "SHORT"] as const) {
      const rendered = renderSignalAdvisoryEmail(exampleAdvisory(direction));
      const expectedDirection = direction === "LONG" ? "看涨（做多）" : "看跌（做空）";
      expect(rendered.subject).toBe(`【Trade Pulse】BTCUSDT ${expectedDirection}｜入场参考`);
      expect(rendered.text).toContain("Trade Pulse 信号提醒");
      expect(rendered.text).toContain("币种：BTCUSDT（比特币）");
      expect(rendered.text).toContain(`方向：${expectedDirection}`);
      expect(rendered.text).toContain("信号收盘时间：2026-08-23 08:00:00（Asia/Shanghai）");
      expect(rendered.text).toContain("入场参考有效至：2026-08-23 09:00:00（Asia/Shanghai）");
      expect(rendered.text).toContain("止损：98");
      expect(rendered.text).toContain("止盈：104");
      expect(rendered.text).toContain("规则匹配度：85分（不代表胜率或盈利概率）");
      expect(rendered.text).toContain("仅供参考，请自行决定是否交易。");
      expect(rendered.text).toContain("系统不会自动下单或替你做交易决定。");
      for (const internalField of [
        "Strategy ID",
        "Strategy Version",
        "Signal ID",
        "Market Regime",
        "Data freshness",
        "Risk / Reward",
        "SIGNAL ADVISORY ONLY",
        "MANUAL TRADING DECISION REQUIRED",
      ]) {
        expect(rendered.text).not.toContain(internalField);
      }
    }
  });

  it("uses Chinese symbol names with a safe fallback", () => {
    const symbols = [
      ["BTCUSDT", "BTCUSDT（比特币）"],
      ["ETHUSDT", "ETHUSDT（以太坊）"],
      ["SOLUSDT", "SOLUSDT"],
      ["XRPUSDT", "XRPUSDT"],
      ["BNBUSDT", "BNBUSDT"],
    ] as const;

    for (const [symbol, expected] of symbols) {
      const rendered = renderSignalAdvisoryEmail({ ...exampleAdvisory("LONG"), symbol });
      expect(rendered.text).toContain(`币种：${expected}`);
    }
  });

  it("groups large prices without losing small-decimal precision", () => {
    const rendered = renderSignalAdvisoryEmail({
      ...exampleAdvisory("LONG"),
      currentReferencePrice: 116_200,
      suggestedEntryReference: 4_280.5,
      stopLoss: 0.005161,
      takeProfit: 119_600,
    });

    expect(rendered.text).toContain("信号收盘参考价：116,200");
    expect(rendered.text).toContain("参考进场：4,280.5");
    expect(rendered.text).toContain("止损：0.005161");
    expect(rendered.text).toContain("止盈：119,600");
  });

  it("renders the complete manual-decision email for both directions without changing references", () => {
    vi.stubEnv("APP_TIMEZONE", "Asia/Shanghai");
    try {
      for (const direction of ["LONG", "SHORT"] as const) {
        const advisory = {
          ...exampleAdvisory(direction),
          stopLoss: direction === "LONG" ? 98 : 102,
          takeProfit: direction === "LONG" ? 104 : 96,
        };
        const before = structuredClone(advisory);
        const rendered = renderSignalAdvisoryEmail(advisory, undefined, new Date("2026-08-23T00:05:55.000Z"));
        expect(rendered.text).toBe([
          "Trade Pulse 信号提醒",
          "币种：BTCUSDT（比特币）",
          `方向：${direction === "LONG" ? "看涨（做多）" : "看跌（做空）"}`,
          "信号收盘时间：2026-08-23 08:00:00（Asia/Shanghai）",
          "邮件生成时间：2026-08-23 08:05:55（Asia/Shanghai）",
          "入场参考有效至：2026-08-23 09:00:00（Asia/Shanghai）",
          "生成时剩余：54 整分钟。请按截止时间核对，到达可能延迟。",
          "到期仅表示入场参考结束，不要求平仓。",
          "",
          "复盘覆盖至：未知",
          "同币同向未结束周期：未知｜覆盖后另发：未知（不含本批）",
          "信号收盘参考价：100",
          "参考进场：100",
          `止损：${advisory.stopLoss}`,
          `止盈：${advisory.takeProfit}`,
          "往返成本估算（每边 10 / 15 bp）：0.100R / 0.150R",
          "规则匹配度：85分（不代表胜率或盈利概率）",
          "",
          "1R 为参考进场到止损的价差。两边均按原进场价估算，未计资金费。",
          "以上为理论观察，未结束周期不代表实际持仓。触价不保证成交。",
          "策略模型：4H趋势＋1H回踩突破（baseline-001）",
          "仅供参考，请自行决定是否交易。",
          "是否开仓、开多少、何时平仓均由你人工决定。",
          "系统不会自动下单或替你做交易决定。",
        ].join("\n"));
        expect(rendered.text).not.toContain("当前价格：");
        expect(advisory).toEqual(before);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("labels the actual display timezone, including midnight and invalid configuration fallback", () => {
    try {
      for (const [zone, expected] of [
        ["UTC", "2027-01-01 00:00:00（UTC）"],
        ["invalid/timezone", "2027-01-01 08:00:00（Asia/Shanghai）"],
      ]) {
        vi.stubEnv("APP_TIMEZONE", zone);
        const rendered = renderSignalAdvisoryEmail(exampleAdvisory("LONG"), undefined, new Date("2027-01-01T00:00:00.000Z"));
        expect(rendered.text).toContain(`邮件生成时间：${expected}`);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports SMTP success and never sends real mail in the test", async () => {
    let mail: Record<string, unknown> | undefined;
    const configuration: SmtpConfiguration = {
      host: "smtp.gmail.com",
      port: 587,
      user: "zunxian.chi@gmail.com",
      appPassword: "test-only-not-real",
      to: "sheng.chi@qq.com",
    };
    const result = await sendSignalEmail(exampleAdvisory("LONG"), {
      configuration,
      completedCycleReturn: { status: "AVAILABLE", strategyVersion: STRATEGY_VERSION, rate: 0.1443, cycles: 3, asOf: "2026-10-24T00:00:00Z" },
      transport: {
        sendMail: async (input) => {
          mail = input as Record<string, unknown>;
          return { messageId: "<smtp-test-id>" };
        },
      },
    });
    expect(result).toEqual({ emailMessageId: "<smtp-test-id>" });
    expect(mail?.from).toEqual({
      name: "Trade Pulse",
      address: "zunxian.chi@gmail.com",
    });
    expect(mail?.to).toBe("sheng.chi@qq.com");
    expect(mail?.subject).toBe("【Trade Pulse】BTCUSDT 看涨（做多）｜入场参考");
    expect(mail?.text).toContain("仅供参考，请自行决定是否交易。");
    expect(mail?.text).not.toContain("理论复合收益");
    expect(mail?.text).toContain("策略模型：4H趋势＋1H回踩突破（baseline-001）");
    expect(mail?.headers).toMatchObject({
      "X-TradePulse-Signal-ID": exampleAdvisory("LONG").signalId,
      "X-TradePulse-Advisory": "true",
    });
  });

  it("fails closed for an invalid SMTP user before sending", async () => {
    const sendMail = vi.fn();

    await expect(
      sendSignalEmail(exampleAdvisory("LONG"), {
        configuration: {
          host: "smtp.gmail.com",
          port: 587,
          user: "not-an-email",
          appPassword: "test-only-not-real",
          to: "sheng.chi@qq.com",
        },
        transport: { sendMail },
      }),
    ).rejects.toThrow("SMTP_USER must be a valid email address.");

    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each([undefined, "zunxian.chi", "Wrong Name <wrong@example.com>"])(
    "does not require or trust ALERT_EMAIL_FROM (%s)",
    async (alertEmailFrom) => {
      await withSmtpEnvironment(alertEmailFrom, async () => {
        const configuration = getSmtpConfiguration();
        let mail: Record<string, unknown> | undefined;

        await sendSignalEmail(exampleAdvisory("SHORT"), {
          configuration,
          transport: {
            sendMail: async (input) => {
              mail = input as Record<string, unknown>;
              return { messageId: "<malformed-from-test-id>" };
            },
          },
        });

        expect(mail?.from).toEqual({ name: "Trade Pulse", address: "zunxian.chi@gmail.com" });
        expect(mail?.to).toBe("sheng.chi@qq.com");
      });
    },
  );
});

describe("signal advisory scan", () => {
  it("labels only other formal candidates from the same direction and close", async () => {
    const sent: SignalAdvisory[] = [];
    await runSignalAdvisoryScan({ dependencies: dependencies({ store: new MemoryStore(), send: async advisory => {
      sent.push(advisory);
      return { emailMessageId: "<fixture>" };
    } }) });
    expect(sent.length).toBeGreaterThan(1);
    for (const advisory of sent) {
      const peers = sent.filter(row => row.direction === advisory.direction && row.signalTime === advisory.signalTime && row.symbol !== advisory.symbol).map(row => row.symbol);
      expect(advisory.sameDirectionPeers).toEqual(peers);
      if (peers.length) expect(renderSignalAdvisoryEmail(advisory).text).toContain(peers.join("、"));
    }
  });
  it("freezes one context with open and post-review counts, leaving the persisted identity untouched", async () => {
    const through = "2026-08-22T16:14:59.999Z";
    const alertContext = vi.fn(async () => ({ through, counts: { BTCUSDTLONG: { active: 22, recent: 3 } } }));
    const store = Object.assign(new MemoryStore(), { alertContext });
    const send = vi.fn(async (a: SignalAdvisory) => ({ emailMessageId: "<" + a.signalId + ">" }));
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send }) });
    expect(result.signalsSent).toBe(5);
    expect(alertContext).toHaveBeenCalledTimes(1);
    const rows = send.mock.calls.map(([a]) => a);
    expect(rows.find(a => a.symbol === "BTCUSDT")).toMatchObject({ reviewThrough: through, openSameDirection: 22, recentSameDirection: 3 });
    expect(rows.find(a => a.symbol === "ETHUSDT")).toMatchObject({ reviewThrough: through, openSameDirection: 0, recentSameDirection: 0 });
    for (const a of rows) {
      expect(a).toMatchObject({ signalId: buildDeterministicSignalId(a), strategyVersion: STRATEGY_VERSION });
      expect(store.advisories.get(a.signalId)).not.toHaveProperty("reviewThrough");
    }
  });

  it.each(["failure", "timeout"])("never waits for optional reading context on %s", async mode => {
    const store = Object.assign(new MemoryStore(), { alertContext: async () => {
      if (mode === "failure") throw new Error("private database details");
      return new Promise<undefined>(() => {});
    } });
    const send = vi.fn(async (a: SignalAdvisory) => ({ emailMessageId: "<" + a.signalId + ">" }));
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send }) });
    expect(result).toMatchObject({ signalsSent: 5, errors: [] });
    for (const [a] of send.mock.calls) expect(renderSignalAdvisoryEmail(a).text).toContain("未结束周期：未知｜覆盖后另发：未知");
  });

  it("skips delivery if a mandatory claim crosses the signal expiry", async () => {
    let clock = EVALUATION_TIME;
    const send = vi.fn();
    const store = new MemoryStore();
    const claim = store.claimSignal.bind(store);
    vi.spyOn(store, "claimSignal").mockImplementation(async (...args) => {
      const result = await claim(...args);
      clock += HOUR_MS;
      return result;
    });
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send, now: () => clock }) });
    expect(result.errors).toContain("ADVISORY_EXPIRED_BEFORE_SEND");
    expect(send).not.toHaveBeenCalled();
  });

  it("retains the exact frozen source/specification and actual public input in a hashed snapshot", async () => {
    for (const [file, source] of Object.entries(frozenStrategy.files)) {
      expect(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).toBe(source);
    }
    const snapshot = makeSnapshot();
    const evidence = buildAdvisorySnapshot(snapshot);
    expect(buildAdvisorySnapshot(structuredClone(snapshot))).toEqual(evidence);
    expect(JSON.parse(evidence.payload).market).toEqual(snapshot);
    expect(buildAdvisorySnapshot({ ...snapshot, generatedAt: snapshot.generatedAt + 1 }).id).not.toBe(evidence.id);
    const store = new MemoryStore();
    await runSignalAdvisoryScan({ dependencies: dependencies({ store, snapshot }) });
    expect(store.snapshots).toEqual([evidence]);
    expect([...store.advisories.values()].every(row => row.strategySnapshotId === evidence.id)).toBe(true);
  });

  it("blocks formal delivery when evidence persistence fails", async () => {
    const store = new MemoryStore();
    vi.spyOn(store, "persistStrategySnapshot").mockRejectedValue(new Error("database unavailable"));
    const send = vi.fn();
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send }) });
    expect(result.errors).toContain("STRATEGY_SNAPSHOT_PERSISTENCE_FAILED");
    expect(result.signalsSkipped).toBe(result.signalsGenerated);
    expect(store.advisories.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not send when the database rejects the current sender ownership", async () => {
    const store = new MemoryStore();
    vi.spyOn(store, "startSignalDelivery").mockResolvedValue(false);
    const send = vi.fn();
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send }) });
    expect(result.errors).toContain("DELIVERY_START_REJECTED");
    expect(send).not.toHaveBeenCalled();
  });

  it("rechecks expiry after the delivery-start database response is delayed", async () => {
    const store = new MemoryStore();
    let clock = EVALUATION_TIME;
    vi.spyOn(store, "startSignalDelivery").mockImplementation(async () => { clock += HOUR_MS; return true; });
    const send = vi.fn();
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send, now: () => clock }) });
    expect(result.errors).toContain("ADVISORY_EXPIRED_BEFORE_SEND");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([{ code: "ETIMEDOUT" }, { responseCode: 451 }, { responseCode: 421, command: "QUIT" }])("marks ambiguous SMTP failure %j as unknown and never automatically resends it", async failure => {
    const store = new MemoryStore();
    const send = vi.fn(async () => { throw Object.assign(new Error("secret must never appear"), failure); });
    const deps = dependencies({ store, send });
    const first = await runSignalAdvisoryScan({ dependencies: deps });
    expect(first.errors).toContain("SMTP_DELIVERY_UNKNOWN");
    const sentCalls = send.mock.calls.length;
    expect(sentCalls).toBeGreaterThan(0);
    expect([...store.advisories.values()].every(row => row.deliveryStatus === "UNKNOWN")).toBe(true);
    const retry = await runSignalAdvisoryScan({ dependencies: deps });
    expect(retry.errors).toContain("SKIPPED_UNKNOWN");
    expect(send).toHaveBeenCalledTimes(sentCalls);
    expect(JSON.stringify([first, retry, store.events])).not.toContain("secret must never appear");
  });

  it("does not re-send or mark retryable failure when SMTP accepted but both SENT writes fail", async () => {
    const store = new MemoryStore();
    const failed = vi.spyOn(store, "markSignalFailed");
    vi.spyOn(store, "markSignalSent").mockRejectedValue(new Error("database unavailable"));
    const send = vi.fn(async () => ({ emailMessageId: "<accepted>" }));
    const deps = dependencies({ store, send });
    const first = await runSignalAdvisoryScan({ dependencies: deps });
    expect(first.errors).toContain("DELIVERY_ACCEPTED_PERSISTENCE_UNKNOWN");
    expect(failed).not.toHaveBeenCalled();
    const count = send.mock.calls.length;
    await runSignalAdvisoryScan({ dependencies: deps });
    expect(send).toHaveBeenCalledTimes(count);
    expect([...store.advisories.values()].every(row => row.deliveryStatus === "UNKNOWN")).toBe(true);
  });

  it("retries a lost database response without repeating SMTP", async () => {
    const store = new MemoryStore();
    const original = store.markSignalSent.bind(store);
    let failOnce = true;
    vi.spyOn(store, "markSignalSent").mockImplementation(async input => {
      await original(input);
      if (failOnce) { failOnce = false; throw new Error("response lost after commit"); }
    });
    const send = vi.fn(async () => ({ emailMessageId: "<accepted>" }));
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send }) });
    expect(send).toHaveBeenCalledTimes(result.signalsGenerated);
    expect(result.signalsSent).toBe(result.signalsGenerated);
    expect(result.errors).toEqual([]);
  });

  it("rechecks the clock between advisories instead of using the scan-start time", async () => {
    const store = new MemoryStore();
    let current = EVALUATION_TIME;
    let sends = 0;
    const result = await runSignalAdvisoryScan({
      dependencies: dependencies({ store, now: () => current, send: async () => {
        sends += 1;
        current += HOUR_MS;
        return { emailMessageId: "<first-only>" };
      } }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });
    expect(result.signalsGenerated).toBeGreaterThan(1);
    expect(sends).toBe(1);
    expect(result.signalsSkipped).toBe(result.signalsGenerated - 1);
    expect(result.errors).toContain("ADVISORY_EXPIRED_BEFORE_SEND");
  });

  it("does not dispatch when persistence crosses the entry expiry", async () => {
    const store = new MemoryStore();
    let current = EVALUATION_TIME;
    const original = store.claimSignal.bind(store);
    vi.spyOn(store, "claimSignal").mockImplementation(async (...args) => {
      const result = await original(...args);
      current += HOUR_MS;
      return result;
    });
    const send = vi.fn();
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, now: () => current, send }), scheduledFor: "2026-08-23T00:05:00.000Z" });
    expect(send).not.toHaveBeenCalled();
    expect(result.errors).toContain("ADVISORY_EXPIRED_BEFORE_SEND");
  });
  it.each(["1h", "4h", "offset", "clock", "gap"])("holds the whole batch on a %s mismatch and records the scope", async mode => {
    const snapshot = structuredClone(makeSnapshot());
    const item = snapshot.symbols.SOLUSDT;
    if (item.status !== "VALID") throw new Error("fixture");
    if (mode === "offset") Object.assign(snapshot.serverTime!, { estimatedClockOffsetMs: 60_001 });
    else if (mode === "clock") Object.assign(item.datasets["4h"], { serverTime: EVALUATION_TIME - 1 });
    else if (mode === "gap") Object.assign(item.datasets["1h"].candles[2]!, { openTime: 0 });
    else Object.assign(item.datasets[mode === "1h" ? "1h" : "4h"].candles.at(-1)!, { closeTime: EVALUATION_TIME - 1 });
    const store = new MemoryStore();
    const send = vi.fn();
    const result = await runSignalAdvisoryScan({ dependencies: dependencies({ store, send, snapshot }) });
    expect(result).toMatchObject({ dataFreshness: "NO_SIGNAL", signalsSent: 0, errors: ["NO_SIGNAL_DATA_NOT_FRESH"] });
    expect(store.events.at(-1)?.metadata).toMatchObject({ invalidSymbols: mode === "offset" ? [...RESEARCH_SYMBOLS] : ["SOLUSDT"] });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects an elapsed slot before claiming, and does not silently scan the next hour", async () => {
    const store = new MemoryStore();
    await expect(runSignalAdvisoryScan({ dependencies: dependencies({ store }), scheduledFor: new Date(EVALUATION_TIME - HOUR_MS) }))
      .rejects.toThrow("SCAN_SLOT_EXPIRED");
    expect(store.runs.size).toBe(0);
  });

  it.each(["FAILED_DELIVERY", "DELIVERY_MISMATCH", "INVALID_EVALUATIONS", "error"])("never reports complete on %s", async issue => {
    const store = Object.assign(new MemoryStore(), { checkCoverage: async () => {
      if (issue === "error") throw new Error("private details");
      return issue;
    } });
    const send = vi.fn(async () => ({ emailMessageId: "<accepted>" }));
    const deps = dependencies({ store, send });
    const result = await runSignalAdvisoryScan({ dependencies: deps });
    expect(result).toMatchObject({ outcome: "PARTIAL", errors: [issue === "error" ? "COVERAGE_UNAVAILABLE" : "COVERAGE_" + issue] });
    await runSignalAdvisoryScan({ dependencies: deps });
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("sends a valid formal signal, records it, and logs the scan", async () => {
    const store = new MemoryStore();
    const sent: SignalAdvisory[] = [];
    const result = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        send: async (advisory) => {
          sent.push(advisory);
          return { emailMessageId: "<scan-message-id>" };
        },
      }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });

    expect(result.outcome).toBe("SUCCESS");
    expect(result.signalsGenerated).toBeGreaterThan(0);
    expect(result.signalsSent).toBe(sent.length);
    expect(store.advisories.size).toBe(sent.length);
    expect(store.evaluations).toHaveLength(RESEARCH_SYMBOLS.length * 2);
    expect(store.evaluations.every((evaluation) => evaluation.scanRunId === result.scanId)).toBe(true);
    expect(store.evaluations.some((evaluation) => evaluation.status === "FORMAL_SIGNAL")).toBe(true);
    expect(store.events.at(-1)?.metadata).toMatchObject({ dataFreshness: "FRESH" });
  });

  it("keeps signal eligibility and email delivery unchanged when evaluation logging fails", async () => {
    const store = new MemoryStore();
    store.evaluationPersistenceFailure = true;
    let sendCount = 0;
    const result = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        send: async () => {
          sendCount += 1;
          return { emailMessageId: "<evaluation-log-failure-email>" };
        },
      }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });

    expect(result.outcome).toBe("PARTIAL");
    expect(result.errors).toContain("EVALUATION_PERSISTENCE_FAILED");
    expect(sendCount).toBe(result.signalsGenerated);
    expect(result.signalsSent).toBe(result.signalsGenerated);
  });

  it("classifies invalid SMTP configuration as a safe failure class", async () => {
    const store = new MemoryStore();
    const result = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        send: async () => {
          throw new SmtpConfigurationError("SMTP_APP_PASSWORD is missing and must not be logged.");
        },
      }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });

    expect(result.errors).toContain("EMAIL_CONFIGURATION_INVALID");
    expect(store.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "signal-advisory-email",
          errorCode: "EMAIL_CONFIGURATION_INVALID",
          metadata: expect.objectContaining({
            failureClass: "EMAIL_CONFIGURATION_INVALID",
          }),
        }),
      ]),
    );
    expect(JSON.stringify(store.events)).not.toContain("SMTP_APP_PASSWORD");
  });

  it("classifies SMTP authentication failures without storing raw errors", async () => {
    const store = new MemoryStore();
    const result = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        send: async () => {
          throw { code: "EAUTH", responseCode: 535, message: "password must not be logged" };
        },
      }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });

    expect(result.errors).toContain("SMTP_AUTH_FAILED");
    expect(store.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "signal-advisory-email",
          errorCode: "SMTP_AUTH_FAILED",
          metadata: expect.objectContaining({ failureClass: "SMTP_AUTH_FAILED" }),
        }),
      ]),
    );
    expect(JSON.stringify(store.events)).not.toContain("password must not be logged");
  });

  it("returns NO_SIGNAL and sends nothing for missing or stale data", async () => {
    for (const snapshot of [makeSnapshot({ status: "PARTIAL" }), makeSnapshot({ stale: true })]) {
      const store = new MemoryStore();
      let sendCount = 0;
      const result = await runSignalAdvisoryScan({
        dependencies: dependencies({
          store,
          snapshot,
          send: async () => {
            sendCount += 1;
            return { emailMessageId: "should-not-send" };
          },
        }),
        scheduledFor: "2026-08-23T00:05:00.000Z",
      });
      expect(result.outcome).toBe("NO_SIGNAL");
      expect(result.signalsSent).toBe(0);
      expect(sendCount).toBe(0);
    }
  });

  it("suppresses duplicate delivery across repeated scheduler invocations", async () => {
    const store = new MemoryStore();
    let sendCount = 0;
    const send = async () => {
      sendCount += 1;
      return { emailMessageId: `<message-${sendCount}>` };
    };
    const first = await runSignalAdvisoryScan({
      dependencies: dependencies({ store, send }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });
    const repeatedSameRun = await runSignalAdvisoryScan({
      dependencies: dependencies({ store, send }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });
    const nextCycle = await runSignalAdvisoryScan({
      dependencies: dependencies({ store, send, now: () => EVALUATION_TIME + HOUR_MS }),
      scheduledFor: "2026-08-23T01:05:00.000Z",
    });

    expect(first.outcome).toBe("SUCCESS");
    expect(repeatedSameRun.outcome).toBe("SKIPPED");
    expect(nextCycle).toMatchObject({ outcome: "NO_SIGNAL", dataFreshness: "NO_SIGNAL", signalsSent: 0 });
    expect(sendCount).toBe(first.signalsSent);
  });

  it("retries one failed valid signal after SMTP recovery", async () => {
    const store = new MemoryStore();
    let sendCount = 0;
    const result = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        send: async () => {
          sendCount += 1;
          throw Object.assign(new Error("SMTP explicit rejection"), { responseCode: 451, command: "DATA" });
        },
      }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });
    expect([...store.advisories.values()].every((advisory) => advisory.deliveryStatus === "FAILED")).toBe(true);
    const retry = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        send: async () => {
          sendCount += 1;
          return { emailMessageId: "<retry-message-id>" };
        },
      }),
      scheduledFor: "2026-08-23T00:10:00.000Z",
    });

    expect(result.outcome).toBe("PARTIAL");
    expect(result.errors).toContain("SMTP_DELIVERY_FAILED");
    expect(retry.outcome).toBe("SUCCESS");
    expect(retry.signalsSent).toBe(result.signalsGenerated);
    expect(retry.signalsSkipped).toBe(0);
    expect(sendCount).toBe(result.signalsGenerated * 2);
    expect([...store.advisories.values()].every((advisory) => advisory.deliveryStatus === "SENT")).toBe(true);
    expect([...store.advisories.values()].every((advisory) => advisory.attemptCount === 2)).toBe(true);
  });

  it("retries a failed HH:05 advisory at HH:10 using an advancing clock", async () => {
    const store = new MemoryStore();
    const snapshotTime = Date.parse("2026-08-23T00:00:05.000Z");
    const firstNow = Date.parse("2026-08-23T00:05:00.000Z");
    let currentNow = firstNow;
    let sendCount = 0;
    const snapshot = makeSnapshot({ evaluationTime: snapshotTime });
    const send = async () => {
      sendCount += 1;
      if (currentNow === firstNow) {
        throw Object.assign(new Error("SMTP explicit rejection at HH:05"), { responseCode: 451, command: "DATA" });
      }
      return { emailMessageId: "<same-hour-retry-message-id>" };
    };

    const first = await runSignalAdvisoryScan({
      dependencies: dependencies({ store, snapshot, send, now: () => currentNow }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });
    const firstSignal = [...store.advisories.values()][0];
    expect(first.outcome).toBe("PARTIAL");
    expect(firstSignal).toBeDefined();
    expect(Date.parse(firstSignal!.signalValidUntil)).toBeGreaterThan(firstNow);
    expect(firstSignal!.deliveryStatus).toBe("FAILED");

    currentNow = Date.parse("2026-08-23T00:10:00.000Z");
    const retry = await runSignalAdvisoryScan({
      dependencies: dependencies({ store, snapshot, send, now: () => currentNow }),
      scheduledFor: "2026-08-23T00:10:00.000Z",
    });

    expect(retry.outcome).toBe("SUCCESS");
    expect(retry.signalsSent).toBe(first.signalsGenerated);
    expect(retry.signalsSkipped).toBe(0);
    expect(sendCount).toBe(first.signalsGenerated * 2);
    expect([...store.advisories.values()]).toEqual(
      expect.arrayContaining([expect.objectContaining({ deliveryStatus: "SENT", attemptCount: 2 })]),
    );
  });

  it("skips the same hourly cycle at HH:10 after a successful HH:05 run", async () => {
    const store = new MemoryStore();
    const snapshot = makeSnapshot({ evaluationTime: Date.parse("2026-08-23T00:00:05.000Z") });
    let currentNow = Date.parse("2026-08-23T00:05:00.000Z");
    let sendCount = 0;
    const first = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        snapshot,
        now: () => currentNow,
        send: async () => {
          sendCount += 1;
          return { emailMessageId: `<same-hour-success-${sendCount}>` };
        },
      }),
      scheduledFor: "2026-08-23T00:05:00.000Z",
    });

    currentNow = Date.parse("2026-08-23T00:10:00.000Z");
    const repeated = await runSignalAdvisoryScan({
      dependencies: dependencies({
        store,
        snapshot,
        now: () => currentNow,
        send: async () => {
          sendCount += 1;
          return { emailMessageId: "must-not-send" };
        },
      }),
      scheduledFor: "2026-08-23T00:10:00.000Z",
    });

    expect(first.outcome).toBe("SUCCESS");
    expect(repeated.outcome).toBe("SKIPPED");
    expect(repeated.signalsGenerated).toBe(0);
    expect(sendCount).toBe(first.signalsSent);
  });

  it("does not retry an expired FAILED signal", async () => {
    const store = new MemoryStore();
    const advisory = exampleAdvisory("LONG");

    expect(await store.claimSignal(advisory, "scan-1", "2026-08-23T00:05:00.000Z")).toBe("CLAIMED");
    await store.markSignalFailed({
      signalId: advisory.signalId,
      failedAt: "2026-08-23T00:05:01.000Z",
      failureReason: "SMTP_DELIVERY_FAILED",
    });

    expect(await store.claimSignal(advisory, "scan-2", "2026-08-23T01:00:00.000Z")).toBe("SKIPPED_EXPIRED");
    expect(store.advisories.get(advisory.signalId)?.attemptCount).toBe(1);
  });

  it("does not retry a FAILED signal after the second attempt", async () => {
    const store = new MemoryStore();
    const advisory = exampleAdvisory("SHORT");

    expect(await store.claimSignal(advisory, "scan-1", "2026-08-23T00:05:00.000Z")).toBe("CLAIMED");
    await store.markSignalFailed({
      signalId: advisory.signalId,
      failedAt: "2026-08-23T00:05:01.000Z",
      failureReason: "SMTP_DELIVERY_FAILED",
    });
    expect(await store.claimSignal(advisory, "scan-2", "2026-08-23T00:10:00.000Z")).toBe("RETRY_CLAIMED");
    await store.markSignalFailed({
      signalId: advisory.signalId,
      failedAt: "2026-08-23T00:10:01.000Z",
      failureReason: "SMTP_DELIVERY_FAILED",
    });

    expect(await store.claimSignal(advisory, "scan-3", "2026-08-23T00:15:00.000Z")).toBe("SKIPPED_DUPLICATE");
    expect(store.advisories.get(advisory.signalId)?.attemptCount).toBe(2);
  });

  it("allows only one concurrent retry claim", async () => {
    const store = new MemoryStore();
    const advisory = exampleAdvisory("LONG");

    expect(await store.claimSignal(advisory, "scan-1", "2026-08-23T00:05:00.000Z")).toBe("CLAIMED");
    await store.markSignalFailed({
      signalId: advisory.signalId,
      failedAt: "2026-08-23T00:05:01.000Z",
      failureReason: "SMTP_DELIVERY_FAILED",
    });

    const claims = await Promise.all([
      store.claimSignal(advisory, "scan-2", "2026-08-23T00:10:00.000Z"),
      store.claimSignal(advisory, "scan-3", "2026-08-23T00:10:00.000Z"),
    ]);
    expect(claims.filter((claim) => claim === "RETRY_CLAIMED")).toHaveLength(1);
    expect(claims.filter((claim) => claim === "SKIPPED_DUPLICATE")).toHaveLength(1);
    expect(store.advisories.get(advisory.signalId)).toMatchObject({
      deliveryStatus: "PENDING",
      attemptCount: 2,
    });
  });
});

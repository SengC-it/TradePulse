import nodemailer from "nodemailer";
import type { SendMailOptions, Transporter } from "nodemailer";

import type { SignalAdvisory } from "./types.ts";
import type { CompletedCycleReturn } from "./completed-cycle-return.ts";
import { readingCost } from "./reading-cost.ts";
import { DIGEST_FROM, deliveryGroups } from "./digest.ts";

export type SignalEmailTransport = Pick<Transporter, "sendMail"> & Partial<Pick<Transporter, "close">>;

export async function sendMailWithDeadline(transport: SignalEmailTransport, mail: SendMailOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      transport.sendMail(mail),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("SMTP_SEND_DEADLINE_EXCEEDED"));
          transport.close?.();
        }, 45_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const TRADEPULSE_SMTP_USER = "zunxian.chi@gmail.com";
export const TRADEPULSE_ALERT_EMAIL_TO = "sheng.chi@qq.com";
export const TRADEPULSE_EMAIL_FROM_NAME = "Trade Pulse";

export type RenderedSignalEmail = Readonly<{
  subject: string;
  text: string;
}>;

export type SmtpConfiguration = Readonly<{
  host: string;
  port: number;
  user: string;
  appPassword: string;
  to: string;
}>;

export class SmtpConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmtpConfigurationError";
  }
}

export class EmailEnvironmentBlockedError extends Error {
  constructor() {
    super("EMAIL_ENVIRONMENT_BLOCKED");
    this.name = "EmailEnvironmentBlockedError";
  }
}

export function assertEmailEnvironment(): void {
  if (process.env.VERCEL_ENV !== "production") {
    throw new EmailEnvironmentBlockedError();
  }
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new SmtpConfigurationError(`Missing required email environment variable: ${name}`);
  }
  return value;
}

function isValidEmailAddress(value: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(value);
}

export function validateSmtpConfiguration(configuration: SmtpConfiguration): void {
  if (!isValidEmailAddress(configuration.user)) {
    throw new SmtpConfigurationError("SMTP_USER must be a valid email address.");
  }

  if (configuration.user !== TRADEPULSE_SMTP_USER) {
    throw new SmtpConfigurationError(`SMTP_USER must be ${TRADEPULSE_SMTP_USER}.`);
  }

  if (configuration.to !== TRADEPULSE_ALERT_EMAIL_TO) {
    throw new SmtpConfigurationError(`ALERT_EMAIL_TO must be ${TRADEPULSE_ALERT_EMAIL_TO}.`);
  }
}

export function getTradePulseFrom(configuration: SmtpConfiguration): { name: string; address: string } {
  validateSmtpConfiguration(configuration);
  return {
    name: TRADEPULSE_EMAIL_FROM_NAME,
    address: configuration.user,
  };
}

export function getSmtpConfiguration(): SmtpConfiguration {
  const port = Number(process.env.SMTP_PORT ?? "587");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new SmtpConfigurationError("SMTP_PORT must be a valid TCP port.");
  }

  const configuration = {
    host: requiredEnvironment("SMTP_HOST"),
    port,
    user: requiredEnvironment("SMTP_USER"),
    appPassword: requiredEnvironment("SMTP_APP_PASSWORD"),
    to: requiredEnvironment("ALERT_EMAIL_TO"),
  };

  validateSmtpConfiguration(configuration);
  return configuration;
}

function displayPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "未知";
  return new Intl.NumberFormat("en-US", {
    useGrouping: true,
    maximumFractionDigits: 8,
  }).format(value);
}

function displayScore(value: number): string {
  if (!Number.isFinite(value)) return "未知";
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function displayDirection(direction: SignalAdvisory["direction"]): string {
  return direction === "LONG" ? "看涨（做多）" : direction === "SHORT" ? "看跌（做空）" : "未知";
}

function displaySymbol(symbol: SignalAdvisory["symbol"]): string {
  const names: Partial<Record<SignalAdvisory["symbol"], string>> = {
    BTCUSDT: "比特币",
    ETHUSDT: "以太坊",
  };
  const name = names[symbol];
  return name ? `${symbol}（${name}）` : symbol;
}

function displayTime(value: string | Date): string {
  if (!Number.isFinite(new Date(value).getTime())) return "未知";
  const timeZone = process.env.APP_TIMEZONE || "Asia/Shanghai";
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      second: "2-digit",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      second: "2-digit",
      month: "2-digit",
      day: "2-digit",
    });
  }

  const parts = Object.fromEntries(formatter.formatToParts(new Date(value)).map((part) => [part.type, part.value]));
  const millis = new Date(value).getUTCMilliseconds();
  const fraction = millis ? "." + String(millis).padStart(3, "0") : "";
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}${fraction}（${formatter.resolvedOptions().timeZone}）`;
}

export function renderSignalAdvisoryEmail(advisory: SignalAdvisory, _completedCycleReturn?: CompletedCycleReturn, generatedAt = new Date(), peers: readonly SignalAdvisory[] = []): RenderedSignalEmail {
  const direction = displayDirection(advisory.direction);
  const digest = Date.parse(advisory.signalTime) >= DIGEST_FROM;
  const members = [advisory, ...peers];
  if (peers.length && (!digest || deliveryGroups(members).length !== 1 || new Set(members.map(a => a.signalId)).size !== members.length)) {
    throw new Error("INVALID_DIGEST_MEMBERS");
  }
  const delta = Date.parse(advisory.signalValidUntil) - generatedAt.getTime();
  const remaining = !Number.isFinite(delta) ? "未知" : delta <= 0 ? "已过期"
    : delta < 60_000 ? "不足 1 分钟" : Math.floor(delta / 60_000) + " 整分钟";
  return {
    subject: peers.length ? `【Trade Pulse】${direction}｜${members.length} 个候选｜${members.map(a => a.symbol).join("、")}`
      : `【Trade Pulse】${advisory.symbol} ${direction}｜入场参考`,
    text: [
      "Trade Pulse 信号提醒",
      digest ? `同批币种：${members.map(a => a.symbol).join("、")}` : `币种：${displaySymbol(advisory.symbol)}`,
      `方向：${direction}`,
      `信号收盘时间：${displayTime(advisory.signalTime)}`,
      `邮件生成时间：${displayTime(generatedAt)}`,
      `入场参考有效至：${displayTime(advisory.signalValidUntil)}`,
      `生成时剩余：${remaining}。请按截止时间核对，到达可能延迟。`,
      "到期仅表示入场参考结束，不要求平仓。",
      ...(!peers.length && advisory.sameDirectionPeers?.length
        ? [`同一收盘时点的其他同向候选：${advisory.sameDirectionPeers.join("、")}`] : []),
      ...(peers.length || advisory.sameDirectionPeers?.length ? ["同向候选可能同时回落，请留意风险集中。"] : []),
      ...members.flatMap(a => [
        "",
        ...(digest ? [`币种：${displaySymbol(a.symbol)}｜${a.consecutive === undefined ? "上小时记录未知" : a.consecutive ? "连续提醒" : "本轮首次提醒"}`] : []),
        `复盘覆盖至：${a.reviewThrough ? displayTime(a.reviewThrough) : "未知"}`,
        `同币同向未结束周期：${a.openSameDirection ?? "未知"}｜覆盖后另发：${a.recentSameDirection ?? "未知"}（不含本批）`,
        `信号收盘参考价：${displayPrice(a.currentReferencePrice)}`,
        `参考进场：${displayPrice(a.suggestedEntryReference)}`,
        `止损：${displayPrice(a.stopLoss)}`,
        `止盈：${displayPrice(a.takeProfit)}`,
        `往返成本估算（每边 10 / 15 bp）：${readingCost(a.suggestedEntryReference, a.stopLoss)}`,
        `规则匹配度：${displayScore(a.score)}分（不代表胜率或盈利概率）`,
        ...(digest ? [`反馈：https://tradepulse-coral.vercel.app/dashboard/signals/${a.signalId}/feedback`] : []),
      ]),
      "",
      "1R 为参考进场到止损的价差。两边均按原进场价估算，未计资金费。",
      "以上为理论观察，未结束周期不代表实际持仓。触价不保证成交。",
      `策略模型：${advisory.strategyVersion === "baseline-001" ? "4H趋势＋1H回踩突破" : "未登记模型"}（${advisory.strategyVersion}）`,
      "仅供参考，请自行决定是否交易。",
      "是否开仓、开多少、何时平仓均由你人工决定。",
      "系统不会自动下单或替你做交易决定。",
    ].join("\n"),
  };
}

export function createDefaultTransport(configuration: SmtpConfiguration): SignalEmailTransport {
  assertEmailEnvironment();
  return nodemailer.createTransport({
    host: configuration.host,
    port: configuration.port,
    secure: configuration.port === 465,
    requireTLS: configuration.port !== 465,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    dnsTimeout: 10_000,
    auth: {
      user: configuration.user,
      pass: configuration.appPassword,
    },
  });
}

export async function sendSignalEmail(
  advisory: SignalAdvisory,
  options: Readonly<{
    transport?: SignalEmailTransport;
    configuration?: SmtpConfiguration;
    completedCycleReturn?: CompletedCycleReturn;
    peers?: readonly SignalAdvisory[];
  }> = {},
): Promise<{ emailMessageId: string }> {
  assertEmailEnvironment();
  const configuration = options.configuration ?? getSmtpConfiguration();
  const from = getTradePulseFrom(configuration);
  const transport = options.transport ?? createDefaultTransport(configuration);
  const rendered = renderSignalAdvisoryEmail(advisory, options.completedCycleReturn, new Date(), options.peers);
  const mail: SendMailOptions = {
    from,
    to: configuration.to,
    subject: rendered.subject,
    text: rendered.text,
    headers: {
      "X-TradePulse-Signal-ID": advisory.signalId,
      ...(options.peers?.length ? { "X-TradePulse-Signal-IDs": [advisory, ...options.peers].map(a => a.signalId).join(", ") } : {}),
      "X-TradePulse-Advisory": "true",
    },
  };
  const result = await sendMailWithDeadline(transport, mail);
  const emailMessageId = typeof result.messageId === "string" ? result.messageId.trim() : "";

  if (!emailMessageId) {
    throw new Error("SMTP transport did not return an email message id.");
  }

  return { emailMessageId };
}

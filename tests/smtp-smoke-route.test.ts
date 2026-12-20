import { readFileSync } from "node:fs";

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import {
  SMTP_SMOKE_RECIPIENT,
  SMTP_SMOKE_RECIPIENT_MISMATCH,
  sendSmtpSmokeEmail,
} from "@/lib/signal-advisory/smtp-smoke";
import { getSmtpConfiguration } from "@/lib/signal-advisory/email";
import { GET } from "@/app/api/diagnostics/smtp-smoke/route";
import { handlePost } from "@/app/api/diagnostics/smtp-smoke/handler";

const SECRET = "smtp-smoke-test-secret";
const SMTP_CONFIGURATION = {
  host: "smtp.gmail.com",
  port: 587,
  user: "zunxian.chi@gmail.com",
  appPassword: "never-return-this",
  to: SMTP_SMOKE_RECIPIENT,
};

const originalSecret = process.env.TRADEPULSE_SMTP_SMOKE_SECRET;

function request(
  method = "POST",
  secret: string | undefined = SECRET,
): Request {
  const headers = new Headers();
  if (secret !== undefined) {
    headers.set("x-tradepulse-smtp-smoke-secret", secret);
  }

  return new Request("https://example.test/api/diagnostics/smtp-smoke", {
    method,
    headers,
  });
}

beforeEach(() => { vi.stubEnv("VERCEL_ENV", "production"); });
afterEach(() => {
  vi.unstubAllEnvs();
  if (originalSecret === undefined) {
    delete process.env.TRADEPULSE_SMTP_SMOKE_SECRET;
  } else {
    process.env.TRADEPULSE_SMTP_SMOKE_SECRET = originalSecret;
  }
  vi.restoreAllMocks();
});

describe("SMTP smoke sender", () => {
  it("uses only the approved recipient and fixed simulation content", async () => {
    const sendMail = vi.fn().mockResolvedValue({ messageId: "<smtp-smoke-message-id>" });

    await expect(
      sendSmtpSmokeEmail({
        configuration: SMTP_CONFIGURATION,
        transport: { sendMail },
        loadPerformance: async () => ({ status: "AVAILABLE", strategyVersion: "baseline-001", rate: -0.3741, cycles: 273, asOf: "2026-10-24T04:30:00Z" }),
      }),
    ).resolves.toEqual({ emailMessageId: "<smtp-smoke-message-id>" });

    expect(sendMail).toHaveBeenCalledOnce();
    expect(sendMail.mock.calls[0]?.[0]).toMatchObject({
      from: {
        name: "Trade Pulse",
        address: "zunxian.chi@gmail.com",
      },
      to: SMTP_SMOKE_RECIPIENT,
      subject: "【模拟测试】TradePulse Production SMTP 验证",
      text: expect.stringContaining("这是一封系统邮件发送验证，不是真实交易信号。"),
    });
    expect(sendMail.mock.calls[0]?.[0].text).toContain("系统不会自动下单。");
    expect(sendMail.mock.calls[0]?.[0].text).toContain("策略模型：4H趋势＋1H回踩突破（baseline-001）");
    expect(sendMail.mock.calls[0]?.[0].text).toContain("此策略模型已完成周期理论复合收益：-37.41%");
    expect(sendMail.mock.calls[0]?.[0].text).toContain("已完成 273 个周期");
  });

  it("fails closed before sendMail when the recipient is not approved", async () => {
    const sendMail = vi.fn();

    await expect(
      sendSmtpSmokeEmail({
        configuration: { ...SMTP_CONFIGURATION, to: "zunxian.chi@gmail.com" },
        transport: { sendMail },
          loadPerformance: async () => ({ status: "AVAILABLE", strategyVersion: "baseline-001", rate: -0.3741, cycles: 273, asOf: "2026-10-24T04:30:00Z" }),
      }),
    ).rejects.toMatchObject({ code: SMTP_SMOKE_RECIPIENT_MISMATCH });

    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each([undefined, "zunxian.chi", "Wrong Name <wrong@example.com>"])(
    "keeps the fixed sender when ALERT_EMAIL_FROM is %s",
    async (alertEmailFrom) => {
      const original = process.env.ALERT_EMAIL_FROM;
      const names = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_APP_PASSWORD", "ALERT_EMAIL_TO"];
      const values = new Map(names.map((name) => [name, process.env[name]]));
      process.env.SMTP_HOST = SMTP_CONFIGURATION.host;
      process.env.SMTP_PORT = String(SMTP_CONFIGURATION.port);
      process.env.SMTP_USER = SMTP_CONFIGURATION.user;
      process.env.SMTP_APP_PASSWORD = SMTP_CONFIGURATION.appPassword;
      process.env.ALERT_EMAIL_TO = SMTP_CONFIGURATION.to;
      if (alertEmailFrom === undefined) {
        delete process.env.ALERT_EMAIL_FROM;
      } else {
        process.env.ALERT_EMAIL_FROM = alertEmailFrom;
      }

      try {
        const sendMail = vi.fn().mockResolvedValue({ messageId: "<smtp-smoke-message-id>" });
        const sendConfiguration = getSmtpConfiguration();

        await sendSmtpSmokeEmail({
          configuration: sendConfiguration,
          transport: { sendMail },
        loadPerformance: async () => ({ status: "AVAILABLE", strategyVersion: "baseline-001", rate: -0.3741, cycles: 273, asOf: "2026-10-24T04:30:00Z" }),
        });

        expect(sendMail.mock.calls[0]?.[0].from).toEqual({
          name: "Trade Pulse",
          address: "zunxian.chi@gmail.com",
        });
      } finally {
        if (original === undefined) {
          delete process.env.ALERT_EMAIL_FROM;
        } else {
          process.env.ALERT_EMAIL_FROM = original;
        }
        for (const [name, value] of values) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      }
    },
  );
});

describe("SMTP smoke route", () => {
  it("returns 401 when the dedicated secret is not configured", async () => {
    delete process.env.TRADEPULSE_SMTP_SMOKE_SECRET;
    const send = vi.fn();

    const response = await handlePost(request(), {
      sendSmtpSmokeEmail: send,
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns 401 when the dedicated secret is missing", async () => {
    process.env.TRADEPULSE_SMTP_SMOKE_SECRET = SECRET;
    const send = vi.fn();

    const response = await handlePost(request("POST", ""), {
      sendSmtpSmokeEmail: send,
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns 401 for an invalid dedicated secret", async () => {
    process.env.TRADEPULSE_SMTP_SMOKE_SECRET = SECRET;
    const send = vi.fn();

    const response = await handlePost(request("POST", "wrong-secret"), {
      sendSmtpSmokeEmail: send,
    });

    expect(response.status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  it("executes the sender with a valid dedicated secret and masks response data", async () => {
    process.env.TRADEPULSE_SMTP_SMOKE_SECRET = SECRET;
    const send = vi.fn().mockResolvedValue({ emailMessageId: "<secret-message-id>" });

    const response = await handlePost(request(), { sendSmtpSmokeEmail: send });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      ok: true,
      smtpAuth: "SUCCESS",
      recipient: "s***@qq.com",
      messageIdPresent: true,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(body)).not.toContain("secret-message-id");
    expect(JSON.stringify(body)).not.toContain("never-return-this");
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not send on GET", async () => {
    const response = GET();

    expect(response.status).toBe(405);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "method_not_allowed" });
  });

  it("maps EAUTH 535 to a safe response", async () => {
    process.env.TRADEPULSE_SMTP_SMOKE_SECRET = SECRET;
    const send = vi.fn().mockRejectedValue({
      code: "EAUTH",
      responseCode: 535,
      message: "password must never be returned",
    });

    const response = await handlePost(request(), { sendSmtpSmokeEmail: send });
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({
      ok: false,
      smtpAuth: "FAILED",
      errorCode: "EAUTH",
      responseCode: 535,
    });
    expect(JSON.stringify(body)).not.toContain("password");
  });

  it("maps connection and timeout failures without exposing raw errors", async () => {
    process.env.TRADEPULSE_SMTP_SMOKE_SECRET = SECRET;

    const connectionResponse = await handlePost(request(), {
      sendSmtpSmokeEmail: vi.fn().mockRejectedValue({ code: "ECONNECTION", message: "secret" }),
    });
    const timeoutResponse = await handlePost(request(), {
      sendSmtpSmokeEmail: vi.fn().mockRejectedValue({ code: "ETIMEDOUT", message: "secret" }),
    });
    const connectionBody = await connectionResponse.json();
    const timeoutBody = await timeoutResponse.json();

    expect(connectionBody).toMatchObject({ errorCode: "ECONNECTION" });
    expect(timeoutBody).toMatchObject({ errorCode: "ETIMEDOUT" });
    expect(JSON.stringify(connectionBody)).not.toContain("secret");
  });

  it("has no signal scan or database-store dependency", () => {
    const routeSource = readFileSync(
      new URL("../src/app/api/diagnostics/smtp-smoke/handler.ts", import.meta.url),
      "utf8",
    );
    const senderSource = readFileSync(
      new URL("../src/lib/signal-advisory/smtp-smoke.ts", import.meta.url),
      "utf8",
    );

    expect(routeSource).not.toContain("runSignalAdvisoryScan");
    expect(routeSource).not.toContain("createSignalAdvisoryStore");
    expect(senderSource).not.toContain("tp_signal_advisories");
    expect(senderSource).not.toContain("tp_scan_runs");
  });
});

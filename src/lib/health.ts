import { STRATEGY_VERSION } from "./config/constants.ts";

import type { AdvisoryHealth } from "./signal-advisory/types.ts";

export type HealthPayload = {
  status: "ok" | "degraded";
  service: "tradepulse";
  environment: string;
  version: string;
  database: {
    configuration: "configured" | "not_configured";
    connectivity: "ok" | "failed" | "not_checked";
  };
  trading: {
    enabled: false;
  };
  advisory: AdvisoryHealth;
};

export function createHealthPayload(input: {
  environment: string;
  version: string;
  databaseConfigured: boolean;
  advisory?: AdvisoryHealth;
}): HealthPayload {
  const advisory = input.advisory;
  const now = Date.now();
  const scanAge = now - Date.parse(advisory?.lastSuccessfulScan ?? "");
  const reviewTime = Date.parse(advisory?.lastReview ?? "");
  // At 16:30 UTC the Shanghai 00:15 review is due, with 15 minutes of grace.
  const due = Math.floor((now - 16.5 * 3600000) / 86400000) * 86400000 + 16.25 * 3600000;
  const through = Date.parse(advisory?.lastReviewThrough ?? "");
  const connected = input.databaseConfigured && advisory !== undefined && advisory.lastError !== "HEALTH_CHECK_FAILED";
  const ok = connected && scanAge >= 0 && scanAge <= 75 * 60000 && reviewTime >= due && reviewTime <= now
    && through >= due - 1 && through <= reviewTime && advisory.stalePending === 0
    && (advisory.currentReviewIssue === null || advisory.currentReviewIssue === "LATE")
    && advisory.incompleteHours === 0 && advisory.recentUnknown === 0;
  return {
    status: ok ? "ok" : "degraded",
    service: "tradepulse",
    environment: input.environment,
    version: input.version,
    database: {
      configuration: input.databaseConfigured ? "configured" : "not_configured",
      connectivity: !input.databaseConfigured ? "not_checked" : connected ? "ok" : "failed",
    },
    trading: {
      enabled: false,
    },
    advisory: input.advisory ?? {
      lastSuccessfulScan: null,
      lastEmailSent: null,
      lastError: null,
      strategyVersion: STRATEGY_VERSION,
    },
  };
}

import type { ResearchSymbol } from "../config/constants.ts";
import type { MarketSnapshot } from "../market-data/types.ts";
import type { CompletedCycleReturn } from "./completed-cycle-return.ts";
import type { SignalEvaluationRecord } from "./evaluations.ts";
import type { AdvisorySnapshot } from "./snapshot.ts";

export type { SignalEvaluationRecord } from "./evaluations.ts";

export const SIGNAL_ADVISORY_STRATEGY_ID = "baseline-001" as const;

export type AdvisoryDirection = "LONG" | "SHORT";

export type DeliveryStatus = "PENDING" | "SENT" | "FAILED" | "UNKNOWN";

export type SignalClaimResult =
  | "CLAIMED"
  | "RETRY_CLAIMED"
  | "SKIPPED_DUPLICATE"
  | "SKIPPED_UNKNOWN"
  | "SKIPPED_CHANGED"
  | "SKIPPED_EXPIRED";

export type SignalAdvisory = Readonly<{
  sameDirectionPeers?: readonly ResearchSymbol[];
  openSameDirection?: number;
  reviewThrough?: string;
  recentSameDirection?: number;
  consecutive?: boolean;
  signalId: string;
  symbol: ResearchSymbol;
  direction: AdvisoryDirection;
  strategyId: typeof SIGNAL_ADVISORY_STRATEGY_ID;
  strategyVersion: string;
  strategySnapshotId: string;
  signalTime: string;
  signalValidUntil: string;
  currentReferencePrice: number;
  suggestedEntryReference: number;
  stopLoss: number;
  takeProfit: number;
  riskReward: number;
  score: number;
  grade: "A" | "B" | "C";
  marketRegime: Readonly<{
    btcRegime: string;
    symbolRegime: string;
  }>;
  dataFreshness: Readonly<{
    status: "FRESH";
    sourceServerTime: string;
    candleCloseTime: string;
    ageMs: number;
  }>;
  recipient: string;
  scanRunKey: string;
}>;

export type ScanRunBeginResult =
  | Readonly<{ action: "RUN"; scanId: string; executionToken: string }>
  | Readonly<{
      action: "SKIP_COMPLETED" | "SKIP_IN_PROGRESS";
      scanId: string;
    }>;

export type ScanRunCompletion = Readonly<{
  scanId: string;
  executionToken: string;
  status: "SUCCEEDED" | "PARTIAL" | "FAILED";
  symbolsRequested: number;
  symbolsCompleted: number;
  signalsGenerated: number;
  signalsSent: number;
  signalsSkipped: number;
  errorCode?: string;
  errorMessage?: string;
  completedAt: string;
}>;

export type SystemEventInput = Readonly<{
  level: "INFO" | "WARN" | "ERROR";
  operation: string;
  status: string;
  errorCode?: string;
  scanId?: string;
  symbol?: ResearchSymbol;
  message?: string;
  metadata?: Record<string, unknown>;
}>;

export type AdvisoryHealth = Readonly<{
  lastErrorAt?: string | null;
  lastReview?: string | null;
  incompleteHours?: number;
  missingHours?: number;
  currentReviewIssue?: string | null;
  recentUnknown?: number;
  lastReviewThrough?: string | null;
  stalePending?: number;
  lastSuccessfulScan: string | null;
  lastEmailSent: string | null;
  lastError: string | null;
  strategyVersion: string;
}>;

export type AlertContext = Readonly<{
  through: string;
  counts: Record<string, { active: number; recent: number }>;
}>;

export type SignalAdvisoryStore = Readonly<{
  beginScanRun(input: {
    runKey: string;
    scheduledFor: string;
    now: string;
  }): Promise<ScanRunBeginResult>;
  completeScanRun(input: ScanRunCompletion): Promise<void>;
  persistStrategySnapshot(snapshot: AdvisorySnapshot): Promise<void>;
  claimSignal(advisory: SignalAdvisory, scanId: string, now: string, executionToken: string): Promise<SignalClaimResult>;
  startSignalDelivery(input: { signalId: string; scanId: string; executionToken: string; now: string }): Promise<boolean>;
  markSignalSent(input: {
    signalId: string;
    executionToken: string;
    sentAt: string;
    emailMessageId: string;
  }): Promise<void>;
  markSignalFailed(input: {
    signalId: string;
    executionToken: string;
    failedAt: string;
    failureReason: string;
  }): Promise<void>;
  markSignalUnknown(input: { signalId: string; executionToken: string; failureReason: string; emailMessageId?: string }): Promise<void>;
  recordStrategyEvaluations(rows: readonly SignalEvaluationRecord[], executionToken: string): Promise<void>;
  recordSystemEvent(input: SystemEventInput): Promise<void>;
  getHealth(): Promise<AdvisoryHealth>;
  alertContext?(signalTime: string): Promise<AlertContext | undefined>;
  checkCoverage?(scheduledFor: string): Promise<string | null>;
  previousSent?(signalTime: string): Promise<Set<string>>;
}>;

export type SignalAdvisoryScanDependencies = Readonly<{
  marketData: {
    getMarketSnapshot(): Promise<MarketSnapshot>;
  };
  store: SignalAdvisoryStore;
  sendSignalEmail(advisory: SignalAdvisory, completedCycleReturn?: CompletedCycleReturn, ...peers: SignalAdvisory[]): Promise<{ emailMessageId: string }>;
  now?: () => number;
  recipient: string;
}>;

export type SignalAdvisoryScanResult = Readonly<{
  outcome: "SUCCESS" | "NO_SIGNAL" | "PARTIAL" | "FAILED" | "SKIPPED";
  skipReason?: "SKIP_COMPLETED" | "SKIP_IN_PROGRESS";
  scanId: string | null;
  runKey: string;
  strategyVersion: string;
  symbolsScanned: number;
  signalsGenerated: number;
  signalsSent: number;
  signalsSkipped: number;
  errors: readonly string[];
  dataFreshness: "FRESH" | "NO_SIGNAL" | "UNKNOWN";
}>;

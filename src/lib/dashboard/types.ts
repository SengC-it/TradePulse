import type { AdvisoryDirection, DeliveryStatus } from "../signal-advisory/types.ts";

export type DashboardEvaluationStatus =
  | "FORMAL_SIGNAL"
  | "CANDIDATE_BELOW_THRESHOLD"
  | "NO_ELIGIBLE_CANDIDATE"
  | "INVALID";

export type DashboardEvaluation = Readonly<{
  id: string;
  evaluatedAt: string;
  symbol: string;
  direction: AdvisoryDirection | "UNKNOWN";
  status: DashboardEvaluationStatus;
  reasonCode: string | null;
  symbolRegime: string | null;
  btcRegime: string | null;
  score: number | null;
  grade: "A" | "B" | "C" | null;
  formalSignal: boolean;
  entryReference: number | null;
  stopReference: number | null;
  takeProfitReference: number | null;
  scoreBreakdown: Record<string, unknown> | null;
}>;

export type DashboardAdvisory = Readonly<{
  signalId: string;
  symbol: string;
  direction: AdvisoryDirection | "UNKNOWN";
  strategyVersion: string;
  signalTime: string;
  signalValidUntil: string;
  score: number | null;
  grade: "A" | "B" | "C" | null;
  hasSnapshot: boolean;
  currentReferencePrice: number | null;
  suggestedEntryReference: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  riskReward: number | null;
  deliveryStatus: DeliveryStatus;
  sentAt: string | null;
  dataFreshness: Record<string, unknown> | null;
}>;

export type DashboardReviewStatus =
  | "NO_REVIEW"
  | "WAITING_ENTRY"
  | "OPEN"
  | "TP"
  | "SL"
  | "NO_ENTRY"
  | "AMBIGUOUS";

export type DashboardReview = DashboardAdvisory &
  Readonly<{
    reviewStatus: DashboardReviewStatus;
    stopGapR: number | null;
    resultR: number | null;
    entryCandleTime: string | null;
    exitCandleTime: string | null;
    exitReference: number | null;
    lastEvaluatedCandleTime: string | null;
    reviewReason: string | null;
  }>;

export type DashboardPage<T> = Readonly<{
  rows: readonly T[];
  page: number;
  pageSize: number;
  total: number;
  pageCount: number;
}>;

export type DashboardFilters = Readonly<{
  page?: number;
  symbol?: string;
  direction?: AdvisoryDirection;
  status?: DashboardEvaluationStatus;
  grade?: "A" | "B" | "C";
  dateFrom?: string;
  dateTo?: string;
}>;

export type ReviewMetrics = Readonly<{
  hasValidSample: boolean;
  reviewedSignals: number;
  wins: number;
  losses: number;
  winRate: number | null;
  cumulativeR: number | null;
  averageR: number | null;
  profitFactor: number | null;
  maxDrawdownR: number | null;
}>;

export type DashboardBacktestSummary = Readonly<{
  runCount: number;
  signalCount: number;
  latestRun: Readonly<{
    status: string;
    completedAt: string | null;
  }> | null;
}>;

export type DashboardOverview = Readonly<{
  systemStatus: "正常" | "扫描中" | "需关注" | "暂无数据";
  currentStrategy: string;
  latestScanTime: string | null;
  latestSuccessfulScanTime: string | null;
  dataStatus: "正常" | "运行中" | "已过期" | "部分完成" | "失败" | "暂无数据";
  todayScans: number;
  todayEvaluations: number;
  todayFormalSignals: number;
  todaySentEmails: number;
  actualEmails: number;
  shadowEmails: number;
  pendingReviews: number;
  totalSentAdvisories: number;
  report: ReturnType<typeof import("./report").reviewReport>;
  recentUnknown: number;
  lastReviewThrough: string | null;
  unknownDeliveries: number;
  missingScanHours: number;
  incompleteHours: number;
  stalePending: number;
  currentReviewIssue: string | null;
  reviewStateCounts: Readonly<Record<DashboardReviewStatus, number>>;
  reviewMetrics: ReviewMetrics;
  costs: ReturnType<typeof import("./metrics").costScenarios>;
  lastReviewTime: string | null;
  latestEvent: Readonly<{
    eventTime: string;
    level: string;
    status: string;
    errorCode: string | null;
  }> | null;
  backtestRunCount: number;
  backtestSignalCount: number;
}>;

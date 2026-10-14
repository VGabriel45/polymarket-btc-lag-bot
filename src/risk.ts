import type { PnLRecord, RiskLimits } from "./domain.js";

/** Kill switches: evaluated before every new open (closes stay allowed). Returns a halt reason or null. */
export function riskHalt(x: {
  limits: RiskLimits;
  ledger: ReadonlyArray<PnLRecord>;
  /** Cost of all open lots. */
  exposureUsd: number;
  nowMs: number;
  executorErrors: number;
}): string | null {
  const day = new Date(x.nowMs).toISOString().slice(0, 10);
  const dayPnl = x.ledger.filter((r) => r.closedAt.slice(0, 10) === day).reduce((s, r) => s + r.pnlUsd, 0);
  if (dayPnl <= -x.limits.maxDailyLossUsd) return `daily loss ${dayPnl.toFixed(2)} <= -${x.limits.maxDailyLossUsd}`;
  let streak = 0;
  for (let i = x.ledger.length - 1; i >= 0 && x.ledger[i]!.pnlUsd < 0; i--) streak++;
  if (streak >= x.limits.maxConsecutiveLosses) return `${streak} consecutive losses`;
  if (x.exposureUsd >= x.limits.maxOpenExposureUsd)
    return `exposure ${x.exposureUsd.toFixed(2)} >= ${x.limits.maxOpenExposureUsd}`;
  if (x.executorErrors >= 3) return `${x.executorErrors} order errors`;
  return null;
}

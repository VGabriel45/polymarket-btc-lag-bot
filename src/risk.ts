import type { OpenPosition, PnLRecord, RiskLimits } from "./domain.js";

/** Kill switches: evaluated before every new entry. Returns a halt reason or null. */
export function riskHalt(x: {
  limits: RiskLimits;
  ledger: ReadonlyArray<PnLRecord>;
  open: ReadonlyArray<OpenPosition>;
  nextCostUsd: number;
  nowMs: number;
  executorErrors: number;
}): string | null {
  const day = new Date(x.nowMs).toISOString().slice(0, 10);
  const todays = x.ledger.filter((r) => r.settledAt.slice(0, 10) === day);
  const dayPnl = todays.reduce((s, r) => s + r.pnlUsd, 0);
  if (dayPnl <= -x.limits.maxDailyLossUsd) return `daily loss ${dayPnl.toFixed(2)} <= -${x.limits.maxDailyLossUsd}`;
  let streak = 0;
  for (let i = x.ledger.length - 1; i >= 0 && x.ledger[i]!.pnlUsd < 0; i--) streak++;
  if (streak >= x.limits.maxConsecutiveLosses) return `${streak} consecutive losses`;
  const exposure = x.open.reduce((s, p) => s + p.size * p.entryPrice + p.feeUsd, 0);
  if (exposure + x.nextCostUsd > x.limits.maxOpenExposureUsd)
    return `exposure ${(exposure + x.nextCostUsd).toFixed(2)} > ${x.limits.maxOpenExposureUsd}`;
  if (x.executorErrors >= 3) return `${x.executorErrors} order errors`;
  return null;
}

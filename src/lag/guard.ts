/**
 * Kill switches of the live account, as one pure gate run before every real order. A "halt" stops live trading until
 * someone deletes the HALT file by hand; a "skip" passes on this one order only. Losses and errors count from `since`
 * (live start, or the last time a halt was cleared), so clearing a halt is not undone by the losses that caused it.
 * Limits are shares of the account's value, so they scale with it and never block a bet the paper rule would place.
 */

export type LiveLimits = {
  /** Settled losses today as a share of the value at the start of the day. */
  maxDailyLossPct: number;
  maxLossStreak: number;
  /** Cost of unsettled live positions plus this order, as a share of the account's value. */
  maxOpenPct: number;
  maxOrdersPerDay: number;
  /** Orders in a row that ended in an error or an unknown result. */
  maxErrors: number;
  /** Wallet cash vs what the ledger expects, on two checks in a row: at least this, or 2% of the value. */
  maxDriftUsd: number;
};

/** Gap 10's paper history (to 2026-10-18): worst day -5.4%, longest losing streak 7, at most ~6% of the balance open. */
export const DEFAULT_LIMITS: LiveLimits = {
  maxDailyLossPct: 0.2, maxLossStreak: 10, maxOpenPct: 0.35, maxOrdersPerDay: 300, maxErrors: 3, maxDriftUsd: 2,
};

/** Polymarket's smallest market buy. */
export const MIN_ORDER_USD = 1;
/** Fees are paid in USDC on top of the stake, so an order needs a little more cash than its stake. */
export const CASH_MARGIN = 1.1;

export type GateInput = {
  nowMs: number;
  /** Reason in the HALT file, or null when there is none. */
  halt: string | null;
  since: number;
  geoBlocked: boolean | null;
  cashUsd: number | null;
  /** Cash plus open bets at cost plus won bets not yet redeemed; null before the first balance read. */
  equityUsd: number | null;
  stakeUsd: number;
  ledger: readonly { settledAtMs: number; pnlUsd: number }[];
  openCostUsd: number;
  ordersToday: number;
  errorStreak: number;
};

export type Gate = { kind: "ok" } | { kind: "skip"; reason: string } | { kind: "halt"; reason: string };

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function liveGate(x: GateInput, lim: LiveLimits): Gate {
  if (x.halt != null) return { kind: "skip", reason: `HALTED: ${x.halt}` };
  if (x.errorStreak >= lim.maxErrors) return { kind: "halt", reason: `${x.errorStreak} order errors in a row` };
  if (x.geoBlocked === true) return { kind: "halt", reason: "geoblock says this server is blocked" };

  const counted = x.ledger.filter((r) => r.settledAtMs >= x.since).sort((a, b) => a.settledAtMs - b.settledAtMs);
  let streak = 0;
  for (let i = counted.length - 1; i >= 0 && counted[i]!.pnlUsd < 0; i--) streak++;
  if (streak >= lim.maxLossStreak) return { kind: "halt", reason: `${streak} losses in a row` };
  if (x.equityUsd == null || x.cashUsd == null) return { kind: "skip", reason: "NO_BALANCE" };
  const dayStart = Date.parse(`${utcDay(x.nowMs)}T00:00:00Z`);
  const dayPnl = counted.filter((r) => r.settledAtMs >= dayStart).reduce((s, r) => s + r.pnlUsd, 0);
  const dayStartEquity = x.equityUsd - dayPnl;
  if (dayPnl < 0 && -dayPnl >= lim.maxDailyLossPct * dayStartEquity)
    return { kind: "halt", reason: `lost $${(-dayPnl).toFixed(2)} today, ${((-dayPnl / dayStartEquity) * 100).toFixed(1)}% (limit ${lim.maxDailyLossPct * 100}%)` };

  if (x.geoBlocked == null) return { kind: "skip", reason: "GEO_UNKNOWN" };
  if (x.stakeUsd < MIN_ORDER_USD) return { kind: "skip", reason: "BELOW_MIN_ORDER" };
  if (x.ordersToday >= lim.maxOrdersPerDay) return { kind: "skip", reason: "ORDERS_PER_DAY" };
  if (x.openCostUsd + x.stakeUsd > lim.maxOpenPct * x.equityUsd + 1e-9) return { kind: "skip", reason: "MAX_OPEN" };
  if (x.cashUsd < x.stakeUsd * CASH_MARGIN) return { kind: "skip", reason: "LOW_CASH" };
  return { kind: "ok" };
}

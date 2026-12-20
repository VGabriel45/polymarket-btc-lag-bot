/** Risk numbers over the settled ledger, in settlement order: drawdown and win/loss streaks. */
import type { LedgerRow } from "./store.js";

export type LedgerStats = {
  /** Largest fall of the running balance from a previous high, in dollars and as a share of that high. */
  maxDrawdownUsd: number;
  maxDrawdownPct: number;
  longestLosingStreak: number;
  longestWinningStreak: number;
  /** Positive n: the last n bets won; negative: the last |n| lost. */
  currentStreak: number;
  worstUsd: number | null;
  bestUsd: number | null;
  /** Mean profit of a winning bet and mean loss of a losing one (negative), in dollars; null with none of that kind. */
  avgWinUsd: number | null;
  avgLossUsd: number | null;
  /** Mean profit over every bet: what the strategy makes per bet. */
  avgPnlUsd: number | null;
  /** Profit per dollar staked on winning bets. A loss always costs its whole stake, so the strategy breaks even at a
   * win rate of 1 / (1 + this), whatever the bet sizes. */
  winPerDollar: number | null;
};

export function ledgerStats(rows: readonly LedgerRow[], startBalanceUsd: number): LedgerStats {
  let balance = startBalanceUsd, peak = startBalanceUsd, maxDd = 0, maxDdPct = 0;
  let win = 0, lose = 0, longestWin = 0, longestLose = 0;
  for (const r of [...rows].sort((a, b) => a.settledAtMs - b.settledAtMs)) {
    balance += r.pnlUsd;
    peak = Math.max(peak, balance);
    if (peak - balance > maxDd) {
      maxDd = peak - balance;
      maxDdPct = peak > 0 ? maxDd / peak : 0;
    }
    if (r.pnlUsd < 0) { lose++; win = 0; } else { win++; lose = 0; }
    longestWin = Math.max(longestWin, win);
    longestLose = Math.max(longestLose, lose);
  }
  const pnls = rows.map((r) => r.pnlUsd);
  const wins = rows.filter((r) => r.pnlUsd > 0), losses = rows.filter((r) => r.pnlUsd <= 0);
  const sum = (xs: readonly LedgerRow[], f: (r: LedgerRow) => number) => xs.reduce((s, r) => s + f(r), 0);
  const winCost = sum(wins, (r) => r.costUsd);
  return {
    maxDrawdownUsd: maxDd,
    maxDrawdownPct: maxDdPct,
    longestLosingStreak: longestLose,
    longestWinningStreak: longestWin,
    currentStreak: win > 0 ? win : lose > 0 ? -lose : 0,
    worstUsd: pnls.length ? Math.min(...pnls) : null,
    bestUsd: pnls.length ? Math.max(...pnls) : null,
    avgWinUsd: wins.length ? sum(wins, (r) => r.pnlUsd) / wins.length : null,
    avgLossUsd: losses.length ? sum(losses, (r) => r.pnlUsd) / losses.length : null,
    avgPnlUsd: rows.length ? sum(rows, (r) => r.pnlUsd) / rows.length : null,
    winPerDollar: winCost > 0 ? sum(wins, (r) => r.pnlUsd) / winCost : null,
  };
}

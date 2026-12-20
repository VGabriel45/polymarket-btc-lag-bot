import { test } from "node:test";
import assert from "node:assert/strict";
import { ledgerStats } from "../src/lag/stats.js";
import type { LedgerRow } from "../src/lag/store.js";

const row = (t: number, pnlUsd: number): LedgerRow => ({
  id: `w#${t}`, slug: "w", side: "UP", shares: 1, avgPrice: 0.5, costUsd: 100, feeUsd: 1, openedAtMs: t, signalId: `w#${t}`,
  winner: "UP", payoutUsd: 0, pnlUsd, pnlPerShare: pnlUsd, settledAtMs: t,
});

test("drawdown from the running high and streaks follow settlement order, not row order", () => {
  // balance 1000 -> 1200 (peak) -> 1100 -> 1000 -> 900 (dd 300) -> 1050 -> 1150
  const rows = [row(6, 100), row(1, 200), row(3, -100), row(2, -100), row(4, -100), row(5, 150)].map((r, i) => ({ ...r, settledAtMs: [6, 1, 3, 2, 4, 5][i]! }));
  const s = ledgerStats(rows, 1000);
  assert.equal(s.maxDrawdownUsd, 300);
  assert.equal(s.maxDrawdownPct.toFixed(4), (300 / 1200).toFixed(4));
  assert.equal(s.longestLosingStreak, 3);
  assert.equal(s.longestWinningStreak, 2);
  assert.equal(s.currentStreak, 2);
  assert.deepEqual([s.worstUsd, s.bestUsd], [-100, 200]);
});

test("current streak is negative while losing, and empty ledger is all zeros", () => {
  assert.equal(ledgerStats([row(1, 50), row(2, -10), row(3, -10)], 0).currentStreak, -2);
  assert.deepEqual(ledgerStats([], 500), {
    maxDrawdownUsd: 0, maxDrawdownPct: 0, longestLosingStreak: 0, longestWinningStreak: 0, currentStreak: 0, worstUsd: null, bestUsd: null,
    avgWinUsd: null, avgLossUsd: null, avgPnlUsd: null, winPerDollar: null,
  });
});

test("average win and loss in dollars, and profit per dollar staked on wins", () => {
  const rows = [
    { ...row(1, 150), costUsd: 100 }, { ...row(2, 30), costUsd: 20 },
    { ...row(3, -100), costUsd: 100 }, { ...row(4, -20), costUsd: 20 }, { ...row(5, -60), costUsd: 60 },
  ];
  const s = ledgerStats(rows, 1000);
  assert.equal(s.avgWinUsd, 90);
  assert.equal(s.avgLossUsd, -60);
  assert.equal(s.avgPnlUsd, 0);
  assert.equal(s.winPerDollar, 1.5, "$180 won on $120 staked; breaks even at a 40% win rate");
});

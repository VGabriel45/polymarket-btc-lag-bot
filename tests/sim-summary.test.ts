import { test } from "node:test";
import assert from "node:assert/strict";
import type { PnLRecord } from "../src/domain.js";
import { bootstrapMean, maxDrawdown, summarize } from "../src/sim/summary.js";

const rec = (id: string, slug: string, side: "UP" | "DOWN", pnlUsd: number, reason: "close" | "settle", shares = 100, entryPrice = 0.5): PnLRecord =>
  ({ id, slug, side, pnlUsd, reason, shares, entryPrice, entryFeeUsd: 1, exitFeeUsd: reason === "close" ? 1 : 0, exitPrice: 0, winner: null, mode: "dry-run", kind: "closed", tokenId: "t", openedAt: "", closedAt: "" }) as unknown as PnLRecord;
const noFills = { orders: 0, filledOrders: 0, intendedShares: 0, filledShares: 0 };

test("a lot's slices are summed before it counts as won or lost; untraded windows count as zero", () => {
  const s = summarize({
    windowSlugs: ["w1", "w2", "w3"], skipped: {}, stillOpen: 0, reasons: {}, startingBalanceUsd: 1000, equity: [],
    fillStats: { BUY: { orders: 2, filledOrders: 1, intendedShares: 200, filledShares: 50 }, SELL: noFills },
    ledger: [rec("w1:1", "w1", "UP", 30, "close", 40), rec("w1:1", "w1", "UP", -50, "settle", 60), rec("w2:1", "w2", "DOWN", 20, "settle")],
  });
  assert.deepEqual(s.lots, { total: 2, settled: 2, soldBeforeEnd: 0, won: 1, winRate: 0.5, stillOpen: 0 });
  assert.equal(s.pnl.totalUsd, 0);
  assert.equal(s.pnl.stakedUsd, 40 * 0.5 + 1 + 60 * 0.5 + 1 + 100 * 0.5 + 1);
  assert.equal(s.perWindowUsd.n, 3);
  assert.equal(s.perWindowUsd.mean, 0);
  assert.equal(s.perTradedWindowUsd.n, 2);
  assert.equal(s.fills.BUY.shareFillRate, 0.25);
  assert.deepEqual(s.bySide.UP, { lots: 1, won: 0, pnlUsd: -20, stakedUsd: 52 });
});

test("max drawdown is the largest peak-to-trough fall", () => {
  const eq = [100, 120, 90, 130, 95, 140].map((equity, i) => ({ ms: i, cash: 0, equity }));
  assert.deepEqual(maxDrawdown(eq), { usd: 35, fromMs: 3, toMs: 4 });
});

test("bootstrap CI brackets the mean, is reproducible and collapses for a constant series", () => {
  const xs = Array.from({ length: 200 }, (_, i) => (i % 2 ? 10 : -6));
  const a = bootstrapMean(xs), b = bootstrapMean(xs);
  assert.deepEqual(a, b);
  assert.ok(a.lo < a.mean && a.mean < a.hi && a.hi - a.lo < 3, JSON.stringify(a));
  assert.deepEqual(bootstrapMean([5, 5, 5]), { n: 3, mean: 5, lo: 5, hi: 5 });
});

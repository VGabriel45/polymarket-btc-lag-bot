import { DEFAULT_CONFIG } from "../src/lag/signal.js";
import { feedsOf, summarizeLedger, viewPosition, type LagSnapshot } from "../src/lag/snapshot.js";
import type { LedgerRow, Position } from "../src/lag/store.js";

/** 2026-10-14 12:00:00 UTC. */
export const START = 1_791_979_200;
export const SLUG = `btc-updown-5m-${START}`;
const AT = START * 1000 + 187_250;

const ledgerRow = (i: number, side: "UP" | "DOWN", winner: "UP" | "DOWN", costUsd: number, shares: number): LedgerRow => {
  const slug = `btc-updown-5m-${START - 300 * (5 - i)}`;
  const payoutUsd = side === winner ? shares : 0;
  return {
    id: `${slug}#1`, slug, side, shares, avgPrice: 0.5, costUsd, feeUsd: 1, openedAtMs: AT - 1e6, signalId: `${slug}#1`, winner, payoutUsd,
    pnlUsd: payoutUsd - costUsd, pnlPerShare: (payoutUsd - costUsd) / shares, settledAtMs: AT - 600_000 + i * 1000,
  };
};

/** Four settled bets totalling -$12.50. */
export const LEDGER: LedgerRow[] = [
  ledgerRow(0, "UP", "UP", 100, 180), ledgerRow(1, "DOWN", "UP", 100, 190), ledgerRow(2, "UP", "UP", 50, 95), ledgerRow(3, "DOWN", "UP", 37.5, 70),
];

export const OPEN: Position = {
  id: `${SLUG}#1`, slug: SLUG, side: "UP", tokenId: "tok-up", shares: 150, avgPrice: 0.6, costUsd: 92.25, feeUsd: 2.25, openedAtMs: AT - 30_000,
  signalId: `${SLUG}#1`,
};

/** Mid-window at 12:03:07.250 UTC: one open bet, the ledger above, gap below theta, no book feed yet. */
export function mkSnapshot(over: Partial<LagSnapshot> = {}): LagSnapshot {
  return {
    atMs: AT,
    startedAtMs: AT - 3_725_000,
    outDir: "/tmp/lag-paper",
    cfg: DEFAULT_CONFIG,
    feeds: feedsOf({ binance: 85, chainlink: 1234, book: null }, DEFAULT_CONFIG),
    window: {
      startSec: START, slug: SLUG, secondsLeft: 112.75, beat: { value: 107_234.12, source: "gamma_price_to_beat" },
      binanceMid: 107_198.5, chainlink: 107_251.3,
      fair: {
        atMs: AT, binanceMid: 107_198.5, binanceRxMs: AT - 85, basis: 50, basisN: 30, S: 107_248.5, sigma: 1.2, secondsLeft: 112.75,
        finalSum: 0, finalCount: 0, beat: 107_234.12, fair: 0.634,
      },
      upMid: 0.555, gap: 0.079, reason: "BELOW_THETA",
    },
    positions: [viewPosition(OPEN, AT, { rxMs: AT, exMs: null, bids: [{ price: 0.55, size: 10 }], asks: [{ price: 0.56, size: 10 }] })],
    results: summarizeLedger(LEDGER),
    lagCheck: { signals: 0, moves: [1, 5, 10].map((sec) => ({ sec, n: 0, mean: null })), fills: [] },
    activity: [],
    counts: { signals: 0, filled: 0, missed: 0, settled: 0 },
    ...over,
  };
}

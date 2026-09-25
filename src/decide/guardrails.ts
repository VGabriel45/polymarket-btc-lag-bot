/**
 * Code guardrails around Jev's chosen action. Jev decides; these rules can only veto or force an exit.
 *  - stale feed (age > maxFeedAgeMs) or missing strike: no action at all (hard stop)
 *  - Jev failed / timed out: no new entries; exit rules still run
 *  - data_stale >= threshold: no new entry (hold if holding)
 *  - one position at a time (no double buys, no pyramiding, no flips), max shares, max spend per window
 *  - per-window loss cap: force SELL when window PnL (realised + mark) <= -cap; then no more buys in that window
 */
import type { JevDecision } from "./questions.js";
import { takerFeePerShare } from "../edge/settle.js";

export type Limits = {
  maxShares: number;
  maxSpendPerWindowUsd: number;
  maxFeedAgeMs: number;
  windowLossCapUsd: number;
  dataStaleThreshold: number;
  betUsd: number;
};
export const DEFAULT_LIMITS: Limits = { maxShares: 20, maxSpendPerWindowUsd: 1, maxFeedAgeMs: 3_000, windowLossCapUsd: 0.5, dataStaleThreshold: 0.5, betUsd: 1 };

export type WindowBook = { spentUsd: number; realizedUsd: number; lossCapHit: boolean };
export type Held = { side: "UP" | "DOWN"; shares: number; avgEntry: number; feePaidUsd: number } | null;

export type FinalAction =
  | { kind: "BUY"; side: "UP" | "DOWN"; shares: number; price: number; reason: string }
  | { kind: "SELL"; side: "UP" | "DOWN"; shares: number; price: number; reason: string }
  | { kind: "HOLD" | "WAIT"; reason: string };

export function applyGuardrails(x: {
  jev: JevDecision | null;
  jevError: string | null;
  feedAgeMs: number | null;
  strikeKnown: boolean;
  held: Held;
  win: WindowBook;
  up: { bid: number | null; ask: number | null };
  down: { bid: number | null; ask: number | null };
  feeRate: number;
  limits: Limits;
}): FinalAction {
  const L = x.limits;
  if (!x.strikeKnown) return { kind: "WAIT", reason: "no strike (TWAP60 at open) -> no action" };
  if (x.feedAgeMs == null || x.feedAgeMs > L.maxFeedAgeMs) return { kind: x.held ? "HOLD" : "WAIT", reason: `feed stale (${x.feedAgeMs ?? "n/a"}ms > ${L.maxFeedAgeMs}ms) -> no action` };

  // Exit rule (runs even when Jev failed): per-window loss cap.
  if (x.held) {
    const bid = x.held.side === "UP" ? x.up.bid : x.down.bid;
    if (bid != null) {
      const mark = x.held.shares * (bid - takerFeePerShare(bid, x.feeRate) - x.held.avgEntry) - x.held.feePaidUsd;
      if (x.win.realizedUsd + mark <= -L.windowLossCapUsd)
        return { kind: "SELL", side: x.held.side, shares: x.held.shares, price: bid, reason: `window loss cap: ${(x.win.realizedUsd + mark).toFixed(2)} <= -${L.windowLossCapUsd}` };
    }
  }
  if (!x.jev) return { kind: x.held ? "HOLD" : "WAIT", reason: `Jev unavailable (${x.jevError ?? "no answer"}) -> no new entry` };
  const j = x.jev;
  if (x.held) {
    if (j.action === "SELL") {
      const bid = x.held.side === "UP" ? x.up.bid : x.down.bid;
      if (bid == null) return { kind: "HOLD", reason: "Jev SELL but no bid" };
      return { kind: "SELL", side: x.held.side, shares: x.held.shares, price: bid, reason: `Jev SELL (conf ${j.confidence.toFixed(2)})` };
    }
    return { kind: "HOLD", reason: j.action === "HOLD" ? "Jev HOLD" : `Jev ${j.action} while holding -> HOLD (no double buys / flips)` };
  }
  if (j.action !== "BUY_UP" && j.action !== "BUY_DOWN") return { kind: "WAIT", reason: `Jev ${j.action}` };
  if (j.dataStale >= L.dataStaleThreshold) return { kind: "WAIT", reason: `Jev data_stale ${j.dataStale.toFixed(2)} >= ${L.dataStaleThreshold}` };
  if (x.win.lossCapHit) return { kind: "WAIT", reason: "window loss cap hit earlier" };
  const side = j.action === "BUY_UP" ? "UP" : "DOWN";
  const ask = side === "UP" ? x.up.ask : x.down.ask;
  if (ask == null || !(ask > 0 && ask < 0.99)) return { kind: "WAIT", reason: `no usable ${side} ask` };
  const budget = Math.min(L.betUsd, L.maxSpendPerWindowUsd - x.win.spentUsd);
  const shares = Math.min(L.maxShares, Math.floor((budget / (ask + takerFeePerShare(ask, x.feeRate))) * 100) / 100);
  if (shares < 1) return { kind: "WAIT", reason: `window spend cap ($${x.win.spentUsd.toFixed(2)} of $${L.maxSpendPerWindowUsd})` };
  return { kind: "BUY", side, shares, price: ask, reason: `Jev ${j.action} (conf ${j.confidence.toFixed(2)})` };
}

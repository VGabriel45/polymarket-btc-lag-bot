/**
 * Hold-to-resolution entry policy: at most one entry per window; buy the side whose calibrated
 * p_final beats ask + taker fee + margin. No scalping (each round trip pays two fees + spread).
 */
import type { DomainMarket, IntendedOrder, Side, TradeAction } from "./domain.js";
import { isoAt } from "./domain.js";
import { takerFeePerShare } from "./edge/settle.js";

export type EntryInputs = {
  market: DomainMarket;
  pFinalUp: number;
  secondsLeft: number;
  minSecondsToEnter: number;
  maxSecondsToEnter: number;
  minEdge: number;
  betUsd: number;
  nowMs: number;
  dataSuspect: number | null;
  dataSuspectVeto: number;
};

export function planEntry(x: EntryInputs): TradeAction {
  if (x.secondsLeft < x.minSecondsToEnter || x.secondsLeft > x.maxSecondsToEnter)
    return { kind: "ABSTAIN", reason: { code: "OUT_OF_TIME_RANGE", detail: `${Math.round(x.secondsLeft)}s left, entry window ${x.minSecondsToEnter}-${x.maxSecondsToEnter}s` } };
  if (x.dataSuspect != null && x.dataSuspect > x.dataSuspectVeto)
    return { kind: "ABSTAIN", reason: { code: "STALE_INPUTS", detail: `Jev data_suspect ${x.dataSuspect.toFixed(2)} > ${x.dataSuspectVeto}` } };
  const rate = x.market.feeRate;
  if (rate == null) return { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: "no feeSchedule on market" } };
  const cands = (["UP", "DOWN"] as Side[]).map((side) => {
    const ask = x.market.bySide[side].bestAsk;
    const p = side === "UP" ? x.pFinalUp : 1 - x.pFinalUp;
    if (ask == null || !(ask > 0 && ask < 1)) return null;
    const fee = takerFeePerShare(ask, rate);
    return { side, ask, p, fee, ev: p - ask - fee };
  }).filter((c): c is NonNullable<typeof c> => c != null);
  if (!cands.length) return { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: "no asks" } };
  const best = cands.reduce((a, b) => (b.ev > a.ev ? b : a));
  if (best.ev <= x.minEdge)
    return { kind: "ABSTAIN", reason: { code: "NO_EDGE", side: best.side, pFinal: best.p, ask: best.ask, need: best.ask + best.fee + x.minEdge } };
  const size = Math.floor((x.betUsd / best.ask) * 100) / 100;
  if (size < 1) return { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: `bet too small for ask ${best.ask}` } };
  const order: IntendedOrder = {
    side: "BUY",
    tokenId: x.market.bySide[best.side].tokenId,
    outcome: best.side,
    price: best.ask,
    size,
    at: isoAt(x.nowMs),
    idempotencyKey: `${x.market.eventSlug}:ENTER`,
    rationale: `p_final ${best.p.toFixed(3)} - ask ${best.ask.toFixed(3)} - fee ${best.fee.toFixed(4)} = ${best.ev.toFixed(3)} > ${x.minEdge}`,
  };
  return { kind: "ENTER", side: best.side, order, pFinal: best.p, evPerShare: best.ev, why: order.rationale };
}

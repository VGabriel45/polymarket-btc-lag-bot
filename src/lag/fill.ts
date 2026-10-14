/**
 * Paper taker fill. The order is priced against the book in effect when it arrives (decision + latency), walking
 * asks at or below the limit until the stake (fee included) is spent. Nothing at or below the limit is a MISS.
 */
import { takerFeePerShare } from "../edge/settle.js";
import { topOf, type BookState, type Level } from "./book.js";

export type FillResult =
  | { status: "FILLED"; shares: number; avgPrice: number; costUsd: number; feeUsd: number; partial: boolean; levels: Level[] }
  | { status: "MISSED"; reason: "NO_BOOK" | "NO_ASK_AT_LIMIT" };

/** What the order met on arrival, logged with every fill or miss. */
export type ArrivalBook = { rxMs: number | null; bid: number | null; ask: number | null; askSize: number | null };

const floor2 = (x: number) => Math.floor(x * 100 + 1e-9) / 100;

export function walkAsks(asks: readonly Level[], limit: number, stakeUsd: number, feeRate: number): FillResult {
  let budget = stakeUsd, shares = 0, notional = 0, fee = 0;
  // Stays true when every level at or below the limit was taken whole, i.e. liquidity ran out before the stake.
  let partial = true;
  const taken: Level[] = [];
  for (const l of asks) {
    if (l.price > limit + 1e-9) break;
    const feePerShare = takerFeePerShare(l.price, feeRate);
    const n = floor2(Math.min(l.size, budget / (l.price + feePerShare)));
    if (n > 0) {
      taken.push({ price: l.price, size: n });
      shares += n;
      notional += n * l.price;
      fee += n * feePerShare;
      budget -= n * (l.price + feePerShare);
    }
    if (n < l.size) { partial = false; break; }
  }
  if (shares <= 0) return { status: "MISSED", reason: "NO_ASK_AT_LIMIT" };
  return { status: "FILLED", shares: +shares.toFixed(2), avgPrice: notional / shares, costUsd: notional + fee, feeUsd: fee, partial, levels: taken };
}

export function arrivalBook(s: BookState | null): ArrivalBook {
  const t = topOf(s);
  return { rxMs: s?.rxMs ?? null, bid: t.bid, ask: t.ask, askSize: t.askSize };
}

/** Fill against `stateAtArrival` (the book in effect at arrival, from BookTape.at). */
export function paperFill(stateAtArrival: BookState | null, limit: number, stakeUsd: number, feeRate: number): { fill: FillResult; book: ArrivalBook } {
  const book = arrivalBook(stateAtArrival);
  if (!stateAtArrival || !stateAtArrival.asks.length) return { fill: { status: "MISSED", reason: "NO_BOOK" }, book };
  return { fill: walkAsks(stateAtArrival.asks, limit, stakeUsd, feeRate), book };
}

/** Limit = decision ask + slippage, rounded down to the token's tick, never above 1 - tick. */
export function limitPrice(decisionAsk: number, slippage: number, tick: number): number {
  const steps = Math.floor((decisionAsk + slippage) / tick + 1e-9);
  return +Math.min(steps * tick, 1 - tick).toFixed(6);
}

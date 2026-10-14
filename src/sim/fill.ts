/**
 * Fills only where the real trade record proves liquidity: an order placed at decision time T arrives at
 * T + latency and can only take from taker prints that happened after that, inside the fill window. A BUY at
 * limit L on outcome S matches taker BUYs on S at price <= L (someone sold S at that price); a SELL matches taker
 * SELLs on S at price >= L. Each print fills at its own price, at most `participation` of its size, and what one
 * order takes from a print is gone for every later order of the run.
 */
import type { Fill, IntendedOrder, OrderExecutor } from "../domain.js";
import { floorShares } from "../depth.js";
import { takerFeePerShare } from "../edge/settle.js";
import type { FillWindow, TapeShelf, TradePrint } from "./tape.js";

export type FillParams = { latencySec: number; fillWindowSec: number; participation: number };
export const DEFAULT_FILL: FillParams = { latencySec: 1, fillWindowSec: 2, participation: 0.5 };

export function fillWindowFor(decisionMs: number, p: FillParams): FillWindow {
  return { afterMs: decisionMs + p.latencySec * 1000, untilMs: decisionMs + (p.latencySec + p.fillWindowSec) * 1000 };
}

/** Totals over every order the executor saw. */
export type FillStats = { orders: number; filledOrders: number; intendedShares: number; filledShares: number };

export function tapeExecutor(shelf: TapeShelf, p: FillParams = DEFAULT_FILL): OrderExecutor & { stats: Record<"BUY" | "SELL", FillStats> } {
  const taken = new Map<string, number>();
  const stats = {
    BUY: { orders: 0, filledOrders: 0, intendedShares: 0, filledShares: 0 },
    SELL: { orders: 0, filledOrders: 0, intendedShares: 0, filledShares: 0 },
  };
  const execute = async (order: IntendedOrder, slug: string, rate: number, at: string): Promise<Fill | null> => {
    const tape = shelf.bySlug(slug);
    if (!tape) throw new Error(`no tape for ${slug}`);
    const matches = (pr: TradePrint) =>
      pr.outcome === order.outcome &&
      pr.takerSide === order.side &&
      (order.side === "BUY" ? pr.price <= order.price + 1e-9 : pr.price >= order.price - 1e-9);
    let shares = 0, notionalUsd = 0, feeUsd = 0;
    for (const pr of tape.fillPrints(fillWindowFor(Date.parse(at), p))) {
      if (shares >= order.size || !matches(pr)) continue;
      const key = `${slug}#${pr.id}`;
      const q = floorShares(Math.min(order.size - shares, p.participation * pr.size - (taken.get(key) ?? 0)));
      if (q <= 0) continue;
      taken.set(key, (taken.get(key) ?? 0) + q);
      shares += q;
      notionalUsd += q * pr.price;
      feeUsd += q * takerFeePerShare(pr.price, rate);
    }
    shares = Math.round(shares * 100) / 100;
    const s = stats[order.side];
    s.orders++;
    s.intendedShares += order.size;
    s.filledShares += shares;
    if (shares <= 0) return null;
    s.filledOrders++;
    return { price: notionalUsd / shares, shares, feeUsd };
  };
  return {
    stats,
    buy: (order, market, at) => execute(order, market.eventSlug, market.feeRate ?? 0, at),
    sell: (order, market, at) => execute(order, market.eventSlug, market.feeRate ?? 0, at),
  };
}

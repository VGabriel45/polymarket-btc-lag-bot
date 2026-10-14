import type { BookLevel, DomainMarket, Fill, IntendedOrder, OrderExecutor } from "../domain.js";
import { consumeLevels, walkLevels } from "../depth.js";

/**
 * Paper executor. Buys walk the asks and sells walk the bids of the market snapshot the order was planned on
 * (VWAP, taker fee per level), never past the order's limit price. Liquidity taken from a snapshot stays taken,
 * so two orders on one snapshot cannot both fill against the same level. Never touches the exchange.
 */
export function dryExecutor(): OrderExecutor {
  const left = new WeakMap<DomainMarket, Map<string, BookLevel[]>>();
  const fill = (order: IntendedOrder, market: DomainMarket): Fill | null => {
    const bookSide = order.side === "BUY" ? "asks" : "bids";
    const key = `${order.outcome}:${bookSide}`;
    const taken = left.get(market) ?? new Map<string, BookLevel[]>();
    left.set(market, taken);
    const levels = taken.get(key) ?? [...market.bySide[order.outcome][bookSide]];
    const w = walkLevels(levels, {
      rate: market.feeRate ?? 0,
      maxShares: order.size,
      take: (px) => (order.side === "BUY" ? px <= order.price + 1e-9 : px >= order.price - 1e-9),
    });
    if (!w) return null;
    taken.set(key, consumeLevels(levels, w.legs));
    return { price: w.vwap, shares: w.shares, feeUsd: w.feeUsd };
  };
  return {
    async buy(order, market) {
      return fill(order, market);
    },
    async sell(order, market) {
      return fill(order, market);
    },
  };
}

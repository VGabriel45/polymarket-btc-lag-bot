import type { DomainMarket, IsoTime, OrderExecutor, Position, TradeAction } from "../domain.js";
import { takerFeePerShare } from "../edge/settle.js";

/** Position for a filled BUY, with the taker fee from the market's feeSchedule. */
export function positionFromFill(
  action: Extract<TradeAction, { kind: "ENTER" }>,
  market: DomainMarket,
  at: IsoTime,
  fill: { price: number; size: number },
): Position {
  return {
    kind: "open",
    side: action.side,
    tokenId: action.order.tokenId,
    size: fill.size,
    entryPrice: fill.price,
    feeUsd: fill.size * takerFeePerShare(fill.price, market.feeRate ?? 0),
    openedAt: at,
    slug: market.eventSlug,
  };
}

/** Paper executor: fills the whole order at the quoted ask plus optional slippage. Never touches the exchange. */
export function dryExecutor(opts: { slippage?: number } = {}): OrderExecutor {
  const slip = opts.slippage ?? 0;
  return {
    async buy(action, market, at) {
      const price = Math.min(0.99, action.order.price + slip);
      const order = { ...action.order, price };
      return { position: positionFromFill(action, market, at, { price, size: order.size }), orders: [order] };
    },
  };
}

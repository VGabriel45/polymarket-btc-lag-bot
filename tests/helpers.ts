import { asTokenId, type BookLevel, type DomainMarket, type Side } from "../src/domain.js";

/**
 * Market with a 0.01 spread per side. Without explicit levels each side shows one deep level (5000 shares)
 * at the best bid and the best ask.
 */
export function mkMarket(
  o: Partial<DomainMarket> & { upAsk?: number; downAsk?: number; asks?: Partial<Record<Side, BookLevel[]>>; bids?: Partial<Record<Side, BookLevel[]>> } = {},
): DomainMarket {
  const upAsk = o.upAsk ?? 0.55, downAsk = o.downAsk ?? 0.46;
  const side = (s: Side, ask: number, label: string) => {
    const asks = o.asks?.[s] ?? [{ price: ask, size: 5000 }];
    const bids = o.bids?.[s] ?? [{ price: +(ask - 0.01).toFixed(2), size: 5000 }];
    const bestAsk = asks[0]?.price ?? null, bestBid = bids[0]?.price ?? null;
    return {
      tokenId: asTokenId(s.toLowerCase()), outcomeLabel: label, mid: ask - 0.005, bestBid, bestAsk,
      spread: bestAsk != null && bestBid != null ? bestAsk - bestBid : null, lastTrade: null, bids, asks,
    };
  };
  return {
    eventSlug: o.eventSlug ?? "btc-updown-5m-1790000000", question: "q", conditionId: "0x1", endsAt: null, volume24hUsd: 0,
    closed: o.closed ?? false, active: true, outcomePrices: o.outcomePrices ?? null, feeRate: o.feeRate === undefined ? 0.07 : o.feeRate,
    priceToBeat: o.priceToBeat ?? null, finalPrice: o.finalPrice ?? null,
    bySide: { UP: side("UP", upAsk, "Up"), DOWN: side("DOWN", downAsk, "Down") },
  };
}

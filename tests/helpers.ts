import { asTokenId, type DomainMarket } from "../src/domain.js";

export function mkMarket(o: Partial<DomainMarket> & { upAsk?: number; downAsk?: number } = {}): DomainMarket {
  const upAsk = o.upAsk ?? 0.55, downAsk = o.downAsk ?? 0.46;
  return {
    eventSlug: o.eventSlug ?? "btc-updown-5m-1790000000", question: "q", conditionId: "0x1", endsAt: null, volume24hUsd: 0,
    closed: o.closed ?? false, active: true, outcomePrices: o.outcomePrices ?? null, feeRate: o.feeRate === undefined ? 0.07 : o.feeRate,
    priceToBeat: o.priceToBeat ?? null, finalPrice: o.finalPrice ?? null,
    bySide: {
      UP: { tokenId: asTokenId("up"), outcomeLabel: "Up", mid: upAsk - 0.005, bestBid: upAsk - 0.01, bestAsk: upAsk, spread: 0.01, lastTrade: null },
      DOWN: { tokenId: asTokenId("down"), outcomeLabel: "Down", mid: downAsk - 0.005, bestBid: downAsk - 0.01, bestAsk: downAsk, spread: 0.01, lastTrade: null },
    },
  };
}


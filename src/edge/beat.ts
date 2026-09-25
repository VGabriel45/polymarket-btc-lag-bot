/**
 * The price to beat for a BTC 5m window (config btc-5m-twap-60) is the Chainlink BTC/USD 60s TWAP at the
 * window start (Gamma eventMetadata.priceToBeat), NOT the crypto-price endpoint's openPrice (a spot snapshot,
 * median ~$11 off and wrong-winner in a few % of windows). Sources in order of trust:
 *  1. Gamma eventMetadata.priceToBeat of this window
 *  2. Gamma eventMetadata.finalPrice of the previous window (identical by construction)
 *  3. RTDS TWAP reading whose payload timestamp is within 1s of the window start
 * Otherwise: no beat -> no trade.
 */
export type BeatSource = "gamma_price_to_beat" | "prev_window_final_price" | "rtds_twap_at_start";

export function resolveBeat(x: {
  gammaPriceToBeat: number | null;
  prevWindowFinalPrice: number | null;
  rtdsTwapAtStart: number | null;
}): { beat: number; source: BeatSource } | null {
  const ok = (v: number | null): v is number => v != null && Number.isFinite(v) && v > 1000;
  if (ok(x.gammaPriceToBeat)) return { beat: x.gammaPriceToBeat, source: "gamma_price_to_beat" };
  if (ok(x.prevWindowFinalPrice)) return { beat: x.prevWindowFinalPrice, source: "prev_window_final_price" };
  if (ok(x.rtdsTwapAtStart)) return { beat: x.rtdsTwapAtStart, source: "rtds_twap_at_start" };
  return null;
}

/** Gamma winner from resolved outcomePrices; null while unresolved or ambiguous. */
export function winnerFromOutcomePrices(op: { UP: number | null; DOWN: number | null } | null): "UP" | "DOWN" | null {
  if (!op || op.UP == null || op.DOWN == null) return null;
  if (op.UP >= 0.99 && op.DOWN <= 0.01) return "UP";
  if (op.DOWN >= 0.99 && op.UP <= 0.01) return "DOWN";
  return null;
}

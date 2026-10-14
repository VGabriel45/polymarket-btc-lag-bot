/** Gamma lookups for one BTC 5m window: token ids, fee rate, the official price to beat and the resolution. */
import { winnerFromOutcomePrices } from "../edge/beat.js";
import { WINDOW_SEC } from "../edge/settle.js";
import { domainMarketFromGamma, fetchJson, type GammaEventWire } from "../adapters/polymarket/wire.js";

const GAMMA = "https://gamma-api.polymarket.com";

export type WindowInfo = {
  slug: string;
  startMs: number;
  endMs: number;
  up: string;
  down: string;
  feeRate: number | null;
  priceToBeat: number | null;
  finalPrice: number | null;
  winner: "UP" | "DOWN" | null;
};

export const slugOf = (startSec: number) => `btc-updown-5m-${startSec}`;
export const windowStartSec = (ms: number) => Math.floor(ms / 1000 / WINDOW_SEC) * WINDOW_SEC;

export async function fetchWindow(startSec: number): Promise<WindowInfo> {
  const slug = slugOf(startSec);
  const data = await fetchJson(`${GAMMA}/events?slug=${slug}`, { signal: AbortSignal.timeout(6_000) });
  if (!Array.isArray(data) || !data.length) throw new Error(`gamma: no event ${slug}`);
  const m = domainMarketFromGamma(data[0] as GammaEventWire, {});
  return {
    slug,
    startMs: startSec * 1000,
    endMs: (startSec + WINDOW_SEC) * 1000,
    up: m.bySide.UP.tokenId,
    down: m.bySide.DOWN.tokenId,
    feeRate: m.feeRate,
    priceToBeat: m.priceToBeat,
    finalPrice: m.finalPrice,
    winner: m.closed ? winnerFromOutcomePrices(m.outcomePrices) : null,
  };
}

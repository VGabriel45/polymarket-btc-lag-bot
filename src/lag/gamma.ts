/** Gamma lookups for one BTC up/down window (5m or 15m): token ids, fee rate, the official price to beat and the resolution. */
import { winnerFromOutcomePrices } from "../edge/beat.js";
import { WINDOW_SEC } from "../edge/settle.js";
import { domainMarketFromGamma, fetchJson, type GammaEventWire } from "../adapters/polymarket/wire.js";

const GAMMA = "https://gamma-api.polymarket.com";

export type WindowInfo = {
  slug: string;
  conditionId: string;
  startMs: number;
  endMs: number;
  up: string;
  down: string;
  feeRate: number | null;
  priceToBeat: number | null;
  finalPrice: number | null;
  winner: "UP" | "DOWN" | null;
};

export const slugOf = (startSec: number, windowSec = WINDOW_SEC) => `btc-updown-${windowSec / 60}m-${startSec}`;
export const windowStartSec = (ms: number, windowSec = WINDOW_SEC) => Math.floor(ms / 1000 / windowSec) * windowSec;

/** Window length from a slug like btc-updown-15m-1792228500; slugs without a length are 5m. */
export function windowSecOfSlug(slug: string): number {
  const m = /-(\d+)m-\d+(?:#\d+)?$/.exec(slug);
  return m ? Number(m[1]) * 60 : WINDOW_SEC;
}

/** Window start in seconds from its slug. */
export const startSecOfSlug = (slug: string) => Number(slug.split("#")[0]!.split("-").pop());

export async function fetchWindow(startSec: number, windowSec = WINDOW_SEC): Promise<WindowInfo> {
  const slug = slugOf(startSec, windowSec);
  const data = await fetchJson(`${GAMMA}/events?slug=${slug}`, { signal: AbortSignal.timeout(6_000) });
  if (!Array.isArray(data) || !data.length) throw new Error(`gamma: no event ${slug}`);
  const m = domainMarketFromGamma(data[0] as GammaEventWire, {});
  return {
    slug,
    conditionId: m.conditionId,
    startMs: startSec * 1000,
    endMs: (startSec + windowSec) * 1000,
    up: m.bySide.UP.tokenId,
    down: m.bySide.DOWN.tokenId,
    feeRate: m.feeRate,
    priceToBeat: m.priceToBeat,
    finalPrice: m.finalPrice,
    winner: m.closed ? winnerFromOutcomePrices(m.outcomePrices) : null,
  };
}

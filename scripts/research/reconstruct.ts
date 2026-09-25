/**
 * Rebuild decision-time inputs for a past window from public data only.
 * Everything used at time t is known at t (no look-ahead):
 *   - beat: TWAP60 at window start (Gamma priceToBeat; also = previous window's finalPrice)
 *   - Chainlink spot proxy: Binance 1s close lagged 2s + basis fixed at the open
 *   - book: the CLOB prices-history point at t, +/- half a 1c tick
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import type { StateInputs } from "../../src/edge/state.js";

export const PRE_SEC = 600;
/** Chainlink trails Binance by ~2s (best fit of final TWAP, see README). */
export const CL_LAG_SEC = 2;
export const HALF_SPREAD = 0.005;

export type HistWindow = {
  start: number;
  slug: string;
  open: number | null;
  close: number | null;
  gammaWinner: "UP" | "DOWN" | null;
  ptb: number | null;
  final: number | null;
  config: string | null;
  upPrices: Array<[number, number]>;
  spot1s: number[];
};

export function loadWindows(dir = "data/history"): HistWindow[] {
  const byStart = new Map<number, HistWindow>();
  if (!existsSync(dir)) return [];
  for (const f of readdirSync(dir).filter((n) => /^windows.*\.jsonl$/.test(n) && !n.includes("v0"))) {
    for (const l of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
      if (!l) continue;
      const w = JSON.parse(l) as HistWindow;
      byStart.set(w.start, w);
    }
  }
  return [...byStart.values()]
    .filter(
      (w) =>
        w.ptb != null &&
        w.final != null &&
        w.open != null &&
        w.gammaWinner != null &&
        w.config === "btc-5m-twap-60" &&
        w.spot1s.length === PRE_SEC + 300 &&
        w.spot1s.every(Number.isFinite),
    )
    .sort((a, b) => a.start - b.start);
}

function mean(a: number[]): number {
  return a.reduce((s, x) => s + x, 0) / a.length;
}

/** Chainlink-level spot series for [start-PRE_SEC, start+300). */
export function chainlinkProxy(w: HistWindow): number[] {
  const s = w.spot1s;
  const twapStartBin = mean(s.slice(PRE_SEC - 60 - CL_LAG_SEC, PRE_SEC - CL_LAG_SEC));
  const basis = 0.5 * (w.ptb! - twapStartBin + (w.open! - s[PRE_SEC - 1 - CL_LAG_SEC]!));
  return s.map((_, i) => (i - CL_LAG_SEC >= 0 ? s[i - CL_LAG_SEC]! : s[0]!) + basis);
}

export function bookFromMid(pUp: number) {
  const tick = (x: number) => Math.min(0.99, Math.max(0.01, Math.round(x * 1000) / 1000));
  return {
    upBid: tick(pUp - HALF_SPREAD),
    upAsk: tick(pUp + HALF_SPREAD),
    downBid: tick(1 - pUp - HALF_SPREAD),
    downAsk: tick(1 - pUp + HALF_SPREAD),
  };
}

export function stateInputsAt(w: HistWindow, cl: number[], t: number, pUp: number, volScale: number): StateInputs {
  return {
    slug: w.slug,
    windowStartSec: w.start,
    nowSec: t,
    beat: w.ptb!,
    beatSource: "gamma_price_to_beat",
    spot1s: cl,
    seriesStartSec: w.start - PRE_SEC,
    spotSource: "binance_plus_basis",
    spotAgeSec: 1,
    book: bookFromMid(pUp),
    bookAgeSec: 0,
    volScale,
    feeRate: 0.07,
  };
}

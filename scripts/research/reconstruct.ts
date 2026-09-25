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
  /** Taker prints [ts, outcome 0=Up/1=Down, side 1=BUY/-1=SELL, price, size] (fetch-trades.ts). */
  trades?: Array<[number, 0 | 1, 1 | -1, number, number]>;
};

/** Trade prints lead the public book snapshot by ~2s (checked against a live 2s book recorder). */
export const PRINT_DELAY_SEC = 2;
export const PRINT_LOOKBACK_SEC = 6;

/**
 * Executable top of book at decision time t, from taker prints in
 * [t - PRINT_LOOKBACK_SEC, t - PRINT_DELAY_SEC]: a taker BUY of Up (or SELL of Down at q -> 1-q)
 * shows the Up ask; a taker SELL of Up (or BUY of Down) shows the Up bid.
 */
export function bookAt(w: HistWindow, t: number): { upAsk: number; downAsk: number; upBid: number; downBid: number; mid: number } | null {
  let upAsk: number | null = null;
  let upBid: number | null = null;
  for (const [ts, o, sd, p] of w.trades ?? []) {
    if (ts > t - PRINT_DELAY_SEC) break;
    if (ts < t - PRINT_LOOKBACK_SEC) continue;
    if ((o === 0 && sd === 1) || (o === 1 && sd === -1)) upAsk = o === 0 ? p : 1 - p;
    else upBid = o === 0 ? p : 1 - p;
  }
  if (upAsk == null || upBid == null) return null;
  if (upBid > upAsk) [upAsk, upBid] = [upBid, upAsk];
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { upAsk: r(upAsk), upBid: r(upBid), downAsk: r(1 - upBid), downBid: r(1 - upAsk), mid: r((upAsk + upBid) / 2) };
}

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
  for (const f of readdirSync(dir).filter((n) => /^trades.*\.jsonl$/.test(n))) {
    for (const l of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
      if (!l) continue;
      const tr = JSON.parse(l) as { start: number; trades: HistWindow["trades"] };
      const w = byStart.get(tr.start);
      if (w) w.trades = tr.trades;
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
        w.spot1s.every(Number.isFinite) &&
        (w.trades?.length ?? 0) > 0,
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

export type Book = { upAsk: number; downAsk: number; upBid: number; downBid: number; mid: number };

export function stateInputsAt(w: HistWindow, cl: number[], t: number, book: Book, volScale: number): StateInputs {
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
    book: { upBid: book.upBid, upAsk: book.upAsk, downBid: book.downBid, downAsk: book.downAsk },
    bookAgeSec: 0,
    volScale,
    feeRate: 0.07,
  };
}

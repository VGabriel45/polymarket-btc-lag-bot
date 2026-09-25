/**
 * Compact (~300 token) bucketed state for Jev. Every number is computed here; no raw ticks.
 * Strike = Gamma eventMetadata.priceToBeat (or RTDS TWAP60 pinned at the window open), never the crypto-price page.
 * Binance is used only through returns and a TWAP-to-TWAP basis; its level is never compared with the strike.
 */
import { settleProbUp, sigmaPerSec, takerFeePerShare, TWAP_SEC, WINDOW_SEC } from "../edge/settle.js";

export type Quote = { bid: number | null; ask: number | null; mid: number | null };
export type Holding = { side: "UP" | "DOWN"; shares: number; avgEntry: number; feePaidUsd: number } | null;

export type DecisionInputs = {
  nowMs: number;
  windowStartSec: number;
  strike: number;
  strikeSource: "gamma_price_to_beat" | "rtds_twap60_at_open" | "prev_window_final_price";
  /** Latest Chainlink TWAP60 print and its age by payload timestamp. */
  twap60: number;
  twap60AgeMs: number;
  /** Binance 1s closes, oldest first, starting at binanceStartSec (only returns / TWAP-diffs are used). */
  binance1s: readonly number[];
  binanceStartSec: number;
  up: Quote;
  down: Quote;
  feeRate: number;
  holding: Holding;
  /** EWMA of (Chainlink TWAP60 - Binance TWAP60) carried between calls. */
  basisEwma: number | null;
  volScale: number;
};

const r = (x: number, d = 0) => Math.round(x * 10 ** d) / 10 ** d;

export function timeBucket(s: number): string {
  return s > 180 ? ">180s" : s > 120 ? "120-180s" : s > 60 ? "60-120s" : "<60s";
}
export function sigmaBucket(z: number): string {
  const a = Math.abs(z), side = z >= 0 ? "above" : "below";
  return a < 0.5 ? "at_strike" : a < 1 ? `slightly_${side}` : a < 2 ? `clearly_${side}` : `far_${side}`;
}
export function volRegime(bpPerMin5m: number): string {
  return bpPerMin5m < 2.9 ? "calm" : bpPerMin5m < 5 ? "normal" : "high";
}

function at(x: DecisionInputs, sec: number): number | null {
  const v = x.binance1s[sec - x.binanceStartSec];
  return v != null && Number.isFinite(v) ? v : null;
}
function mean(x: DecisionInputs, from: number, to: number): number | null {
  let s = 0, n = 0;
  for (let t = from; t < to; t++) { const v = at(x, t); if (v != null) { s += v; n++; } }
  return n ? s / n : null;
}
function rvBpPerMin(x: DecisionInputs, nowSec: number, lookback: number): number | null {
  const d: number[] = [];
  for (let t = nowSec - lookback + 1; t <= nowSec; t++) {
    const a = at(x, t - 1), b = at(x, t);
    if (a != null && b != null) d.push(Math.log(b / a));
  }
  if (d.length < 10) return null;
  const m = d.reduce((s, v) => s + v, 0) / d.length;
  return Math.sqrt(d.reduce((s, v) => s + (v - m) ** 2, 0) / (d.length - 1)) * Math.sqrt(60) * 1e4;
}

export function buildDecisionState(x: DecisionInputs) {
  const nowSec = Math.floor(x.nowMs / 1000);
  const endSec = x.windowStartSec + WINDOW_SEC;
  const secsLeft = Math.max(0, endSec - x.nowMs / 1000);
  const bnNow = at(x, nowSec - 1) ?? at(x, nowSec - 2);
  if (bnNow == null) throw new Error("no Binance return data at decision time");
  // Basis: Chainlink TWAP60 vs Binance TWAP60 over the same (age-shifted) 60s.
  const twapEnd = nowSec - Math.round(x.twap60AgeMs / 1000);
  const bnTwap = mean(x, twapEnd - TWAP_SEC, twapEnd) ?? bnNow;
  const basis = x.twap60 - bnTwap;
  const basisEwma = x.basisEwma == null ? basis : 0.8 * x.basisEwma + 0.2 * basis;
  const basisStable = Math.abs(basis - basisEwma) < 5;
  // Chainlink spot estimate = TWAP60 + Binance move since the TWAP's centre (returns only).
  const clSpot = x.twap60 + (bnNow - bnTwap);
  // Already-observed part of the final 60s average, from Binance + EWMA basis.
  let finSum = 0, finCount = 0;
  for (let t = endSec - TWAP_SEC; t < Math.min(nowSec, endSec); t++) { const v = at(x, t); if (v != null) { finSum += v + basisEwma; finCount++; } }
  const sig = sigmaPerSec(x.binance1s.slice(Math.max(0, nowSec - 600 - x.binanceStartSec), nowSec - x.binanceStartSec)) ?? 5;
  const est = settleProbUp({ beat: x.strike, spotNow: clSpot, secondsLeft: secsLeft, finalWindowSum: finSum, finalWindowCount: finCount, sigmaPerSec: sig, volScale: x.volScale });
  const rv1 = rvBpPerMin(x, nowSec - 1, 60), rv5 = rvBpPerMin(x, nowSec - 1, 300);
  const ret = (s: number) => { const p = at(x, nowSec - 1 - s); return p != null ? r(((bnNow - p) / p) * 1e4, 1) : null; };
  const q = (v: Quote) => ({ bid: v.bid, ask: v.ask, mid: v.mid });
  const fee = (p: number | null) => (p != null ? r(takerFeePerShare(p, x.feeRate), 4) : null);
  const h = x.holding;
  const markBid = h ? (h.side === "UP" ? x.up.bid : x.down.bid) : null;
  const state = {
    rule: "UP wins if Chainlink BTC/USD 60s TWAP at window end >= strike (60s TWAP at open); else DOWN.",
    time: { secs_left: Math.round(secsLeft), bucket: timeBucket(secsLeft), locked_fraction: r(Math.max(0, (TWAP_SEC - secsLeft) / TWAP_SEC), 2) },
    strike: { usd: r(x.strike, 2), source: x.strikeSource },
    chainlink: {
      twap60_now: r(x.twap60, 2), feed_age_ms: Math.round(x.twap60AgeMs),
      dist_to_strike_usd: r(est.expectedFinal - x.strike, 1), dist_sigma: r(est.z, 2), dist_bucket: sigmaBucket(est.z),
    },
    vol: { rv_1m_bp_per_min: rv1 != null ? r(rv1, 1) : null, rv_5m_bp_per_min: rv5 != null ? r(rv5, 1) : null, regime: rv5 != null ? volRegime(rv5) : "unknown" },
    btc_return_bp: { last_10s: ret(10), last_60s: ret(60) },
    basis: { chainlink_minus_binance_ewma_usd: r(basisEwma, 1), stable: basisStable },
    polymarket: { up: q(x.up), down: q(x.down), spread_up: x.up.ask != null && x.up.bid != null ? r(x.up.ask - x.up.bid, 3) : null, fee_at_ask_up: fee(x.up.ask), fee_at_ask_down: fee(x.down.ask) },
    fair_p_up_code: r(est.pUp, 3),
    position: h
      ? { side: h.side, shares: r(h.shares, 2), avg_entry: r(h.avgEntry, 3), unrealized_usd: markBid != null ? r(h.shares * (markBid - h.avgEntry) - h.feePaidUsd, 3) : null }
      : "flat",
  };
  return { state, fairPUp: est.pUp, z: est.z, secsLeft, basisEwma, basisStable };
}

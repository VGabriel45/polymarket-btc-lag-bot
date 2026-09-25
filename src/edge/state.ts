import type { BeatSource } from "./beat.js";
import {
  meanOver,
  settleProbUp,
  sigmaPerSec,
  takerFeePerShare,
  TWAP_SEC,
  WINDOW_SEC,
  type SettleEstimate,
} from "./settle.js";

/** Vol multiplier fitted on the tuning split (scripts/research/backtest.ts). */
export const DEFAULT_VOL_SCALE = 1.0;
/** Seconds of 1s history used for the volatility estimate. */
export const VOL_LOOKBACK_SEC = 600;
/** Data older than this is flagged stale and blocks entries. */
export const MAX_SPOT_AGE_SEC = 5;
export const MAX_BOOK_AGE_SEC = 10;

export type BookTop = {
  upBid: number | null;
  upAsk: number | null;
  downBid: number | null;
  downAsk: number | null;
};

export type StateInputs = {
  slug: string;
  windowStartSec: number;
  nowSec: number;
  /** TWAP60 at window start (the official price to beat). */
  beat: number;
  beatSource: BeatSource | "reconstructed_from_spot";
  /** 1s settlement-source spot (oldest first) starting at seriesStartSec. */
  spot1s: readonly number[];
  seriesStartSec: number;
  spotSource: "chainlink_rtds" | "binance_plus_basis";
  spotAgeSec: number;
  book: BookTop | null;
  bookAgeSec: number | null;
  volScale?: number;
  /** Taker fee rate from the market's feeSchedule (Gamma). */
  feeRate?: number;
};

export type JevStateV2 = ReturnType<typeof buildJevState>["state"];

function r(n: number, d = 2): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function spotAt(x: StateInputs, sec: number): number | null {
  const v = x.spot1s[sec - x.seriesStartSec];
  return v != null && Number.isFinite(v) ? v : null;
}

export function timeBucket(secs: number): string {
  if (secs > 180) return ">180s";
  if (secs > 120) return "120-180s";
  if (secs > 60) return "60-120s";
  return "<60s (final average partly locked)";
}

export function leadBucket(z: number): string {
  const a = Math.abs(z);
  const side = z >= 0 ? "above" : "below";
  if (a < 0.25) return "at_the_price_to_beat";
  if (a < 0.75) return `slightly_${side}`;
  if (a < 1.5) return `moderately_${side}`;
  if (a < 2.5) return `clearly_${side}`;
  return `far_${side}`;
}

/** Buckets from the 25/75/90th percentiles of 10-minute realized vol, Sep 16-25 2026. */
export function volBucket(sigBpPerSqrtSec: number): string {
  if (sigBpPerSqrtSec < 0.37) return "calm";
  if (sigBpPerSqrtSec < 0.64) return "normal";
  if (sigBpPerSqrtSec < 0.91) return "high";
  return "extreme";
}

/**
 * The one state object Jev sees. Settlement-relevant quantities first,
 * all prices in USD, probabilities in 0..1, times in seconds.
 * Returns the model estimate alongside so code can gate on it.
 */
export function buildJevState(x: StateInputs): {
  state: Record<string, unknown>;
  est: SettleEstimate;
  sigmaPerSec: number;
  secondsLeft: number;
  stale: boolean;
} {
  const endSec = x.windowStartSec + WINDOW_SEC;
  const secondsLeft = Math.max(0, endSec - x.nowSec);
  const spotNow = spotAt(x, x.nowSec - 1) ?? spotAt(x, x.nowSec - 2);
  if (spotNow == null) throw new Error("no spot at decision time");
  const volFrom = Math.max(x.seriesStartSec, x.nowSec - VOL_LOOKBACK_SEC);
  const volSeries = x.spot1s.slice(volFrom - x.seriesStartSec, x.nowSec - x.seriesStartSec);
  const sig = sigmaPerSec(volSeries) ?? 5;
  const fin = meanOver(x.spot1s, x.seriesStartSec, endSec - TWAP_SEC, Math.min(x.nowSec, endSec));
  const est = settleProbUp({
    beat: x.beat,
    spotNow,
    secondsLeft,
    finalWindowSum: fin.sum,
    finalWindowCount: fin.count,
    sigmaPerSec: sig,
    volScale: x.volScale ?? DEFAULT_VOL_SCALE,
  });
  const ago = (s: number) => {
    const p = spotAt(x, x.nowSec - 1 - s);
    return p != null ? spotNow - p : null;
  };
  const b = x.book;
  const stale =
    x.spotAgeSec > MAX_SPOT_AGE_SEC ||
    (x.bookAgeSec != null && x.bookAgeSec > MAX_BOOK_AGE_SEC);
  const upMid =
    b?.upBid != null && b?.upAsk != null ? (b.upBid + b.upAsk) / 2 : null;
  const sigBp = (sig / spotNow) * 1e4;
  const oneMinMove = sig * Math.sqrt(60);
  const mom = (d: number | null) =>
    d == null ? "unknown" : Math.abs(d) < 0.5 * oneMinMove ? "flat" : d > 0 ? "up" : "down";
  const edgeAfterFee = (p: number, ask: number | null) =>
    ask != null && ask > 0 && ask < 1 ? r((p - ask - takerFeePerShare(ask, x.feeRate)) * 100, 1) : null;

  // Compact, bucketed state: numbers are computed here, Jev only judges.
  const state = {
    market: {
      settles_on:
        "UP wins if the Chainlink BTC/USD 60-second TWAP at window end is at or above the 60-second TWAP at window start (the price to beat); otherwise DOWN. Winning shares pay $1.",
      secs_remaining: secondsLeft,
      time_bucket: timeBucket(secondsLeft),
      locked_fraction_of_final_average: r(Math.max(0, (TWAP_SEC - secondsLeft) / TWAP_SEC)),
    },
    fair_value: {
      fair_p_up: r(est.pUp, 2),
      lead_in_sigmas: r(est.z, 2),
      lead_bucket: leadBucket(est.z),
      expected_final_minus_beat_usd: r(est.expectedFinal - x.beat, 0),
      one_sigma_final_usd: r(est.finalSdUsd, 0),
    },
    volatility: { sigma_bp_per_sqrt_sec: r(sigBp, 2), regime: volBucket(sigBp) },
    momentum: {
      spot_move_15s: mom(ago(15)),
      spot_move_60s: mom(ago(60)),
      spot_move_180s: mom(ago(180)),
    },
    polymarket: b
      ? {
          mid_up: upMid != null ? r(upMid, 3) : null,
          ask_up: b.upAsk,
          ask_down: b.downAsk,
          fair_edge_up_after_fee_pp: edgeAfterFee(est.pUp, b.upAsk),
          fair_edge_down_after_fee_pp: edgeAfterFee(1 - est.pUp, b.downAsk),
        }
      : null,
    data: {
      feed_status: stale ? "stale" : "fresh",
      price_to_beat_source: x.beatSource,
      spot_source: x.spotSource,
    },
  };
  return { state, est, sigmaPerSec: sig, secondsLeft, stale };
}

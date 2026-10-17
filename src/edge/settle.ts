/**
 * Settlement math for Polymarket "BTC Up or Down 5m" (config btc-5m-twap-60).
 *
 * Verified against Gamma resolutions (see scripts/research/README.md):
 *   UP  iff  TWAP60(end) >= TWAP60(start)
 * where TWAP60(x) is Chainlink BTC/USD averaged over the 60s ending at x.
 * Gamma eventMetadata.priceToBeat = TWAP60(start), finalPrice = TWAP60(end).
 * The crypto-price endpoint's open/close are Chainlink SPOT at start/end,
 * not the settlement values, so they are only used to anchor the spot basis.
 */

export const WINDOW_SEC = 300;
export const TWAP_SEC = 60;
/** Polymarket crypto taker fee: fee = shares * rate * p * (1 - p). Makers pay 0. */
export const TAKER_FEE_RATE = 0.07;

export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  // erf via Abramowitz-Stegun 7.1.26 (|err| < 1.5e-7)
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t *
      Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export function takerFeePerShare(price: number, rate = TAKER_FEE_RATE): number {
  if (!(price > 0 && price < 1)) return 0;
  return rate * price * (1 - price);
}

/** Expected profit per share of buying at `ask` and holding to $1/$0 resolution. */
export function holdEvPerShare(pWin: number, ask: number, rate = TAKER_FEE_RATE): number {
  return pWin - ask - takerFeePerShare(ask, rate);
}

/**
 * Per-second USD volatility from a 1s price series (oldest first), using
 * 10s differences to damp tick bounce. Null when too short.
 */
export function sigmaPerSec(series: readonly number[], stepSec = 10): number | null {
  const d: number[] = [];
  for (let j = stepSec; j < series.length; j += stepSec) {
    const a = series[j - stepSec]!;
    const b = series[j]!;
    if (Number.isFinite(a) && Number.isFinite(b)) d.push(b - a);
  }
  if (d.length < 6) return null;
  const mean = d.reduce((s, x) => s + x, 0) / d.length;
  const v = d.reduce((s, x) => s + (x - mean) ** 2, 0) / d.length;
  const sig = Math.sqrt(v / stepSec);
  return Number.isFinite(sig) && sig > 0 ? sig : null;
}

export type SettleInputs = {
  /** TWAP60 at window start (official price to beat). */
  beat: number;
  /** Current settlement-source spot (Chainlink, or Binance + basis). */
  spotNow: number;
  /** Seconds until window end (0..300 for 5m windows, 0..900 for 15m). */
  secondsLeft: number;
  /** Sum and count of 1s spot prints already inside the final 60s averaging window. */
  finalWindowSum: number;
  finalWindowCount: number;
  /** Per-second USD volatility. */
  sigmaPerSec: number;
  /** Vol multiplier calibrated on history (fat tails / vol-of-vol). */
  volScale: number;
};

export type SettleEstimate = {
  pUp: number;
  /** Expected final TWAP60 in USD. */
  expectedFinal: number;
  /** 1 standard deviation of the final TWAP60 in USD. */
  finalSdUsd: number;
  /** (expectedFinal - beat) / finalSdUsd. */
  z: number;
};

/**
 * P(final TWAP60 >= beat) under driftless Brownian spot.
 * tau >= 60: final - spotNow ~ N(0, s^2 (tau - 40)).
 * tau <  60: final = (observed part + tau*spotNow)/60 + N(0, s^2 tau^3 / (3*3600)).
 */
export function settleProbUp(x: SettleInputs): SettleEstimate {
  const tau = Math.max(0, x.secondsLeft);
  const sig = x.sigmaPerSec * x.volScale;
  let mean: number;
  let sd: number;
  if (tau >= TWAP_SEC) {
    mean = x.spotNow;
    sd = sig * Math.sqrt(tau - (2 * TWAP_SEC) / 3);
  } else {
    const observedSec = TWAP_SEC - tau;
    // Fill any missing observed seconds with the current spot.
    const missing = Math.max(0, observedSec - x.finalWindowCount);
    const observedSum = x.finalWindowSum + missing * x.spotNow;
    mean = (observedSum + tau * x.spotNow) / TWAP_SEC;
    sd = (sig * Math.pow(tau, 1.5)) / (TWAP_SEC * Math.sqrt(3));
  }
  const diff = mean - x.beat;
  let pUp: number;
  let z: number;
  if (sd > 1e-9) {
    z = diff / sd;
    pUp = normalCdf(z);
  } else {
    z = diff >= 0 ? 50 : -50;
    pUp = diff >= 0 ? 1 : 0;
  }
  return { pUp: clampP(pUp), expectedFinal: mean, finalSdUsd: sd, z };
}

export function clampP(p: number): number {
  return Math.min(0.999, Math.max(0.001, p));
}

/** Mean of a 1s series over the half-open second range [fromSec, toSec) relative to seriesStartSec. */
export function meanOver(
  series: readonly number[],
  seriesStartSec: number,
  fromSec: number,
  toSec: number,
): { sum: number; count: number } {
  let sum = 0;
  let count = 0;
  for (let t = fromSec; t < toSec; t++) {
    const v = series[t - seriesStartSec];
    if (v != null && Number.isFinite(v)) {
      sum += v;
      count++;
    }
  }
  return { sum, count };
}

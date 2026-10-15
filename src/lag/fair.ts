/**
 * Fair P(UP) from Binance: S = Binance mid + basis, basis = rolling 30s median of (Chainlink spot - Binance mid at
 * the Chainlink print's timestamp). Every query takes the decision time T and reads only data received at or
 * before T, so a fair value can never see the future it is used to trade against.
 */
import { settleProbUp, sigmaPerSec, TWAP_SEC } from "../edge/settle.js";

type MidPt = { rxMs: number; mid: number };
export type ClPrint = { tsMs: number; rxMs: number; value: number };

const BASIS_WINDOW_MS = 30_000;
const VOL_LOOKBACK_SEC = 600;
const RAW_KEEP_MS = 60_000;
const CL_KEEP_MS = 180_000;

export type FairSnapshot = {
  atMs: number;
  binanceMid: number;
  binanceRxMs: number;
  basis: number;
  basisN: number;
  /** Max minus min of the basis samples in the window: how much Binance and Chainlink drifted apart lately. */
  basisSpread: number;
  S: number;
  sigma: number;
  secondsLeft: number;
  finalSum: number;
  finalCount: number;
  beat: number;
  fair: number;
};
export type FairMissing = { missing: "BINANCE" | "BASIS" | "SIGMA" };

const lastAtOrBefore = <T>(xs: readonly T[], t: number, key: (x: T) => number): T | null => {
  let lo = 0, hi = xs.length - 1, found = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (key(xs[m]!) <= t) { found = m; lo = m + 1; } else hi = m - 1;
  }
  return found < 0 ? null : xs[found]!;
};

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export class FairStore {
  /** Every Binance mid of the last minute, in receive order. */
  private readonly mids: MidPt[] = [];
  /** Last Binance mid received in each epoch second (seeded with 1s kline closes at startup). */
  private readonly midBySec = new Map<number, MidPt>();
  /** Chainlink spot prints in receive order. */
  private readonly cl: ClPrint[] = [];

  seed(closes: Map<number, number>): void {
    for (const [sec, mid] of closes) if (!this.midBySec.has(sec)) this.midBySec.set(sec, { rxMs: sec * 1000 + 999, mid });
  }

  addMid(rxMs: number, mid: number): void {
    const p = { rxMs, mid };
    this.mids.push(p);
    this.midBySec.set(Math.floor(rxMs / 1000), p);
    if (this.mids.length > 4096 && this.mids[0]!.rxMs < rxMs - RAW_KEEP_MS) {
      const i = this.mids.findIndex((x) => x.rxMs >= rxMs - RAW_KEEP_MS);
      this.mids.splice(0, i);
    }
    if (this.midBySec.size > VOL_LOOKBACK_SEC + 120) {
      const cutoff = Math.floor(rxMs / 1000) - VOL_LOOKBACK_SEC - 60;
      for (const k of this.midBySec.keys()) if (k < cutoff) this.midBySec.delete(k);
    }
  }

  addChainlink(p: ClPrint): void {
    this.cl.push(p);
    while (this.cl.length && this.cl[0]!.rxMs < p.rxMs - CL_KEEP_MS) this.cl.shift();
  }

  midAt(tMs: number): MidPt | null {
    return lastAtOrBefore(this.mids, tMs, (x) => x.rxMs);
  }

  /** Chainlink prints received at or before T. */
  private clAsOf(tMs: number): ClPrint[] {
    const out: ClPrint[] = [];
    for (const p of this.cl) if (p.rxMs <= tMs) out.push(p);
    return out;
  }

  latestChainlink(tMs: number): ClPrint | null {
    return lastAtOrBefore(this.cl, tMs, (x) => x.rxMs);
  }

  basisAt(tMs: number): { basis: number; n: number; spread: number } | null {
    const xs: number[] = [];
    for (const p of this.clAsOf(tMs)) {
      if (p.tsMs <= tMs - BASIS_WINDOW_MS || p.tsMs > tMs) continue;
      // The Binance mid we held when Chainlink stamped its print (never one received after the print reached us).
      const m = this.midAt(Math.min(p.tsMs, p.rxMs));
      if (m && m.rxMs > p.tsMs - 2_000) xs.push(p.value - m.mid);
    }
    return xs.length ? { basis: median(xs), n: xs.length, spread: Math.max(...xs) - Math.min(...xs) } : null;
  }

  /** Per-second vol of the 1s-sampled Binance mid over the 600 complete seconds before T (the basis shift cancels). */
  sigmaAt(tMs: number): number | null {
    const nowSec = Math.floor(tMs / 1000);
    const series: number[] = [];
    let last = NaN;
    for (let s = nowSec - VOL_LOOKBACK_SEC; s < nowSec; s++) {
      const p = this.midBySec.get(s);
      if (p) last = p.mid;
      series.push(last);
    }
    return sigmaPerSec(series);
  }

  /** Chainlink 1s spot (last print per second by payload time, forward-filled) over [end - 60s, T) as the bot does. */
  finalWindow(tMs: number, endMs: number): { sum: number; count: number } {
    const from = endMs / 1000 - TWAP_SEC, to = Math.min(Math.floor(tMs / 1000), endMs / 1000);
    if (to <= from) return { sum: 0, count: 0 };
    const bySec = new Map<number, number>();
    for (const p of [...this.clAsOf(tMs)].sort((a, b) => a.tsMs - b.tsMs)) bySec.set(Math.floor(p.tsMs / 1000), p.value);
    let last = NaN, sum = 0, count = 0;
    for (let s = from - 30; s < to; s++) {
      last = bySec.get(s) ?? last;
      if (s >= from && Number.isFinite(last)) { sum += last; count++; }
    }
    return { sum, count };
  }
}

export function computeFair(store: FairStore, tMs: number, w: { endMs: number; beat: number }, volScale: number): FairSnapshot | FairMissing {
  const m = store.midAt(tMs);
  if (!m) return { missing: "BINANCE" };
  const b = store.basisAt(tMs);
  if (!b) return { missing: "BASIS" };
  const sigma = store.sigmaAt(tMs);
  if (sigma == null) return { missing: "SIGMA" };
  const S = m.mid + b.basis;
  const secondsLeft = (w.endMs - tMs) / 1000;
  const fin = store.finalWindow(tMs, w.endMs);
  const est = settleProbUp({
    beat: w.beat, spotNow: S, secondsLeft, finalWindowSum: fin.sum, finalWindowCount: fin.count, sigmaPerSec: sigma, volScale,
  });
  return {
    atMs: tMs, binanceMid: m.mid, binanceRxMs: m.rxMs, basis: b.basis, basisN: b.n, basisSpread: b.spread, S, sigma, secondsLeft,
    finalSum: fin.sum, finalCount: fin.count, beat: w.beat, fair: est.pUp,
  };
}

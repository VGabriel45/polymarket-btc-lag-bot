/** Summary statistics of a tape simulation, from the session's own ledger and the per-tick equity curve. */
import type { PnLRecord, Side } from "../domain.js";
import type { FillStats } from "./fill.js";

export type EquityPoint = { ms: number; cash: number; equity: number };

export type LotOutcome = { id: string; slug: string; side: Side; pnlUsd: number; costUsd: number; settled: boolean };

/** One row per lot: its slices (partial closes, settlement) summed. */
export function lotsFromLedger(ledger: ReadonlyArray<PnLRecord>): LotOutcome[] {
  const byId = new Map<string, LotOutcome>();
  for (const r of ledger) {
    const l = byId.get(r.id) ?? { id: r.id, slug: r.slug, side: r.side, pnlUsd: 0, costUsd: 0, settled: false };
    l.pnlUsd += r.pnlUsd;
    l.costUsd += r.shares * r.entryPrice + r.entryFeeUsd;
    l.settled ||= r.reason === "settle";
    byId.set(r.id, l);
  }
  return [...byId.values()];
}

export function maxDrawdown(points: ReadonlyArray<EquityPoint>): { usd: number; fromMs: number | null; toMs: number | null } {
  let peak = -Infinity, peakMs: number | null = null;
  let best = { usd: 0, fromMs: null as number | null, toMs: null as number | null };
  for (const p of points) {
    if (p.equity > peak) [peak, peakMs] = [p.equity, p.ms];
    if (peak - p.equity > best.usd) best = { usd: peak - p.equity, fromMs: peakMs, toMs: p.ms };
  }
  return best;
}

/** Deterministic PRNG so the CI is reproducible. */
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mean and 95% percentile-bootstrap CI of the mean. */
export function bootstrapMean(xs: ReadonlyArray<number>, resamples = 10_000, seed = 1): { n: number; mean: number; lo: number; hi: number } {
  const n = xs.length;
  if (!n) return { n, mean: 0, lo: 0, hi: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const rnd = mulberry32(seed);
  const means = Array.from({ length: resamples }, () => {
    let s = 0;
    for (let i = 0; i < n; i++) s += xs[Math.floor(rnd() * n)]!;
    return s / n;
  }).sort((a, b) => a - b);
  return { n, mean, lo: means[Math.floor(0.025 * resamples)]!, hi: means[Math.floor(0.975 * resamples)]! };
}

export type SimSummary = {
  windows: { withData: number; traded: number; skipped: Record<string, number> };
  lots: { total: number; settled: number; soldBeforeEnd: number; won: number; winRate: number | null; stillOpen: number };
  fills: Record<"BUY" | "SELL", FillStats & { shareFillRate: number | null }>;
  pnl: { totalUsd: number; stakedUsd: number; returnOnStaked: number | null; feesUsd: number };
  perWindowUsd: { n: number; mean: number; lo: number; hi: number };
  perTradedWindowUsd: { n: number; mean: number; lo: number; hi: number };
  maxDrawdown: { usd: number; from: string | null; to: string | null };
  bySide: Record<Side, { lots: number; won: number; pnlUsd: number; stakedUsd: number }>;
  reasons: Record<string, number>;
  startEquityUsd: number;
  endEquityUsd: number;
};

export function summarize(x: {
  windowSlugs: ReadonlyArray<string>;
  skipped: Record<string, number>;
  ledger: ReadonlyArray<PnLRecord>;
  stillOpen: number;
  fillStats: Record<"BUY" | "SELL", FillStats>;
  equity: ReadonlyArray<EquityPoint>;
  reasons: Record<string, number>;
  startingBalanceUsd: number;
}): SimSummary {
  const lots = lotsFromLedger(x.ledger);
  const byWindow = new Map<string, number>(x.windowSlugs.map((s) => [s, 0]));
  for (const l of lots) byWindow.set(l.slug, (byWindow.get(l.slug) ?? 0) + l.pnlUsd);
  const traded = new Set(lots.map((l) => l.slug));
  const sum = (ls: LotOutcome[], f: (l: LotOutcome) => number) => ls.reduce((a, l) => a + f(l), 0);
  const total = sum(lots, (l) => l.pnlUsd), staked = sum(lots, (l) => l.costUsd);
  const won = lots.filter((l) => l.pnlUsd > 0).length;
  const fill = (s: FillStats) => ({ ...s, shareFillRate: s.intendedShares ? s.filledShares / s.intendedShares : null });
  const side = (s: Side) => {
    const ls = lots.filter((l) => l.side === s);
    return { lots: ls.length, won: ls.filter((l) => l.pnlUsd > 0).length, pnlUsd: sum(ls, (l) => l.pnlUsd), stakedUsd: sum(ls, (l) => l.costUsd) };
  };
  const dd = maxDrawdown(x.equity);
  const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
  return {
    windows: { withData: x.windowSlugs.length, traded: traded.size, skipped: x.skipped },
    lots: {
      total: lots.length, settled: lots.filter((l) => l.settled).length, soldBeforeEnd: lots.filter((l) => !l.settled).length,
      won, winRate: lots.length ? won / lots.length : null, stillOpen: x.stillOpen,
    },
    fills: { BUY: fill(x.fillStats.BUY), SELL: fill(x.fillStats.SELL) },
    pnl: {
      totalUsd: total, stakedUsd: staked, returnOnStaked: staked ? total / staked : null,
      feesUsd: x.ledger.reduce((a, r) => a + r.entryFeeUsd + r.exitFeeUsd, 0),
    },
    perWindowUsd: bootstrapMean([...byWindow.values()]),
    perTradedWindowUsd: bootstrapMean([...byWindow].filter(([s]) => traded.has(s)).map(([, v]) => v)),
    maxDrawdown: { usd: dd.usd, from: iso(dd.fromMs), to: iso(dd.toMs) },
    bySide: { UP: side("UP"), DOWN: side("DOWN") },
    reasons: x.reasons,
    startEquityUsd: x.startingBalanceUsd,
    endEquityUsd: x.equity[x.equity.length - 1]?.equity ?? x.startingBalanceUsd,
  };
}

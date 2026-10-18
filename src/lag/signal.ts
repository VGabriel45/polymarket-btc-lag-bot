/** Signal gating: one pure decision per fair-value update. */
import { midOf, topOf, type BookState } from "./book.js";
import { computeFair, type FairSnapshot, type FairStore } from "./fair.js";

export type LagConfig = {
  theta: number;
  /** Window length of the markets this strategy trades: 300 (BTC 5m) or 900 (BTC 15m). */
  windowSec: number;
  maxPerWindow: number;
  /** Order delay used before the first round-trip measurement, or always when latencyFromRtt is off. */
  latencyMs: number;
  /** Use the measured round trip to the CLOB (median) plus latencyExtraMs as the paper order delay. */
  latencyFromRtt: boolean;
  latencyExtraMs: number;
  slippage: number;
  stakeUsd: number;
  /** Paper balance the account starts from; the ledger's P&L moves it. */
  startBalanceUsd: number;
  /** Stake this fraction of the current balance per bet (capped by cash); null stakes a fixed stakeUsd. */
  stakePct: number | null;
  /** Loss-streak sizing (null = off): after lossStreak losses in a row at stakePct, bet this; keep betting it while
   * those bets lose, up to reducedBets of them; a win, or the last allowed reduced bet, returns to stakePct with the
   * loss count starting over. */
  stakeReducedPct: number | null;
  /** Location tag stamped on new signals and bets (LAG_SITE); empty = untagged. */
  site?: string;
  lossStreak: number;
  reducedBets: number;
  volScale: number;
  minLeftSec: number;
  maxLeftSec: number;
  maxChainlinkAgeMs: number;
  maxBinanceAgeMs: number;
  /** Time-of-day stakes: from `from` to `to` o'clock (local time in `tz`, end exclusive) the full stake is `stakePct`
   * of the balance instead of stakePct, and a reduced stake after losses is never above it. First matching range wins. */
  hourStakes?: { tz: string; ranges: { from: number; to: number; stakePct: number }[] } | null;
};

export const DEFAULT_CONFIG: LagConfig = {
  theta: 0.2, windowSec: 300, maxPerWindow: 1, latencyMs: 250, latencyFromRtt: false, latencyExtraMs: 10, slippage: 0.02, stakeUsd: 100, startBalanceUsd: 10_000, stakePct: null, stakeReducedPct: null, lossStreak: 3, reducedBets: 2, volScale: 1.2,
  minLeftSec: 10, maxLeftSec: 290, maxChainlinkAgeMs: 5_000, maxBinanceAgeMs: 2_000,
};

/** Paper order delay: median measured CLOB round trip plus latencyExtraMs, or the fixed latencyMs. */
export function orderLatencyMs(cfg: Pick<LagConfig, "latencyMs" | "latencyFromRtt" | "latencyExtraMs">, rttsMs: readonly number[]): number {
  if (!cfg.latencyFromRtt || !rttsMs.length) return cfg.latencyMs;
  const s = [...rttsMs].sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)]! + cfg.latencyExtraMs);
}

/** Market-implied result of a bet whose window has ended but is not settled yet: won at >= 0.95, lost at <= 0.05. */
export function provisionalWon(winChance: number | null): boolean | null {
  if (winChance == null) return null;
  return winChance >= 0.95 ? true : winChance <= 0.05 ? false : null;
}

/** Share of the balance for the next bet, from the results so far (oldest first; true = won). */
export function stakePctFor(cfg: Pick<LagConfig, "stakePct" | "stakeReducedPct" | "lossStreak" | "reducedBets">, results: readonly boolean[]): number | null {
  if (cfg.stakePct == null || cfg.stakeReducedPct == null) return cfg.stakePct;
  // reduced = how many reduced bets have been placed in the current run (0 = betting the full stake).
  let reduced = 0, losses = 0;
  for (const won of results) {
    if (reduced === 0) {
      losses = won ? 0 : losses + 1;
      if (losses >= cfg.lossStreak) { reduced = 1; losses = 0; }
    } else reduced = won || reduced >= cfg.reducedBets ? 0 : reduced + 1;
  }
  return reduced === 0 ? cfg.stakePct : cfg.stakeReducedPct;
}

/** Dollars to put on one bet: a fixed stake, or stakePct of the balance (start + settled P&L), never more than free cash. */
export function stakeFor(cfg: Pick<LagConfig, "stakeUsd" | "stakePct">, balanceUsd: number, cashUsd: number): number {
  const want = cfg.stakePct == null ? cfg.stakeUsd : cfg.stakePct * balanceUsd;
  return Math.max(0, Math.min(want, cashUsd));
}

/** Local hour (0-23) in a time zone, cached per minute since decisions run many times a second. */
const hourCache = new Map<string, { minute: number; hour: number }>();
export function localHour(ms: number, tz: string): number {
  const minute = Math.floor(ms / 60_000), hit = hourCache.get(tz);
  if (hit?.minute === minute) return hit.hour;
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(ms));
  hourCache.set(tz, { minute, hour });
  return hour;
}

/** The time-of-day range in effect at this moment, if any. */
export function hourRange(cfg: Pick<LagConfig, "hourStakes">, ms: number): { from: number; to: number; stakePct: number } | null {
  const hs = cfg.hourStakes;
  if (!hs) return null;
  const h = localHour(ms, hs.tz);
  return hs.ranges.find((r) => (r.from <= r.to ? h >= r.from && h < r.to : h >= r.from || h < r.to)) ?? null;
}

/** Stake share for a bet at this moment: in a time-of-day range the full stake becomes the range's share, and a
 * reduced stake (after losses) is never above it; outside any range the sizing rule's share is used as is. */
export function stakePctAt(cfg: Pick<LagConfig, "hourStakes" | "stakePct">, ms: number, pct: number | null): number | null {
  const r = pct == null ? null : hourRange(cfg, ms);
  if (!r || pct == null) return pct;
  return pct === cfg.stakePct ? r.stakePct : Math.min(pct, r.stakePct);
}

export const SKIP_REASONS = [
  "OUT_OF_TIME_RANGE", "NO_BEAT", "CHAINLINK_STALE", "BINANCE_STALE", "BOOK_NOT_TWO_SIDED", "NO_BASIS", "NO_SIGMA", "WINDOW_CAP",
  "BELOW_THETA",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export type Side = "UP" | "DOWN";

export type DecisionInput = {
  nowMs: number;
  window: { slug: string; endMs: number };
  beat: number | null;
  store: FairStore;
  up: BookState | null;
  down: BookState | null;
  /** Signals already taken in this window. */
  entered: number;
};

export type Decision =
  | { kind: "signal"; side: Side; gap: number; upMid: number; decisionAsk: number; fair: FairSnapshot }
  | { kind: "skip"; reason: SkipReason; gap: number | null; upMid: number | null; fair: FairSnapshot | null };

export function decide(x: DecisionInput, cfg: LagConfig): Decision {
  const upMid = midOf(x.up);
  const skip = (reason: SkipReason, fair: FairSnapshot | null = null): Decision => ({
    kind: "skip", reason, fair, upMid, gap: fair && upMid != null ? fair.fair - upMid : null,
  });
  const left = (x.window.endMs - x.nowMs) / 1000;
  if (x.beat == null) return skip("NO_BEAT");
  const f = computeFair(x.store, x.nowMs, { endMs: x.window.endMs, beat: x.beat }, cfg.volScale);
  const fair = "missing" in f ? null : f;
  if (left < cfg.minLeftSec || left > cfg.maxLeftSec) return skip("OUT_OF_TIME_RANGE", fair);
  const cl = x.store.latestChainlink(x.nowMs);
  if (!cl || x.nowMs - cl.tsMs > cfg.maxChainlinkAgeMs) return skip("CHAINLINK_STALE", fair);
  const bn = x.store.midAt(x.nowMs);
  if (!bn || x.nowMs - bn.rxMs > cfg.maxBinanceAgeMs) return skip("BINANCE_STALE", fair);
  if (upMid == null || midOf(x.down) == null) return skip("BOOK_NOT_TWO_SIDED", fair);
  if ("missing" in f) return skip(f.missing === "SIGMA" ? "NO_SIGMA" : f.missing === "BASIS" ? "NO_BASIS" : "BINANCE_STALE");
  if (x.entered >= cfg.maxPerWindow) return skip("WINDOW_CAP", f);
  const gap = f.fair - upMid;
  if (Math.abs(gap) <= cfg.theta) return skip("BELOW_THETA", f);
  const side: Side = gap > 0 ? "UP" : "DOWN";
  return { kind: "signal", side, gap, upMid, decisionAsk: topOf(side === "UP" ? x.up : x.down).ask!, fair: f };
}

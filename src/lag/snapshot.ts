/**
 * What the paper engine publishes: one typed snapshot that the headless console line and the dashboard both
 * render from. Builders here are pure so P&L math can be checked without sockets.
 */
import type { BeatSource } from "../edge/beat.js";
import { midOf, topOf, type BookState } from "./book.js";
import type { FairSnapshot } from "./fair.js";
import type { FillResult } from "./fill.js";
import type { LagConfig, Side, SkipReason } from "./signal.js";
import { windowEndMs, type LedgerRow, type Position } from "./store.js";
import type { LiveStatus } from "./desk.js";

export type ReasonCode = SkipReason | "SIGNAL" | "NO_DECISION";

export type FeedName = "binance" | "chainlink" | "book";
export type FeedState = "ok" | "stale" | "down";
export type Feed = { ageMs: number | null; state: FeedState };

export type WindowView = {
  startSec: number;
  /** Window length in seconds (300 or 900). */
  lengthSec: number;
  slug: string | null;
  secondsLeft: number;
  beat: { value: number; source: BeatSource } | null;
  binanceMid: number | null;
  chainlink: number | null;
  /** Null when the latest decision is older than 2s (Binance silent, or a new window). */
  fair: FairSnapshot | null;
  upMid: number | null;
  gap: number | null;
  reason: ReasonCode;
};

export type PositionView = Position & {
  status: "live" | "awaiting";
  bid: number | null;
  valueUsd: number | null;
  unrealizedUsd: number | null;
  paysIfWinUsd: number;
  winChance: number | null;
  /** For bets whose book has closed: the last win chance seen while it traded, the verdict it implies (>= 0.95 won,
   * <= 0.05 lost) and the P&L that verdict means, or the expected P&L at that chance when undecided. */
  lastWinChance: number | null;
  likely: "won" | "lost" | null;
  likelyPnlUsd: number | null;
};

/** Fill in the market's verdict for a bet from the last price seen before its book closed. */
export type LivePositionView = Omit<PositionView, "lastWinChance" | "likely" | "likelyPnlUsd">;

export function withVerdict(v: LivePositionView, lastSeen: number | null): PositionView {
  const chance = v.winChance ?? lastSeen;
  const likely = chance == null ? null : chance >= 0.95 ? "won" : chance <= 0.05 ? "lost" : null;
  const likelyPnlUsd = chance == null ? null : likely === "won" ? v.paysIfWinUsd : likely === "lost" ? -v.costUsd : chance * v.shares - v.costUsd;
  return { ...v, lastWinChance: lastSeen, likely, likelyPnlUsd };
}

export type Results = {
  trades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  pnlUsd: number;
  avgPnlUsd: number | null;
  bestUsd: number | null;
  worstUsd: number | null;
  stakedUsd: number;
  returnOnStaked: number | null;
  /** Start balance plus settled P&L. */
  balanceUsd: number;
  /** Cumulative P&L after each settled trade, oldest first. */
  equity: number[];
};

export type Activity =
  | { kind: "SIGNAL"; atMs: number; id: string; side: Side; gap: number; ask: number; limit: number }
  | { kind: "FILLED"; atMs: number; id: string; side: Side; shares: number; avgPrice: number; costUsd: number; partial: boolean }
  | {
      kind: "MISSED"; atMs: number; id: string; side: Side; reason: "NO_BOOK" | "NO_ASK_AT_LIMIT";
      decisionAsk: number; arrivalAsk: number | null; limit: number;
    }
  | { kind: "SETTLE"; atMs: number; id: string; side: Side; won: boolean; pnlUsd: number }
  | { kind: "FEED"; atMs: number; feed: string; text: string };

/** The parts of a signal record the lag check reads (live records and signals.jsonl rows share this shape). */
export type SignalOutcome = {
  slug: string;
  side: Side;
  upMid: number;
  decisionAsk: number;
  followUpMid: Record<string, number | null>;
  fill?: { fill: FillResult };
  shadow: Record<string, { fill: FillResult }>;
};

export type FillStat = {
  label: string; priced: number; filled: number; avgOverAsk: number | null;
  /** Fills at this delay whose window has a known winner, and their mean P&L per share held to settlement. */
  resolved: number; pnlPerShare: number | null;
};
export type MoveStat = { sec: number; n: number; mean: number | null };
export type LagCheck = {
  signals: number;
  moves: MoveStat[];
  /** Actual fills over every signal (the long-run result). */
  allActual: FillStat;
  /** Signals with every shadow delay recorded; all rows of fills are measured on exactly these. */
  common: number;
  fills: FillStat[];
};

export type LagSnapshot = {
  atMs: number;
  startedAtMs: number;
  outDir: string;
  cfg: LagConfig;
  feeds: Record<FeedName, Feed>;
  window: WindowView | null;
  positions: PositionView[];
  results: Results;
  lagCheck: LagCheck;
  /** Oldest first. */
  activity: Activity[];
  counts: { signals: number; filled: number; missed: number; settled: number };
  /** Round trip to Polymarket's order server (GET /time over a kept-alive connection), last ~30 one-minute samples. */
  orderRttMs: { p50: number; p90: number; n: number } | null;
  /** Share of the balance the next bet would stake (settled plus market-implied results). */
  nextStakePct: number | null;
  /** Order delay the paper fills use right now. */
  orderLatencyMs: number;
  /** Polymarket's own answer to "may this server's IP trade?" (polymarket.com/api/geoblock); null until it answers. */
  geoblock: { blocked: boolean; country: string | null; checkedAtMs: number } | null;
  /** The live account's desk (null on paper strategies). */
  live?: LiveStatus | null;
};

const DOWN_AFTER_MS = 30_000;
const BOOK_STALE_MS = 15_000;

export function feedOf(ageMs: number | null, staleMs: number): Feed {
  if (ageMs == null || ageMs > DOWN_AFTER_MS) return { ageMs, state: "down" };
  return { ageMs, state: ageMs > staleMs ? "stale" : "ok" };
}

/** Stale means the gate will refuse to trade on it (Binance, Chainlink) or the socket watchdog is about to reconnect (book). */
export function feedsOf(ages: Record<FeedName, number | null>, cfg: LagConfig): Record<FeedName, Feed> {
  return {
    binance: feedOf(ages.binance, cfg.maxBinanceAgeMs),
    chainlink: feedOf(ages.chainlink, cfg.maxChainlinkAgeMs),
    book: feedOf(ages.book, BOOK_STALE_MS),
  };
}

export function viewPosition(p: Position, nowMs: number, book: BookState | null): LivePositionView {
  const t = topOf(book);
  const valueUsd = t.bid == null ? null : p.shares * t.bid;
  return {
    ...p,
    status: nowMs < windowEndMs(p.slug) ? "live" : "awaiting",
    bid: t.bid,
    valueUsd,
    unrealizedUsd: valueUsd == null ? null : valueUsd - p.costUsd,
    paysIfWinUsd: p.shares - p.costUsd,
    // A resolved-looking book often has bids only; the best bid is then the market's view of the win chance.
    winChance: midOf(book) ?? t.bid,
  };
}

export function summarizeLedger(rows: readonly LedgerRow[], startBalanceUsd = 0): Results {
  const pnls = rows.map((r) => r.pnlUsd);
  const pnlUsd = pnls.reduce((s, x) => s + x, 0);
  const stakedUsd = rows.reduce((s, r) => s + r.costUsd, 0);
  const wins = rows.filter((r) => r.side === r.winner).length;
  let run = 0;
  return {
    trades: rows.length,
    wins,
    losses: rows.length - wins,
    winRate: rows.length ? wins / rows.length : null,
    pnlUsd,
    avgPnlUsd: rows.length ? pnlUsd / rows.length : null,
    bestUsd: rows.length ? Math.max(...pnls) : null,
    worstUsd: rows.length ? Math.min(...pnls) : null,
    stakedUsd,
    returnOnStaked: stakedUsd > 0 ? pnlUsd / stakedUsd : null,
    balanceUsd: startBalanceUsd + pnlUsd,
    equity: pnls.map((x) => (run += x)),
  };
}

const LAG_MOVE_SEC = [1, 5, 10];

/** Mean UP-mid move toward the signal's side k seconds later, and each latency's fill rate and price over the decision ask. */
/** Shadow fill delays recorded per signal (ms key, label); they only measure, they never trade. */
export const SHADOW_LABELS: ReadonlyArray<[string, string]> = [["100", "100ms"], ["150", "150ms"], ["250", "250ms"], ["500", "500ms"], ["1000", "1s"], ["3000", "3s"]];

export function lagCheckOf(signals: readonly SignalOutcome[], latencyMs: number, winners: ReadonlyMap<string, Side> = new Map()): LagCheck {
  const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const moves = LAG_MOVE_SEC.map((sec) => {
    const d = signals.flatMap((s) => {
      const later = s.followUpMid[`${sec}`];
      return later == null ? [] : [(later - s.upMid) * (s.side === "UP" ? 1 : -1)];
    });
    return { sec, n: d.length, mean: mean(d) };
  });
  const stat = (set: readonly SignalOutcome[], label: string, get: (s: SignalOutcome) => { fill: FillResult } | undefined): FillStat => {
    const priced = set.filter((s) => get(s));
    const over = priced.flatMap((s) => {
      const f = get(s)!.fill;
      return f.status === "FILLED" ? [f.avgPrice - s.decisionAsk] : [];
    });
    const pnl = priced.flatMap((s) => {
      const f = get(s)!.fill, w = winners.get(s.slug);
      return f.status === "FILLED" && w && f.shares > 0 ? [(s.side === w ? 1 : 0) - f.costUsd / f.shares] : [];
    });
    return { label, priced: priced.length, filled: over.length, avgOverAsk: mean(over), resolved: pnl.length, pnlPerShare: mean(pnl) };
  };
  const actualLabel = latencyMs < 1000 ? `${latencyMs}ms` : `${latencyMs / 1000}s`;
  // Compare delays only on signals that have all of them, so a newer delay is never judged on a different stretch.
  const common = signals.filter((s) => s.fill && SHADOW_LABELS.every(([key]) => s.shadow[key]));
  return {
    signals: signals.length,
    moves,
    allActual: stat(signals, actualLabel, (s) => s.fill),
    common: common.length,
    fills: [
      stat(common, actualLabel, (s) => s.fill),
      ...SHADOW_LABELS.map(([key, label]) => stat(common, label, (s) => s.shadow[key])),
    ],
  };
}

const fmtSigned = (x: number | null, d = 3) => (x == null ? "  -   " : `${x >= 0 ? "+" : ""}${x.toFixed(d)}`);
const age = (ms: number | null) => (ms == null ? "  -  " : ms < 1000 ? `${ms.toFixed(0)}ms` : `${(ms / 1000).toFixed(1)}s`);

/** The one-line-per-second console output of headless mode. */
export function headlessLine(s: LagSnapshot): string {
  const w = s.window;
  return [
    new Date(s.atMs).toISOString().slice(11, 19),
    `w=${w ? String(w.startSec).slice(-4) : "----"}`,
    `left=${w == null ? "-" : w.secondsLeft.toFixed(0).padStart(3)}s`,
    `fair=${w?.fair ? w.fair.fair.toFixed(3) : "  -  "}`,
    `mid=${w?.upMid?.toFixed(3) ?? "  -  "}`,
    `gap=${fmtSigned(w?.gap ?? null)}`,
    `bn=${age(s.feeds.binance.ageMs)}`,
    `cl=${age(s.feeds.chainlink.ageMs)}`,
    `bk=${age(s.feeds.book.ageMs)}`,
    `open=${s.positions.length}`,
    `pnl=${fmtSigned(s.results.pnlUsd, 2)} (${s.results.trades})`,
    `bal=${s.results.balanceUsd.toFixed(2)}`,
    w?.reason ?? "NO_DECISION",
  ].join(" ");
}

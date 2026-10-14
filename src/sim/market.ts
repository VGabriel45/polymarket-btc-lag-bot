/**
 * MarketSource over a tape. Polymarket keeps no historical books, so the book is inferred from recent taker
 * prints: a taker BUY of S at p proves an ask at p, a taker SELL proves a bid. Only the clock's view is read.
 */
import { asTokenId, isoAt, type BookLevel, type DomainMarket, type MarketSource, type Sample, type Side } from "../domain.js";
import { TAKER_FEE_RATE, WINDOW_SEC } from "../edge/settle.js";
import type { TapeClock, TapeShelf, TapeView, TradePrint } from "./tape.js";

export const VIEW_SEC = 30;

export type InferredSide = { bids: BookLevel[]; asks: BookLevel[]; mid: number | null; last: number | null };

const SIDES: readonly Side[] = ["UP", "DOWN"];
const other = (s: Side): Side => (s === "UP" ? "DOWN" : "UP");
/**
 * Book prices sit on the 0.001 grid. Prints carry float noise from the data API (0.5099999992 for 0.51); left raw,
 * a most-recent print at 0.51 would hide depth printed at 0.5099999992 as "better than the best". Fills still use
 * the raw print prices.
 */
const tick = (x: number) => Math.round(x * 1000) / 1000;

/** Levels proven by recent prints of one kind: best = the most recent price, then every worse recent price. */
function levelsOf(prints: ReadonlyArray<TradePrint>, book: "asks" | "bids"): BookLevel[] {
  if (!prints.length) return [];
  const best = tick(prints[prints.length - 1]!.price);
  const worseOrEqual = (p: number) => (book === "asks" ? p >= best : p <= best);
  const size = new Map<number, number>();
  for (const p of prints) {
    const px = tick(p.price);
    if (worseOrEqual(px)) size.set(px, (size.get(px) ?? 0) + p.size);
  }
  return [...size].map(([price, sz]) => ({ price, size: sz })).sort((a, b) => (book === "asks" ? a.price - b.price : b.price - a.price));
}

/** A bid of the other outcome at q is an ask of this one at 1 - q, and vice versa. */
const complement = (levels: BookLevel[]): BookLevel[] => levels.map((l) => ({ price: tick(1 - l.price), size: l.size }));

export function inferBook(view: TapeView, asOfMs: number, viewSec = VIEW_SEC): Record<Side, InferredSide> {
  const recent = view.prints.filter((p) => p.ms > asOfMs - viewSec * 1000);
  const direct = (s: Side, book: "asks" | "bids") =>
    levelsOf(recent.filter((p) => p.outcome === s && p.takerSide === (book === "asks" ? "BUY" : "SELL")), book);
  const out = {} as Record<Side, InferredSide>;
  for (const s of SIDES) {
    const asks = direct(s, "asks").length ? direct(s, "asks") : complement(direct(other(s), "bids"));
    const bids = direct(s, "bids").length ? direct(s, "bids") : complement(direct(other(s), "asks"));
    let last: number | null = null;
    for (const p of view.prints) if (p.outcome === s) last = tick(p.price);
    out[s] = { asks, bids, last, mid: asks.length && bids.length ? (asks[0]!.price + bids[0]!.price) / 2 : last };
  }
  return out;
}

export function marketFromView(view: TapeView, asOfMs: number, o: { viewSec?: number; feeRate?: number } = {}): DomainMarket {
  const book = inferBook(view, asOfMs, o.viewSec);
  const res = view.resolution;
  const side = (s: Side) => {
    const b = book[s];
    const bestBid = b.bids[0]?.price ?? null, bestAsk = b.asks[0]?.price ?? null;
    return {
      tokenId: asTokenId(`${view.slug}:${s}`), outcomeLabel: s === "UP" ? "Up" : "Down", mid: b.mid ?? NaN, bestBid, bestAsk,
      spread: bestBid != null && bestAsk != null ? bestAsk - bestBid : null, lastTrade: b.last, bids: b.bids, asks: b.asks,
    };
  };
  return {
    eventSlug: view.slug, question: view.slug, conditionId: view.slug, endsAt: isoAt((view.start + WINDOW_SEC) * 1000),
    volume24hUsd: 0, closed: res != null, active: res == null,
    outcomePrices: res ? { UP: res.winner === "UP" ? 1 : 0, DOWN: res.winner === "DOWN" ? 1 : 0 } : null,
    feeRate: o.feeRate ?? TAKER_FEE_RATE,
    priceToBeat: res ? view.ptb : null,
    finalPrice: res ? res.final : null,
    bySide: { UP: side("UP"), DOWN: side("DOWN") },
  };
}

export function tapeMarketSource(shelf: TapeShelf, clock: TapeClock, o: { viewSec?: number; feeRate?: number } = {}): MarketSource {
  const sample = (value: DomainMarket, ms: number): Sample<DomainMarket> => ({ value, freshness: { pulledAt: isoAt(ms), ageMs: 0 }, source: "recorded" });
  return {
    // The session's nowMs is ignored on purpose: the clock is the only source of "now".
    async pullActiveBtcUpDown() {
      const ms = clock.now();
      const tape = shelf.at(ms);
      if (!tape) throw new Error(`no tape at ${isoAt(ms)}`);
      const m = marketFromView(tape.view(ms), ms, o);
      if (!Number.isFinite(m.bySide.UP.mid) || !Number.isFinite(m.bySide.DOWN.mid)) throw new Error(`no prints yet in ${tape.slug}`);
      return sample(m, ms);
    },
    async pullBySlug(slug) {
      const ms = clock.now();
      const tape = shelf.bySlug(slug);
      if (!tape) throw new Error(`no tape for ${slug}`);
      return sample(marketFromView(tape.view(ms), ms, o), ms);
    },
  };
}

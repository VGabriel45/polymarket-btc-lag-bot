import type { Book, ClosedLot, DomainMarket, InDoubtOrder, IsoTime, Lot, LotId, OpenLot, PnLRecord, Side } from "./domain.js";
import { lotIdOf } from "./domain.js";

export type WindowStats = {
  /** Lot ids allocated this window (every attempt counts, filled or not). */
  entries: number;
  /** Entry cost (shares * price + fee) of every lot opened this window, closed or not. */
  spentUsd: number;
  lastEntryMs: number | null;
  /** PnL of slices closed this window. */
  realizedUsd: number;
};

export function emptyBook(): Book {
  return { lots: [], seq: {}, inDoubt: [] };
}

export function openLots(book: Book, slug?: string): OpenLot[] {
  return book.lots.filter((l): l is OpenLot => l.kind === "open" && (slug == null || l.slug === slug));
}

export function closedLots(book: Book, slug: string): ClosedLot[] {
  return book.lots.filter((l): l is ClosedLot => l.kind === "closed" && l.slug === slug);
}

export function lotCostUsd(l: Lot): number {
  return l.shares * l.entryPrice + l.entryFeeUsd;
}

export function windowStats(book: Book, slug: string): WindowStats {
  const lots = book.lots.filter((l) => l.slug === slug);
  const opened = lots.map((l) => Date.parse(l.openedAt));
  return {
    entries: Math.max(book.seq[slug] ?? 0, new Set(lots.map((l) => l.id)).size),
    spentUsd: lots.reduce((s, l) => s + lotCostUsd(l), 0),
    lastEntryMs: opened.length ? Math.max(...opened) : null,
    realizedUsd: lots.reduce((s, l) => s + (l.kind === "closed" ? l.pnlUsd : 0), 0),
  };
}

/** Kill-switch exposure: what the open lots cost. */
export function exposureUsd(book: Book): number {
  return openLots(book).reduce((s, l) => s + lotCostUsd(l), 0);
}

/** Cash is derived, never stored: bankroll + realized PnL - cost of the lots still open. */
export function cashUsd(startingUsd: number, ledger: ReadonlyArray<PnLRecord>, book: Book): number {
  return startingUsd + ledger.reduce((s, r) => s + r.pnlUsd, 0) - exposureUsd(book);
}

/** Cash plus open lots at `mark` (null mark = carried at entry price, e.g. a finished window awaiting Gamma). */
export function equityUsd(cash: number, book: Book, mark: (l: OpenLot) => number | null): number {
  return cash + openLots(book).reduce((s, l) => s + l.shares * (mark(l) ?? l.entryPrice), 0);
}

/** What a share of `side` could be sold for now: the best bid, or mid when the bid is a stub far from it. */
export function markPrice(market: DomainMarket, side: Side): number {
  const q = market.bySide[side];
  return q.bestBid != null && Math.abs(q.bestBid - q.mid) <= 0.25 ? q.bestBid : q.mid;
}

/** Allocate the next lot id of a window. Ids are never reused, so a persisted id is never sent twice. */
export function allocateLotId(book: Book, slug: string): { book: Book; id: LotId } {
  const n = (book.seq[slug] ?? 0) + 1;
  return { book: { ...book, seq: { ...book.seq, [slug]: n } }, id: lotIdOf(slug, n) };
}

export function withInDoubt(book: Book, o: InDoubtOrder): Book {
  return { ...book, inDoubt: [...book.inDoubt, o] };
}

export function withoutInDoubt(book: Book, id: LotId): Book {
  return { ...book, inDoubt: book.inDoubt.filter((o) => o.lotId !== id) };
}

export function withOpened(book: Book, lot: OpenLot): Book {
  return { ...book, lots: [...book.lots, lot] };
}

/**
 * Close `fill.shares` of an open lot. The closed slice carries its share of the entry fee; the rest of the lot
 * stays open. PnL = shares * (exit - entry) - entry fee share - exit fee.
 */
export function withClosed(
  book: Book,
  id: LotId,
  fill: { shares: number; price: number; feeUsd: number },
  at: IsoTime,
): { book: Book; closed: ClosedLot } {
  const lot = openLots(book).find((l) => l.id === id);
  if (!lot) throw new Error(`no open lot ${id}`);
  const shares = Math.min(fill.shares, lot.shares);
  const entryFeeUsd = (lot.entryFeeUsd * shares) / lot.shares;
  const closed: ClosedLot = {
    ...lot, kind: "closed", shares, entryFeeUsd, exitPrice: fill.price, exitFeeUsd: fill.feeUsd, closedAt: at,
    pnlUsd: shares * (fill.price - lot.entryPrice) - entryFeeUsd - fill.feeUsd,
  };
  const left = Math.round((lot.shares - shares) * 100) / 100;
  const rest: Lot[] = left > 0 ? [{ ...lot, shares: left, entryFeeUsd: lot.entryFeeUsd - entryFeeUsd }] : [];
  return { book: { ...book, lots: [...book.lots.flatMap((l) => (l === lot ? rest : [l])), closed] }, closed };
}

/** Settle an open lot at Gamma resolution: $1 per winning share, $0 per losing share, no exit fee. */
export function withSettled(book: Book, id: LotId, winner: Side, at: IsoTime): { book: Book; closed: ClosedLot } {
  const lot = openLots(book).find((l) => l.id === id);
  if (!lot) throw new Error(`no open lot ${id}`);
  return withClosed(book, id, { shares: lot.shares, price: lot.side === winner ? 1 : 0, feeUsd: 0 }, at);
}

/** Keep open lots, the current window's closed slices and recent bookkeeping; drop the rest. */
export function pruned(book: Book, currentSlug: string): Book {
  const keepSeq = Object.keys(book.seq).slice(-50);
  return {
    lots: book.lots.filter((l) => l.kind === "open" || l.slug === currentSlug),
    seq: Object.fromEntries(keepSeq.map((k) => [k, book.seq[k]!])),
    inDoubt: book.inDoubt.slice(-50),
  };
}

/**
 * Local CLOB book per token from the market channel: `book` snapshots replace, `price_change` deltas set a level
 * (size 0 removes it). Every change is pushed to a BookTape so a paper fill can be priced against the book as it
 * stood at an arbitrary later instant, independent of timer jitter.
 */

export type Level = { price: number; size: number };

/** One immutable book version: best first on both sides, truncated to LADDER_DEPTH levels. */
export type BookState = { rxMs: number; exMs: number | null; bids: Level[]; asks: Level[] };

export type Top = { bid: number | null; bidSize: number | null; ask: number | null; askSize: number | null };

const LADDER_DEPTH = 25;

export class TokenBook {
  private readonly bids = new Map<number, number>();
  private readonly asks = new Map<number, number>();
  /** Ladders of the last state; a side is rebuilt only after it changed (versions are immutable, so sharing is safe). */
  private ladders: { bids: Level[] | null; asks: Level[] | null } = { bids: null, asks: null };
  tick = 0.01;

  snapshot(bids: Level[], asks: Level[]): void {
    this.clear();
    for (const l of bids) if (l.size > 0) this.bids.set(l.price, l.size);
    for (const l of asks) if (l.size > 0) this.asks.set(l.price, l.size);
  }

  change(side: "bids" | "asks", price: number, size: number): void {
    const m = side === "bids" ? this.bids : this.asks;
    if (size > 0) m.set(price, size);
    else m.delete(price);
    this.ladders[side] = null;
  }

  clear(): void {
    this.bids.clear();
    this.asks.clear();
    this.ladders = { bids: null, asks: null };
  }

  state(rxMs: number, exMs: number | null): BookState {
    const ladder = (m: Map<number, number>, dir: 1 | -1) =>
      [...m].sort((a, b) => dir * (a[0] - b[0])).slice(0, LADDER_DEPTH).map(([price, size]) => ({ price, size }));
    const bids = (this.ladders.bids ??= ladder(this.bids, -1));
    const asks = (this.ladders.asks ??= ladder(this.asks, 1));
    return { rxMs, exMs, bids, asks };
  }
}

export function topOf(s: BookState | null): Top {
  const b = s?.bids[0], a = s?.asks[0];
  return { bid: b?.price ?? null, bidSize: b?.size ?? null, ask: a?.price ?? null, askSize: a?.size ?? null };
}

export function midOf(s: BookState | null): number | null {
  const t = topOf(s);
  return t.bid != null && t.ask != null ? (t.bid + t.ask) / 2 : null;
}

/** Versions of one token's book ordered by local receive time. */
export class BookTape {
  private versions: BookState[] = [];
  /** Versions before this index are pruned; the array is compacted only once they are half of it, so a push costs
   * the same however long the tape (removing from the front on every push made each one cost the whole tape). */
  private head = 0;

  push(s: BookState): void {
    this.versions.push(s);
  }

  latest(): BookState | null {
    return this.versions.length > this.head ? this.versions[this.versions.length - 1]! : null;
  }

  /** The book in effect at tMs: the last version received at or before tMs. */
  at(tMs: number): BookState | null {
    let lo = this.head, hi = this.versions.length - 1, found = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (this.versions[m]!.rxMs <= tMs) { found = m; lo = m + 1; } else hi = m - 1;
    }
    return found < 0 ? null : this.versions[found]!;
  }

  /** Drop versions older than cutoff, keeping the one in effect at cutoff. */
  prune(cutoffMs: number): void {
    while (this.head + 1 < this.versions.length && this.versions[this.head + 1]!.rxMs <= cutoffMs) this.head++;
    if (this.head >= 1024 && this.head * 2 >= this.versions.length) {
      this.versions = this.versions.slice(this.head);
      this.head = 0;
    }
  }

  /** Versions kept (for tests). */
  get size(): number {
    return this.versions.length - this.head;
  }
}

/**
 * A Tape is one past 5m window as an immutable, time-sorted record of what became knowable when: Binance spot
 * prints, Polymarket taker trade prints, the price to beat (known at window start) and Gamma's resolution (known
 * RESOLVE_DELAY_SEC after window end). The bot reads a tape only through `view(asOfMs)`, which returns exactly the
 * events known by asOfMs, so a simulation driven by a TapeClock cannot see the future.
 * The one exception is the fill model (`fillPrints`), which reads the prints after an order's arrival.
 */
import type { Side } from "../domain.js";
import { WINDOW_SEC } from "../edge/settle.js";

export const RESOLVE_DELAY_SEC = 60;

/** Spot value known at `ms`. */
export type SpotPrint = { ms: number; value: number };

/**
 * One taker fill. `sec` is the 1s timestamp the trade happened in; it is known to the bot at `ms` = end of that
 * second. `id` is unique within its tape.
 */
export type TradePrint = { id: number; sec: number; ms: number; outcome: Side; takerSide: "BUY" | "SELL"; price: number; size: number };

export type Resolution = { winner: Side; final: number };

export type TapeData = {
  start: number;
  spot: ReadonlyArray<SpotPrint>;
  prints: ReadonlyArray<Omit<TradePrint, "id" | "ms">>;
  /** TWAP60 at window start, known from `start`. */
  ptb: number;
  resolution: Resolution;
};

export type TapeView = {
  start: number;
  slug: string;
  spot: ReadonlyArray<SpotPrint>;
  prints: ReadonlyArray<TradePrint>;
  ptb: number | null;
  resolution: Resolution | null;
};

/** Prints strictly after `afterMs` up to and including `untilMs`, by the second the trade happened in. */
export type FillWindow = { afterMs: number; untilMs: number };

export const slugOf = (start: number) => `btc-updown-5m-${start}`;

/** Number of leading elements with key(x) <= limit (arrays are sorted by key). */
function countUpTo<T>(xs: ReadonlyArray<T>, key: (x: T) => number, limit: number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(xs[mid]!) <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Tape {
  readonly start: number;
  readonly slug: string;
  readonly #spot: ReadonlyArray<SpotPrint>;
  readonly #prints: ReadonlyArray<TradePrint>;
  readonly #ptb: number;
  readonly #resolution: Resolution;
  readonly #resolvedAtMs: number;

  constructor(d: TapeData, resolveDelaySec = RESOLVE_DELAY_SEC) {
    if (d.start % WINDOW_SEC !== 0) throw new Error(`window start ${d.start} is not a multiple of ${WINDOW_SEC}`);
    this.start = d.start;
    this.slug = slugOf(d.start);
    this.#spot = Object.freeze([...d.spot].sort((a, b) => a.ms - b.ms));
    this.#prints = Object.freeze(
      [...d.prints].sort((a, b) => a.sec - b.sec).map((p, id) => Object.freeze({ ...p, id, ms: (p.sec + 1) * 1000 })),
    );
    this.#ptb = d.ptb;
    this.#resolution = Object.freeze({ ...d.resolution });
    this.#resolvedAtMs = (d.start + WINDOW_SEC + resolveDelaySec) * 1000;
  }

  /** Everything known at asOfMs, and nothing else. */
  view(asOfMs: number): TapeView {
    return {
      start: this.start,
      slug: this.slug,
      spot: this.#spot.slice(0, countUpTo(this.#spot, (s) => s.ms, asOfMs)),
      prints: this.#prints.slice(0, countUpTo(this.#prints, (p) => p.ms, asOfMs)),
      ptb: asOfMs >= this.start * 1000 ? this.#ptb : null,
      resolution: asOfMs >= this.#resolvedAtMs ? this.#resolution : null,
    };
  }

  /** The fill model's only read: prints that happened inside the window. */
  fillPrints(w: FillWindow): ReadonlyArray<TradePrint> {
    return this.#prints.filter((p) => p.sec * 1000 > w.afterMs && p.sec * 1000 <= w.untilMs);
  }
}

/** The virtual now. It only moves forward. */
export class TapeClock {
  #ms: number;
  constructor(startMs: number) {
    this.#ms = startMs;
  }
  now(): number {
    return this.#ms;
  }
  advanceTo(ms: number): void {
    if (ms < this.#ms) throw new Error(`clock cannot go back from ${this.#ms} to ${ms}`);
    this.#ms = ms;
  }
}

/** Tapes by window start; the window containing a time is found by flooring it to the 5m grid. */
export class TapeShelf {
  readonly #byStart: Map<number, Tape>;
  constructor(tapes: Iterable<Tape>) {
    this.#byStart = new Map([...tapes].map((t) => [t.start, t]));
  }
  at(ms: number): Tape | null {
    return this.#byStart.get(Math.floor(ms / 1000 / WINDOW_SEC) * WINDOW_SEC) ?? null;
  }
  bySlug(slug: string): Tape | null {
    return this.#byStart.get(Number(slug.split("-").pop())) ?? null;
  }
  starts(): number[] {
    return [...this.#byStart.keys()].sort((a, b) => a - b);
  }
}

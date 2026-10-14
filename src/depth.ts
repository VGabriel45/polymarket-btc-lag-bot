import type { BookLevel } from "./domain.js";
import { takerFeePerShare } from "./edge/settle.js";

/** Result of taking liquidity level by level: VWAP, the worst level touched, and the per-level taker fee. */
export type Walk = { shares: number; vwap: number; worstPrice: number; notionalUsd: number; feeUsd: number; legs: BookLevel[] };

/** Floor to the 0.01-share order granularity. */
export function floorShares(v: number): number {
  return Math.floor(v * 100 + 1e-6) / 100;
}

/**
 * Walk a book side (best first) while `take(price)` holds, up to `maxShares` and, for buys, up to
 * `maxSpendUsd` of notional plus fee. Returns null when nothing is taken.
 */
export function walkLevels(
  levels: ReadonlyArray<BookLevel>,
  o: { rate: number; take: (price: number) => boolean; maxShares: number; maxSpendUsd?: number },
): Walk | null {
  const legs: BookLevel[] = [];
  let shares = 0, notionalUsd = 0, feeUsd = 0;
  for (const l of levels) {
    if (!(l.size > 0) || !o.take(l.price)) break;
    const perShare = l.price + takerFeePerShare(l.price, o.rate);
    const bySpend = o.maxSpendUsd == null ? Infinity : (o.maxSpendUsd - notionalUsd - feeUsd) / perShare;
    const q = floorShares(Math.min(l.size, o.maxShares - shares, bySpend));
    if (q <= 0) break;
    legs.push({ price: l.price, size: q });
    shares += q;
    notionalUsd += q * l.price;
    feeUsd += q * takerFeePerShare(l.price, o.rate);
    if (q < l.size) break;
  }
  if (!legs.length) return null;
  return { shares: Math.round(shares * 100) / 100, vwap: notionalUsd / shares, worstPrice: legs[legs.length - 1]!.price, notionalUsd, feeUsd, legs };
}

/** The book side left after `legs` were taken from it. */
export function consumeLevels(levels: ReadonlyArray<BookLevel>, legs: ReadonlyArray<BookLevel>): BookLevel[] {
  const taken = new Map<number, number>();
  for (const l of legs) taken.set(l.price, (taken.get(l.price) ?? 0) + l.size);
  return levels
    .map((l) => ({ price: l.price, size: floorShares(l.size - (taken.get(l.price) ?? 0)) }))
    .filter((l) => l.size > 0);
}

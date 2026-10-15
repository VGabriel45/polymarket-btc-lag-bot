/**
 * Does speed matter? Values every resolved signal as if it had filled instantly at the ask seen at decision time,
 * held to settlement, and splits the result by what actually happened at our latency (filled vs missed).
 * If missed signals would have earned clearly more than filled ones, a faster bot captures the difference.
 */
import { takerFeePerShare } from "../edge/settle.js";
import type { Side } from "./signal.js";

export type SpeedSignal = {
  slug: string;
  side: Side;
  decisionAsk: number;
  feeRate?: number;
  fill?: { fill: { status: "FILLED" | "MISSED" } };
};

export type SpeedGroup = { n: number; won: number; perShare: number[] };
export type SpeedSummary = { filled: SpeedGroup; missed: SpeedGroup; unresolved: number };

/** Per-share P&L of buying at the decision ask and holding to the winner. */
export function instantPerShare(s: SpeedSignal, winner: Side): number {
  return (s.side === winner ? 1 : 0) - s.decisionAsk - takerFeePerShare(s.decisionAsk, s.feeRate);
}

export function speedSummary(signals: readonly SpeedSignal[], winner: ReadonlyMap<string, Side>): SpeedSummary {
  const group = (): SpeedGroup => ({ n: 0, won: 0, perShare: [] });
  const out: SpeedSummary = { filled: group(), missed: group(), unresolved: 0 };
  for (const s of signals) {
    const status = s.fill?.fill.status;
    const w = winner.get(s.slug);
    if (!status) continue;
    if (!w) { out.unresolved++; continue; }
    const g = status === "FILLED" ? out.filled : out.missed;
    g.n++;
    if (s.side === w) g.won++;
    g.perShare.push(instantPerShare(s, w));
  }
  return out;
}

const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

/** One log-friendly line, e.g. "SPEED filled 40 (won 18) +0.031/sh at decision ask | missed 12 (won 9) +0.210/sh". */
export function speedLine(s: SpeedSummary): string {
  const g = (name: string, x: SpeedGroup) =>
    `${name} ${x.n} (won ${x.won}) ${x.n ? `${avg(x.perShare) >= 0 ? "+" : ""}${avg(x.perShare).toFixed(3)}/sh` : "-"}`;
  return `SPEED ${g("filled", s.filled)} | ${g("missed", s.missed)} at decision ask, held to settlement; unresolved ${s.unresolved}`;
}

/**
 * Tapes from the recorded history (scripts/research/fetch-history.ts and fetch-trades.ts output), plus the
 * out-of-sample guard against the calibration's train range.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { CalibrationFile } from "../edge/calibration.js";
import { WINDOW_SEC } from "../edge/settle.js";
import { Tape, type TapeData } from "./tape.js";

const PRE_SEC = 600;

type HistRow = { start: number; ptb: number | null; final: number | null; gammaWinner: "UP" | "DOWN" | null; config: string | null; spot1s: number[] };
type TradesRow = { start: number; trades: Array<[number, 0 | 1, 1 | -1, number, number]> };

function readJsonl<T>(dir: string, name: RegExp): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => name.test(f)).sort().flatMap((f) =>
    readFileSync(`${dir}/${f}`, "utf8").split("\n").flatMap((l) => {
      try {
        return l.trim() ? [JSON.parse(l) as T] : [];
      } catch {
        return []; // a line still being appended by a fetcher
      }
    }),
  );
}

export function tapeDataFrom(w: HistRow, t: TradesRow): TapeData | string {
  if (w.config !== "btc-5m-twap-60") return "config";
  if (w.ptb == null || w.final == null || !w.gammaWinner) return "unresolved";
  if (w.spot1s.length !== PRE_SEC + WINDOW_SEC || !w.spot1s.every(Number.isFinite)) return "spot";
  return {
    start: w.start,
    // spot1s[i] is the close of the Binance 1s kline opening at start-600+i, known when that kline closes.
    spot: w.spot1s.map((value, i) => ({ ms: (w.start - PRE_SEC + i + 1) * 1000, value })),
    // Raw prices, unrounded: a fill is never a hair better than the print it came from.
    prints: t.trades.map(([sec, o, sd, price, size]) => ({ sec, outcome: o === 0 ? "UP" : "DOWN", takerSide: sd === 1 ? "BUY" : "SELL", price, size })),
    ptb: w.ptb,
    resolution: { winner: w.gammaWinner, final: w.final },
  };
}

/** Windows that have both a history row and a trades row; the last row per start wins. */
export function loadTapes(dir: string, fromSec: number, toSec: number): { tapes: Tape[]; skipped: Record<string, number> } {
  const hist = new Map(readJsonl<HistRow>(dir, /^windows.*\.jsonl$/).map((w) => [w.start, w]));
  const trades = new Map(readJsonl<TradesRow>(dir, /^trades.*\.jsonl$/).map((t) => [t.start, t]));
  const skipped: Record<string, number> = {};
  const tapes: Tape[] = [];
  for (const start of [...new Set([...hist.keys(), ...trades.keys()])].sort((a, b) => a - b)) {
    if (start < fromSec || start >= toSec) continue;
    const w = hist.get(start), t = trades.get(start);
    const d = !w ? "no_history_row" : !t ? "no_trades_row" : tapeDataFrom(w, t);
    if (typeof d === "string") skipped[d] = (skipped[d] ?? 0) + 1;
    else tapes.push(new Tape(d));
  }
  return { tapes, skipped };
}

/** Train range "A..B (n)" of the calibration, in seconds. */
export function trainRange(cal: Pick<CalibrationFile, "trainWindows">): { fromSec: number; toSec: number } {
  const m = /^(\S+)\.\.(\S+)/.exec(cal.trainWindows);
  const a = m ? Date.parse(m[1]!) : NaN, b = m ? Date.parse(m[2]!) : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error(`cannot parse trainWindows "${cal.trainWindows}"`);
  return { fromSec: a / 1000, toSec: b / 1000 };
}

/** Refuse windows the calibration was fitted on. */
export function assertOutOfSample(starts: ReadonlyArray<number>, train: { fromSec: number; toSec: number }, allowInSample = false): void {
  const bad = starts.filter((s) => s >= train.fromSec && s <= train.toSec);
  if (bad.length && !allowInSample)
    throw new Error(
      `${bad.length} window(s) inside the calibration train range ${new Date(train.fromSec * 1000).toISOString()}..${new Date(train.toSec * 1000).toISOString()} ` +
        `(first ${new Date(bad[0]! * 1000).toISOString()}); move --from past it or pass --allow-in-sample`,
    );
}

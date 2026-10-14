/** Plain-language wording for the lag dashboard. Presentation only. */
import type { BeatSource } from "../edge/beat.js";
import type { Activity, FeedName, ReasonCode } from "../lag/snapshot.js";
import { signedUsd } from "./panels.js";

export { signedUsd };

export const REASON_TEXT: Record<ReasonCode, string> = {
  SIGNAL: "Gap is big enough: placing a bet",
  BELOW_THETA: "Gap too small, waiting",
  WINDOW_CAP: "Already traded this window",
  NO_BEAT: "Waiting for the window's starting price",
  BOOK_NOT_TWO_SIDED: "Market already decided",
  OUT_OF_TIME_RANGE: "Too early or too late in the window to bet",
  CHAINLINK_STALE: "Chainlink price is stale, not betting",
  BINANCE_STALE: "Binance price is stale, not betting",
  NO_BASIS: "Learning the Binance vs Chainlink price offset",
  NO_SIGMA: "Measuring how much Bitcoin moves (about a minute)",
  NO_DECISION: "No fresh Binance price yet",
};

export const BEAT_SOURCE_TEXT: Record<BeatSource, string> = {
  gamma_price_to_beat: "from Polymarket",
  prev_window_final_price: "previous window's close",
  rtds_twap_at_start: "Chainlink at window start",
};

export const FEED_LABEL: Record<FeedName, string> = { binance: "Binance", chainlink: "Chainlink", book: "Polymarket book" };

export const usd = (v: number, d = 2) => `$${v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
export const pct = (p: number) => `${Math.round(p * 100)}%`;
export const signed = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
export const hhmmss = (ms: number) => new Date(ms).toISOString().slice(11, 19);
export const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
export const windowLabel = (slugOrId: string) => hhmm(Number(slugOrId.split("#")[0]!.split("-").pop()) * 1000);

export function ageText(ms: number | null): string {
  if (ms == null) return "never";
  return ms < 1000 ? `${ms.toFixed(0)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m`;
}

export function durationText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m${String(r).padStart(2, "0")}s`;
}

export function missedWhy(a: Extract<Activity, { kind: "MISSED" }>): string {
  if (a.reason === "NO_BOOK") return "no order book when our order arrived";
  if (a.arrivalAsk == null) return "no sellers left when our order arrived";
  if (a.arrivalAsk > a.limit) return `price moved from ${a.decisionAsk.toFixed(2)} to ${a.arrivalAsk.toFixed(2)} before our order arrived`;
  return `nothing for sale at or under ${a.limit.toFixed(2)}`;
}

export type Tone = "good" | "bad" | "info" | "quiet";

export function activityText(a: Activity): { tag: string; text: string; tone: Tone } {
  switch (a.kind) {
    case "SIGNAL":
      return { tag: "SIGNAL", text: `bet ${a.side} (${windowLabel(a.id)}) · gap ${signed(a.gap, 2)} · price ${a.ask.toFixed(2)}`, tone: "info" };
    case "FILLED":
      return {
        tag: "FILLED", tone: "good",
        text: `${a.side} ${a.shares.toFixed(1)} shares @ ${a.avgPrice.toFixed(3)} = ${usd(a.costUsd)}${a.partial ? " (partial)" : ""}`,
      };
    case "MISSED":
      return { tag: "MISSED", text: `${a.side}: ${missedWhy(a)}`, tone: "bad" };
    case "SETTLE":
      return { tag: "SETTLE", text: `${a.side} (${windowLabel(a.id)}) ${a.won ? "won" : "lost"} ${signedUsd(a.pnlUsd)}`, tone: a.won ? "good" : "bad" };
    case "FEED":
      return { tag: "FEED", text: `${a.feed}: ${a.text}`, tone: "quiet" };
  }
}

/** A bar from -range to +range: ┃ at ±theta, │ at zero, ● at the gap (pinned to the ends when beyond). */
export function gapMeter(gap: number | null, theta: number, width: number, range = 0.5): string {
  const w = Math.max(11, Math.floor(width) | 1);
  const at = (x: number) => Math.round(((Math.max(-range, Math.min(range, x)) + range) / (2 * range)) * (w - 1));
  const cells = Array.from({ length: w }, () => "─");
  const zero = at(0);
  if (gap != null) {
    const g = at(gap);
    for (let i = Math.min(g, zero); i <= Math.max(g, zero); i++) cells[i] = "━";
  }
  cells[at(-theta)] = "┃";
  cells[at(theta)] = "┃";
  cells[zero] = "│";
  if (gap != null) cells[at(gap)] = "●";
  return cells.join("");
}

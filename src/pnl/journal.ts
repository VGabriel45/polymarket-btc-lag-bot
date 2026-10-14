import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { IsoTime, OpenPosition, Side, TradeAction } from "../domain.js";
import type { JevFeatures } from "../adapters/jev/questions.js";

/** Why an entry was taken: the exact inputs to the gate. */
export type EntryContext = {
  state: Record<string, unknown>;
  fairPUp: number;
  midUp: number;
  pFinalUp: number;
  usedJev: boolean;
  jev: JevFeatures | null;
  beatSource: string;
};

export type TradeJournalEntry = {
  kind: "entry" | "settle";
  at: IsoTime;
  slug: string;
  side: Side;
  size: number;
  entryPrice: number;
  feeUsd: number;
  mode: "dry-run" | "live";
  winner?: Side;
  pnlUsd?: number;
  context?: EntryContext;
};

let chain: Promise<void> = Promise.resolve();
function appendLine(path: string, obj: unknown): void {
  chain = chain
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, `${JSON.stringify(obj)}\n`, "utf8");
    })
    .catch(() => {
      /* a missed log line must not stop the tick */
    });
}
export function flushJournals(): Promise<void> {
  return chain;
}

export function appendTradeJournal(e: TradeJournalEntry, pnlPath: string): void {
  appendLine(resolve(dirname(resolve(pnlPath)), "trades-v2.jsonl"), e);
}

export type DecisionLogEntry = {
  tickId: number;
  at: IsoTime;
  phase: string;
  slug: string | null;
  secondsRemaining: number | null;
  mode: "dry-run" | "live";
  position: OpenPosition | { kind: "flat" };
  action: TradeAction;
  fairPUp: number | null;
  midUp: number | null;
  pFinalUp: number | null;
  jev: JevFeatures | null;
  beat: number | null;
  beatSource: string | null;
  state: Record<string, unknown> | null;
  book: { upBid: number | null; upAsk: number | null; downBid: number | null; downAsk: number | null } | null;
};

export function appendDecisionLog(e: DecisionLogEntry, pnlPath: string): void {
  appendLine(resolve(dirname(resolve(pnlPath)), "decisions-v2.jsonl"), e);
}

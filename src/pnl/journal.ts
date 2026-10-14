import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Fill, IsoTime, LotId, OpenLot, Plan, Side } from "../domain.js";
import type { JevFeatures } from "../adapters/jev/questions.js";

/** Why a trade was taken: the exact inputs to the planner, and the planned edge per share. */
export type DecisionContext = {
  state: Record<string, unknown>;
  fairPUp: number;
  midUp: number;
  pFinalUp: number;
  ev: number;
  usedJev: boolean;
  jev: JevFeatures | null;
  beatSource: string;
};

type JournalBase = { at: IsoTime; lotId: LotId; slug: string; side: Side; shares: number; price: number; feeUsd: number; mode: "dry-run" | "live" };

/** trades-v2.jsonl: one line per fill (entry, early exit) and per lot settled at resolution. */
export type TradeJournalEntry =
  | (JournalBase & { kind: "entry"; context: DecisionContext })
  | (JournalBase & { kind: "exit"; entryPrice: number; pnlUsd: number; context: DecisionContext })
  | (JournalBase & { kind: "settle"; entryPrice: number; pnlUsd: number; winner: Side; context: null });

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

/** decisions-v2.jsonl: one line per tick. */
export type DecisionLogEntry = {
  tickId: number;
  at: IsoTime;
  phase: string;
  slug: string | null;
  secondsRemaining: number | null;
  mode: "dry-run" | "live";
  plan: Plan;
  fills: ReadonlyArray<{ kind: "OPEN" | "CLOSE"; lotId: LotId; side: Side; fill: Fill }>;
  openLots: ReadonlyArray<OpenLot>;
  cashUsd: number;
  equityUsd: number;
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

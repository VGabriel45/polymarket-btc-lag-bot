import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  FactsForJev,
  IsoTime,
  JudgeOpinion,
  Side,
} from "../domain.js";

export type TradeJournalEntry = {
  id: string;
  openedAt: IsoTime;
  closedAt: IsoTime;
  slug: string;
  side: Side;
  entryPrice: number;
  exitPrice: number;
  size: number;
  pnlUsd: number;
  outcome: "win" | "loss" | "scratch";
  closeReason: string;
  mode: "dry-run" | "live";
  /** Jev's call at the moment of entry. */
  decision: {
    side: Side;
    confidence: number;
    stance: string | null;
    probs: { UP: number; DOWN: number } | null;
    why: string;
  };
  /** Compact facts Jev saw when it chose to enter. */
  context: FactsForJev;
};

function journalPath(pnlPath: string): string {
  const dir = dirname(resolve(pnlPath));
  return resolve(dir, "trades.jsonl");
}

export async function appendTradeJournal(
  entry: TradeJournalEntry,
  pnlPath: string,
): Promise<void> {
  const path = journalPath(pnlPath);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
}

export function tradeOutcome(pnlUsd: number): "win" | "loss" | "scratch" {
  if (pnlUsd > 0.005) return "win";
  if (pnlUsd < -0.005) return "loss";
  return "scratch";
}

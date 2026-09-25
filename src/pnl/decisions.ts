import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  FactsForJev,
  IsoTime,
  JudgeOpinion,
  Side,
  TradeAction,
} from "../domain.js";

/**
 * One line per tick, including WAIT. Closed trades stay in trades.jsonl;
 * this is the full behaviour log used to see what the bot refused.
 */
export type DecisionLogEntry = {
  tickId: number;
  at: IsoTime;
  phase: string;
  slug: string | null;
  secondsRemaining: number | null;
  mode: "dry-run" | "live";
  /** Position after this tick's order, so a failed fill stays flat. */
  position:
    | { kind: "flat" }
    | {
        kind: "open";
        side: Side;
        size: number;
        entryPrice: number;
        slug: string;
        openedAt: IsoTime;
      };
  unrealizedPnLUsd: number | null;
  action: TradeAction;
  jev: {
    side: JudgeOpinion["side"];
    confidence: number;
    stance: string | null;
    probs: { UP: number; DOWN: number } | null;
  } | null;
  /** Facts passed to Jev. Null when the tick waited before a briefing existed. */
  context: FactsForJev | null;
};

function decisionsPath(pnlPath: string): string {
  return resolve(dirname(resolve(pnlPath)), "decisions.jsonl");
}

let chain: Promise<void> = Promise.resolve();

export function appendDecisionLog(
  entry: DecisionLogEntry,
  pnlPath: string,
): void {
  const path = decisionsPath(pnlPath);
  chain = chain
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
    })
    .catch(() => {
      /* a missed log line must not stop the tick */
    });
}

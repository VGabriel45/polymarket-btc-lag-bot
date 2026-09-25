import { mkdir, appendFile, readFile, access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { PnLRecord, PnLSummary } from "../domain.js";

/** v2 ledger (fee-inclusive, resolution-settled); the old data/pnl.jsonl is left untouched. */
const DEFAULT_PATH = "data/pnl-v2.jsonl";

export function defaultPnLPath(): string {
  return resolve(DEFAULT_PATH);
}

export async function appendPnL(
  record: PnLRecord,
  path: string = defaultPnLPath(),
): Promise<void> {
  const abs = resolve(path);
  await mkdir(dirname(abs), { recursive: true });
  await appendFile(abs, `${JSON.stringify(record)}\n`, "utf8");
}

export async function readRecords(
  path: string = defaultPnLPath(),
): Promise<PnLRecord[]> {
  const abs = resolve(path);
  try {
    await access(abs);
  } catch {
    return [];
  }
  const raw = await readFile(abs, "utf8");
  const out: PnLRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as PnLRecord);
    } catch {
      // skip corrupt lines
    }
  }
  return out;
}

export async function readSummary(
  path: string = defaultPnLPath(),
): Promise<PnLSummary> {
  const records = await readRecords(path);
  const cumulativeUsd = records.reduce((s, r) => s + r.pnlUsd, 0);
  return {
    count: records.length,
    cumulativeUsd,
    last: records.length > 0 ? records[records.length - 1]! : null,
  };
}

/** Realized PnL at resolution: winning shares pay $1, losing $0; entry cost and the taker fee are subtracted. */
export function settlementPnlUsd(pos: { side: string; size: number; entryPrice: number; feeUsd: number }, winner: string): number {
  const payout = pos.side === winner ? 1 : 0;
  return pos.size * (payout - pos.entryPrice) - pos.feeUsd;
}

/** Mark an unresolved position to best bid (fallback mid), net of the fee already paid. */
export function markUnrealizedUsd(
  position: { kind: "flat" } | { kind: "open"; side: string; size: number; entryPrice: number; feeUsd: number },
  market: { bySide: Record<string, { bestBid: number | null; mid: number }> } | null,
): number | null {
  if (position.kind !== "open" || !market) return null;
  const q = market.bySide[position.side];
  if (!q) return null;
  const mark = q.bestBid != null && Math.abs(q.bestBid - q.mid) <= 0.25 ? q.bestBid : q.mid;
  return position.size * (mark - position.entryPrice) - position.feeUsd;
}

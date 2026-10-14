import { mkdir, appendFile, readFile, access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { PnLRecord } from "../domain.js";

/** v2 ledger (fee-inclusive): one line per closed lot slice, sold early or settled at Gamma resolution. */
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

/** Ledger lines of the lot model. Corrupt lines and single-position lines (no lot id) are skipped. */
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
      const r = JSON.parse(t) as Partial<PnLRecord>;
      if (typeof r.id === "string" && typeof r.pnlUsd === "number" && typeof r.closedAt === "string") out.push(r as PnLRecord);
    } catch {
      // skip corrupt lines
    }
  }
  return out;
}

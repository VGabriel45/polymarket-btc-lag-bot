import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { OpenPosition } from "../domain.js";

/**
 * Durable state that must survive a restart: unresolved positions and the windows already attempted
 * (so a crash between "order sent" and "fill recorded" can never cause a second buy in the same window).
 */
export type PositionsFile = { open: OpenPosition[]; attempted: string[] };

export function positionsPath(pnlPath: string): string {
  return resolve(dirname(resolve(pnlPath)), "positions.json");
}

export function loadPositions(path: string): PositionsFile {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<PositionsFile>;
    return { open: Array.isArray(j.open) ? j.open : [], attempted: Array.isArray(j.attempted) ? j.attempted : [] };
  } catch {
    return { open: [], attempted: [] };
  }
}

/** Atomic write (tmp + rename). Keeps only the last 500 attempted keys. */
export function savePositions(path: string, f: PositionsFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ open: f.open, attempted: f.attempted.slice(-500) }, null, 1));
  renameSync(tmp, path);
}

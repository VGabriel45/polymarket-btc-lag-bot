import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Book } from "../domain.js";
import { emptyBook } from "../book.js";

/**
 * The session's Book must survive a restart: open lots (awaiting a close or Gamma resolution), the last lot
 * number used per window, and the orders sent but not yet recorded. Those are written before an order is sent,
 * so a crash between "sent" and "recorded" can never send the same lot id twice.
 */
export function positionsPath(pnlPath: string): string {
  return resolve(dirname(resolve(pnlPath)), "positions.json");
}

export function loadBook(path: string): Book {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return emptyBook();
  }
  const j = JSON.parse(raw) as Partial<Book> & { open?: unknown[] };
  if (Array.isArray(j.open) && j.open.length)
    throw new Error(`${path} holds open positions in the old single-position format; settle or move it before starting`);
  return {
    lots: Array.isArray(j.lots) ? j.lots : [],
    seq: j.seq && typeof j.seq === "object" ? j.seq : {},
    inDoubt: Array.isArray(j.inDoubt) ? j.inDoubt : [],
  };
}

/** Atomic write (tmp + rename). */
export function saveBook(path: string, book: Book): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(book, null, 1));
  renameSync(tmp, path);
}

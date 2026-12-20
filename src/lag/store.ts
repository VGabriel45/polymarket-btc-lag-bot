/**
 * Durable paper state under LAG_OUT. positions.json (atomic tmp+rename) holds per-window entry counts, open paper
 * positions and the windows still waiting for Gamma's resolution. A window's entry count is written before its
 * fill is priced, so a crash can never re-enter that window. Settlement is idempotent: a position whose id is
 * already in ledger.jsonl is dropped without a second ledger row, which covers a crash between the ledger append
 * and the positions write.
 */
import { appendFileSync, createWriteStream, mkdirSync, readFileSync, renameSync, writeFileSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { startSecOfSlug, windowSecOfSlug } from "./gamma.js";
import type { Side } from "./signal.js";

export type Position = {
  id: string;
  slug: string;
  side: Side;
  tokenId: string;
  shares: number;
  avgPrice: number;
  costUsd: number;
  feeUsd: number;
  openedAtMs: number;
  signalId: string;
  /** Where the bot ran when it placed this bet (e.g. "SE"), so merged histories stay separable. */
  site?: string;
  /** Bot's UP chance minus Polymarket's UP price when the bet was decided (bets before this field: see the signal). */
  gap?: number;
  /** Live bets: the market's condition (to redeem a win) and the CLOB order. */
  conditionId?: string;
  orderId?: string;
  /** The market's win chance for this bet when its window closed (last price seen while it traded), saved so the
   * verdict and the sizing rule survive a restart in the minutes before Gamma's resolution. */
  closeWinChance?: number;
  /** Live bet found by reconciling an order with an unknown result: cost is shares x limit, an upper bound. */
  costEstimated?: boolean;
};

/** Live rows keep their token, to tell from the wallet whether a win was already cashed in. */
export type LedgerRow = Omit<Position, "tokenId"> & {
  tokenId?: string;
  winner: Side;
  payoutUsd: number;
  pnlUsd: number;
  pnlPerShare: number;
  settledAtMs: number;
};

export type Outcome = { slug: string; winner: Side; priceToBeat: number | null; finalPrice: number | null; atMs: number };

type PositionsFile = { entered: Record<string, number>; open: Position[]; awaiting: string[] };

const readLines = <T>(path: string): T[] => {
  let raw = "";
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  return raw.split("\n").flatMap((l) => {
    if (!l.trim()) return [];
    try { return [JSON.parse(l) as T]; } catch { return []; }
  });
};

export const windowEndMs = (slug: string) => (startSecOfSlug(slug) + windowSecOfSlug(slug)) * 1000;

export class LagStore {
  private state: PositionsFile;
  private readonly ledger: LedgerRow[];
  private readonly outcomes = new Set<string>();
  private events: WriteStream | null = null;

  constructor(readonly dir: string, private readonly record = true) {
    mkdirSync(dir, { recursive: true });
    let s: Partial<PositionsFile> = {};
    try { s = JSON.parse(readFileSync(this.path("positions.json"), "utf8")) as Partial<PositionsFile>; } catch { /* first run */ }
    this.state = { entered: s.entered ?? {}, open: s.open ?? [], awaiting: s.awaiting ?? [] };
    this.ledger = readLines<LedgerRow>(this.path("ledger.jsonl"));
    for (const o of readLines<Outcome>(this.path("outcomes.jsonl"))) this.outcomes.add(o.slug);
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private persist(): void {
    const p = this.path("positions.json");
    writeFileSync(`${p}.tmp`, JSON.stringify(this.state, null, 1));
    renameSync(`${p}.tmp`, p);
  }

  entered(slug: string): number {
    return this.state.entered[slug] ?? 0;
  }

  /** Count a signal against its window and wait for the window's resolution; durable before the fill is priced. */
  enter(slug: string): void {
    this.state.entered[slug] = this.entered(slug) + 1;
    if (!this.state.awaiting.includes(slug)) this.state.awaiting.push(slug);
    const keep = new Set([...this.state.awaiting, ...Object.keys(this.state.entered).sort().slice(-50)]);
    for (const k of Object.keys(this.state.entered)) if (!keep.has(k)) delete this.state.entered[k];
    this.persist();
  }

  addPosition(p: Position): void {
    if (this.state.open.some((o) => o.id === p.id) || this.ledger.some((r) => r.id === p.id)) return;
    this.state.open.push(p);
    this.persist();
  }

  /** Correct an open position, e.g. its shares after reading the wallet's token balance. */
  updatePosition(id: string, patch: Partial<Omit<Position, "id">>): void {
    const i = this.state.open.findIndex((p) => p.id === id);
    if (i < 0) return;
    this.state.open[i] = { ...this.state.open[i]!, ...patch };
    this.persist();
  }

  open(): readonly Position[] {
    return this.state.open;
  }

  awaiting(): readonly string[] {
    return this.state.awaiting;
  }

  ledgerRows(): readonly LedgerRow[] {
    return this.ledger;
  }

  /** Settle every open position of `slug` at Gamma's winner; returns the new ledger rows (none on a repeat). */
  settle(o: Outcome): LedgerRow[] {
    const rows: LedgerRow[] = [];
    for (const p of this.state.open.filter((x) => x.slug === o.slug)) {
      if (this.ledger.some((r) => r.id === p.id)) continue;
      const payoutUsd = p.side === o.winner ? p.shares : 0;
      const { tokenId, ...rest } = p;
      const row: LedgerRow = {
        ...rest, ...(p.conditionId ? { tokenId } : {}), winner: o.winner, payoutUsd, pnlUsd: payoutUsd - p.costUsd, pnlPerShare: (payoutUsd - p.costUsd) / p.shares, settledAtMs: o.atMs,
      };
      appendFileSync(this.path("ledger.jsonl"), `${JSON.stringify(row)}\n`);
      this.ledger.push(row);
      rows.push(row);
    }
    if (!this.outcomes.has(o.slug)) {
      appendFileSync(this.path("outcomes.jsonl"), `${JSON.stringify(o)}\n`);
      this.outcomes.add(o.slug);
    }
    this.state.open = this.state.open.filter((x) => x.slug !== o.slug);
    this.state.awaiting = this.state.awaiting.filter((s) => s !== o.slug);
    this.persist();
    return rows;
  }

  outcomeRows(): Outcome[] {
    return readLines<Outcome>(this.path("outcomes.jsonl"));
  }

  /** Completed and interrupted signal records from earlier runs. */
  signalRows<T>(): T[] {
    return readLines<T>(this.path("signals.jsonl"));
  }

  appendSignal(row: unknown): void {
    appendFileSync(this.path("signals.jsonl"), `${JSON.stringify(row)}\n`);
  }

  /** The recorder: high-rate rows go through one buffered append stream. */
  event(row: unknown): void {
    if (!this.record) return;
    this.events ??= createWriteStream(this.path("events.jsonl"), { flags: "a" });
    this.events.write(`${JSON.stringify(row)}\n`);
  }

  async close(): Promise<void> {
    const ev = this.events;
    this.events = null;
    if (ev) await new Promise<void>((r) => ev.end(r));
  }
}

export type Resolver = (slug: string) => Promise<Omit<Outcome, "atMs"> | null>;

/** Settle every awaited window that has ended and resolved; unresolved or failing lookups are retried next call. */
export async function settleDue(store: LagStore, nowMs: number, resolve: Resolver, graceMs = 5_000): Promise<LedgerRow[]> {
  const out: LedgerRow[] = [];
  for (const slug of [...store.awaiting()]) {
    if (nowMs < windowEndMs(slug) + graceMs) continue;
    const r = await resolve(slug).catch(() => null);
    if (r) out.push(...store.settle({ ...r, atMs: nowMs }));
  }
  return out;
}

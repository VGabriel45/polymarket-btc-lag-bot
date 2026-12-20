/**
 * The live account's order desk: runs the kill switches, sends the real order, books the fill into the account's
 * LagStore, and afterwards checks everything against the wallet (unknown orders, share counts, cash, redeeming wins).
 *
 * Durable state sits next to the account's positions in live.json. An order is written there as "in doubt" before it is
 * sent and removed once Polymarket answers, so a crash or timeout mid-send is never re-sent: it is settled later by
 * reading the token balance. A halt is the file HALT in the same folder (its text is the reason); it stays until a person
 * deletes it, and every switch can be pulled by hand with `echo reason > HALT`.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { takerFeePerShare } from "../edge/settle.js";
import { liveGate, utcDay, type LiveLimits } from "./guard.js";
import type { Side } from "./signal.js";
import { windowEndMs, type LagStore, type LedgerRow, type Position } from "./store.js";
import { withDeadlines, type Trader } from "./trader.js";

export type LiveMode = "dry" | "on";

export type LiveOrder = {
  id: string; slug: string; side: Side; tokenId: string; conditionId: string;
  limit: number; tick: number; feeRate: number; gap: number; signalId: string;
  /** Dollars to spend before the fee, from the same sizing rule as the paper strategy. */
  stakeUsd: number;
};

export type LiveResult =
  | { kind: "SKIPPED"; reason: string }
  | { kind: "HALTED"; reason: string }
  | { kind: "FILLED"; position: Position; sentMs: number; ackMs: number; signMs: number; postMs: number }
  | { kind: "NO_FILL"; reason: string; sentMs: number; ackMs: number; signMs: number; postMs: number }
  | { kind: "DRY"; sentMs: number; ackMs: number }
  | { kind: "UNKNOWN"; error: string; sentMs: number };

export type LiveStatus = {
  mode: LiveMode; halt: string | null; cashUsd: number | null; expectedCashUsd: number | null;
  equityUsd: number | null; inDoubt: number; redeemQueue: number; ordersToday: number; errorStreak: number;
};

/** A bet the paper rule sized under Polymarket's $1 minimum: not placed, but its result still counts for sizing. */
export type SizingSkip = { id: string; slug: string; side: Side; tokenId: string; atMs: number };

type InDoubt = LiveOrder & { sharesBefore: number; sentMs: number };

type DeskState = {
  /** Losses and errors count from here: live start, or the moment a halt was cleared. */
  since: number;
  /** A HALT file was present at the last look; its disappearance is a clear. */
  halted: boolean;
  ordersByDay: Record<string, number>;
  errorStreak: number;
  inDoubt: InDoubt[];
  /** Fills whose share count is still to be checked against the wallet. */
  unconfirmed: { id: string; tokenId: string; sharesBefore: number; atMs: number }[];
  /** Won bets to cash in. tokenId is missing only on wins queued before it was recorded. */
  redeem: { conditionId: string; tokenId?: string; slug?: string; payoutUsd: number; tries: number }[];
  /** Wallet cash the ledger implies; null until the next balance read sets the baseline. */
  expectedCashUsd: number | null;
  /** When expectedCashUsd was last set from a wallet read: payouts Polymarket made before then are already in it. */
  baselineAtMs: number;
  driftStrikes: number;
  sizingSkips: SizingSkip[];
};

/** Orders older than this with no answer are settled from the token balance. */
export const IN_DOUBT_AFTER_MS = 15_000;
/** Fills are checked against the token balance once on-chain settlement has surely happened. */
export const CONFIRM_AFTER_MS = 30_000;
/** How soon after a window ends Polymarket has paid its winners into the wallet (seen: under a minute). */
export const PAID_WITHIN_MS = 120_000;
/** An order-error halt (the exchange refusing or failing orders) lifts itself after this long; a person's HALT never does. */
export const AUTO_HALT_MS = 10 * 60_000;
/** Keep-alive request on the order connection. */
export const PING_EVERY_MS = 15_000;

export type DeskOpts = { mode: LiveMode; now: () => number; log: (line: string) => void };

export class LiveDesk {
  private state: DeskState;
  private cash: number | null = null;
  private ticking = false;
  /** Tokens to warm once the trader has logged in; null after that, when warming happens at once. */
  private warmLater: string[] | null = [];

  private readonly trader: Trader;

  constructor(private readonly store: LagStore, trader: Trader, readonly limits: LiveLimits, private readonly opts: DeskOpts) {
    this.trader = withDeadlines(trader);
    let s: Partial<DeskState> = {};
    try { s = JSON.parse(readFileSync(this.path("live.json"), "utf8")) as Partial<DeskState>; } catch { /* first run */ }
    this.state = {
      since: s.since ?? opts.now(), halted: s.halted ?? false, ordersByDay: s.ordersByDay ?? {}, errorStreak: s.errorStreak ?? 0,
      inDoubt: s.inDoubt ?? [], unconfirmed: s.unconfirmed ?? [], redeem: s.redeem ?? [],
      expectedCashUsd: s.expectedCashUsd ?? null, baselineAtMs: s.baselineAtMs ?? 0, driftStrikes: s.driftStrikes ?? 0, sizingSkips: s.sizingSkips ?? [],
    };
    this.persist();
  }

  private path(name: string): string {
    return join(this.store.dir, name);
  }

  private persist(): void {
    const keep = Object.keys(this.state.ordersByDay).sort().slice(-7);
    this.state.ordersByDay = Object.fromEntries(keep.map((d) => [d, this.state.ordersByDay[d]!]));
    const p = this.path("live.json");
    writeFileSync(`${p}.tmp`, JSON.stringify(this.state, null, 1));
    renameSync(`${p}.tmp`, p);
  }

  private log(line: string): void {
    this.opts.log(`[live] ${line}`);
  }

  private haltFile(): string | null {
    const p = this.path("HALT");
    if (!existsSync(p)) return null;
    try { return readFileSync(p, "utf8").trim() || "manual"; } catch { return "manual"; }
  }

  /** The current halt, noticing a HALT file that was deleted (a clear) or added by hand. */
  private syncHalt(): string | null {
    let h = this.haltFile();
    const auto = h == null ? null : /^AUTO (.*) \((\d{4}-[^)]+)\)$/.exec(h);
    if (auto && this.opts.now() - Date.parse(auto[2]!) >= AUTO_HALT_MS) {
      try { unlinkSync(this.path("HALT")); } catch { /* already gone */ }
      this.log(`auto halt expired after ${AUTO_HALT_MS / 60_000} min (${auto[1]})`);
      h = null;
    }
    if (h == null && this.state.halted) {
      Object.assign(this.state, { halted: false, since: this.opts.now(), errorStreak: 0, expectedCashUsd: null, driftStrikes: 0 });
      this.persist();
      this.log("HALT cleared: trading resumes; losses and errors count from now");
    } else if (h != null && !this.state.halted) {
      this.state.halted = true;
      this.persist();
      this.log(`HALT: ${h}`);
    }
    return h;
  }

  private raiseHalt(reason: string, auto = false): void {
    writeFileSync(this.path("HALT"), `${auto ? "AUTO " : ""}${reason} (${new Date(this.opts.now()).toISOString()})\n`);
    this.syncHalt();
  }

  /** Connect and read the wallet; a failure halts live trading (paper strategies keep running). */
  async start(): Promise<void> {
    try {
      await this.trader.start();
    } catch (e) {
      this.raiseHalt(`trader start failed: ${errText(e)}`);
      return;
    }
    this.log(`started in ${this.opts.mode} mode`);
    const later = this.warmLater ?? [];
    this.warmLater = null;
    if (later.length) await this.warm(later);
    // Orders come minutes apart; without traffic the connection closes and each order would pay a new handshake.
    setInterval(() => void this.trader.ping().catch(() => {}), PING_EVERY_MS).unref();
    await this.tick();
  }

  async warm(tokenIds: string[]): Promise<void> {
    // Windows load before the login finishes; warming then would fail and the first order would fetch instead.
    if (this.warmLater) { this.warmLater.push(...tokenIds); return; }
    try { await this.trader.warm(tokenIds); } catch (e) { this.log(`warm failed: ${errText(e)}`); }
  }

  private ordersToday(): number {
    return this.state.ordersByDay[utcDay(this.opts.now())] ?? 0;
  }

  /** Bets skipped for being under $1, oldest first: the sizing rule counts their results as if placed. */
  sizingSkips(): readonly SizingSkip[] {
    return this.state.sizingSkips;
  }

  /** Wallet cash as last read, minus fills since. */
  cashUsd(): number | null {
    return this.cash;
  }

  /** What the account is worth, the live counterpart of the paper balance (start + settled P&L): cash, open bets at
   * cost, and won bets waiting to be redeemed. Null until the wallet has been read. */
  equityUsd(): number | null {
    if (this.cash == null) return null;
    return this.cash + this.store.open().reduce((s, p) => s + p.costUsd, 0) + this.state.redeem.reduce((s, q) => s + q.payoutUsd, 0);
  }

  private sharesHeld(tokenId: string): number {
    return this.store.open().filter((p) => p.tokenId === tokenId).reduce((s, p) => s + p.shares, 0);
  }

  async place(o: LiveOrder, geoBlocked: boolean | null): Promise<LiveResult> {
    const nowMs = this.opts.now();
    const gate = liveGate({
      nowMs, halt: this.syncHalt(), since: this.state.since, geoBlocked, cashUsd: this.cash, equityUsd: this.equityUsd(),
      stakeUsd: o.stakeUsd, ledger: this.store.ledgerRows(),
      openCostUsd: this.store.open().reduce((s, p) => s + p.costUsd, 0) + this.state.inDoubt.reduce((s, d) => s + d.stakeUsd, 0),
      ordersToday: this.ordersToday(), errorStreak: this.state.errorStreak,
    }, this.limits);
    if (gate.kind === "halt") {
      this.raiseHalt(gate.reason, /order errors/.test(gate.reason));
      return { kind: "HALTED", reason: gate.reason };
    }
    if (gate.kind === "skip") {
      if (gate.reason === "BELOW_MIN_ORDER") {
        this.state.sizingSkips = [...this.state.sizingSkips, { id: o.id, slug: o.slug, side: o.side, tokenId: o.tokenId, atMs: nowMs }].slice(-200);
        this.persist();
      }
      return { kind: "SKIPPED", reason: gate.reason };
    }

    const stakeUsd = o.stakeUsd;
    const pending: InDoubt = { ...o, sharesBefore: this.sharesHeld(o.tokenId), sentMs: nowMs };
    const day = utcDay(nowMs);
    this.state.ordersByDay[day] = (this.state.ordersByDay[day] ?? 0) + 1;
    this.state.inDoubt.push(pending);
    this.persist();

    let r;
    try {
      r = await this.trader.buy({ tokenId: o.tokenId, stakeUsd, limit: o.limit, tick: o.tick });
    } catch (e) {
      this.state.errorStreak++;
      this.persist();
      this.log(`${o.id} UNKNOWN result (${errText(e)}); will settle from the token balance`);
      return { kind: "UNKNOWN", error: errText(e), sentMs: nowMs };
    }
    const ackMs = this.opts.now();
    this.state.inDoubt = this.state.inDoubt.filter((d) => d.id !== o.id);
    if (r.status === "DRY") {
      this.state.errorStreak = 0;
      this.persist();
      return { kind: "DRY", sentMs: nowMs, ackMs };
    }
    if (r.status === "NO_FILL") {
      this.persist();
      return { kind: "NO_FILL", reason: r.reason, sentMs: nowMs, ackMs, signMs: r.signMs, postMs: r.postMs };
    }
    this.state.errorStreak = 0;
    const avgPrice = r.usd / r.shares;
    const feeUsd = r.shares * takerFeePerShare(avgPrice, o.feeRate);
    const position = this.book(o, { shares: r.shares, avgPrice, costUsd: r.usd + feeUsd, feeUsd, openedAtMs: ackMs, orderId: r.orderId });
    this.state.unconfirmed.push({ id: o.id, tokenId: o.tokenId, sharesBefore: pending.sharesBefore, atMs: ackMs });
    this.persist();
    return { kind: "FILLED", position, sentMs: nowMs, ackMs, signMs: r.signMs, postMs: r.postMs };
  }

  private book(o: LiveOrder, f: Pick<Position, "shares" | "avgPrice" | "costUsd" | "feeUsd" | "openedAtMs"> & Partial<Position>): Position {
    const position: Position = {
      id: o.id, slug: o.slug, side: o.side, tokenId: o.tokenId, signalId: o.signalId, gap: o.gap, conditionId: o.conditionId, ...f,
    };
    this.store.addPosition(position);
    if (this.cash != null) this.cash -= position.costUsd;
    if (this.state.expectedCashUsd != null) this.state.expectedCashUsd -= position.costUsd;
    return position;
  }

  /** Winning live bets are queued for redemption: until then their payout is shares, not cash. */
  onSettled(rows: readonly LedgerRow[]): void {
    for (const r of rows) {
      if (!(r.payoutUsd > 0) || !r.conditionId) continue;
      const q = this.state.redeem.find((x) => x.conditionId === r.conditionId);
      if (q) q.payoutUsd += r.payoutUsd;
      else this.state.redeem.push({ conditionId: r.conditionId, ...(r.tokenId ? { tokenId: r.tokenId } : {}), slug: r.slug, payoutUsd: r.payoutUsd, tries: 0 });
    }
    this.persist();
  }

  /** Once a minute: settle unknown orders, check share counts, redeem wins, read the wallet and compare. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.syncHalt();
      await this.settleInDoubt();
      await this.confirmShares();
      if (this.opts.mode === "on") await this.redeemWins();
      await this.checkCash();
    } finally {
      this.ticking = false;
    }
  }

  private async settleInDoubt(): Promise<void> {
    for (const d of [...this.state.inDoubt]) {
      if (this.opts.now() - d.sentMs < IN_DOUBT_AFTER_MS) continue;
      let held: number;
      try { held = await this.trader.sharesOf(d.tokenId); } catch { continue; }
      const shares = +(held - d.sharesBefore).toFixed(2);
      if (shares > 0.01) {
        const feeUsd = shares * takerFeePerShare(d.limit, d.feeRate);
        this.book(d, { shares, avgPrice: d.limit, costUsd: shares * d.limit + feeUsd, feeUsd, openedAtMs: d.sentMs, costEstimated: true });
        this.log(`${d.id} unknown order DID fill: ${shares} shares (cost estimated at the limit)`);
      } else this.log(`${d.id} unknown order did not fill`);
      this.state.inDoubt = this.state.inDoubt.filter((x) => x.id !== d.id);
      this.state.expectedCashUsd = null;
      this.persist();
    }
  }

  private async confirmShares(): Promise<void> {
    for (const u of [...this.state.unconfirmed]) {
      if (this.opts.now() - u.atMs < CONFIRM_AFTER_MS) continue;
      const pos = this.store.open().find((p) => p.id === u.id);
      if (pos) {
        let held: number;
        try { held = await this.trader.sharesOf(u.tokenId); } catch { continue; }
        const shares = +(held - u.sharesBefore).toFixed(2);
        if (shares > 0 && Math.abs(shares - pos.shares) > 0.01) {
          this.log(`${u.id} wallet holds ${shares} shares, the fill said ${pos.shares}; using the wallet's`);
          this.store.updatePosition(u.id, { shares, avgPrice: (pos.costUsd - pos.feeUsd) / shares });
        } else if (shares <= 0) this.log(`${u.id} wallet shows no shares yet for a fill of ${pos.shares}; keeping the fill's count`);
      }
      this.state.unconfirmed = this.state.unconfirmed.filter((x) => x.id !== u.id);
      this.persist();
    }
  }

  private async redeemWins(): Promise<void> {
    for (const q of [...this.state.redeem]) {
      // Polymarket cashes in some wins by itself: once the winning shares have left the wallet, the payout is in cash.
      let gone: boolean;
      if (!q.tokenId) gone = true;
      else {
        try { gone = (await this.trader.sharesOf(q.tokenId)) < 0.01; } catch { continue; }
      }
      if (gone) {
        // Polymarket pays within moments of the window's end; a window that ended well before the last wallet read
        // was already paid into that read.
        const inBaseline = q.slug != null && windowEndMs(q.slug) + PAID_WITHIN_MS < this.state.baselineAtMs;
        if (!q.tokenId) this.state.expectedCashUsd = null;
        else if (this.state.expectedCashUsd != null && !inBaseline) this.state.expectedCashUsd += q.payoutUsd;
        this.state.redeem = this.state.redeem.filter((x) => x !== q);
        this.persist();
        this.log(`win ${q.conditionId.slice(0, 10)} already cashed in by Polymarket ($${q.payoutUsd.toFixed(2)})`);
        continue;
      }
      try {
        await this.trader.redeem(q.conditionId);
      } catch (e) {
        q.tries++;
        this.persist();
        if (q.tries === 1 || q.tries % 60 === 0) this.log(`redeem ${q.conditionId.slice(0, 10)} failed (try ${q.tries}): ${errText(e)}`);
        continue;
      }
      if (this.state.expectedCashUsd != null) this.state.expectedCashUsd += q.payoutUsd;
      this.state.redeem = this.state.redeem.filter((x) => x !== q);
      this.persist();
      this.log(`redeemed ${q.conditionId.slice(0, 10)} for $${q.payoutUsd.toFixed(2)}`);
    }
  }

  private async checkCash(): Promise<void> {
    let actual: number;
    try { actual = await this.trader.cashUsd(); } catch (e) { this.log(`balance read failed: ${errText(e)}`); return; }
    this.cash = actual;
    const expected = this.state.expectedCashUsd;
    if (expected == null || this.state.inDoubt.length) {
      this.state.expectedCashUsd = actual;
      this.state.baselineAtMs = this.opts.now();
      this.state.driftStrikes = 0;
    } else if (this.drifted(actual - expected)) {
      this.state.driftStrikes++;
      this.log(`wallet $${actual.toFixed(2)} vs expected $${expected.toFixed(2)} (strike ${this.state.driftStrikes})`);
      if (this.state.driftStrikes >= 2) this.raiseHalt(`wallet $${actual.toFixed(2)} but the ledger expects $${expected.toFixed(2)}`);
    } else this.state.driftStrikes = 0;
    this.persist();
  }

  /** Wallet minus expected cash is off. Polymarket pays a win as soon as its window ends, minutes before Gamma's
   * resolution lets the bot settle it, so the wallet may run ahead by the shares of ended, unsettled bets. */
  private drifted(diff: number): boolean {
    const tol = Math.max(this.limits.maxDriftUsd, 0.02 * (this.equityUsd() ?? 0));
    const paidEarly = this.store.open().filter((p) => windowEndMs(p.slug) <= this.opts.now()).reduce((s, p) => s + p.shares, 0);
    return diff < -tol || diff > paidEarly + tol;
  }

  status(): LiveStatus {
    return {
      mode: this.opts.mode, halt: this.haltFile(), cashUsd: this.cash, expectedCashUsd: this.state.expectedCashUsd, equityUsd: this.equityUsd(),
      inDoubt: this.state.inDoubt.length, redeemQueue: this.state.redeem.length, ordersToday: this.ordersToday(),
      errorStreak: this.state.errorStreak,
    };
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

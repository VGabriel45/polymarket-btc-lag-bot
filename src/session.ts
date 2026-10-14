/**
 * One live/paper trading loop for Polymarket BTC 5m Up/Down, several lots per window.
 *
 * Per tick: settle lots of finished windows (throttled) -> pull market -> resolve the price to beat (TWAP60 at
 * start) -> build the bucketed state from the Chainlink feed -> calibrated p_final with the latest Jev answer
 * (asked in the background, never awaited) -> planTrades -> execute closes, then at most one open.
 *
 * Safety: a lot id is allocated and its order recorded as "in doubt" on disk BEFORE the order is sent, so a
 * crash or unknown order state can never send the same lot id twice, and an in-doubt order blocks new opens
 * in its window. Lots still open at window end wait for Gamma's resolution. Kill switches gate every open.
 */
import type {
  ActorHealth,
  Book,
  DomainMarket,
  Fill,
  IntendedOrder,
  OpenLot,
  Plan,
  PnLRecord,
  Reason,
  Sample,
  SessionConfig,
  TickSnapshot,
  TradeIntent,
  WindowPhase,
} from "./domain.js";
import { isoAt } from "./domain.js";
import type { JevFeatures } from "./adapters/jev/questions.js";
import { activeBtcUpDownSlug } from "./adapters/polymarket/wire.js";
import {
  allocateLotId,
  cashUsd,
  closedLots,
  emptyBook,
  equityUsd,
  exposureUsd,
  markPrice,
  openLots,
  pruned,
  windowStats,
  withClosed,
  withInDoubt,
  withOpened,
  withoutInDoubt,
  withSettled,
} from "./book.js";
import { floorShares } from "./depth.js";
import { resolveBeat, winnerFromOutcomePrices, type BeatSource } from "./edge/beat.js";
import { pFinalUp, type CalibrationFile } from "./edge/calibration.js";
import { buildJevState } from "./edge/state.js";
import { takerFeePerShare, WINDOW_SEC } from "./edge/settle.js";
import { planTrades } from "./policy.js";
import { riskHalt } from "./risk.js";
import { appendPnL, readRecords } from "./pnl/ledger.js";
import { loadBook, positionsPath, saveBook } from "./pnl/positions.js";
import { appendDecisionLog, appendTradeJournal, type DecisionContext } from "./pnl/journal.js";
import { TraceRing, summarizeTick, voiceLine } from "./trace.js";

/** `calibrated` exists only on ticks where the live book gave a mid and the calibrator ran. */
type TickCtx = {
  state: Record<string, unknown>;
  fair: number;
  calibrated: { midUp: number; pFinal: number; jev: JevFeatures | null; usedJev: boolean } | null;
};
type TickFill = TickSnapshot["fills"][number];

const SETTLE_POLL_MS = 15_000;
const MIN_HISTORY_SEC = 120;

const idle = (reason: Reason): Plan => ({ intents: [], reason, evBuy: null });

export class WindowSession {
  private tickId = 0;
  private slug = "";
  private book: Book = emptyBook();
  private ledger: PnLRecord[] = [];
  private readonly beats = new Map<string, { beat: number; source: BeatSource }>();
  private readonly prevFinal = new Map<string, { value: number | null; atMs: number; loading: boolean }>();
  /** Latest Jev answer; ticks use it only for its own window. */
  private jev: { slug: string; features: JevFeatures | null } | null = null;
  private jevAsked: { slug: string; atMs: number } | null = null;
  private jevInFlight = false;
  private lastSettlePoll = 0;
  private executorErrors = 0;
  private reconcileDue = false;
  private lastOrder: IntendedOrder | null = null;
  private readonly trace = new TraceRing();
  private readonly posPath: string;
  private readonly mode: "dry-run" | "live";

  constructor(private readonly cfg: SessionConfig & { calibration: CalibrationFile }) {
    this.posPath = positionsPath(cfg.pnlPath);
    this.mode = cfg.liveTrading ? "live" : "dry-run";
  }

  /** Restore the book (open lots, lot numbering, in-doubt orders) and the ledger (cash, kill switches). */
  async init(): Promise<void> {
    this.book = loadBook(this.posPath);
    this.ledger = await readRecords(this.cfg.pnlPath);
    this.reconcileDue = this.book.inDoubt.length > 0;
    this.cfg.feed.start();
    this.trace.pushActivity({
      channel: "sys", op: "init",
      detail: `restored ${openLots(this.book).length} open lots, ${this.book.inDoubt.length} in doubt, ${this.ledger.length} ledger rows`, ok: true,
    });
  }

  stop(): void {
    this.cfg.feed.stop();
  }

  private persist(): void {
    this.book = pruned(this.book, this.slug);
    saveBook(this.posPath, this.book);
  }

  private async record(rec: PnLRecord): Promise<void> {
    this.ledger.push(rec);
    await appendPnL(rec, this.cfg.pnlPath);
  }

  /** Settle lots of finished windows once Gamma publishes 1/0 outcomePrices (one poll per window). */
  private async settlePending(nowMs: number): Promise<void> {
    const pending = openLots(this.book).filter((l) => l.slug !== this.slug);
    if (!pending.length || nowMs - this.lastSettlePoll < SETTLE_POLL_MS) return;
    this.lastSettlePoll = nowMs;
    for (const slug of new Set(pending.map((l) => l.slug))) {
      let m: DomainMarket;
      try {
        m = (await this.cfg.polymarket.pullBySlug(slug)).value;
      } catch (e) {
        this.trace.pushActivity({ channel: "gamma", op: "settle poll", detail: String(e instanceof Error ? e.message : e).slice(0, 80), ok: false });
        continue;
      }
      const winner = m.closed ? winnerFromOutcomePrices(m.outcomePrices) : null;
      if (!winner) continue;
      for (const lot of pending.filter((l) => l.slug === slug)) {
        const { book, closed } = withSettled(this.book, lot.id, winner, isoAt(nowMs));
        this.book = book;
        await this.record({ ...closed, mode: this.mode, reason: "settle", winner });
        appendTradeJournal({
          kind: "settle", at: closed.closedAt, lotId: lot.id, slug, side: lot.side, shares: closed.shares, price: closed.exitPrice,
          feeUsd: 0, entryPrice: lot.entryPrice, pnlUsd: closed.pnlUsd, winner, mode: this.mode, context: null,
        }, this.cfg.pnlPath);
        this.trace.pushActivity({ channel: "pnl", op: "settle", detail: `${lot.id} ${lot.side} won=${winner} ${closed.pnlUsd >= 0 ? "+" : ""}${closed.pnlUsd.toFixed(2)}`, ok: true });
      }
      this.persist();
    }
  }

  /** Previous window's Gamma finalPrice, fetched in the background so a tick never waits on it. */
  private prevFinalPrice(prevSlug: string, nowMs: number): number | null {
    const c = this.prevFinal.get(prevSlug);
    if (c && (c.value != null || c.loading || nowMs - c.atMs < 20_000)) return c.value;
    this.prevFinal.set(prevSlug, { value: null, atMs: nowMs, loading: true });
    if (this.prevFinal.size > 20) this.prevFinal.delete(this.prevFinal.keys().next().value!);
    void this.cfg.polymarket.pullBySlug(prevSlug).then(
      (s) => s.value.finalPrice,
      () => null,
    ).then((value) => this.prevFinal.set(prevSlug, { value, atMs: this.cfg.now(), loading: false }));
    return null;
  }

  private beatFor(slug: string, startSec: number, market: DomainMarket, nowMs: number) {
    const known = this.beats.get(slug);
    if (known) return known;
    const rtds = this.cfg.feed.twapAtSecond(startSec);
    const prev = market.priceToBeat == null && rtds == null ? this.prevFinalPrice(`btc-updown-5m-${startSec - WINDOW_SEC}`, nowMs) : null;
    const r = resolveBeat({ gammaPriceToBeat: market.priceToBeat, prevWindowFinalPrice: prev, rtdsTwapAtStart: rtds });
    if (r) this.beats.set(slug, r);
    if (this.beats.size > 20) this.beats.delete(this.beats.keys().next().value!);
    return r;
  }

  /** Live only: adopt shares the exchange holds for an in-doubt buy of this window; the order then leaves doubt. */
  private async reconcile(market: DomainMarket): Promise<void> {
    const bal = this.cfg.executor.balanceOf;
    if (!bal) return;
    for (const o of this.book.inDoubt.filter((d) => d.op === "OPEN" && d.slug === market.eventSlug)) {
      const shares = await bal(o.tokenId).catch(() => null);
      if (shares == null) continue;
      const held = openLots(this.book).filter((l) => l.tokenId === o.tokenId).reduce((s, l) => s + l.shares, 0);
      const extra = floorShares(shares - held);
      if (extra < 0.5) continue;
      const lot: OpenLot = {
        kind: "open", id: o.lotId, slug: o.slug, side: o.side, tokenId: o.tokenId, shares: extra, entryPrice: o.price,
        entryFeeUsd: extra * takerFeePerShare(o.price, market.feeRate ?? 0), openedAt: o.at,
      };
      this.book = withoutInDoubt(withOpened(this.book, lot), o.lotId);
      this.persist();
      this.trace.pushActivity({ channel: "clob", op: "reconcile", detail: `adopted ${extra} ${o.side} as ${o.lotId} (entry price approx.)`, ok: true });
    }
  }

  async tick(): Promise<TickSnapshot> {
    const nowMs = this.cfg.now();
    const nowSec = Math.floor(nowMs / 1000);
    const tickId = ++this.tickId;
    const slug = activeBtcUpDownSlug(nowMs);
    this.slug = slug;
    const startSec = Number(slug.split("-").pop());
    const secondsLeft = startSec + WINDOW_SEC - nowMs / 1000;

    await this.settlePending(nowMs);

    let market: DomainMarket | null = null;
    let source: Sample<DomainMarket>["source"] = "live";
    let marketHealth: ActorHealth = { ok: true };
    try {
      const s = await this.trace.timed("gamma", "market", () => this.cfg.polymarket.pullActiveBtcUpDown(nowMs));
      market = s.value;
      source = s.source;
      if (market.eventSlug !== slug && source !== "fixture") {
        marketHealth = { ok: false, code: "stale", detail: `gamma served ${market.eventSlug}, expected ${slug}` };
        market = null;
      }
    } catch (e) {
      marketHealth = { ok: false, code: "transport", detail: String(e instanceof Error ? e.message : e).slice(0, 120) };
    }

    const spot = this.cfg.feed.latestSpot();
    const twap = this.cfg.feed.latestTwap();
    const spotAgeSec = spot ? nowMs / 1000 - spot.tsMs / 1000 : Infinity;
    const feedHealth: ActorHealth = spot && spotAgeSec <= 5 ? { ok: true } : { ok: false, code: "stale", detail: spot ? `spot ${spotAgeSec.toFixed(1)}s old` : "no Chainlink prints yet" };

    let plan: Plan;
    let phase: WindowPhase = "trading";
    let ctx: TickCtx | null = null;
    let beat: { beat: number; source: BeatSource } | null = null;

    if (!market) {
      phase = "awaiting_window";
      plan = idle({ code: "MARKET_UNAVAILABLE", detail: marketHealth.ok ? "no market" : marketHealth.detail });
    } else {
      if (this.reconcileDue) {
        await this.reconcile(market);
        this.reconcileDue = false;
      }
      beat = this.beatFor(slug, startSec, market, nowMs);
      if (secondsLeft <= 0) {
        phase = "settling";
        plan = idle({ code: "SETTLING", detail: "window over" });
      } else if (!beat) {
        plan = idle({ code: "NO_PRICE_TO_BEAT", detail: "no TWAP60-at-start yet (Gamma/RTDS)" });
      } else if (!feedHealth.ok) {
        plan = idle({ code: "STALE_INPUTS", detail: feedHealth.detail });
      } else {
        const d = this.decide({ market, nowMs, nowSec, startSec, secondsLeft, beat, spotAgeSec });
        plan = d.plan;
        ctx = d.ctx;
      }
    }

    const fills: TickFill[] = [];
    const cal = ctx?.calibrated;
    if (market && ctx && cal && beat) {
      const dc: Omit<DecisionContext, "ev"> = {
        state: ctx.state, fairPUp: ctx.fair, midUp: cal.midUp, pFinalUp: cal.pFinal, usedJev: cal.usedJev, jev: cal.jev, beatSource: beat.source,
      };
      for (const intent of plan.intents) {
        const f = intent.kind === "CLOSE" ? await this.close(intent, market, nowMs, dc) : await this.open(intent, market, nowMs, dc);
        if (f) fills.push(f);
      }
    }

    const mark = (l: OpenLot) => (market && l.slug === slug ? markPrice(market, l.side) : null);
    const cash = cashUsd(this.cfg.startingBalanceUsd, this.ledger, this.book);
    const equity = equityUsd(cash, this.book, mark);
    const open = openLots(this.book, slug);
    const midUp = market ? market.bySide.UP.mid : null;
    appendDecisionLog({
      tickId, at: isoAt(nowMs), phase, slug, secondsRemaining: Math.max(0, Math.round(secondsLeft)), mode: this.mode,
      plan, fills, openLots: open, cashUsd: cash, equityUsd: equity, fairPUp: ctx?.fair ?? null, midUp, pFinalUp: cal?.pFinal ?? null,
      jev: cal?.jev ?? null, beat: beat?.beat ?? null, beatSource: beat?.source ?? null, state: ctx?.state ?? null,
      book: market ? { upBid: market.bySide.UP.bestBid, upAsk: market.bySide.UP.bestAsk, downBid: market.bySide.DOWN.bestBid, downAsk: market.bySide.DOWN.bestAsk } : null,
    }, this.cfg.pnlPath);
    for (const row of summarizeTick(plan, fills, this.trace.decisions[this.trace.decisions.length - 1])) this.trace.pushDecision({ tickId, ...row });

    return {
      tickId, at: isoAt(nowMs), phase, secondsRemaining: Math.max(0, Math.round(secondsLeft)),
      lots: { open, closed: closedLots(this.book, slug), pending: openLots(this.book).filter((l) => l.slug !== slug) },
      plan, fills, cashUsd: cash, equityUsd: equity, windowRealizedUsd: windowStats(this.book, slug).realizedUsd,
      market: market ? {
        slug: market.eventSlug, question: market.question, upMid: market.bySide.UP.mid, downMid: market.bySide.DOWN.mid,
        upBid: market.bySide.UP.bestBid, upAsk: market.bySide.UP.bestAsk, downBid: market.bySide.DOWN.bestBid, downAsk: market.bySide.DOWN.bestAsk,
        upSpread: market.bySide.UP.spread, downSpread: market.bySide.DOWN.spread, volume24hUsd: market.volume24hUsd,
        closed: market.closed, active: market.active, source, conditionId: market.conditionId,
      } : null,
      btc: { spot: spot?.value ?? null, twap60: twap?.value ?? null, priceToBeat: beat?.beat ?? null, beatSource: beat?.source ?? null },
      health: { market: marketHealth, feed: feedHealth },
      state: ctx?.state ?? null, fairPUp: ctx?.fair ?? null, pFinalUp: cal?.pFinal ?? null, jev: cal?.jev ?? null,
      lastOrder: this.lastOrder, intentLogTail: this.cfg.pen.tail?.(8) ?? [],
      lastPnL: this.ledger[this.ledger.length - 1] ?? null, cumulativePnLUsd: this.ledger.reduce((s, r) => s + r.pnlUsd, 0),
      unrealizedPnLUsd: market && open.length ? open.reduce((s, l) => s + l.shares * ((mark(l) ?? l.entryPrice) - l.entryPrice) - l.entryFeeUsd, 0) : null,
      riskHalt: this.halt(nowMs),
      decisionLog: [...this.trace.decisions], activityLog: [...this.trace.activity],
      tickMs: this.cfg.tickMs, voice: voiceLine(plan, fills),
    };
  }

  private halt(nowMs: number): string | null {
    return riskHalt({ limits: this.cfg.risk, ledger: this.ledger, exposureUsd: exposureUsd(this.book), nowMs, executorErrors: this.executorErrors });
  }

  /** Start a Jev call when allowed (one in flight, at most every jevEveryMs, entry range only); never awaited. */
  private askJev(slug: string, state: Record<string, unknown>, nowMs: number): void {
    const judge = this.cfg.judge;
    if (!judge || this.jevInFlight) return;
    if (this.jevAsked?.slug === slug && nowMs - this.jevAsked.atMs < this.cfg.jevEveryMs) return;
    this.jevAsked = { slug, atMs: nowMs };
    this.jevInFlight = true;
    this.trace
      .timed("jev", "systemOne", () => judge.ask(state), (v) => `up=${v.features.upWins.toFixed(2)} ${v.inputTokens}+${v.outputTokens}tok`)
      .then(
        (r) => (this.jev = { slug, features: r.features }),
        () => (this.jev = { slug, features: null }),
      )
      .finally(() => (this.jevInFlight = false));
  }

  private decide(
    x: { market: DomainMarket; nowMs: number; nowSec: number; startSec: number; secondsLeft: number; beat: { beat: number; source: BeatSource }; spotAgeSec: number },
  ): { plan: Plan; ctx: TickCtx | null } {
    const cal = this.cfg.calibration;
    const from = x.nowSec - 600;
    const raw = this.cfg.feed.spotSeries(from, x.nowSec + 1);
    const first = raw.findIndex((v) => Number.isFinite(v));
    if (first < 0 || raw.length - first < MIN_HISTORY_SEC)
      return { plan: idle({ code: "STALE_INPUTS", detail: `warming up Chainlink history (${first < 0 ? 0 : raw.length - first}s)` }), ctx: null };
    const m = x.market;
    const b = buildJevState({
      slug: m.eventSlug, windowStartSec: x.startSec, nowSec: x.nowSec, beat: x.beat.beat, beatSource: x.beat.source,
      spot1s: raw.slice(first), seriesStartSec: from + first, spotSource: "chainlink_rtds", spotAgeSec: x.spotAgeSec,
      book: { upBid: m.bySide.UP.bestBid, upAsk: m.bySide.UP.bestAsk, downBid: m.bySide.DOWN.bestBid, downAsk: m.bySide.DOWN.bestAsk },
      bookAgeSec: 0, volScale: cal.volScale, feeRate: m.feeRate ?? undefined,
    });
    const fair = b.est.pUp;
    const uncalibrated = (reason: Reason) => ({ plan: idle(reason), ctx: { state: b.state, fair, calibrated: null } });
    if (b.stale) return uncalibrated({ code: "STALE_INPUTS", detail: "spot or book stale" });
    const midUp = m.bySide.UP.mid;
    if (midUp == null || m.bySide.DOWN.mid == null) {
      const q = (s: "UP" | "DOWN") => `${s} ${m.bySide[s].bestBid ?? "-"}/${m.bySide[s].bestAsk ?? "-"}`;
      return uncalibrated({ code: "NO_TWO_SIDED_BOOK", detail: `bid/ask ${q("UP")}, ${q("DOWN")}` });
    }

    const r = this.cfg.rules;
    if (x.secondsLeft >= r.minSecondsToEnter && x.secondsLeft <= r.maxSecondsToEnter) this.askJev(m.eventSlug, b.state, x.nowMs);
    const jev = this.jev?.slug === m.eventSlug ? this.jev.features : null;
    const pf = pFinalUp(cal, fair, midUp, jev);
    const cash = cashUsd(this.cfg.startingBalanceUsd, this.ledger, this.book);
    const exposure = exposureUsd(this.book);
    const plan = planTrades({
      market: m, pFinalUp: pf.p, fairPUp: fair, secondsLeft: x.secondsLeft, nowMs: x.nowMs, rules: r,
      openLots: openLots(this.book, m.eventSlug), window: windowStats(this.book, m.eventSlug),
      inDoubt: this.book.inDoubt.filter((o) => o.slug === m.eventSlug).map((o) => o.lotId),
      cashUsd: cash, equityUsd: equityUsd(cash, this.book, (l) => (l.slug === m.eventSlug ? markPrice(m, l.side) : null)),
      exposureHeadroomUsd: this.cfg.risk.maxOpenExposureUsd - exposure, halt: this.halt(x.nowMs), dataSuspect: jev?.dataSuspect ?? null,
    });
    return { plan, ctx: { state: b.state, fair, calibrated: { midUp, pFinal: pf.p, jev, usedJev: pf.usedJev } } };
  }

  private async send(kind: "buy" | "sell", order: IntendedOrder, market: DomainMarket, nowMs: number): Promise<Fill | null | "error"> {
    await this.cfg.pen.record(order);
    this.lastOrder = order;
    try {
      const op = `${this.mode === "live" ? "FOK" : "paper"} ${kind}`;
      return await this.trace.timed("clob", op, () => this.cfg.executor[kind](order, market, isoAt(nowMs)));
    } catch (e) {
      this.executorErrors++;
      this.reconcileDue = true;
      this.trace.pushActivity({ channel: "clob", op: `${kind} error`, detail: String(e instanceof Error ? e.message : e).slice(0, 80), ok: false });
      return "error";
    }
  }

  private async open(intent: Extract<TradeIntent, { kind: "OPEN" }>, market: DomainMarket, nowMs: number, dc: Omit<DecisionContext, "ev">): Promise<TickFill | null> {
    const slug = market.eventSlug;
    const at = isoAt(nowMs);
    const tokenId = market.bySide[intent.side].tokenId;
    const { book, id } = allocateLotId(this.book, slug);
    this.book = withInDoubt(book, { lotId: id, slug, op: "OPEN", side: intent.side, tokenId, shares: intent.shares, price: intent.price, at });
    this.persist();
    const order: IntendedOrder = { side: "BUY", tokenId, outcome: intent.side, price: intent.price, size: intent.shares, at, idempotencyKey: id, rationale: intent.why };
    const fill = await this.send("buy", order, market, nowMs);
    if (fill === "error") return null;
    this.book = withoutInDoubt(this.book, id);
    if (fill) {
      this.book = withOpened(this.book, {
        kind: "open", id, slug, side: intent.side, tokenId, shares: fill.shares, entryPrice: fill.price, entryFeeUsd: fill.feeUsd, openedAt: at,
      });
      appendTradeJournal({
        kind: "entry", at, lotId: id, slug, side: intent.side, shares: fill.shares, price: fill.price, feeUsd: fill.feeUsd, mode: this.mode,
        context: { ...dc, ev: intent.ev },
      }, this.cfg.pnlPath);
    }
    this.persist();
    return fill ? { kind: "OPEN", lotId: id, side: intent.side, fill } : null;
  }

  private async close(intent: Extract<TradeIntent, { kind: "CLOSE" }>, market: DomainMarket, nowMs: number, dc: Omit<DecisionContext, "ev">): Promise<TickFill | null> {
    const lot = openLots(this.book).find((l) => l.id === intent.lotId);
    if (!lot) return null;
    const at = isoAt(nowMs);
    this.book = withInDoubt(this.book, { lotId: lot.id, slug: lot.slug, op: "CLOSE", side: lot.side, tokenId: lot.tokenId, shares: intent.shares, price: intent.price, at });
    this.persist();
    const slices = closedLots(this.book, lot.slug).filter((l) => l.id === lot.id).length;
    const order: IntendedOrder = {
      side: "SELL", tokenId: lot.tokenId, outcome: lot.side, price: intent.price, size: intent.shares, at,
      idempotencyKey: `${lot.id}:sell:${slices + 1}`, rationale: intent.why,
    };
    const fill = await this.send("sell", order, market, nowMs);
    if (fill === "error") return null;
    this.book = withoutInDoubt(this.book, lot.id);
    if (fill) {
      const { book, closed } = withClosed(this.book, lot.id, fill, at);
      this.book = book;
      await this.record({ ...closed, mode: this.mode, reason: "close", winner: null });
      appendTradeJournal({
        kind: "exit", at, lotId: lot.id, slug: lot.slug, side: lot.side, shares: closed.shares, price: fill.price, feeUsd: fill.feeUsd,
        entryPrice: lot.entryPrice, pnlUsd: closed.pnlUsd, mode: this.mode, context: { ...dc, ev: intent.ev },
      }, this.cfg.pnlPath);
    }
    this.persist();
    return fill ? { kind: "CLOSE", lotId: lot.id, side: lot.side, fill } : null;
  }
}


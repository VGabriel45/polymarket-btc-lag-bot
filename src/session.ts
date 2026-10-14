/**
 * One live/paper trading loop for Polymarket BTC 5m Up/Down (hold to resolution).
 *
 * Per tick: pull market -> settle resolved positions -> resolve the price to beat (TWAP60 at start) ->
 * build the bucketed state from the Chainlink feed -> (maybe) ask Jev narrow questions ->
 * calibrated p_final -> gate p_final - ask - fee > margin -> at most one BUY per window.
 *
 * Safety: the window key is persisted as "attempted" BEFORE any order is sent, so a crash, timeout or
 * unknown order state can never cause a second buy in the same window. Positions stay open until
 * Gamma publishes resolved outcomePrices. Kill switches are checked before every entry.
 */
import type {
  ActorHealth,
  DomainMarket,
  IntendedOrder,
  OpenPosition,
  PnLRecord,
  Position,
  Sample,
  SessionConfig,
  TickSnapshot,
  TradeAction,
  WindowPhase,
} from "./domain.js";
import { isoAt } from "./domain.js";
import type { JevFeatures } from "./adapters/jev/questions.js";
import { activeBtcUpDownSlug } from "./adapters/polymarket/wire.js";
import { resolveBeat, winnerFromOutcomePrices, type BeatSource } from "./edge/beat.js";
import { pFinalUp, type CalibrationFile } from "./edge/calibration.js";
import { buildJevState } from "./edge/state.js";
import { WINDOW_SEC } from "./edge/settle.js";
import { planEntry } from "./policy.js";
import { riskHalt } from "./risk.js";
import { appendPnL, markUnrealizedUsd, readRecords, settlementPnlUsd } from "./pnl/ledger.js";
import { loadPositions, positionsPath, savePositions } from "./pnl/positions.js";
import { appendDecisionLog, appendTradeJournal } from "./pnl/journal.js";
import { TraceRing, summarizeAction, voiceLine } from "./trace.js";

type DecisionCtx = { state: Record<string, unknown>; fair: number; pFinal: number | null; jev: JevFeatures | null; usedJev: boolean };

const SETTLE_POLL_MS = 15_000;
const MIN_HISTORY_SEC = 120;

export class WindowSession {
  private tickId = 0;
  private position: Position = { kind: "flat" };
  private pending: OpenPosition[] = [];
  private attempted = new Set<string>();
  private ledger: PnLRecord[] = [];
  private readonly beats = new Map<string, { beat: number; source: BeatSource }>();
  private prevFinalCache = new Map<string, { value: number | null; atMs: number }>();
  private jevCache: { slug: string; atMs: number; features: JevFeatures | null } | null = null;
  private lastSettlePoll = 0;
  private executorErrors = 0;
  private reconcileSlug: string | null = null;
  private lastOrder: IntendedOrder | null = null;
  private readonly trace = new TraceRing();
  private readonly posPath: string;
  private readonly mode: "dry-run" | "live";

  constructor(private readonly cfg: SessionConfig & { calibration: CalibrationFile }) {
    this.posPath = positionsPath(cfg.pnlPath);
    this.mode = cfg.liveTrading ? "live" : "dry-run";
  }

  /** Restore unresolved positions, attempted windows and the ledger (for kill switches) from disk. */
  async init(): Promise<void> {
    const saved = loadPositions(this.posPath);
    this.pending = saved.open;
    this.attempted = new Set(saved.attempted);
    this.ledger = await readRecords(this.cfg.pnlPath);
    this.cfg.feed.start();
    this.trace.pushActivity({ channel: "sys", op: "init", detail: `restored ${this.pending.length} open, ${this.attempted.size} attempted, ${this.ledger.length} settled`, ok: true });
  }

  stop(): void {
    this.cfg.feed.stop();
  }

  private persist(): void {
    const open = this.position.kind === "open" ? [...this.pending, this.position] : this.pending;
    savePositions(this.posPath, { open, attempted: [...this.attempted] });
  }

  private allOpen(): OpenPosition[] {
    return this.position.kind === "open" ? [...this.pending, this.position] : [...this.pending];
  }

  /** Settle positions of finished windows once Gamma publishes 1/0 outcomePrices. */
  private async settlePending(nowMs: number): Promise<void> {
    if (!this.pending.length || nowMs - this.lastSettlePoll < SETTLE_POLL_MS) return;
    this.lastSettlePoll = nowMs;
    const still: OpenPosition[] = [];
    for (const p of this.pending) {
      let m: DomainMarket;
      try {
        m = (await this.cfg.polymarket.pullBySlug(p.slug)).value;
      } catch (e) {
        still.push(p);
        this.trace.pushActivity({ channel: "gamma", op: "settle poll", detail: String(e instanceof Error ? e.message : e).slice(0, 80), ok: false });
        continue;
      }
      const winner = m.closed ? winnerFromOutcomePrices(m.outcomePrices) : null;
      if (!winner) {
        still.push(p);
        continue;
      }
      const pnlUsd = settlementPnlUsd(p, winner);
      const rec: PnLRecord = {
        slug: p.slug, settledAt: isoAt(nowMs), winner, positionSide: p.side, entryPrice: p.entryPrice,
        exitPrice: p.side === winner ? 1 : 0, size: p.size, feeUsd: p.feeUsd, pnlUsd, mode: this.mode, reason: "settle",
      };
      this.ledger.push(rec);
      await appendPnL(rec, this.cfg.pnlPath);
      appendTradeJournal({ kind: "settle", at: rec.settledAt, slug: p.slug, side: p.side, size: p.size, entryPrice: p.entryPrice, feeUsd: p.feeUsd, mode: this.mode, winner, pnlUsd }, this.cfg.pnlPath);
      this.trace.pushActivity({ channel: "pnl", op: "settle", detail: `${p.slug} ${p.side} won=${winner} ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)}`, ok: true });
    }
    if (still.length !== this.pending.length) {
      this.pending = still;
      this.persist();
    }
  }

  private async prevFinalPrice(prevSlug: string, nowMs: number): Promise<number | null> {
    const c = this.prevFinalCache.get(prevSlug);
    if (c && (c.value != null || nowMs - c.atMs < 20_000)) return c.value;
    let value: number | null = null;
    try {
      value = (await this.cfg.polymarket.pullBySlug(prevSlug)).value.finalPrice;
    } catch {
      value = null;
    }
    this.prevFinalCache.set(prevSlug, { value, atMs: nowMs });
    return value;
  }

  private async beatFor(slug: string, startSec: number, market: DomainMarket, nowMs: number) {
    const known = this.beats.get(slug);
    if (known) return known;
    const rtds = this.cfg.feed.twapAtSecond(startSec);
    const prev = market.priceToBeat == null && rtds == null ? await this.prevFinalPrice(`btc-updown-5m-${startSec - WINDOW_SEC}`, nowMs) : null;
    const r = resolveBeat({ gammaPriceToBeat: market.priceToBeat, prevWindowFinalPrice: prev, rtdsTwapAtStart: rtds });
    if (r) this.beats.set(slug, r);
    if (this.beats.size > 20) this.beats.delete(this.beats.keys().next().value!);
    return r;
  }

  /** Live only: if the exchange shows shares for this window that we have no record of, adopt them and block entries. */
  private async reconcile(market: DomainMarket, nowMs: number): Promise<void> {
    const bal = this.cfg.executor.balanceOf;
    if (!bal || this.position.kind === "open") return;
    for (const side of ["UP", "DOWN"] as const) {
      const t = market.bySide[side];
      const shares = await bal(t.tokenId).catch(() => null);
      if (shares != null && shares >= 0.5) {
        const px = t.bestAsk ?? t.mid;
        this.position = { kind: "open", side, tokenId: t.tokenId, size: shares, entryPrice: px, feeUsd: 0, openedAt: isoAt(nowMs), slug: market.eventSlug };
        this.attempted.add(market.eventSlug);
        this.persist();
        this.trace.pushActivity({ channel: "clob", op: "reconcile", detail: `adopted ${shares} ${side} (entry price approx.)`, ok: true });
        return;
      }
    }
  }

  async tick(): Promise<TickSnapshot> {
    const nowMs = this.cfg.now();
    const nowSec = Math.floor(nowMs / 1000);
    const tickId = ++this.tickId;
    const slug = activeBtcUpDownSlug(nowMs);
    const startSec = Number(slug.split("-").pop());
    const secondsLeft = startSec + WINDOW_SEC - nowMs / 1000;

    // A position from a finished window waits for resolution; it is never "closed" on a timer.
    if (this.position.kind === "open" && this.position.slug !== slug) {
      this.pending.push(this.position);
      this.position = { kind: "flat" };
      this.persist();
    }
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

    let action: TradeAction;
    let phase: WindowPhase = "trading";
    let state: Record<string, unknown> | null = null;
    let fair: number | null = null;
    let pFinal: number | null = null;
    let jev: JevFeatures | null = null;
    let usedJev = false;
    let beat: { beat: number; source: BeatSource } | null = null;

    if (!market) {
      phase = "awaiting_window";
      action = { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: marketHealth.ok ? "no market" : marketHealth.detail } };
    } else {
      if (this.reconcileSlug === slug) {
        await this.reconcile(market, nowMs);
        this.reconcileSlug = null;
      }
      beat = await this.beatFor(slug, startSec, market, nowMs);
      if (this.position.kind === "open") {
        action = { kind: "HOLD", side: this.position.side, why: `holding ${this.position.side} to resolution` };
      } else if (this.attempted.has(slug)) {
        action = { kind: "ABSTAIN", reason: { code: "ALREADY_ENTERED", detail: "one entry attempt per window" } };
      } else if (secondsLeft <= 0) {
        phase = "settling";
        action = { kind: "ABSTAIN", reason: { code: "SETTLING", detail: "window over" } };
      } else if (!beat) {
        action = { kind: "ABSTAIN", reason: { code: "NO_PRICE_TO_BEAT", detail: "no TWAP60-at-start yet (Gamma/RTDS)" } };
      } else if (!feedHealth.ok) {
        action = { kind: "ABSTAIN", reason: { code: "STALE_INPUTS", detail: feedHealth.detail } };
      } else {
        const d = await this.decide({ market, nowMs, nowSec, startSec, secondsLeft, beat, spotAgeSec, marketPulledAgeSec: 0 });
        action = d.action;
        state = d.ctx?.state ?? null;
        fair = d.ctx?.fair ?? null;
        pFinal = d.ctx?.pFinal ?? null;
        jev = d.ctx?.jev ?? null;
        usedJev = d.ctx?.usedJev ?? false;
      }
    }

    if (action.kind === "ENTER" && market && state && fair != null && pFinal != null && beat)
      await this.enter(action, market, nowMs, { state, fair, pFinal, jev, usedJev, beatSource: beat.source });

    const midUp = market ? market.bySide.UP.mid : null;
    appendDecisionLog({
      tickId, at: isoAt(nowMs), phase, slug, secondsRemaining: Math.max(0, Math.round(secondsLeft)), mode: this.mode,
      position: this.position, action, fairPUp: fair, midUp, pFinalUp: pFinal, jev, beat: beat?.beat ?? null, beatSource: beat?.source ?? null, state,
      book: market ? { upBid: market.bySide.UP.bestBid, upAsk: market.bySide.UP.bestAsk, downBid: market.bySide.DOWN.bestBid, downAsk: market.bySide.DOWN.bestAsk } : null,
    }, this.cfg.pnlPath);
    const sum = summarizeAction(action);
    this.trace.pushDecision({ tickId, ...sum });

    const cum = this.ledger.reduce((s, r) => s + r.pnlUsd, 0);
    return {
      tickId, at: isoAt(nowMs), phase, secondsRemaining: Math.max(0, Math.round(secondsLeft)),
      position: this.position, pending: [...this.pending], action,
      market: market ? {
        slug: market.eventSlug, question: market.question, upMid: market.bySide.UP.mid, downMid: market.bySide.DOWN.mid,
        upBid: market.bySide.UP.bestBid, upAsk: market.bySide.UP.bestAsk, downBid: market.bySide.DOWN.bestBid, downAsk: market.bySide.DOWN.bestAsk,
        upSpread: market.bySide.UP.spread, downSpread: market.bySide.DOWN.spread, volume24hUsd: market.volume24hUsd,
        closed: market.closed, active: market.active, source, conditionId: market.conditionId,
      } : null,
      btc: { spot: spot?.value ?? null, twap60: twap?.value ?? null, priceToBeat: beat?.beat ?? null, beatSource: beat?.source ?? null },
      health: { market: marketHealth, feed: feedHealth },
      state, fairPUp: fair, pFinalUp: pFinal, jev,
      lastOrder: this.lastOrder, intentLogTail: this.cfg.pen.tail?.(8) ?? [],
      lastPnL: this.ledger[this.ledger.length - 1] ?? null, cumulativePnLUsd: cum,
      unrealizedPnLUsd: market ? markUnrealizedUsd(this.position, market) : null,
      riskHalt: riskHalt({ limits: this.cfg.risk, ledger: this.ledger, open: this.allOpen(), nextCostUsd: 0, nowMs, executorErrors: this.executorErrors }),
      decisionLog: [...this.trace.decisions], activityLog: [...this.trace.activity],
      tickMs: this.cfg.tickMs, voice: voiceLine(action),
    };
  }

  private async decide(
    x: { market: DomainMarket; nowMs: number; nowSec: number; startSec: number; secondsLeft: number; beat: { beat: number; source: BeatSource }; spotAgeSec: number; marketPulledAgeSec: number },
  ): Promise<{ action: TradeAction; ctx: DecisionCtx | null }> {
    const cal = this.cfg.calibration;
    const from = x.nowSec - 600;
    const raw = this.cfg.feed.spotSeries(from, x.nowSec + 1);
    const first = raw.findIndex((v) => Number.isFinite(v));
    if (first < 0 || raw.length - first < MIN_HISTORY_SEC)
      return { action: { kind: "ABSTAIN", reason: { code: "STALE_INPUTS", detail: `warming up Chainlink history (${first < 0 ? 0 : raw.length - first}s)` } }, ctx: null };
    const m = x.market;
    const b = buildJevState({
      slug: m.eventSlug, windowStartSec: x.startSec, nowSec: x.nowSec, beat: x.beat.beat, beatSource: x.beat.source,
      spot1s: raw.slice(first), seriesStartSec: from + first, spotSource: "chainlink_rtds", spotAgeSec: x.spotAgeSec,
      book: { upBid: m.bySide.UP.bestBid, upAsk: m.bySide.UP.bestAsk, downBid: m.bySide.DOWN.bestBid, downAsk: m.bySide.DOWN.bestAsk },
      bookAgeSec: x.marketPulledAgeSec, volScale: cal.volScale, feeRate: m.feeRate ?? undefined,
    });
    const fair = b.est.pUp;
    if (b.stale) {
      return { action: { kind: "ABSTAIN", reason: { code: "STALE_INPUTS", detail: "spot or book stale" } }, ctx: { state: b.state, fair, pFinal: null, jev: null, usedJev: false } };
    }
    const inRange = x.secondsLeft >= this.cfg.minSecondsToEnter && x.secondsLeft <= this.cfg.maxSecondsToEnter;
    const halt = riskHalt({ limits: this.cfg.risk, ledger: this.ledger, open: this.allOpen(), nextCostUsd: this.cfg.betUsd, nowMs: x.nowMs, executorErrors: this.executorErrors });
    if (halt) {
      return { action: { kind: "ABSTAIN", reason: { code: "KILL_SWITCH", detail: halt } }, ctx: { state: b.state, fair, pFinal: null, jev: null, usedJev: false } };
    }
    // Jev only inside the entry window (cost), at most every jevEveryMs; failures fall back to fair+mid.
    let jev: JevFeatures | null = this.jevCache?.slug === m.eventSlug ? this.jevCache.features : null;
    if (inRange && this.cfg.judge && (this.jevCache?.slug !== m.eventSlug || x.nowMs - this.jevCache.atMs >= this.cfg.jevEveryMs)) {
      try {
        const r = await this.trace.timed("jev", "systemOne", () => this.cfg.judge!.ask(b.state), (v) => `up=${v.features.upWins.toFixed(2)} ${v.inputTokens}+${v.outputTokens}tok`);
        jev = r.features;
      } catch {
        jev = null;
      }
      this.jevCache = { slug: m.eventSlug, atMs: x.nowMs, features: jev };
    }
    const mid = m.bySide.UP.mid;
    const pf = pFinalUp(cal, fair, mid, jev);
    const action = planEntry({
      market: m, pFinalUp: pf.p, secondsLeft: x.secondsLeft, minSecondsToEnter: this.cfg.minSecondsToEnter,
      maxSecondsToEnter: this.cfg.maxSecondsToEnter, minEdge: this.cfg.minEdge, betUsd: this.cfg.betUsd, nowMs: x.nowMs,
      dataSuspect: jev?.dataSuspect ?? null, dataSuspectVeto: cal.dataSuspectVeto,
    });
    return { action, ctx: { state: b.state, fair, pFinal: pf.p, jev, usedJev: pf.usedJev } };
  }

  private async enter(
    action: Extract<TradeAction, { kind: "ENTER" }>,
    market: DomainMarket,
    nowMs: number,
    ctx: { state: Record<string, unknown>; fair: number; pFinal: number; jev: JevFeatures | null; usedJev: boolean; beatSource: string },
  ): Promise<void> {
    // Record the attempt durably BEFORE sending: no second buy in this window, even after a crash.
    this.attempted.add(market.eventSlug);
    this.persist();
    await this.cfg.pen.record(action.order);
    this.lastOrder = action.order;
    try {
      const r = await this.trace.timed("clob", this.mode === "live" ? "FOK buy" : "paper buy", () => this.cfg.executor.buy(action, market, isoAt(nowMs)));
      if (r.position.kind === "open") {
        this.position = r.position;
        this.persist();
        appendTradeJournal({
          kind: "entry", at: isoAt(nowMs), slug: market.eventSlug, side: r.position.side, size: r.position.size,
          entryPrice: r.position.entryPrice, feeUsd: r.position.feeUsd, mode: this.mode,
          context: { state: ctx.state, fairPUp: ctx.fair, midUp: market.bySide.UP.mid, pFinalUp: ctx.pFinal, usedJev: ctx.usedJev, jev: ctx.jev, beatSource: ctx.beatSource },
        }, this.cfg.pnlPath);
      }
    } catch (e) {
      this.executorErrors++;
      this.reconcileSlug = market.eventSlug; // unknown order state: check exchange balance next tick
      this.trace.pushActivity({ channel: "clob", op: "buy error", detail: String(e instanceof Error ? e.message : e).slice(0, 80), ok: false });
    }
  }
}

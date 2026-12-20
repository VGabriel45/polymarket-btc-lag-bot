/**
 * Event-driven paper test of the Binance-lead edge. Feeds push into the book registry and the fair store; a
 * throttled Binance-driven evaluation runs the pure gate; a signal is priced against the book in effect at
 * decision + latency (plus 1s and 3s shadows) and followed for 30s. Paper only, except the optional live account:
 * it sends its signals to a LiveDesk as real orders and books what Polymarket fills, with the paper price kept beside it.
 */
import { resolveBeat, type BeatSource } from "../edge/beat.js";
import { TAKER_FEE_RATE } from "../edge/settle.js";
import { midOf, topOf, type BookState, type Top } from "./book.js";
import { BinanceFeed, binanceClockOffset, binanceCloses1s, type BinanceMsg } from "./binance.js";
import { TappedRtds } from "./chainlink.js";
import { Books, ClobFeed, type ClobEvent } from "./clob.js";
import { FairStore, type FairSnapshot } from "./fair.js";
import { limitPrice, paperFill, type ArrivalBook, type FillResult } from "./fill.js";
import { fetchWindow, startSecOfSlug, windowSecOfSlug, windowStartSec, type WindowInfo } from "./gamma.js";
import { decide, orderLatencyMs, provisionalWon, stakeFor, stakePctAt, stakePctFor, type Decision, type LagConfig, type Side } from "./signal.js";
import { speedLine, speedSummary, type SpeedSignal } from "./speed.js";
import { ledgerStats } from "./stats.js";
import {
  feedsOf, headlessLine, lagCheckOf, summarizeLedger, viewPosition, withVerdict, type Activity, type LagSnapshot, type SignalOutcome, type WindowView,
} from "./snapshot.js";
import { LagStore, settleDue, windowEndMs, type LedgerRow, type Position } from "./store.js";
import type { LiveDesk, LiveResult } from "./desk.js";
import { CASH_MARGIN } from "./guard.js";
import { within } from "./deadline.js";

export type EngineOptions = {
  /** Text lines: event lines and, in headless mode, the per-second console line. */
  log: (line: string) => void;
  /** Snapshots every PUBLISH_EVERY_MS and on every signal, fill, miss, settle and feed status. */
  onSnapshot?: (s: LagSnapshot) => void;
  now?: () => number;
  /** Write the millisecond recorder (events.jsonl, ~2.5 GB/day); signals, ledger and positions are always kept. */
  record?: boolean;
  /** More strategies on the same feeds, each with its own config, data folder, balance and bets. */
  variants?: { key: string; cfg: LagConfig; outDir: string }[];
  /** The live account: real orders through the desk, at the desk's fixed stake. */
  live?: { key: string; cfg: LagConfig; outDir: string; desk: (store: LagStore) => LiveDesk };
};

const PUBLISH_EVERY_MS = 250;
const ACTIVITY_KEEP = 50;

const SUMMARY_EVERY_MS = 30 * 60_000;
const SERIES_KEEP = 900;

/** One second of the live charts: Polymarket UP mid, fair value, Binance shifted onto Chainlink, Chainlink, the beat. */
export type ChartPoint = {
  t: number; slug: string | null; up: number | null; fair: number | null;
  bn: number | null; cl: number | null; beat: number | null;
};
const SAMPLE_EVERY_MS = 100;
const SUBSCRIBE_AHEAD_MS = 20_000;
const DROP_AFTER_END_MS = 40_000;
const SETTLE_EVERY_MS = 15_000;
const LIVE_TICK_MS = 60_000;
const SHADOW_MS = [100, 150, 250, 500, 1_000, 3_000] as const;
const FOLLOW_SEC = [1, 2, 3, 5, 10, 30] as const;

type Win = {
  startSec: number;
  info: WindowInfo | null;
  loading: boolean;
  lastFetchMs: number;
  beat: { beat: number; source: BeatSource } | null;
};

type SignalRecord = {
  site?: string;
  id: string;
  slug: string;
  side: Side;
  decidedAtMs: number;
  secondsLeft: number;
  gap: number;
  fair: FairSnapshot;
  beatSource: BeatSource;
  upMid: number;
  book: { UP: Top & { rxMs: number | null }; DOWN: Top & { rxMs: number | null } };
  decisionAsk: number;
  limit: number;
  tick: number;
  feeRate: number;
  latencyMs: number;
  stakeUsd: number;
  ages: { binanceMs: number; chainlinkMs: number; bookMs: number | null };
  fill?: { fill: FillResult; book: ArrivalBook; arrivalMs: number };
  shadow: Record<string, { fill: FillResult; book: ArrivalBook; arrivalMs: number }>;
  followUpMid: Record<string, number | null>;
  /** Live account only: what Polymarket did with the real order (`fill` is then the paper estimate). */
  live?: LiveResult;
  /** Live fill: the first trade the market feed showed on our token after the order went out, stamped by Polymarket.
   * matchMs = Polymarket's trade time minus our send time: where in the order's round trip the match happened. */
  liveMatch?: { matchMs: number | null; seenMs: number; price: number; size: number; exact: boolean } | null;
  complete?: boolean;
};

/** One series of up/down markets (5m or 15m): its open windows and its per-second chart. */
type Market = { windowSec: number; windows: Map<number, Win>; series: ChartPoint[] };

type LatBucket = Record<"binanceTrade" | "clob" | "chainlinkSpot" | "chainlinkTwap", number[]>;

const fmtSigned = (x: number | null, d = 3) => (x == null ? "  -   " : `${x >= 0 ? "+" : ""}${x.toFixed(d)}`);
const quant = (a: number[]) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { n: s.length, p10: q(0.1), p50: q(0.5), p90: q(0.9), max: s[s.length - 1]! };
};

/** One strategy's book of bets: its config, data folder, decisions, positions and results. */
class Account {
  readonly store: LagStore;
  readonly pending = new Map<string, SignalRecord>();
  readonly activity: Activity[] = [];
  /** Signals of earlier runs plus this run's, for the lag check. */
  readonly signalHistory: SignalOutcome[];
  /** Each open bet's win chance from the last second its book had a price. */
  readonly lastWinChance = new Map<string, number>();

  /** The last win chance known for an open bet: this run's last price, else the one saved when its window closed. */
  lastChance(p: Position): number | null {
    return this.lastWinChance.get(p.id) ?? p.closeWinChance ?? null;
  }
  /** Gap at decision by signal id, for bets placed before positions carried it. */
  readonly gapById = new Map<string, number>();
  /** Gamma winners by slug, for valuing shadow fills; refreshed when windows settle. */
  winners: Map<string, Side>;
  lastDecision: Decision | null = null;
  lastDecisionMs = 0;
  readonly counts = { signals: 0, filled: 0, missed: 0, settled: 0, events: 0 };
  readonly desk: LiveDesk | null;

  constructor(readonly key: string, readonly cfg: LagConfig, readonly outDir: string, record: boolean, desk?: (store: LagStore) => LiveDesk) {
    this.store = new LagStore(outDir, record);
    this.desk = desk?.(this.store) ?? null;
    this.winners = new Map(this.store.outcomeRows().map((o) => [o.slug, o.winner] as const));
    const sigs = this.store.signalRows<SignalOutcome & { id?: string; gap?: number }>();
    this.signalHistory = sigs;
    for (const s of sigs) if (s.id && typeof s.gap === "number") this.gapById.set(s.id, s.gap);
    for (const r of this.store.ledgerRows().slice(-10)) this.activity.push(settleActivity(r));
  }

  /** Settled bets, oldest first. */
  ledger(): readonly LedgerRow[] {
    return [...this.store.ledgerRows()].sort((a, b) => a.settledAtMs - b.settledAtMs).map((r) => this.withGap(r));
  }

  withGap<T extends { signalId: string; gap?: number }>(r: T): T {
    if (r.gap != null) return r;
    const gap = this.gapById.get(r.signalId);
    return gap == null ? r : { ...r, gap };
  }

  /** Start balance plus settled P&L. */
  balance(): number {
    return this.cfg.startBalanceUsd + this.store.ledgerRows().reduce((s, r) => s + r.pnlUsd, 0);
  }

  /** Balance minus what is tied up in unsettled bets. */
  cash(): number {
    return this.balance() - this.store.open().reduce((s, p) => s + p.costUsd, 0);
  }
}

export class LagEngine {
  private readonly fair = new FairStore();
  private readonly books = new Books();
  private readonly accounts: Account[];
  /** The first strategy: its config also sets the feed checks and the order delay, and it alone writes the recorder. */
  private readonly main: Account;
  private readonly bn: BinanceFeed;
  private readonly clob: ClobFeed;
  private readonly rtds: TappedRtds;
  /** Markets by window length; every strategy trades the one matching its cfg.windowSec. */
  private readonly markets = new Map<number, Market>();
  private readonly assetSide = new Map<string, { start: number; side: Side }>();
  private readonly lastTop = new Map<string, string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private intervals: ReturnType<typeof setInterval>[] = [];
  private lastTicker: { rxMs: number; bid: number; ask: number; mid: number } | null = null;
  private lastSampledRx = 0;
  private lastTrade: { price: number; eventMs: number; tradeMs: number; rxMs: number } | null = null;
  private lastClobRx = 0;
  /** Recent trades on subscribed tokens, to time live fills against Polymarket's own trade stamps. */
  private recentTrades: { assetId: string; exMs: number | null; rxMs: number; price: number; size: number }[] = [];
  private rtt: number[] = [];
  private geo: LagSnapshot["geoblock"] = null;
  private lat: LatBucket = { binanceTrade: [], clob: [], chainlinkSpot: [], chainlinkTwap: [] };
  private clockOffsetMs: number | null = null;
  private settling = false;
  /** Tokens of open positions, kept subscribed until their window settles (past the window drop). */
  private held = new Set<string>();
  private readonly startedAtMs: number;
  private readonly log: (line: string) => void;
  private readonly onSnapshot: ((s: LagSnapshot) => void) | null;
  private readonly now: () => number;

  constructor(private readonly cfg: LagConfig, outDir: string, opts: EngineOptions) {
    this.log = opts.log;
    this.onSnapshot = opts.onSnapshot ?? null;
    const now = (this.now = opts.now ?? Date.now);
    this.startedAtMs = now();
    this.main = new Account("main", cfg, outDir, opts.record ?? true);
    this.accounts = [this.main, ...(opts.variants ?? []).map((v) => new Account(v.key, v.cfg, v.outDir, false))];
    if (opts.live) this.accounts.push(new Account(opts.live.key, opts.live.cfg, opts.live.outDir, false, opts.live.desk));
    for (const a of this.accounts)
      if (!this.markets.has(a.cfg.windowSec)) this.markets.set(a.cfg.windowSec, { windowSec: a.cfg.windowSec, windows: new Map(), series: [] });
    this.bn = new BinanceFeed({ onMsg: (m, rx) => this.onBinance(m, rx), onStatus: (s) => this.status("binance", s) }, now);
    this.clob = new ClobFeed({
      onEvents: (evs, rx) => this.onClob(evs, rx),
      onDisconnect: (rx) => { this.books.clearAll(rx); this.lastTop.clear(); },
      onStatus: (s) => this.status("clob", s),
    }, now);
    this.rtds = new TappedRtds((kind, p) => {
      this.event({ k: "cl", t: kind, ts: p.tsMs, rx: p.rxMs, v: p.value });
      (kind === "spot" ? this.lat.chainlinkSpot : this.lat.chainlinkTwap).push(p.rxMs - p.tsMs);
      if (kind === "spot") this.fair.addChainlink({ tsMs: p.tsMs, rxMs: p.rxMs, value: p.value });
    });
  }

  async start(): Promise<void> {
    for (const a of this.accounts)
      this.log(`${this.tag(a)}restored ${a.store.open().length} open positions, ${a.store.awaiting().length} windows awaiting resolution, ${a.store.ledgerRows().length} ledger rows`);
    try {
      const closes = await binanceCloses1s(600);
      this.fair.seed(closes);
      this.log(`seeded vol window with ${closes.size} Binance 1s closes`);
    } catch (e) {
      this.log(`kline seed failed (${String(e)}); sigma needs ~60s of live mids`);
    }
    void this.measureClock();
    void this.probeOrderRtt();
    void this.checkGeoblock();
    for (const a of this.accounts) if (a.desk) {
      void a.desk.start();
      const desk = a.desk;
      this.intervals.push(setInterval(() => void desk.tick(), LIVE_TICK_MS));
    }
    this.bn.start();
    this.rtds.start();
    this.clob.start();
    this.intervals.push(
      setInterval(() => this.sampleBinance(), SAMPLE_EVERY_MS),
      setInterval(() => this.everySecond(), 1_000),
      setInterval(() => void this.settle(), SETTLE_EVERY_MS),
      setInterval(() => this.flushLatency(), 60_000),
      setInterval(() => void this.probeOrderRtt(), 60_000),
      setInterval(() => void this.checkGeoblock(), 30 * 60_000),
      setInterval(() => void this.measureClock(), 5 * 60_000),
      setInterval(() => this.logSummary(), SUMMARY_EVERY_MS),
    );
    for (const r of this.main.ledger())
      this.log(`LEDGER ${new Date(r.settledAtMs).toISOString().slice(0, 16)} ${r.side} cost ${r.costUsd.toFixed(2)} pnl ${r.pnlUsd.toFixed(2)}`);
    this.logSummary();
    if (this.onSnapshot) this.intervals.push(setInterval(() => this.publish(), PUBLISH_EVERY_MS));
    this.everySecond();
    void this.settle();
  }

  async stop(): Promise<void> {
    for (const i of this.intervals) clearInterval(i);
    for (const t of this.timers) clearTimeout(t);
    this.bn.stop();
    this.clob.stop();
    this.rtds.stop();
    for (const a of this.accounts) {
      for (const s of a.pending.values()) a.store.appendSignal({ ...s, complete: false });
      a.pending.clear();
    }
    this.flushLatency();
    for (const a of this.accounts) await a.store.close();
  }

  private status(feed: string, s: string): void {
    this.event({ k: "conn", feed, rx: this.now(), s });
    this.log(`[${feed}] ${s}`);
    for (const a of this.accounts) this.note(a, { kind: "FEED", atMs: this.now(), feed, text: s });
  }

  /** Log prefix of a strategy; the main one has none, so single-strategy logs read as before. */
  private tag(a: Account): string {
    return a === this.main ? "" : `[${a.key}] `;
  }

  /** Strategy keys and their configs, main first. */
  strategies(): { key: string; cfg: LagConfig }[] {
    return this.accounts.map((a) => ({ key: a.key, cfg: a.cfg }));
  }

  private account(key = "main"): Account {
    const a = this.accounts.find((x) => x.key === key);
    if (!a) throw new Error(`no strategy ${key}`);
    return a;
  }

  private note(a: Account, act: Activity): void {
    a.activity.push(act);
    if (a.activity.length > ACTIVITY_KEEP) a.activity.splice(0, a.activity.length - ACTIVITY_KEEP);
    this.publish();
  }

  private publish(): void {
    this.onSnapshot?.(this.snapshot());
  }

  private event(row: Record<string, unknown>): void {
    this.main.counts.events++;
    this.main.store.event(row);
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, Math.max(0, ms));
    this.timers.add(t);
  }

  private async measureClock(): Promise<void> {
    try {
      const c = await binanceClockOffset(this.now);
      this.clockOffsetMs = c.offsetMs;
      this.event({ k: "clock", rx: this.now(), offsetMs: c.offsetMs, rttMs: c.rttMs });
    } catch { /* keep the previous offset */ }
  }

  /** Paper order delay: this server's measured round trip to the CLOB plus signing, or the fixed setting. */
  private orderLatencyMs(a: Account = this.main): number {
    return orderLatencyMs(a.cfg, this.rtt);
  }

  /** What a real order would pay in network time: one timed request to the CLOB, once a minute. */
  private async probeOrderRtt(): Promise<void> {
    // A trading bot keeps its CLOB connection open, so time a request on a warm connection, not the TLS setup.
    const once = async () => {
      const t0 = performance.now();
      const res = await fetch("https://clob.polymarket.com/time", { signal: AbortSignal.timeout(5_000) });
      await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return performance.now() - t0;
    };
    let ms: number;
    try {
      await once();
      ms = await once();
    } catch { return; }
    this.rtt.push(ms);
    if (this.rtt.length > 30) this.rtt.shift();
  }

  /** Whether Polymarket would accept orders from this server's location, so the paper test matches a tradable setup. */
  private async checkGeoblock(): Promise<void> {
    try {
      const res = await fetch("https://polymarket.com/api/geoblock", { signal: AbortSignal.timeout(10_000) });
      const j = (await res.json()) as { blocked?: unknown; country?: unknown };
      if (typeof j.blocked !== "boolean") { this.log(`geoblock: unexpected answer ${JSON.stringify(j).slice(0, 120)}`); return; }
      this.geo = { blocked: j.blocked, country: typeof j.country === "string" ? j.country : null, checkedAtMs: this.now() };
      this.log(`geoblock: ${j.blocked ? "BLOCKED" : "allowed"} (${this.geo.country ?? "?"})`);
    } catch (err) {
      this.log(`geoblock: check failed (${String(err).slice(0, 80)})`);
    }
  }

  private flushLatency(): void {
    const row: Record<string, unknown> = { k: "lat", rx: this.now(), clockOffsetMs: this.clockOffsetMs };
    for (const [k, v] of Object.entries(this.lat)) row[k] = quant(v);
    this.event(row);
    this.lat = { binanceTrade: [], clob: [], chainlinkSpot: [], chainlinkTwap: [] };
  }

  private onBinance(m: BinanceMsg, rxMs: number): void {
    if (m.kind === "trade") {
      this.lastTrade = { ...m, rxMs };
      this.lat.binanceTrade.push(rxMs - m.eventMs);
      return;
    }
    this.lastTicker = { rxMs, bid: m.bid, ask: m.ask, mid: m.mid };
    this.fair.addMid(rxMs, m.mid);
    this.evaluate(rxMs);
  }

  private sampleBinance(): void {
    const t = this.lastTicker;
    if (!t || t.rxMs === this.lastSampledRx) return;
    this.lastSampledRx = t.rxMs;
    const tr = this.lastTrade;
    this.event({ k: "bn", rx: t.rxMs, mid: t.mid, b: t.bid, a: t.ask, tp: tr?.price, tE: tr?.eventMs, tT: tr?.tradeMs, trx: tr?.rxMs });
  }

  private onClob(events: ClobEvent[], rxMs: number): void {
    this.lastClobRx = rxMs;
    const touched = this.books.apply(events, rxMs);
    for (const e of events) if (e.kind !== "tick" && e.exMs != null) { this.lat.clob.push(rxMs - e.exMs); break; }
    for (const ev of events) {
      if (ev.kind !== "trade") continue;
      const who = this.assetSide.get(ev.assetId);
      if (who) this.event({ k: "pt", rx: rxMs, ex: ev.exMs, w: who.start, s: who.side, px: ev.price, sz: ev.size, side: ev.side });
      this.recentTrades.push({ assetId: ev.assetId, exMs: ev.exMs, rxMs, price: ev.price, size: ev.size });
      if (this.recentTrades.length > 500) this.recentTrades.splice(0, this.recentTrades.length - 500);
    }
    for (const [assetId, state] of touched) {
      const who = this.assetSide.get(assetId);
      if (!who) continue;
      const t = topOf(state);
      const key = `${t.bid}|${t.bidSize}|${t.ask}|${t.askSize}`;
      if (this.lastTop.get(assetId) === key) continue;
      this.lastTop.set(assetId, key);
      this.event({ k: "bk", rx: rxMs, ex: state.exMs, w: who.start, s: who.side, bb: t.bid, bbs: t.bidSize, ba: t.ask, bas: t.askSize });
    }
  }

  private current(m: Market, nowMs: number): Win | null {
    return m.windows.get(windowStartSec(nowMs, m.windowSec)) ?? null;
  }

  private marketOf(a: Account): Market {
    return this.markets.get(a.cfg.windowSec)!;
  }

  /** Every signal record so far (filled, missed, interrupted), oldest first. */
  signals(key?: string): unknown[] {
    return this.account(key).store.signalRows<unknown>();
  }

  /** Gamma winners of every window the bot signalled in, missed ones included. */
  outcomes(key?: string): unknown[] {
    return this.account(key).store.outcomeRows();
  }

  /** Settled bets, oldest first. */
  ledger(key?: string): readonly LedgerRow[] {
    return this.account(key).ledger();
  }

  /** Signals, fills, misses and settles of the main strategy. */
  get counts() {
    return this.main.counts;
  }

  /** Results the sizing rule sees: settled bets, then bets whose window is over and whose market already shows the
   * winner (Polymarket publishes the official result 5-10 minutes later, after the next bet). */
  private sizingResults(a: Account, nowMs: number): boolean[] {
    const done = a.ledger().map((r) => ({ t: r.openedAtMs, won: r.pnlUsd > 0 }));
    const pending: Position[] = [...a.store.open()];
    // Live bets skipped for being under $1 count as the paper rule would have seen them: Gamma's winner once known,
    // else the market's verdict like an open bet. Without this the 0.5% after a loss, always under $1 on a small
    // wallet, would never produce the result that returns the stake to full size.
    for (const s of a.desk?.sizingSkips() ?? []) {
      const winner = a.winners.get(s.slug);
      if (winner) done.push({ t: s.atMs, won: winner === s.side });
      else pending.push({ ...s, shares: 0, avgPrice: 0, costUsd: 0, feeUsd: 0, openedAtMs: s.atMs, signalId: s.id });
    }
    const settled = done.sort((x, y) => x.t - y.t).map((x) => x.won);
    const ended: (boolean | null)[] = [];
    for (const p of pending.sort((x, y) => x.openedAtMs - y.openedAtMs)) {
      const now = viewPosition(p, nowMs, this.books.latest(p.tokenId)).winChance;
      if (windowEndMs(p.slug) <= nowMs) ended.push(provisionalWon(now ?? a.lastChance(p)));
    }
    const known: boolean[] = [];
    for (const won of ended) { if (won == null) break; known.push(won); }
    return [...settled, ...known];
  }

  /** Running results and the speed check as log lines, so a headless deploy can be read from its logs alone. */
  private logSummary(): void {
    for (const a of this.accounts) {
      const rows = a.store.ledgerRows();
      const pnl = rows.reduce((s, r) => s + r.pnlUsd, 0), staked = rows.reduce((s, r) => s + r.costUsd, 0);
      const won = rows.filter((r) => r.pnlUsd > 0).length;
      const st = ledgerStats(rows, a.cfg.startBalanceUsd);
      this.log(`${this.tag(a)}RESULTS balance ${a.balance().toFixed(2)} cash ${a.cash().toFixed(2)} settled ${rows.length} won ${won} pnl ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} staked ${staked.toFixed(2)} open ${a.store.open().length} worst ${(st.worstUsd ?? 0).toFixed(2)} longestLosingStreak ${st.longestLosingStreak} maxDrawdown ${st.maxDrawdownUsd.toFixed(2)}`);
      const winner = new Map(a.store.outcomeRows().map((o) => [o.slug, o.winner] as const));
      this.log(this.tag(a) + speedLine(speedSummary(a.store.signalRows<SpeedSignal>(), winner)));
    }
  }

  private evaluate(nowMs: number): void {
    for (const m of this.markets.values()) {
      const w = this.current(m, nowMs);
      if (w?.info) this.evaluateWindow(m, w, w.info, nowMs);
    }
  }

  private evaluateWindow(m: Market, w: Win, info: WindowInfo, nowMs: number): void {
    for (const a of this.accounts) {
      if (a.cfg.windowSec !== m.windowSec) continue;
      const d = decide({
        nowMs, window: { slug: info.slug, endMs: info.endMs }, beat: w.beat?.beat ?? null, store: this.fair,
        up: this.books.latest(info.up), down: this.books.latest(info.down), entered: a.store.entered(info.slug),
      }, a.cfg);
      a.lastDecision = d;
      a.lastDecisionMs = nowMs;
      if (d.kind === "signal") this.fire(a, d, w, info, nowMs);
    }
  }

  private fire(a: Account, d: Extract<Decision, { kind: "signal" }>, w: Win, info: WindowInfo, nowMs: number): void {
    const cfg = a.cfg, tag = this.tag(a);
    a.store.enter(info.slug);
    const id = `${info.slug}#${a.store.entered(info.slug)}`;
    const tokenId = d.side === "UP" ? info.up : info.down;
    const tick = this.books.tick(tokenId);
    const limit = limitPrice(d.decisionAsk, cfg.slippage, tick);
    const feeRate = info.feeRate ?? TAKER_FEE_RATE;
    const pct = stakePctAt(cfg, nowMs, stakePctFor(cfg, this.sizingResults(a, nowMs)));
    // The live account sizes with the same rule on its real value; fees are paid on top, so it keeps that room in cash.
    const stake = a.desk
      ? stakeFor({ ...cfg, stakePct: pct }, a.desk.equityUsd() ?? 0, (a.desk.cashUsd() ?? 0) / CASH_MARGIN)
      : stakeFor({ ...cfg, stakePct: pct }, a.balance(), a.cash());
    // The real order goes out first: everything below is bookkeeping.
    const live = a.desk?.place(
      { id, slug: info.slug, side: d.side, tokenId, conditionId: info.conditionId, limit, tick, feeRate, gap: d.gap, signalId: id, stakeUsd: +stake.toFixed(2) },
      this.geo?.blocked ?? null,
    );
    const upState = this.books.latest(info.up), downState = this.books.latest(info.down);
    const ownState = d.side === "UP" ? upState : downState;
    const withRx = (s: BookState | null) => ({ ...topOf(s), rxMs: s?.rxMs ?? null });
    const cl = this.fair.latestChainlink(nowMs);
    const latency = this.orderLatencyMs(a);
    const sig: SignalRecord = {
      id, slug: info.slug, side: d.side, decidedAtMs: nowMs, secondsLeft: d.fair.secondsLeft, gap: d.gap, fair: d.fair,
      beatSource: w.beat!.source, upMid: d.upMid, book: { UP: withRx(upState), DOWN: withRx(downState) },
      decisionAsk: d.decisionAsk, limit, tick, feeRate, latencyMs: latency, stakeUsd: stake,
      ages: {
        binanceMs: nowMs - d.fair.binanceRxMs, chainlinkMs: cl ? nowMs - cl.tsMs : -1,
        bookMs: ownState ? nowMs - ownState.rxMs : null,
      },
      shadow: {}, followUpMid: {},
      ...(cfg.site ? { site: cfg.site } : {}),
    };
    a.pending.set(id, sig);
    a.gapById.set(id, d.gap);
    a.counts.signals++;
    this.log(`${tag}SIGNAL ${id} ${d.side} left=${d.fair.secondsLeft.toFixed(1)}s fair=${d.fair.fair.toFixed(3)} upMid=${d.upMid.toFixed(3)} gap=${fmtSigned(d.gap)} ask=${d.decisionAsk} limit=${limit}`);
    this.note(a, { kind: "SIGNAL", atMs: nowMs, id, side: d.side, gap: d.gap, ask: d.decisionAsk, limit });
    if (live) void live.then((r) => this.onLive(a, sig, r), (e) => this.log(`${tag}LIVE ${id} desk error ${String(e)}`));

    const priceAt = (delayMs: number) => {
      const arrivalMs = nowMs + delayMs;
      return { ...paperFill(this.books.at(tokenId, arrivalMs), limit, stake, feeRate), arrivalMs };
    };
    // Timers fire a few ms late on purpose: the tape lookup is by receive time, so jitter cannot change the result.
    this.later(nowMs + latency + 5 - this.now(), () => {
      const r = priceAt(latency);
      sig.fill = r;
      if (a.desk) return;
      if (r.fill.status === "FILLED") {
        a.counts.filled++;
        a.store.addPosition({
          id, slug: info.slug, side: d.side, tokenId, shares: r.fill.shares, avgPrice: r.fill.avgPrice, costUsd: r.fill.costUsd,
          feeUsd: r.fill.feeUsd, openedAtMs: r.arrivalMs, signalId: id, gap: d.gap, ...(cfg.site ? { site: cfg.site } : {}),
        });
        this.log(`${tag}FILL ${id} ${d.side} ${r.fill.shares} @ ${r.fill.avgPrice.toFixed(4)} cost $${r.fill.costUsd.toFixed(2)}${r.fill.partial ? " (partial)" : ""} arrival ask=${r.book.ask}`);
        this.note(a, {
          kind: "FILLED", atMs: r.arrivalMs, id, side: d.side, shares: r.fill.shares, avgPrice: r.fill.avgPrice, costUsd: r.fill.costUsd,
          partial: r.fill.partial,
        });
      } else {
        a.counts.missed++;
        this.log(`${tag}MISSED ${id} ${d.side} ${r.fill.reason} arrival bid/ask=${r.book.bid}/${r.book.ask} limit=${limit}`);
        this.note(a, {
          kind: "MISSED", atMs: r.arrivalMs, id, side: d.side, reason: r.fill.reason, decisionAsk: d.decisionAsk, arrivalAsk: r.book.ask, limit,
        });
      }
    });
    for (const ms of SHADOW_MS) this.later(nowMs + ms + 5 - this.now(), () => { sig.shadow[`${ms}`] = priceAt(ms); });
    for (const k of FOLLOW_SEC) this.later(nowMs + k * 1000 + 5 - this.now(), () => {
      sig.followUpMid[`${k}`] = midOf(this.books.at(info.up, nowMs + k * 1000));
    });
    this.later(nowMs + 30_000 + 20 - this.now(), () => {
      a.pending.delete(id);
      a.signalHistory.push(sig);
      a.store.appendSignal({ ...sig, complete: true });
    });
  }

  /** What the live desk did with a signal: a real fill is a bet; anything else is logged and shown as activity. */
  private onLive(a: Account, sig: SignalRecord, r: LiveResult): void {
    sig.live = r;
    const tag = this.tag(a);
    if (r.kind === "FILLED") {
      const p = r.position;
      a.counts.filled++;
      this.log(`${tag}LIVE FILL ${sig.id} ${p.side} ${p.shares} @ ${p.avgPrice.toFixed(4)} cost $${p.costUsd.toFixed(2)} in ${r.ackMs - r.sentMs}ms (sign ${r.signMs} post ${r.postMs})`);
      this.note(a, { kind: "FILLED", atMs: r.ackMs, id: sig.id, side: p.side, shares: p.shares, avgPrice: p.avgPrice, costUsd: p.costUsd, partial: false });
      // The trade event usually lands before the order's answer; look again a little later in case it did not.
      this.later(1_500, () => {
        const t = this.recentTrades.find((x) => x.assetId === p.tokenId && x.rxMs >= r.sentMs - 50 && x.rxMs <= r.ackMs + 1_500);
        sig.liveMatch = t ? {
          matchMs: t.exMs == null ? null : t.exMs - r.sentMs, seenMs: t.rxMs - r.sentMs, price: t.price, size: t.size,
          exact: Math.abs(t.price - p.avgPrice) < 0.0051 && Math.abs(t.size - p.shares) < 0.02,
        } : null;
        this.log(`${tag}LIVE MATCH ${sig.id} ${t ? `Polymarket stamped the trade at +${sig.liveMatch!.matchMs ?? "?"}ms, feed showed it at +${sig.liveMatch!.seenMs}ms (${t.size} @ ${t.price}${sig.liveMatch!.exact ? ", ours" : ", maybe ours"})` : "no trade seen on the feed"}; order answered at +${r.ackMs - r.sentMs}ms`);
      });
      return;
    }
    if (r.kind === "NO_FILL" || r.kind === "UNKNOWN") a.counts.missed++;
    const text = r.kind === "NO_FILL" ? `NO_FILL ${r.reason} (sign ${r.signMs}ms post ${r.postMs}ms)`
      : r.kind === "SKIPPED" || r.kind === "HALTED" ? `${r.kind} ${r.reason}`
      : r.kind === "UNKNOWN" ? `UNKNOWN ${r.error}` : `DRY signed in ${r.ackMs - r.sentMs}ms`;
    this.log(`${tag}LIVE ${sig.id} ${text}`);
    this.note(a, { kind: "FEED", atMs: this.now(), feed: "live", text: `${sig.side} ${text}` });
  }

  /** Every second, for every strategy: note each open bet's market price while its book has one (the book empties when
   * the window ends, so the last price seen is the market's verdict), and save it on the bet once its window closes. */
  private markOpenBets(nowMs: number): void {
    for (const a of this.accounts) for (const p of a.store.open()) {
      const chance = viewPosition(p, nowMs, this.books.latest(p.tokenId)).winChance;
      if (chance != null) a.lastWinChance.set(p.id, chance);
      const last = a.lastWinChance.get(p.id);
      if (windowEndMs(p.slug) <= nowMs && last != null && p.closeWinChance == null) a.store.updatePosition(p.id, { closeWinChance: last });
    }
    // Live bets skipped for being under $1 count for sizing too, so their market price is followed the same way.
    for (const a of this.accounts) for (const s of a.desk?.sizingSkips() ?? []) {
      if (a.winners.has(s.slug)) continue;
      const chance = midOf(this.books.latest(s.tokenId)) ?? topOf(this.books.latest(s.tokenId)).bid;
      if (chance != null) a.lastWinChance.set(s.id, chance);
    }
  }

  private everySecond(): void {
    const nowMs = this.now();
    this.markOpenBets(nowMs);
    const held = new Set(this.accounts.flatMap((a) => a.store.open().map((p) => p.tokenId)));
    for (const m of this.markets.values()) {
      const cur = windowStartSec(nowMs, m.windowSec);
      this.ensureWindow(m, cur, nowMs);
      if ((cur + m.windowSec) * 1000 - nowMs <= SUBSCRIBE_AHEAD_MS) this.ensureWindow(m, cur + m.windowSec, nowMs);
      for (const [start, w] of m.windows) {
        if ((start + m.windowSec) * 1000 + DROP_AFTER_END_MS > nowMs) continue;
        if (w.info) this.drop([w.info.up, w.info.down].filter((id) => !held.has(id)));
        m.windows.delete(start);
      }
      const w = m.windows.get(cur);
      if (w?.info && !w.beat) this.resolveBeatFor(m, w, nowMs);
    }
    const inWindows = new Set([...this.markets.values()].flatMap((m) => [...m.windows.values()].flatMap((w) => (w.info ? [w.info.up, w.info.down] : []))));
    this.drop([...this.held].filter((id) => !held.has(id) && !inWindows.has(id)));
    this.held = held;
    this.clob.subscribe([...held]);
    const snap = this.snapshot(nowMs);
    const v = snap.window;
    this.event({
      k: "tick", rx: nowMs, slug: v?.slug ?? null, left: v?.secondsLeft ?? null, fair: v?.fair?.fair ?? null, mid: v?.upMid ?? null,
      gap: v?.gap ?? null, reason: v?.reason ?? "NO_DECISION", S: v?.fair?.S ?? null, basis: v?.fair?.basis ?? null,
      sigma: v?.fair?.sigma ?? null, beat: v?.beat?.value ?? null,
    });
    this.log(headlessLine(snap));
    const cl = this.fair.latestChainlink(nowMs);
    for (const m of this.markets.values()) {
      const a = this.accounts.find((x) => x.cfg.windowSec === m.windowSec)!;
      const w = this.current(m, nowMs);
      const wv = w ? this.windowView(a, m, w, nowMs, cl?.value ?? null) : null;
      m.series.push({
        t: Math.floor(nowMs / 1000), slug: wv?.slug ?? null, up: wv?.upMid ?? null, fair: wv?.fair?.fair ?? null,
        bn: wv?.fair?.S ?? null, cl: wv?.chainlink ?? null, beat: wv?.beat?.value ?? null,
      });
      if (m.series.length > SERIES_KEEP) m.series.splice(0, m.series.length - SERIES_KEEP);
    }
  }

  /** Recent per-second chart points of a strategy's market (the main one by default), oldest first. */
  chartSeries(key?: string): readonly ChartPoint[] {
    return this.marketOf(this.account(key)).series;
  }

  private drop(ids: string[]): void {
    this.clob.unsubscribe(ids);
    for (const id of ids) { this.books.forget(id); this.assetSide.delete(id); this.lastTop.delete(id); }
  }

  private ensureWindow(m: Market, startSec: number, nowMs: number): void {
    let w = m.windows.get(startSec);
    if (!w) m.windows.set(startSec, (w = { startSec, info: null, loading: false, lastFetchMs: 0, beat: null }));
    if (w.info || w.loading || nowMs - w.lastFetchMs < 3_000) return;
    w.loading = true;
    w.lastFetchMs = nowMs;
    fetchWindow(startSec, m.windowSec).then(
      (info) => {
        w.info = info;
        this.assetSide.set(info.up, { start: startSec, side: "UP" });
        this.assetSide.set(info.down, { start: startSec, side: "DOWN" });
        this.clob.subscribe([info.up, info.down]);
        for (const a of this.accounts) if (a.desk && a.cfg.windowSec === m.windowSec) void a.desk.warm([info.up, info.down]);
        this.event({ k: "win", rx: this.now(), slug: info.slug, up: info.up, down: info.down, feeRate: info.feeRate });
      },
      (e) => this.log(`[gamma] ${String(e instanceof Error ? e.message : e).slice(0, 100)}`),
    ).finally(() => (w.loading = false));
  }

  /** Same order as the live bot: Gamma priceToBeat, previous window's finalPrice, RTDS TWAP60 stamped at the start second. */
  private resolveBeatFor(m: Market, w: Win, nowMs: number): void {
    const prevStart = w.startSec - m.windowSec;
    const prev = m.windows.get(prevStart);
    const r = resolveBeat({
      gammaPriceToBeat: w.info?.priceToBeat ?? null,
      prevWindowFinalPrice: prev?.info?.finalPrice ?? null,
      rtdsTwapAtStart: this.rtds.twapAtSecond(w.startSec),
    });
    if (r) {
      w.beat = r;
      this.event({ k: "beat", rx: nowMs, slug: w.info!.slug, beat: r.beat, source: r.source });
      this.log(`beat ${w.info!.slug} ${r.beat.toFixed(2)} via ${r.source}`);
    } else if (nowMs - w.startSec * 1000 > 5_000 && nowMs - w.lastFetchMs > 10_000 && !w.loading) {
      // No RTDS print at the start second (e.g. a reconnect): poll Gamma for priceToBeat / previous finalPrice.
      w.lastFetchMs = nowMs;
      w.loading = true;
      void fetchWindow(w.startSec, m.windowSec).then((i) => { w.info = i; }, () => {}).finally(() => (w.loading = false));
      void fetchWindow(prevStart, m.windowSec).then((i) => {
        const p = m.windows.get(prevStart);
        if (p) p.info = i;
        else m.windows.set(prevStart, { startSec: prevStart, info: i, loading: false, lastFetchMs: nowMs, beat: null });
      }, () => {});
    }
  }

  private async settle(): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    try {
      for (const a of this.accounts) {
        const rows = await settleDue(a.store, this.now(), async (slug) => {
          const i = await within(fetchWindow(startSecOfSlug(slug), windowSecOfSlug(slug)), 15_000, `resolve ${slug}`);
          return i.winner ? { slug, winner: i.winner, priceToBeat: i.priceToBeat, finalPrice: i.finalPrice } : null;
        });
        for (const r of rows) this.logSettle(a, r);
        a.desk?.onSettled(rows);
        a.winners = new Map(a.store.outcomeRows().map((o) => [o.slug, o.winner] as const));
      }
    } finally {
      this.settling = false;
    }
  }

  private logSettle(a: Account, r: LedgerRow): void {
    a.counts.settled++;
    this.log(`${this.tag(a)}SETTLE ${r.id} ${r.side} winner=${r.winner} ${r.shares} sh @ ${r.avgPrice.toFixed(4)} pnl ${fmtSigned(r.pnlUsd, 2)} (${fmtSigned(r.pnlPerShare, 4)}/sh) total ${fmtSigned(a.balance() - a.cfg.startBalanceUsd, 2)}`);
    this.note(a, settleActivity(r));
  }

  /** Paper: the configured start. Live: whatever makes start + settled P&L equal the wallet's real worth, so the
   * dashboard's balance is real money and deposits count as starting money, not profit. */
  private startBalance(a: Account): number {
    const worth = a.desk?.equityUsd();
    if (worth == null) return a.cfg.startBalanceUsd;
    return worth - a.store.ledgerRows().reduce((s, r) => s + r.pnlUsd, 0);
  }

  /** The live view of one strategy (the main one by default); feeds, window prices and speed are shared. */
  snapshot(nowMs = this.now(), key?: string): LagSnapshot {
    const a = this.account(key), m = this.marketOf(a);
    const w = this.current(m, nowMs);
    const cl = this.fair.latestChainlink(nowMs);
    const cfg = { ...a.cfg, startBalanceUsd: this.startBalance(a) };
    return {
      atMs: nowMs,
      startedAtMs: this.startedAtMs,
      outDir: a.outDir,
      cfg,
      feeds: feedsOf({
        binance: this.lastTicker ? nowMs - this.lastTicker.rxMs : null,
        chainlink: cl ? nowMs - cl.tsMs : null,
        book: this.lastClobRx ? nowMs - this.lastClobRx : null,
      }, this.cfg),
      window: w && this.windowView(a, m, w, nowMs, cl?.value ?? null),
      positions: a.store.open().map((p) => withVerdict(viewPosition(a.withGap(p), nowMs, this.books.latest(p.tokenId)), a.lastChance(p))),
      results: summarizeLedger(a.store.ledgerRows(), cfg.startBalanceUsd),
      live: a.desk?.status() ?? null,
      lagCheck: lagCheckOf([...a.signalHistory, ...a.pending.values()], this.orderLatencyMs(a), a.winners),
      activity: [...a.activity],
      counts: { signals: a.counts.signals, filled: a.counts.filled, missed: a.counts.missed, settled: a.counts.settled },
      geoblock: this.geo,
      orderLatencyMs: this.orderLatencyMs(a),
      nextStakePct: stakePctAt(a.cfg, nowMs, stakePctFor(a.cfg, this.sizingResults(a, nowMs))),
      orderRttMs: this.rtt.length ? (() => {
        const s = [...this.rtt].sort((a, b) => a - b);
        return { p50: s[Math.floor(s.length / 2)]!, p90: s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]!, n: s.length };
      })() : null,
    };
  }

  private windowView(a: Account, m: Market, w: Win, nowMs: number, chainlink: number | null): WindowView {
    // Decisions run on Binance ticks; one older than 2s (Binance silent, or a new window) is not shown as current.
    const d = a.lastDecision && a.lastDecisionMs > nowMs - 2_000 ? a.lastDecision : null;
    const fair = d?.fair ?? null;
    const upMid = midOf(w.info ? this.books.latest(w.info.up) : null);
    return {
      startSec: w.startSec,
      lengthSec: m.windowSec,
      slug: w.info?.slug ?? null,
      secondsLeft: (w.startSec + m.windowSec) - nowMs / 1000,
      beat: w.beat && { value: w.beat.beat, source: w.beat.source },
      binanceMid: this.lastTicker?.mid ?? null,
      chainlink,
      fair,
      upMid,
      gap: fair && upMid != null ? fair.fair - upMid : null,
      reason: d ? (d.kind === "skip" ? d.reason : "SIGNAL") : "NO_DECISION",
    };
  }
}

const settleActivity = (r: LedgerRow): Activity => ({
  kind: "SETTLE", atMs: r.settledAtMs, id: r.id, side: r.side, won: r.side === r.winner, pnlUsd: r.pnlUsd,
});

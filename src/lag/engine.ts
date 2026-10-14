/**
 * Event-driven paper test of the Binance-lead edge. Feeds push into the book registry and the fair store; a
 * throttled Binance-driven evaluation runs the pure gate; a signal is priced against the book in effect at
 * decision + latency (plus 1s and 3s shadows) and followed for 30s. Paper only: there is no order code here.
 */
import { resolveBeat, type BeatSource } from "../edge/beat.js";
import { TAKER_FEE_RATE } from "../edge/settle.js";
import { midOf, topOf, type BookState, type Top } from "./book.js";
import { BinanceFeed, binanceClockOffset, binanceCloses1s, type BinanceMsg } from "./binance.js";
import { TappedRtds } from "./chainlink.js";
import { Books, ClobFeed, type ClobEvent } from "./clob.js";
import { FairStore, type FairSnapshot } from "./fair.js";
import { limitPrice, paperFill, type ArrivalBook, type FillResult } from "./fill.js";
import { fetchWindow, windowStartSec, type WindowInfo } from "./gamma.js";
import { decide, type Decision, type LagConfig, type Side } from "./signal.js";
import { LagStore, settleDue, type LedgerRow } from "./store.js";

const EVAL_EVERY_MS = 100;
const SAMPLE_EVERY_MS = 100;
const SUBSCRIBE_AHEAD_MS = 20_000;
const DROP_AFTER_END_MS = 40_000;
const SETTLE_EVERY_MS = 15_000;
const SHADOW_MS = [1_000, 3_000] as const;
const FOLLOW_SEC = [1, 2, 3, 5, 10, 30] as const;

type Win = {
  startSec: number;
  info: WindowInfo | null;
  loading: boolean;
  lastFetchMs: number;
  beat: { beat: number; source: BeatSource } | null;
};

type SignalRecord = {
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
  complete?: boolean;
};

type LatBucket = Record<"binanceTrade" | "clob" | "chainlinkSpot" | "chainlinkTwap", number[]>;

const fmtSigned = (x: number | null, d = 3) => (x == null ? "  -   " : `${x >= 0 ? "+" : ""}${x.toFixed(d)}`);
const quant = (a: number[]) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { n: s.length, p10: q(0.1), p50: q(0.5), p90: q(0.9), max: s[s.length - 1]! };
};

export class LagEngine {
  private readonly fair = new FairStore();
  private readonly books = new Books();
  private readonly store: LagStore;
  private readonly bn: BinanceFeed;
  private readonly clob: ClobFeed;
  private readonly rtds: TappedRtds;
  private readonly windows = new Map<number, Win>();
  private readonly assetSide = new Map<string, { start: number; side: Side }>();
  private readonly lastTop = new Map<string, string>();
  private readonly pending = new Map<string, SignalRecord>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private intervals: ReturnType<typeof setInterval>[] = [];
  private lastEvalMs = 0;
  private lastDecision: Decision | null = null;
  private lastDecisionMs = 0;
  private lastTicker: { rxMs: number; bid: number; ask: number; mid: number } | null = null;
  private lastSampledRx = 0;
  private lastTrade: { price: number; eventMs: number; tradeMs: number; rxMs: number } | null = null;
  private lastClobRx = 0;
  private lat: LatBucket = { binanceTrade: [], clob: [], chainlinkSpot: [], chainlinkTwap: [] };
  private clockOffsetMs: number | null = null;
  private settling = false;
  readonly counts = { signals: 0, filled: 0, missed: 0, settled: 0, events: 0 };

  constructor(private readonly cfg: LagConfig, outDir: string, private readonly log: (line: string) => void, private readonly now: () => number = Date.now) {
    this.store = new LagStore(outDir);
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
    const restored = this.store.open().length, awaiting = this.store.awaiting().length;
    this.log(`restored ${restored} open positions, ${awaiting} windows awaiting resolution, ${this.store.ledgerRows().length} ledger rows`);
    try {
      const closes = await binanceCloses1s(600);
      this.fair.seed(closes);
      this.log(`seeded vol window with ${closes.size} Binance 1s closes`);
    } catch (e) {
      this.log(`kline seed failed (${String(e)}); sigma needs ~60s of live mids`);
    }
    void this.measureClock();
    this.bn.start();
    this.rtds.start();
    this.clob.start();
    this.intervals.push(
      setInterval(() => this.sampleBinance(), SAMPLE_EVERY_MS),
      setInterval(() => this.everySecond(), 1_000),
      setInterval(() => void this.settle(), SETTLE_EVERY_MS),
      setInterval(() => this.flushLatency(), 60_000),
      setInterval(() => void this.measureClock(), 5 * 60_000),
    );
    this.everySecond();
    void this.settle();
  }

  async stop(): Promise<void> {
    for (const i of this.intervals) clearInterval(i);
    for (const t of this.timers) clearTimeout(t);
    this.bn.stop();
    this.clob.stop();
    this.rtds.stop();
    for (const s of this.pending.values()) this.store.appendSignal({ ...s, complete: false });
    this.pending.clear();
    this.flushLatency();
    await this.store.close();
  }

  private status(feed: string, s: string): void {
    this.event({ k: "conn", feed, rx: this.now(), s });
    this.log(`[${feed}] ${s}`);
  }

  private event(row: Record<string, unknown>): void {
    this.counts.events++;
    this.store.event(row);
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
    if (rxMs - this.lastEvalMs >= EVAL_EVERY_MS) {
      this.lastEvalMs = rxMs;
      this.evaluate(rxMs);
    }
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

  private current(nowMs: number): Win | null {
    return this.windows.get(windowStartSec(nowMs)) ?? null;
  }

  private evaluate(nowMs: number): void {
    const w = this.current(nowMs);
    if (!w?.info) return;
    const d = decide({
      nowMs, window: { slug: w.info.slug, endMs: w.info.endMs }, beat: w.beat?.beat ?? null, store: this.fair,
      up: this.books.latest(w.info.up), down: this.books.latest(w.info.down), entered: this.store.entered(w.info.slug),
    }, this.cfg);
    this.lastDecision = d;
    this.lastDecisionMs = nowMs;
    if (d.kind === "signal") this.fire(d, w, w.info, nowMs);
  }

  private fire(d: Extract<Decision, { kind: "signal" }>, w: Win, info: WindowInfo, nowMs: number): void {
    this.store.enter(info.slug);
    const id = `${info.slug}#${this.store.entered(info.slug)}`;
    const tokenId = d.side === "UP" ? info.up : info.down;
    const tick = this.books.tick(tokenId);
    const limit = limitPrice(d.decisionAsk, this.cfg.slippage, tick);
    const feeRate = info.feeRate ?? TAKER_FEE_RATE;
    const upState = this.books.latest(info.up), downState = this.books.latest(info.down);
    const ownState = d.side === "UP" ? upState : downState;
    const withRx = (s: BookState | null) => ({ ...topOf(s), rxMs: s?.rxMs ?? null });
    const cl = this.fair.latestChainlink(nowMs);
    const sig: SignalRecord = {
      id, slug: info.slug, side: d.side, decidedAtMs: nowMs, secondsLeft: d.fair.secondsLeft, gap: d.gap, fair: d.fair,
      beatSource: w.beat!.source, upMid: d.upMid, book: { UP: withRx(upState), DOWN: withRx(downState) },
      decisionAsk: d.decisionAsk, limit, tick, feeRate, latencyMs: this.cfg.latencyMs, stakeUsd: this.cfg.stakeUsd,
      ages: {
        binanceMs: nowMs - d.fair.binanceRxMs, chainlinkMs: cl ? nowMs - cl.tsMs : -1,
        bookMs: ownState ? nowMs - ownState.rxMs : null,
      },
      shadow: {}, followUpMid: {},
    };
    this.pending.set(id, sig);
    this.counts.signals++;
    this.log(`SIGNAL ${id} ${d.side} left=${d.fair.secondsLeft.toFixed(1)}s fair=${d.fair.fair.toFixed(3)} upMid=${d.upMid.toFixed(3)} gap=${fmtSigned(d.gap)} ask=${d.decisionAsk} limit=${limit}`);

    const priceAt = (delayMs: number) => {
      const arrivalMs = nowMs + delayMs;
      return { ...paperFill(this.books.at(tokenId, arrivalMs), limit, this.cfg.stakeUsd, feeRate), arrivalMs };
    };
    // Timers fire a few ms late on purpose: the tape lookup is by receive time, so jitter cannot change the result.
    this.later(nowMs + this.cfg.latencyMs + 5 - this.now(), () => {
      const r = priceAt(this.cfg.latencyMs);
      sig.fill = r;
      if (r.fill.status === "FILLED") {
        this.counts.filled++;
        this.store.addPosition({
          id, slug: info.slug, side: d.side, tokenId, shares: r.fill.shares, avgPrice: r.fill.avgPrice, costUsd: r.fill.costUsd,
          feeUsd: r.fill.feeUsd, openedAtMs: r.arrivalMs, signalId: id,
        });
        this.log(`FILL ${id} ${d.side} ${r.fill.shares} @ ${r.fill.avgPrice.toFixed(4)} cost $${r.fill.costUsd.toFixed(2)}${r.fill.partial ? " (partial)" : ""} arrival ask=${r.book.ask}`);
      } else {
        this.counts.missed++;
        this.log(`MISSED ${id} ${d.side} ${r.fill.reason} arrival bid/ask=${r.book.bid}/${r.book.ask} limit=${limit}`);
      }
    });
    for (const ms of SHADOW_MS) this.later(nowMs + ms + 5 - this.now(), () => { sig.shadow[`${ms}`] = priceAt(ms); });
    for (const k of FOLLOW_SEC) this.later(nowMs + k * 1000 + 5 - this.now(), () => {
      sig.followUpMid[`${k}`] = midOf(this.books.at(info.up, nowMs + k * 1000));
    });
    this.later(nowMs + 30_000 + 20 - this.now(), () => {
      this.pending.delete(id);
      this.store.appendSignal({ ...sig, complete: true });
    });
  }

  private everySecond(): void {
    const nowMs = this.now();
    const cur = windowStartSec(nowMs);
    this.ensureWindow(cur, nowMs);
    if ((cur + 300) * 1000 - nowMs <= SUBSCRIBE_AHEAD_MS) this.ensureWindow(cur + 300, nowMs);
    for (const [start, w] of this.windows) {
      if ((start + 300) * 1000 + DROP_AFTER_END_MS > nowMs) continue;
      if (w.info) {
        this.clob.unsubscribe([w.info.up, w.info.down]);
        for (const id of [w.info.up, w.info.down]) { this.books.forget(id); this.assetSide.delete(id); this.lastTop.delete(id); }
      }
      this.windows.delete(start);
    }
    const w = this.windows.get(cur);
    if (w?.info && !w.beat) this.resolveBeatFor(w, nowMs);
    this.consoleLine(nowMs, w ?? null);
  }

  private ensureWindow(startSec: number, nowMs: number): void {
    let w = this.windows.get(startSec);
    if (!w) this.windows.set(startSec, (w = { startSec, info: null, loading: false, lastFetchMs: 0, beat: null }));
    if (w.info || w.loading || nowMs - w.lastFetchMs < 3_000) return;
    w.loading = true;
    w.lastFetchMs = nowMs;
    fetchWindow(startSec).then(
      (info) => {
        w.info = info;
        this.assetSide.set(info.up, { start: startSec, side: "UP" });
        this.assetSide.set(info.down, { start: startSec, side: "DOWN" });
        this.clob.subscribe([info.up, info.down]);
        this.event({ k: "win", rx: this.now(), slug: info.slug, up: info.up, down: info.down, feeRate: info.feeRate });
      },
      (e) => this.log(`[gamma] ${String(e instanceof Error ? e.message : e).slice(0, 100)}`),
    ).finally(() => (w.loading = false));
  }

  /** Same order as the live bot: Gamma priceToBeat, previous window's finalPrice, RTDS TWAP60 stamped at the start second. */
  private resolveBeatFor(w: Win, nowMs: number): void {
    const prev = this.windows.get(w.startSec - 300);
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
      void fetchWindow(w.startSec).then((i) => { w.info = i; }, () => {}).finally(() => (w.loading = false));
      void fetchWindow(w.startSec - 300).then((i) => {
        const p = this.windows.get(w.startSec - 300);
        if (p) p.info = i;
        else this.windows.set(w.startSec - 300, { startSec: w.startSec - 300, info: i, loading: false, lastFetchMs: nowMs, beat: null });
      }, () => {});
    }
  }

  private async settle(): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    try {
      const rows = await settleDue(this.store, this.now(), async (slug) => {
        const i = await fetchWindow(Number(slug.split("-").pop()));
        return i.winner ? { slug, winner: i.winner, priceToBeat: i.priceToBeat, finalPrice: i.finalPrice } : null;
      });
      for (const r of rows) this.logSettle(r);
    } finally {
      this.settling = false;
    }
  }

  private logSettle(r: LedgerRow): void {
    this.counts.settled++;
    this.log(`SETTLE ${r.id} ${r.side} winner=${r.winner} ${r.shares} sh @ ${r.avgPrice.toFixed(4)} pnl ${fmtSigned(r.pnlUsd, 2)} (${fmtSigned(r.pnlPerShare, 4)}/sh) total ${fmtSigned(this.totalPnl(), 2)}`);
  }

  private totalPnl(): number {
    return this.store.ledgerRows().reduce((s, r) => s + r.pnlUsd, 0);
  }

  private consoleLine(nowMs: number, w: Win | null): void {
    // Decisions run on Binance ticks; one older than 2s (Binance silent, or a new window) is not shown as current.
    const d = this.lastDecision && this.lastDecisionMs > nowMs - 2_000 ? this.lastDecision : null;
    const fair = d?.fair ?? null;
    const left = w ? (w.startSec + 300) - nowMs / 1000 : null;
    const cl = this.fair.latestChainlink(nowMs);
    const mid = midOf(w?.info ? this.books.latest(w.info.up) : null);
    const gap = fair && mid != null ? fair.fair - mid : null;
    const age = (ms: number | null) => (ms == null ? "  -  " : ms < 1000 ? `${ms.toFixed(0)}ms` : `${(ms / 1000).toFixed(1)}s`);
    const reason = d ? (d.kind === "skip" ? d.reason : "SIGNAL") : "NO_DECISION";
    this.event({
      k: "tick", rx: nowMs, slug: w?.info?.slug ?? null, left, fair: fair?.fair ?? null, mid, gap, reason,
      S: fair?.S ?? null, basis: fair?.basis ?? null, sigma: fair?.sigma ?? null, beat: w?.beat?.beat ?? null,
    });
    const ledger = this.store.ledgerRows();
    this.log([
      new Date(nowMs).toISOString().slice(11, 19),
      `w=${w ? String(w.startSec).slice(-4) : "----"}`,
      `left=${left == null ? "-" : left.toFixed(0).padStart(3)}s`,
      `fair=${fair ? fair.fair.toFixed(3) : "  -  "}`,
      `mid=${mid?.toFixed(3) ?? "  -  "}`,
      `gap=${fmtSigned(gap)}`,
      `bn=${age(this.lastTicker ? nowMs - this.lastTicker.rxMs : null)}`,
      `cl=${age(cl ? nowMs - cl.tsMs : null)}`,
      `bk=${age(this.lastClobRx ? nowMs - this.lastClobRx : null)}`,
      `open=${this.store.open().length}`,
      `pnl=${fmtSigned(this.totalPnl(), 2)} (${ledger.length})`,
      reason,
    ].join(" "));
  }
}


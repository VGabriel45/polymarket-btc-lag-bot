import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BookState } from "../src/lag/book.js";
import { LagEngine } from "../src/lag/engine.js";
import { DEFAULT_CONFIG, SKIP_REASONS } from "../src/lag/signal.js";
import { headlessLine, summarizeLedger, viewPosition, type LagSnapshot } from "../src/lag/snapshot.js";
import { LagStore, type Position } from "../src/lag/store.js";
import { REASON_TEXT } from "../src/tui/lagText.js";
import { mkSnapshot, START, SLUG } from "./lag-snapshot-helpers.js";

const near = (a: number | null, b: number, msg?: string) => assert.ok(a != null && Math.abs(a - b) < 1e-9, `${msg ?? ""} ${a} != ${b}`);
const END_MS = (START + 300) * 1000;
const pos: Position = {
  id: `${SLUG}#1`, slug: SLUG, side: "UP", tokenId: "tok-up", shares: 150, avgPrice: 0.6, costUsd: 92.25, feeUsd: 2.25, openedAtMs: START * 1000 + 30_000, signalId: `${SLUG}#1`,
};
const book = (bids: number[], asks: number[]): BookState => ({
  rxMs: 0, exMs: null, bids: bids.map((price) => ({ price, size: 100 })), asks: asks.map((price) => ({ price, size: 100 })),
});

test("open bet: worth its shares at the best bid, P&L net of the fee-inclusive cost, pays shares minus cost", () => {
  const v = viewPosition(pos, END_MS - 60_000, book([0.55, 0.54], [0.57]));
  assert.equal(v.status, "live");
  assert.equal(v.bid, 0.55);
  near(v.valueUsd, 82.5);
  near(v.unrealizedUsd, -9.75);
  near(v.paysIfWinUsd, 57.75);
  near(v.winChance, 0.56, "book mid");
});

test("bet of a finished window: awaiting, chance from the bid when the book has no asks; no book means unknown value", () => {
  const v = viewPosition(pos, END_MS + 1, book([0.97], []));
  assert.equal(v.status, "awaiting");
  near(v.valueUsd, 145.5);
  near(v.unrealizedUsd, 53.25);
  near(v.winChance, 0.97);
  const none = viewPosition(pos, END_MS + 1, null);
  assert.deepEqual([none.bid, none.valueUsd, none.unrealizedUsd, none.winChance], [null, null, null, null]);
  near(none.paysIfWinUsd, 57.75);
});

test("settled results: counts, win rate, total, average, extremes, return on staked and the equity line", () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-snap-"));
  const store = new LagStore(dir);
  const slugs = [0, 1, 2].map((i) => `btc-updown-5m-${START + i * 300}`);
  store.addPosition({ ...pos, id: "a", slug: slugs[0]! });
  store.addPosition({ ...pos, id: "b", slug: slugs[1]!, side: "DOWN", shares: 200, costUsd: 100 });
  store.addPosition({ ...pos, id: "c", slug: slugs[2]!, shares: 125, costUsd: 85 });
  for (const slug of slugs) store.settle({ slug, winner: "UP", priceToBeat: null, finalPrice: null, atMs: END_MS + 10_000 });
  const r = summarizeLedger(store.ledgerRows());
  assert.deepEqual([r.trades, r.wins, r.losses], [3, 2, 1]);
  near(r.winRate, 2 / 3);
  near(r.pnlUsd, 57.75 - 100 + 40);
  near(r.avgPnlUsd, (57.75 - 100 + 40) / 3);
  near(r.bestUsd, 57.75);
  near(r.worstUsd, -100);
  near(r.stakedUsd, 277.25);
  near(r.returnOnStaked, -2.25 / 277.25);
  assert.equal(r.equity.length, 3);
  [57.75, -42.25, -2.25].forEach((x, i) => near(r.equity[i]!, x, `equity[${i}]`));
  const empty = summarizeLedger([]);
  assert.deepEqual([empty.winRate, empty.avgPnlUsd, empty.bestUsd, empty.returnOnStaked, empty.equity], [null, null, null, null, []]);
});

test("every reason the signal gate can emit, plus SIGNAL and NO_DECISION, has a plain-language sentence", () => {
  for (const code of [...SKIP_REASONS, "SIGNAL", "NO_DECISION"] as const) {
    const s = REASON_TEXT[code];
    assert.ok(typeof s === "string" && s.length > 5, `no sentence for ${code}`);
  }
  assert.equal(REASON_TEXT.BELOW_THETA, "Gap too small, waiting");
  assert.equal(REASON_TEXT.WINDOW_CAP, "Already traded this window");
  assert.equal(REASON_TEXT.NO_BEAT, "Waiting for the window's starting price");
  assert.equal(REASON_TEXT.BOOK_NOT_TWO_SIDED, "Market already decided");
});

test("restart: the first snapshot shows persisted open bets, ledger results, past settles and the persisted lag check", () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-snap-"));
  const s = new LagStore(dir);
  const old = `btc-updown-5m-${START - 600}`;
  s.enter(old);
  s.addPosition({ ...pos, id: `${old}#1`, slug: old, side: "DOWN", shares: 200, costUsd: 100 });
  s.settle({ slug: old, winner: "DOWN", priceToBeat: null, finalPrice: null, atMs: END_MS - 200_000 });
  s.enter(SLUG);
  s.addPosition(pos);
  s.appendSignal({
    slug: old, side: "DOWN", upMid: 0.6, decisionAsk: 0.41, followUpMid: { 1: 0.58, 5: 0.5, 10: null },
    fill: { fill: { status: "FILLED", shares: 10, avgPrice: 0.42, costUsd: 4.3, feeUsd: 0.1, partial: false, levels: [] } },
    shadow: {
      1000: { fill: { status: "MISSED", reason: "NO_ASK_AT_LIMIT" } },
      3000: { fill: { status: "FILLED", shares: 10, avgPrice: 0.45, costUsd: 4.6, feeUsd: 0.1, partial: false, levels: [] } },
    },
  });

  const engine = new LagEngine(DEFAULT_CONFIG, dir, { log: () => {}, now: () => END_MS - 60_000 });
  const snap = engine.snapshot();
  assert.deepEqual(snap.positions.map((p) => [p.id, p.status, p.valueUsd]), [[pos.id, "live", null]]);
  assert.equal(snap.results.trades, 1);
  near(snap.results.pnlUsd, 100);
  assert.deepEqual(snap.activity.map((a) => a.kind === "SETTLE" && [a.id, a.won, a.pnlUsd]), [[`${old}#1`, true, 100]]);
  assert.equal(snap.lagCheck.signals, 1);
  near(snap.lagCheck.moves[0]!.mean, 0.02, "+1s toward DOWN");
  near(snap.lagCheck.moves[1]!.mean, 0.1, "+5s toward DOWN");
  assert.deepEqual(snap.lagCheck.moves[2], { sec: 10, n: 0, mean: null });
  // This signal predates the 100-500ms delays, so it counts in the long-run line but not in the same-signal rows.
  assert.equal(snap.lagCheck.common, 0);
  assert.deepEqual([snap.lagCheck.allActual.label, snap.lagCheck.allActual.priced, snap.lagCheck.allActual.filled], ["250ms", 1, 1]);
  near(snap.lagCheck.allActual.avgOverAsk, 0.01);
  // Its window settled DOWN, so the actual fill is valued: won $1 a share minus cost per share.
  assert.equal(snap.lagCheck.allActual.resolved, 1);
  near(snap.lagCheck.allActual.pnlPerShare, 1 - 4.3 / 10);
  assert.ok(snap.lagCheck.fills.every((f) => f.priced === 0));
  assert.deepEqual(snap.feeds.binance, { ageMs: null, state: "down" });
});

test("headless line: same fields and formatting as the per-second console line", () => {
  assert.equal(
    headlessLine(mkSnapshot()),
    "12:03:07 w=9200 left=113s fair=0.634 mid=0.555 gap=+0.079 bn=85ms cl=1.2s bk=  -   open=1 pnl=-12.50 (4) bal=-12.50 BELOW_THETA",
  );
  const bare: LagSnapshot = { ...mkSnapshot(), window: { ...mkSnapshot().window!, fair: null, upMid: null, gap: null, reason: "NO_DECISION" } };
  assert.equal(
    headlessLine(bare),
    "12:03:07 w=9200 left=113s fair=  -   mid=  -   gap=  -    bn=85ms cl=1.2s bk=  -   open=1 pnl=-12.50 (4) bal=-12.50 NO_DECISION",
  );
  assert.equal(headlessLine({ ...mkSnapshot(), window: null }).slice(9, 30), "w=---- left=-s fair= ");
});

test("withVerdict: closed-book bets show likely won/lost and its P&L from the last price, expected P&L when undecided", async () => {
  const { withVerdict } = await import("../src/lag/snapshot.js");
  const base = {
    id: "w#1", slug: "w", side: "UP" as const, tokenId: "t", shares: 200, avgPrice: 0.4, costUsd: 80, feeUsd: 1, openedAtMs: 0, signalId: "w#1",
    status: "awaiting" as const, bid: null, valueUsd: null, unrealizedUsd: null, paysIfWinUsd: 120, winChance: null,
  };
  assert.deepEqual([withVerdict(base, 0.97).likely, withVerdict(base, 0.97).likelyPnlUsd], ["won", 120]);
  assert.deepEqual([withVerdict(base, 0.02).likely, withVerdict(base, 0.02).likelyPnlUsd], ["lost", -80]);
  assert.deepEqual([withVerdict(base, 0.5).likely, withVerdict(base, 0.5).likelyPnlUsd], [null, 200 * 0.5 - 80]);
  assert.deepEqual([withVerdict(base, null).likely, withVerdict(base, null).likelyPnlUsd], [null, null]);
});

test("lagCheckOf: every delay row is measured on the same signals; the long-run line covers all of them", async () => {
  const { lagCheckOf, SHADOW_LABELS } = await import("../src/lag/snapshot.js");
  const filled = (price: number) => ({ fill: { status: "FILLED" as const, shares: 10, avgPrice: price, costUsd: price * 10, feeUsd: 0, partial: false, levels: [] } });
  const full = Object.fromEntries(SHADOW_LABELS.map(([k]) => [k, filled(0.5)]));
  const sig = (slug: string, shadow: Record<string, ReturnType<typeof filled>>) =>
    ({ slug, side: "UP" as const, upMid: 0.5, decisionAsk: 0.5, followUpMid: {}, fill: filled(0.5), shadow });
  const winners = new Map([["new", "UP"], ["old", "DOWN"]] as const);
  const l = lagCheckOf([sig("old", { 1000: filled(0.5), 3000: filled(0.5) }), sig("new", full)], 60, winners);
  assert.equal(l.common, 1);
  assert.deepEqual([l.allActual.priced, l.allActual.resolved], [2, 2]);
  near(l.allActual.pnlPerShare, ((1 - 0.5) + (0 - 0.5)) / 2);
  assert.ok(l.fills.every((f) => f.priced === 1 && f.resolved === 1));
  near(l.fills[0]!.pnlPerShare, 0.5);
});

test("equityCurve: balance after each settled bet in settle order, rolling mean profit per share over the window", async () => {
  const { equityCurve } = await import("../src/lag/web.js");
  const row = (t: number, pnlUsd: number, pnlPerShare: number) => ({
    id: `w#${t}`, slug: "w", side: "UP" as const, shares: 1, avgPrice: 0.5, costUsd: 1, feeUsd: 0, openedAtMs: t, signalId: `w#${t}`,
    winner: "UP" as const, payoutUsd: 0, pnlUsd, pnlPerShare, settledAtMs: t * 1000,
  });
  const c = equityCurve([row(3, -50, -0.4), row(1, 100, 0.6), row(2, 20, 0.2)], 1000, 2);
  assert.deepEqual(c.map((p) => [p.t, p.balance, p.n]), [[1, 1100, 1], [2, 1120, 2], [3, 1070, 2]]);
  near(c[2]!.rollingPerShare, (0.2 - 0.4) / 2);
});

test("strategies on shared feeds: each keeps its own bets, balance and trigger; the tab list shows each one", async () => {
  const { envList } = await import("../src/lag/web.js");
  const main = mkdtempSync(join(tmpdir(), "lag-main-")), wide = mkdtempSync(join(tmpdir(), "lag-wide-"));
  const old = `btc-updown-5m-${START - 600}`;
  const s = new LagStore(wide);
  s.addPosition({ ...pos, id: `${old}#1`, slug: old, side: "DOWN", shares: 200, costUsd: 100 });
  s.settle({ slug: old, winner: "DOWN", priceToBeat: null, finalPrice: null, atMs: END_MS - 200_000 });
  const engine = new LagEngine(DEFAULT_CONFIG, main, {
    log: () => {}, now: () => END_MS - 60_000, variants: [{ key: "gap20", cfg: { ...DEFAULT_CONFIG, theta: 0.2 }, outDir: wide }],
  });
  assert.deepEqual(engine.strategies().map((x) => [x.key, x.cfg.theta]), [["main", DEFAULT_CONFIG.theta], ["gap20", 0.2]]);
  assert.equal(engine.snapshot().results.trades, 0);
  const w = engine.snapshot(undefined, "gap20");
  assert.deepEqual([w.cfg.theta, w.results.trades], [0.2, 1]);
  near(w.results.pnlUsd, 100);
  assert.equal(engine.ledger("gap20").length, 1);
  assert.equal(engine.ledger().length, 0);
  const tabs = envList(engine.strategies().map(({ key }) => ({
    key, name: key, snapshot: () => engine.snapshot(undefined, key), ledger: () => engine.ledger(key), signals: () => [], outcomes: () => [], series: () => [],
  })));
  assert.deepEqual(tabs.map((t) => [t.key, t.trades]), [["main", 0], ["gap20", 1]]);
});

test("settled bets show the gap seen when they were placed, taken from the signal for bets that predate the field", () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-gap-"));
  const s = new LagStore(dir);
  const a = `btc-updown-5m-${START - 900}`, b = `btc-updown-5m-${START - 600}`;
  s.addPosition({ ...pos, id: `${a}#1`, slug: a, signalId: `${a}#1` });
  s.addPosition({ ...pos, id: `${b}#1`, slug: b, signalId: `${b}#1`, gap: 0.21 });
  s.appendSignal({ id: `${a}#1`, slug: a, side: "UP", gap: 0.13, upMid: 0.5, decisionAsk: 0.5, followUpMid: {}, shadow: {} });
  for (const slug of [a, b]) s.settle({ slug, winner: "UP", priceToBeat: null, finalPrice: null, atMs: END_MS - 200_000 });
  const engine = new LagEngine(DEFAULT_CONFIG, dir, { log: () => {}, now: () => END_MS - 60_000 });
  assert.deepEqual(engine.ledger().map((r) => r.gap), [0.13, 0.21]);
});

test("15-minute windows: slug, length and end come from the slug; a bet stays live for the whole 15 minutes", async () => {
  const { slugOf, windowSecOfSlug, startSecOfSlug, windowStartSec } = await import("../src/lag/gamma.js");
  const { windowEndMs } = await import("../src/lag/store.js");
  const s15 = slugOf(START, 900);
  assert.equal(s15, `btc-updown-15m-${START}`);
  assert.deepEqual([windowSecOfSlug(s15), windowSecOfSlug(SLUG), windowSecOfSlug(`${s15}#2`), startSecOfSlug(`${s15}#2`)], [900, 300, 900, START]);
  assert.equal(windowEndMs(s15), (START + 900) * 1000);
  assert.equal(windowEndMs(SLUG), (START + 300) * 1000);
  assert.equal(windowStartSec((START + 899) * 1000, 900), START);
  const bet = { ...pos, slug: s15 };
  assert.equal(viewPosition(bet, (START + 600) * 1000, null).status, "live");
  assert.equal(viewPosition(bet, (START + 901) * 1000, null).status, "awaiting");
});

test("settlement odds use the full time left: the same lead is less certain with 14 minutes left than with 5", async () => {
  const { settleProbUp } = await import("../src/edge/settle.js");
  const at = (secondsLeft: number) => settleProbUp({ beat: 100_000, spotNow: 100_050, secondsLeft, finalWindowSum: 0, finalWindowCount: 0, sigmaPerSec: 3, volScale: 1 }).pUp;
  assert.ok(at(840) < at(300), `${at(840)} should be below ${at(300)}`);
  assert.ok(at(840) > 0.5);
});

test("hour stakes: the full stake becomes the range's share, a reduced stake is never above it, other hours unchanged", async () => {
  const { stakePctAt } = await import("../src/lag/signal.js");
  const at = (iso: string) => Date.parse(iso);
  const cfg = { stakePct: 0.02, hourStakes: { tz: "Europe/Bucharest", ranges: [{ from: 0, to: 5, stakePct: 0.05 }, { from: 5, to: 8, stakePct: 0.005 }] } };
  // Bucharest is UTC+3 in October before the clock change, UTC+2 after it.
  assert.equal(stakePctAt(cfg, at("2026-10-17T20:59:00Z"), 0.02), 0.02, "23:59 local");
  assert.equal(stakePctAt(cfg, at("2026-10-17T21:00:00Z"), 0.02), 0.05, "00:00 local: boosted");
  assert.equal(stakePctAt(cfg, at("2026-10-18T01:59:00Z"), 0.02), 0.05, "04:59 local: boosted");
  assert.equal(stakePctAt(cfg, at("2026-10-18T01:00:00Z"), 0.005), 0.005, "after a loss the reduced stake stays at night");
  assert.equal(stakePctAt(cfg, at("2026-10-18T02:00:00Z"), 0.02), 0.005, "05:00 local: capped");
  assert.equal(stakePctAt(cfg, at("2026-10-18T04:59:00Z"), 0.02), 0.005, "07:59 local: capped");
  assert.equal(stakePctAt(cfg, at("2026-10-18T05:00:00Z"), 0.02), 0.02, "08:00 local: normal");
  assert.equal(stakePctAt(cfg, at("2026-11-02T03:30:00Z"), 0.02), 0.005, "05:30 local in winter time");
  assert.equal(stakePctAt(cfg, at("2026-10-18T03:00:00Z"), null), null, "fixed-dollar stakes are untouched");
  const wrap = { stakePct: 0.02, hourStakes: { tz: "UTC", ranges: [{ from: 22, to: 2, stakePct: 0.05 }] } };
  assert.deepEqual(["21:00", "23:00", "01:00", "02:00"].map((t) => stakePctAt(wrap, at(`2026-10-18T${t}:00Z`), 0.02)), [0.02, 0.05, 0.05, 0.02]);
  assert.equal(stakePctAt({ stakePct: 0.02, hourStakes: null }, at("2026-10-18T03:00:00Z"), 0.02), 0.02);
});

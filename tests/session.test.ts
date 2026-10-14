import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowSession } from "../src/session.js";
import { loadCalibration, type CalibrationFile } from "../src/edge/calibration.js";
import { domainMarketFromGamma } from "../src/adapters/polymarket/wire.js";
import type { DomainMarket, IntendedOrder, Judge, MarketSource, OrderExecutor, PnLRecord, SessionConfig, SettlementFeed, TickSnapshot } from "../src/domain.js";
import { nowIso } from "../src/domain.js";
import { dryExecutor } from "../src/broker/dry.js";
import { mkMarket } from "./helpers.js";

const START = 1_790_000_100; // multiple of 300
const SLUG = `btc-updown-5m-${START}`;
const BEAT = 85_000;
/** Spot this far under the beat, 150 s before the end, puts the code fair value at ~0.02 under the shipped volScale. */
const FAIR_002_GAP = 133;
const fee = (px: number) => 0.07 * px * (1 - px);
const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ""} ${a} != ${b}`);

/** Calibrator that trusts fair value fully: spot far above the beat gives p ~ 1, far below gives p ~ 0. */
const CAL: CalibrationFile = { fittedAt: "test", trainWindows: "test", volScale: 1, wFairMid: [0, 1, 0], wFairMidJev: null, minEdge: 0.02, minSecondsToEnter: 20, maxSecondsToEnter: 280, dataSuspectVeto: 0.7, note: "test" };

function setup(o: { exec?: OrderExecutor; dir?: string; judge?: Judge | null } = {}) {
  let clock = (START + 150) * 1000;
  let spot = BEAT + 150;
  const markets: Record<string, DomainMarket> = {};
  const src: MarketSource = {
    async pullActiveBtcUpDown(nowMs) {
      const slug = `btc-updown-5m-${Math.floor(nowMs / 300_000) * 300}`;
      return { value: markets[slug] ?? mkMarket({ eventSlug: slug, upAsk: 0.7, downAsk: 0.31 }), freshness: { pulledAt: nowIso(), ageMs: 0 }, source: "live" };
    },
    async pullBySlug(slug) {
      return { value: markets[slug] ?? mkMarket({ eventSlug: slug }), freshness: { pulledAt: nowIso(), ageMs: 0 }, source: "live" };
    },
  };
  const feed: SettlementFeed = {
    start() {}, stop() {},
    latestTwap: () => ({ value: BEAT, tsMs: clock - 1000 }),
    latestSpot: () => ({ value: spot, tsMs: clock - 1000 }),
    twapAtSecond: (s) => (s === START ? BEAT : null),
    spotSeries: (from, to) => Array.from({ length: to - from }, (_, i) => spot + ((i % 2) - 0.5) * 2),
  };
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "jev-"));
  const cfg: SessionConfig & { calibration: CalibrationFile } = {
    calibration: CAL, polymarket: src, feed, judge: o.judge ?? null, pen: { async record() {} },
    rules: {
      minEdge: 0.02, exitEdge: 0.02, stopLossPct: 0, minSecondsToEnter: 20, maxSecondsToEnter: 280, maxEntriesPerWindow: 6, maxWindowSpendUsd: 3000,
      entryCooldownSec: 5, kellyFraction: 0.25, minTradeUsd: 100, maxTradeUsd: 1000, dataSuspectVeto: 0.7,
    },
    startingBalanceUsd: 10_000, jevEveryMs: 10_000, tickMs: 1000,
    pnlPath: join(dir, "pnl.jsonl"), liveTrading: false, executor: o.exec ?? dryExecutor(),
    risk: { maxDailyLossUsd: 2000, maxConsecutiveLosses: 6, maxOpenExposureUsd: 3000 }, now: () => clock,
  };
  const at = (secAfterStart: number) => (clock = (START + secAfterStart) * 1000);
  return { cfg, dir, markets, at, setSpot: (v: number) => (spot = v) };
}

/** Wraps the paper executor and records every idempotency key it is asked to send. */
function recording(inner: OrderExecutor = dryExecutor()) {
  const sent: string[] = [];
  const exec: OrderExecutor = {
    buy: (o: IntendedOrder, m, a) => (sent.push(o.idempotencyKey), inner.buy(o, m, a)),
    sell: (o: IntendedOrder, m, a) => (sent.push(o.idempotencyKey), inner.sell(o, m, a)),
  };
  return { exec, sent };
}

test("several lots open and close in one window; closes and settlement land in the ledger fee-inclusive; cash and equity are exact", async () => {
  const s = setup();
  const sess = new WindowSession(s.cfg);
  await sess.init();

  const t0 = await sess.tick();
  assert.equal(t0.btc?.beatSource, "rtds_twap_at_start");
  assert.equal(t0.fills.length, 1, JSON.stringify(t0.plan.reason));
  const lot1 = t0.lots.open[0]!;
  assert.equal(lot1.id, `${SLUG}:1`);
  assert.equal(lot1.side, "UP");
  assert.equal(lot1.entryPrice, 0.7);
  near(lot1.entryFeeUsd, lot1.shares * fee(0.7), "entry fee from the Gamma rate");
  const cost1 = lot1.shares * 0.7 + lot1.entryFeeUsd;
  assert.ok(cost1 <= 1000 && cost1 > 999, `Kelly stake clamps to MAX_TRADE_USD, cost ${cost1}`);
  near(t0.cashUsd, 10_000 - cost1, "cash after open");
  near(t0.equityUsd, 10_000 - cost1 + lot1.shares * 0.69, "equity marks the lot at the bid");

  s.at(152);
  const t1 = await sess.tick();
  assert.equal(t1.plan.reason.code, "COOLDOWN");
  assert.equal(t1.fills.length, 0);

  s.at(156);
  const t2 = await sess.tick();
  assert.equal(t2.lots.open.length, 2);
  const lot2 = t2.lots.open[1]!;
  assert.equal(lot2.id, `${SLUG}:2`);

  // BTC falls far below the beat: both UP lots are worth more sold at 0.69 than held, and DOWN now has edge.
  s.setSpot(BEAT - 150);
  s.at(162);
  const t3 = await sess.tick();
  assert.deepEqual(t3.fills.map((f) => [f.kind, f.side]), [["CLOSE", "UP"], ["CLOSE", "UP"], ["OPEN", "DOWN"]]);
  const closePnl = (l: typeof lot1) => l.shares * (0.69 - 0.7) - l.entryFeeUsd - l.shares * fee(0.69);
  const ledger = (): PnLRecord[] => readFileSync(s.cfg.pnlPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(ledger().map((r) => [r.id, r.reason]), [[lot1.id, "close"], [lot2.id, "close"]]);
  near(ledger()[0]!.pnlUsd, closePnl(lot1), "close PnL = shares*(exit-entry) - entry fee - exit fee");
  near(t3.windowRealizedUsd, closePnl(lot1) + closePnl(lot2));
  assert.equal(t3.lots.closed.length, 2);
  const lot3 = t3.lots.open[0]!;
  assert.equal(lot3.id, `${SLUG}:3`);
  const cost3 = lot3.shares * 0.31 + lot3.entryFeeUsd;
  near(t3.cashUsd, 10_000 + closePnl(lot1) + closePnl(lot2) - cost3, "cash after closes and a new open");
  near(t3.equityUsd, t3.cashUsd + lot3.shares * 0.3);

  // Next window, Gamma not resolved yet: lot 3 waits, nothing settles.
  s.at(320);
  const t4 = await sess.tick();
  assert.deepEqual(t4.lots.pending.map((l) => l.id), [lot3.id]);
  assert.equal(ledger().length, 2);

  s.markets[SLUG] = mkMarket({ eventSlug: SLUG, closed: true, outcomePrices: { UP: 0, DOWN: 1 } });
  s.at(340);
  const t5 = await sess.tick();
  assert.equal(t5.lots.pending.length, 0);
  const settled = ledger()[2]!;
  assert.equal(settled.reason, "settle");
  assert.equal(settled.winner, "DOWN");
  near(settled.pnlUsd, lot3.shares * (1 - 0.31) - lot3.entryFeeUsd, "settle PnL = shares*(1-entry) - entry fee");
  near(t5.cashUsd, 10_000 + closePnl(lot1) + closePnl(lot2) + settled.pnlUsd, "cash after settlement");
  near(t5.equityUsd, t5.cashUsd);
});

test("a restart never re-sends a lot id, filled or in doubt", async () => {
  const filled = recording();
  const a = setup({ exec: filled.exec });
  const s1 = new WindowSession(a.cfg);
  await s1.init();
  await s1.tick();
  const b = setup({ exec: filled.exec, dir: a.dir });
  b.at(156);
  const s2 = new WindowSession(b.cfg);
  await s2.init();
  const t = await s2.tick();
  assert.equal(t.fills.length, 1);
  assert.deepEqual(filled.sent, [`${SLUG}:1`, `${SLUG}:2`]);

  const failing = recording({ async buy() { throw new Error("timeout: unknown order state"); }, async sell() { return null; } });
  const c = setup({ exec: failing.exec });
  const f1 = new WindowSession(c.cfg);
  await f1.init();
  await f1.tick();
  c.at(160);
  assert.equal((await f1.tick()).plan.reason.code, "ORDER_IN_DOUBT");
  const d = setup({ exec: failing.exec, dir: c.dir });
  d.at(170);
  const f2 = new WindowSession(d.cfg);
  await f2.init();
  assert.equal((await f2.tick()).plan.reason.code, "ORDER_IN_DOUBT", "the in-doubt order survives the restart");
  assert.deepEqual(failing.sent, [`${SLUG}:1`]);
});

test("Jev never blocks a tick: one call in flight, ticks keep trading, a late answer is used", async () => {
  let calls = 0;
  const hung: Judge = { ask: () => (calls++, new Promise(() => {})) };
  const s = setup({ judge: hung });
  const sess = new WindowSession(s.cfg);
  await sess.init();
  const within = (p: Promise<TickSnapshot>) =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("tick waited on Jev")), 500))]);
  const snaps: TickSnapshot[] = [];
  for (let k = 0; k < 4; k++) {
    s.at(150 + k * 11);
    snaps.push(await within(sess.tick()));
  }
  assert.equal(calls, 1, "no second call while one is in flight");
  assert.equal(snaps[0]!.fills.length, 1, "trading goes on without Jev");
  assert.ok(snaps.every((x) => x.jev == null));

  let resolve!: (v: Awaited<ReturnType<Judge["ask"]>>) => void;
  const slow: Judge = { ask: () => new Promise((r) => (resolve = r)) };
  const s2 = setup({ judge: slow });
  const sess2 = new WindowSession(s2.cfg);
  await sess2.init();
  assert.equal((await sess2.tick()).jev, null);
  resolve({ features: { upWins: 0.9, momentumAgrees: 0.5, leadCanFlip: 0.1, dataSuspect: 0.1, regime: {} }, inputTokens: 1, outputTokens: 1, ms: 1 });
  await new Promise((r) => setImmediate(r));
  s2.at(151);
  assert.equal((await sess2.tick()).jev?.upWins, 0.9);
});

test("replay of btc-updown-5m-1791968100: a one-sided book with fair 0.02 opens nothing", async () => {
  const s = setup();
  const event = { slug: SLUG, markets: [{ outcomes: '["Up","Down"]', clobTokenIds: '["up","down"]', outcomePrices: '["0.185","0.815"]', feeSchedule: { exponent: 1, rate: 0.07 } }] };
  const lv = (price: number) => [{ price, size: 10_000 }];
  // UP bid null, UP ask 0.01 (deeper asks up to the 0.049 the bot paid); DOWN bid 0.99, DOWN ask null.
  const recorded = domainMarketFromGamma(event, {
    up: { lastTrade: null, bestBid: null, bestAsk: 0.01, bids: [], asks: [...lv(0.01), ...lv(0.036), ...lv(0.049)] },
    down: { lastTrade: null, bestBid: 0.99, bestAsk: null, bids: lv(0.99), asks: [] },
  });
  s.markets[SLUG] = recorded;
  s.cfg.calibration = loadCalibration();
  s.setSpot(BEAT - FAIR_002_GAP);
  const sess = new WindowSession(s.cfg);
  await sess.init();
  const t = await sess.tick();
  assert.ok(t.fairPUp != null && Math.abs(t.fairPUp - 0.02) < 0.005, `fair ${t.fairPUp}`);
  assert.equal(t.plan.reason.code, "NO_TWO_SIDED_BOOK");
  assert.equal(t.plan.intents.filter((i) => i.kind === "OPEN").length, 0);
  assert.equal(t.fills.length, 0);
  assert.equal(t.pFinalUp, null, "the calibrator never sees a mid the book does not have");
});

test("no beat -> no trade", async () => {
  const s = setup();
  s.cfg.feed = { ...s.cfg.feed, twapAtSecond: () => null };
  const sess = new WindowSession(s.cfg);
  await sess.init();
  const t = await sess.tick();
  assert.equal(t.plan.reason.code, "NO_PRICE_TO_BEAT");
  assert.equal(t.fills.length, 0);
});

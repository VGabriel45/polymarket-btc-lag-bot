import { test } from "node:test";
import assert from "node:assert/strict";
import { Tape, TapeClock, TapeShelf, type TapeData } from "../src/sim/tape.js";
import { inferBook, tapeMarketSource } from "../src/sim/market.js";
import { tapeSettlementFeed } from "../src/sim/feed.js";
import { assertOutOfSample, tapeDataFrom, trainRange } from "../src/sim/history.js";
import { T0, synthTape } from "./sim-helpers.js";

type P = TapeData["prints"][number];
const near = (a: number, b: number, msg = "") => assert.ok(Math.abs(a - b) < 1e-6, `${msg} ${a} != ${b}`);

test("book: most recent print is best, worse recent prices are depth, old and better prices are not", () => {
  const prints: P[] = [
    { sec: T0 + 1, outcome: "UP", takerSide: "BUY", price: 0.4, size: 999 }, // older than VIEW_SEC at T0+40
    { sec: T0 + 20, outcome: "UP", takerSide: "BUY", price: 0.55, size: 10 },
    { sec: T0 + 25, outcome: "UP", takerSide: "BUY", price: 0.5, size: 5 }, // better than the best: liquidity gone
    { sec: T0 + 30, outcome: "UP", takerSide: "BUY", price: 0.55, size: 7 },
    { sec: T0 + 35, outcome: "UP", takerSide: "BUY", price: 0.53, size: 3 },
    { sec: T0 + 36, outcome: "UP", takerSide: "SELL", price: 0.51, size: 4 },
  ];
  const t = new Tape({ ...synthTape(T0), prints });
  const asOf = (T0 + 40) * 1000;
  const b = inferBook(t.view(asOf), asOf);
  assert.deepEqual(b.UP.asks, [{ price: 0.53, size: 3 }, { price: 0.55, size: 17 }]);
  assert.deepEqual(b.UP.bids, [{ price: 0.51, size: 4 }]);
  near(b.UP.mid!, 0.52);
  // DOWN has no prints: both sides come from the complement of UP.
  assert.deepEqual(b.DOWN.bids, [{ price: 0.47, size: 3 }, { price: 0.45, size: 17 }]);
  assert.deepEqual(b.DOWN.asks, [{ price: 0.49, size: 4 }]);
  near(b.DOWN.mid!, 0.48);
});

test("book: float noise in print prices does not split or hide a level", () => {
  const prints: P[] = [
    { sec: T0 + 20, outcome: "UP", takerSide: "BUY", price: 0.5099999992, size: 10 },
    { sec: T0 + 21, outcome: "UP", takerSide: "BUY", price: 0.5100000004, size: 5 },
    { sec: T0 + 22, outcome: "UP", takerSide: "BUY", price: 0.51, size: 1 },
  ];
  const asOf = (T0 + 30) * 1000;
  assert.deepEqual(inferBook(new Tape({ ...synthTape(T0), prints }).view(asOf), asOf).UP.asks, [{ price: 0.51, size: 16 }]);
});

test("market: no tape or no prints means unavailable, never a made-up book", async () => {
  const shelf = new TapeShelf([new Tape({ ...synthTape(T0), prints: [] })]);
  const clock = new TapeClock((T0 + 10) * 1000);
  const src = tapeMarketSource(shelf, clock);
  await assert.rejects(src.pullActiveBtcUpDown(clock.now()));
  clock.advanceTo((T0 + 300) * 1000);
  await assert.rejects(src.pullActiveBtcUpDown(clock.now()));
});

test("market: price to beat, final and winner hidden until start+300+60", async () => {
  const shelf = new TapeShelf([new Tape(synthTape(T0))]);
  const clock = new TapeClock((T0 + 100) * 1000);
  const src = tapeMarketSource(shelf, clock);
  const active = (await src.pullActiveBtcUpDown(clock.now())).value;
  assert.deepEqual([active.closed, active.priceToBeat, active.finalPrice, active.outcomePrices], [false, null, null, null]);
  clock.advanceTo((T0 + 360) * 1000 - 1);
  const early = (await src.pullBySlug(`btc-updown-5m-${T0}`)).value;
  assert.deepEqual([early.closed, early.priceToBeat, early.finalPrice, early.outcomePrices], [false, null, null, null]);
  clock.advanceTo((T0 + 360) * 1000);
  const done = (await src.pullBySlug(`btc-updown-5m-${T0}`)).value;
  assert.deepEqual([done.closed, done.priceToBeat, done.finalPrice, done.outcomePrices], [true, 85_000, 85_135, { UP: 1, DOWN: 0 }]);
});

test("feed: twapAtSecond(start) unavailable before start; served TWAP60 at start equals the price to beat", () => {
  const shelf = new TapeShelf([new Tape(synthTape(T0 - 300)), new Tape(synthTape(T0, { ptb: 91_000 }))]);
  const clock = new TapeClock(T0 * 1000 - 1);
  const feed = tapeSettlementFeed(shelf, clock);
  assert.equal(feed.twapAtSecond(T0), null);
  clock.advanceTo(T0 * 1000);
  assert.equal(feed.twapAtSecond(T0), 91_000);
  assert.equal(feed.twapAtSecond(T0 + 1), null);
  near(feed.latestTwap()!.value, 91_000, "basis");
  assert.equal(feed.latestSpot()!.tsMs, T0 * 1000);
});

test("feed: spot series and latest spot stop at the clock", () => {
  const shelf = new TapeShelf([new Tape(synthTape(T0))]);
  const clock = new TapeClock((T0 + 50) * 1000 + 999);
  const feed = tapeSettlementFeed(shelf, clock);
  const s = feed.spotSeries(T0 + 45, T0 + 55);
  assert.deepEqual(s.map(Number.isFinite), [true, true, true, true, true, true, false, false, false, false]);
  assert.equal(feed.latestSpot()!.tsMs, (T0 + 50) * 1000);
  // Binance drifts 0.5/s; shifted so its mean over [start-59, start] (centred 29.5s before start) is the ptb.
  assert.ok(Math.abs(feed.latestSpot()!.value - (85_000 + 0.5 * (50 + 29.5))) < 2);
});

test("out-of-sample guard refuses windows inside the train range", () => {
  const train = trainRange({ trainWindows: "2026-09-16T00:00:00.000Z..2026-09-16T23:05:00.000Z (272)" });
  const at = (iso: string) => Date.parse(iso) / 1000;
  assert.throws(() => assertOutOfSample([at("2026-09-16T23:05:00Z"), at("2026-09-17T00:00:00Z")], train), /inside the calibration train range/);
  assert.throws(() => assertOutOfSample([at("2026-09-16T00:00:00Z")], train));
  assert.doesNotThrow(() => assertOutOfSample([at("2026-09-16T23:10:00Z"), at("2026-09-20T00:00:00Z")], train));
  assert.doesNotThrow(() => assertOutOfSample([at("2026-09-16T12:00:00Z")], train, true));
  assert.throws(() => trainRange({ trainWindows: "garbage" }));
});

test("history: a Binance 1s close is known when its kline closes; prints keep outcome and taker side", () => {
  const spot1s = Array.from({ length: 900 }, (_, i) => 80_000 + i);
  const d = tapeDataFrom(
    { start: T0, ptb: 80_600, final: 80_700, gammaWinner: "UP", config: "btc-5m-twap-60", spot1s },
    { start: T0, trades: [[T0 + 5, 1, -1, 0.4199999, 12], [T0 + 6, 0, 1, 0.58, 3]] },
  );
  assert.ok(typeof d !== "string");
  // spot1s[600] is the kline opening at the start second; its close is known one second later.
  assert.deepEqual(d.spot[600], { ms: (T0 + 1) * 1000, value: 80_600 });
  assert.deepEqual(d.prints, [
    { sec: T0 + 5, outcome: "DOWN", takerSide: "SELL", price: 0.4199999, size: 12 },
    { sec: T0 + 6, outcome: "UP", takerSide: "BUY", price: 0.58, size: 3 },
  ]);
  assert.equal(tapeDataFrom({ start: T0, ptb: null, final: 1, gammaWinner: "UP", config: "btc-5m-twap-60", spot1s }, { start: T0, trades: [] }), "unresolved");
});

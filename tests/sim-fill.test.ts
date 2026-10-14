import { test } from "node:test";
import assert from "node:assert/strict";
import { asIsoTime, asTokenId, isoAt, type IntendedOrder, type Side } from "../src/domain.js";
import { tapeExecutor } from "../src/sim/fill.js";
import { Tape, TapeShelf, type TapeData } from "../src/sim/tape.js";
import { mkMarket } from "./helpers.js";
import { T0, synthTape } from "./sim-helpers.js";

type P = TapeData["prints"][number];
const D = T0 + 100; // decision second
const market = mkMarket({ eventSlug: `btc-updown-5m-${T0}` });
const fee = (px: number) => 0.07 * px * (1 - px);
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

function exec(prints: P[]) {
  return tapeExecutor(new TapeShelf([new Tape({ ...synthTape(T0), prints })]), { latencySec: 1, fillWindowSec: 2, participation: 0.5 });
}
const order = (side: "BUY" | "SELL", outcome: Side, price: number, size: number): IntendedOrder => ({
  side, outcome, price, size, tokenId: asTokenId("x"), at: asIsoTime(isoAt(D * 1000)), idempotencyKey: "k", rationale: "",
});
const at = isoAt(D * 1000);
const buyUp = (dSec: number, price: number, size: number): P => ({ sec: D + dSec, outcome: "UP", takerSide: "BUY", price, size });

test("fills only from prints after decision+latency and inside the fill window", async () => {
  const e = exec([buyUp(-5, 0.5, 100), buyUp(0, 0.5, 100), buyUp(1, 0.5, 100), buyUp(2, 0.51, 100), buyUp(3, 0.52, 100), buyUp(4, 0.5, 100)]);
  const f = await e.buy(order("BUY", "UP", 0.6, 1000), market, at);
  assert.deepEqual(f && { shares: f.shares }, { shares: 100 });
  near(f!.price, (50 * 0.51 + 50 * 0.52) / 100);
});

test("nothing in the window: null, not a fill at the limit", async () => {
  const e = exec([buyUp(-1, 0.5, 100), buyUp(1, 0.5, 100), buyUp(4, 0.5, 100)]);
  assert.equal(await e.buy(order("BUY", "UP", 0.6, 10), market, at), null);
});

test("fills at the print's own price, never past the limit, fee per print", async () => {
  const e = exec([buyUp(2, 0.55, 40), buyUp(2, 0.65, 400), buyUp(3, 0.58, 20)]);
  const f = await e.buy(order("BUY", "UP", 0.6, 1000), market, at);
  assert.equal(f!.shares, 30);
  near(f!.price, (20 * 0.55 + 10 * 0.58) / 30);
  near(f!.feeUsd, 20 * fee(0.55) + 10 * fee(0.58));
});

test("participation caps each print and a consumed print is gone for the next order", async () => {
  const e = exec([buyUp(2, 0.5, 101)]);
  const a = await e.buy(order("BUY", "UP", 0.5, 30), market, at);
  const b = await e.buy(order("BUY", "UP", 0.5, 30), market, at);
  const c = await e.buy(order("BUY", "UP", 0.5, 30), market, at);
  assert.equal(a!.shares, 30);
  assert.equal(b!.shares, 20.5);
  assert.equal(c, null);
  assert.deepEqual(e.stats.BUY, { orders: 3, filledOrders: 2, intendedShares: 90, filledShares: 50.5 });
});

test("SELL fills against taker SELLs on its outcome at price >= limit only", async () => {
  const e = exec([
    { sec: D + 2, outcome: "DOWN", takerSide: "SELL", price: 0.4, size: 100 },
    { sec: D + 2, outcome: "DOWN", takerSide: "SELL", price: 0.38, size: 100 },
    { sec: D + 2, outcome: "DOWN", takerSide: "BUY", price: 0.45, size: 100 },
    { sec: D + 3, outcome: "UP", takerSide: "SELL", price: 0.7, size: 100 },
    { sec: D + 3, outcome: "DOWN", takerSide: "SELL", price: 0.42, size: 10 },
  ]);
  const f = await e.sell(order("SELL", "DOWN", 0.4, 1000), market, at);
  assert.equal(f!.shares, 55);
  near(f!.price, (50 * 0.4 + 5 * 0.42) / 55);
  assert.equal(await e.buy(order("BUY", "UP", 0.75, 10), market, at), null, "BUY never matches taker SELL prints");
});

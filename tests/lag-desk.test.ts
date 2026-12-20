import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_HALT_MS, CONFIRM_AFTER_MS, IN_DOUBT_AFTER_MS, LiveDesk, type LiveMode, type LiveOrder } from "../src/lag/desk.js";
import { DEFAULT_LIMITS } from "../src/lag/guard.js";
import { LagStore } from "../src/lag/store.js";
import type { BuyOrder, BuyResult, Trader } from "../src/lag/trader.js";

/** Scripted stand-in for Polymarket: each buy takes the next scripted answer (an Error is thrown). */
class FakeTrader implements Trader {
  answers: (BuyResult | Error)[] = [];
  buys: BuyOrder[] = [];
  cash = 50;
  shares = new Map<string, number>();
  redeemed: string[] = [];
  failRedeem = false;
  startError: Error | null = null;
  async start() { if (this.startError) throw this.startError; }
  async warm() {}
  async ping() {}
  async buy(o: BuyOrder): Promise<BuyResult> {
    this.buys.push(o);
    const a = this.answers.shift() ?? { status: "NO_FILL", reason: "unscripted", signMs: 1, postMs: 1 };
    if (a instanceof Error) throw a;
    return a;
  }
  async cashUsd() { return this.cash; }
  async sharesOf(t: string) { return this.shares.get(t) ?? 0; }
  async redeem(c: string) { if (this.failRedeem) throw new Error("not resolved on-chain yet"); this.redeemed.push(c); }
}

const T0 = Date.parse("2026-10-18T12:00:00Z");
const START = Math.floor(T0 / 1000 / 300) * 300;

function setup(mode: LiveMode = "on", dir = mkdtempSync(join(tmpdir(), "desk-"))) {
  const clock = { t: T0 };
  const trader = new FakeTrader();
  const store = new LagStore(dir, false);
  const logs: string[] = [];
  const desk = new LiveDesk(store, trader, DEFAULT_LIMITS, { mode, now: () => clock.t, log: (l) => logs.push(l) });
  return { dir, clock, trader, store, desk, logs };
}

let n = 0;
function order(o: Partial<LiveOrder> = {}): LiveOrder {
  const slug = `btc-updown-5m-${START + 300 * n++}`;
  return { id: `${slug}#1`, slug, side: "UP", tokenId: `tok-${slug}`, conditionId: `0xcond-${slug}`, limit: 0.62, tick: 0.01, feeRate: 0.072, gap: 0.25, signalId: `${slug}#1`, stakeUsd: 2, ...o };
}

test("desk: a fill books the real shares and cost (fee on top), and lowers cash", async () => {
  const { desk, trader, store } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 3.33, usd: 2, orderId: "0xo", signMs: 1, postMs: 1 });
  const o = order();
  const r = await desk.place(o, false);
  assert.equal(r.kind, "FILLED");
  assert.deepEqual(trader.buys[0], { tokenId: o.tokenId, stakeUsd: 2, limit: 0.62, tick: 0.01 });
  const p = store.open()[0]!;
  assert.equal(p.shares, 3.33);
  assert.ok(Math.abs(p.avgPrice - 2 / 3.33) < 1e-9);
  assert.ok(p.feeUsd > 0 && Math.abs(p.costUsd - (2 + p.feeUsd)) < 1e-9);
  assert.equal(p.conditionId, o.conditionId);
  assert.equal(p.orderId, "0xo");
  assert.ok(Math.abs(desk.status().cashUsd! - (50 - p.costUsd)) < 1e-9);
});

test("desk: dry mode and no-fills book nothing", async () => {
  const dry = setup("dry");
  await dry.desk.start();
  dry.trader.answers.push({ status: "DRY", signMs: 1 });
  assert.equal((await dry.desk.place(order(), false)).kind, "DRY");
  assert.equal(dry.store.open().length, 0);

  const on = setup();
  await on.desk.start();
  on.trader.answers.push({ status: "NO_FILL", reason: "FOK killed", signMs: 1, postMs: 1 });
  assert.equal((await on.desk.place(order(), false)).kind, "NO_FILL");
  assert.equal(on.store.open().length, 0);
  assert.equal(on.desk.status().errorStreak, 0);
});

test("desk: nothing is sent before the first balance read or while the location is unknown", async () => {
  const { desk, trader } = setup();
  assert.deepEqual(await desk.place(order(), false), { kind: "SKIPPED", reason: "NO_BALANCE" });
  await desk.start();
  assert.deepEqual(await desk.place(order(), null), { kind: "SKIPPED", reason: "GEO_UNKNOWN" });
  assert.equal(trader.buys.length, 0);
});

test("desk: an order with no answer is never re-sent, and settles from the token balance", async () => {
  const { desk, trader, store, clock, dir } = setup();
  await desk.start();
  trader.answers.push(new Error("socket hang up"));
  const o = order();
  assert.equal((await desk.place(o, false)).kind, "UNKNOWN");
  assert.equal(desk.status().inDoubt, 1);

  // A restart keeps the order in doubt.
  const again = new LiveDesk(new LagStore(dir, false), trader, DEFAULT_LIMITS, { mode: "on", now: () => clock.t, log: () => {} });
  assert.equal(again.status().inDoubt, 1);

  trader.shares.set(o.tokenId, 3.2);
  clock.t += IN_DOUBT_AFTER_MS;
  await desk.tick();
  const p = store.open()[0]!;
  assert.equal(p.shares, 3.2);
  assert.equal(p.costEstimated, true);
  assert.equal(desk.status().inDoubt, 0);
  assert.equal(trader.buys.length, 1, "never re-sent");
});

test("desk: three unknown results in a row halt, and the HALT file stops further orders", async () => {
  const { desk, trader, dir } = setup();
  await desk.start();
  for (let i = 0; i < 3; i++) {
    trader.answers.push(new Error("timeout"));
    await desk.place(order(), false);
  }
  const r = await desk.place(order(), false);
  assert.equal(r.kind, "HALTED");
  assert.ok(existsSync(join(dir, "HALT")));
  assert.match(readFileSync(join(dir, "HALT"), "utf8"), /3 order errors/);
  const next = await desk.place(order(), false);
  assert.equal(next.kind, "SKIPPED");
  assert.equal(trader.buys.length, 3);
});

test("desk: a hand-written HALT stops trading; deleting it resumes with counts reset", async () => {
  const { desk, trader, dir } = setup();
  await desk.start();
  writeFileSync(join(dir, "HALT"), "stop for now\n");
  assert.deepEqual(await desk.place(order(), false), { kind: "SKIPPED", reason: "HALTED: stop for now" });
  rmSync(join(dir, "HALT"));
  await desk.tick();
  trader.answers.push({ status: "NO_FILL", reason: "x", signMs: 1, postMs: 1 });
  assert.equal((await desk.place(order(), false)).kind, "NO_FILL");
});

test("desk: the open limit (35% of value) counts bets still riding and orders in doubt", async () => {
  const { desk, trader } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 16, usd: 8, orderId: "o", signMs: 1, postMs: 1 }, new Error("timeout"));
  assert.equal((await desk.place(order({ stakeUsd: 8 }), false)).kind, "FILLED");
  assert.equal((await desk.place(order({ stakeUsd: 6 }), false)).kind, "UNKNOWN");
  assert.deepEqual(await desk.place(order({ stakeUsd: 4 }), false), { kind: "SKIPPED", reason: "MAX_OPEN" }, "$8.6 + $6 + $4 > 35% of $50");
});

test("desk: value is cash plus bets at cost plus wins waiting to be redeemed", async () => {
  const { desk, trader, store, clock } = setup();
  await desk.start();
  assert.equal(desk.equityUsd(), 50);
  trader.answers.push({ status: "FILLED", shares: 4, usd: 2, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  await desk.place(o, false);
  assert.ok(Math.abs(desk.equityUsd()! - 50) < 1e-9, "buying moves cash into the bet");
  desk.onSettled(store.settle({ slug: o.slug, winner: "UP", priceToBeat: 1, finalPrice: 2, atMs: clock.t }));
  assert.ok(desk.equityUsd()! > 51, "a won bet counts at its payout before it is redeemed");
});

test("desk: a stake under Polymarket's $1 minimum is skipped, not rounded up", async () => {
  const { desk, trader } = setup();
  await desk.start();
  assert.deepEqual(await desk.place(order({ stakeUsd: 0.25 }), false), { kind: "SKIPPED", reason: "BELOW_MIN_ORDER" });
  assert.equal(trader.buys.length, 0);
});

test("desk: a winning bet is redeemed, retried until it works, and its payout is expected in the wallet", async () => {
  const { desk, trader, store, clock } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 4, usd: 2, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  const r = await desk.place(o, false);
  assert.equal(r.kind, "FILLED");
  const cost = r.kind === "FILLED" ? r.position.costUsd : 0;
  trader.cash = 50 - cost;
  const rows = store.settle({ slug: o.slug, winner: "UP", priceToBeat: 1, finalPrice: 2, atMs: clock.t + 300_000 });
  desk.onSettled(rows);

  trader.shares.set(o.tokenId, 4);
  trader.failRedeem = true;
  await desk.tick();
  assert.equal(desk.status().redeemQueue, 1);

  trader.failRedeem = false;
  trader.cash = 50 - cost + 4;
  await desk.tick();
  assert.deepEqual(trader.redeemed, [o.conditionId]);
  assert.equal(desk.status().redeemQueue, 0);
  assert.ok(Math.abs(desk.status().expectedCashUsd! - (50 - cost + 4)) < 1e-9);
});

test("desk: a losing bet needs no redemption", async () => {
  const { desk, trader, store, clock } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 4, usd: 2, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  await desk.place(o, false);
  desk.onSettled(store.settle({ slug: o.slug, winner: "DOWN", priceToBeat: 1, finalPrice: 0.5, atMs: clock.t }));
  assert.equal(desk.status().redeemQueue, 0);
});

test("desk: wallet cash away from the ledger on two reads in a row halts", async () => {
  const { desk, trader, dir } = setup();
  await desk.start();
  trader.cash = 40;
  await desk.tick();
  assert.ok(!existsSync(join(dir, "HALT")), "one odd read is a strike, not a halt");
  await desk.tick();
  assert.match(readFileSync(join(dir, "HALT"), "utf8"), /wallet \$40\.00 but the ledger expects \$50\.00/);
});

test("desk: a fill whose wallet share count differs is corrected to the wallet's", async () => {
  const { desk, trader, store, clock } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 4, usd: 2, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  const r = await desk.place(o, false);
  trader.cash = 50 - (r.kind === "FILLED" ? r.position.costUsd : 0);
  trader.shares.set(o.tokenId, 3.9);
  clock.t += CONFIRM_AFTER_MS;
  await desk.tick();
  assert.equal(store.open()[0]!.shares, 3.9);
});

test("desk: a trader that cannot start halts live trading", async () => {
  const { desk, trader, dir } = setup();
  trader.startError = new Error("bad key");
  await desk.start();
  assert.match(readFileSync(join(dir, "HALT"), "utf8"), /trader start failed: bad key/);
});

test("desk: a bet skipped for being under $1 is remembered for the sizing rule, across restarts", async () => {
  const { desk, dir, clock, trader } = setup();
  await desk.start();
  const o = order({ stakeUsd: 0.87 });
  await desk.place(o, false);
  const again = new LiveDesk(new LagStore(dir, false), trader, DEFAULT_LIMITS, { mode: "on", now: () => clock.t, log: () => {} });
  assert.deepEqual(again.sizingSkips(), [{ id: o.id, slug: o.slug, side: "UP", tokenId: o.tokenId, atMs: clock.t }]);
});

test("desk: a win Polymarket already cashed in leaves the queue without a redeem, and the wallet check stays in step", async () => {
  const { desk, trader, store, clock, dir } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 4, usd: 2, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  const r = await desk.place(o, false);
  const cost = r.kind === "FILLED" ? r.position.costUsd : 0;
  desk.onSettled(store.settle({ slug: o.slug, winner: "UP", priceToBeat: 1, finalPrice: 2, atMs: clock.t }));
  trader.cash = 50 - cost + 4;
  await desk.tick();
  assert.deepEqual(trader.redeemed, []);
  assert.equal(desk.status().redeemQueue, 0);
  assert.ok(Math.abs(desk.status().expectedCashUsd! - trader.cash) < 1e-9);
  await desk.tick();
  assert.ok(!existsSync(join(dir, "HALT")));
});

test("desk: a win paid before the bot settles it does not trip the wallet check; a shortfall still does", async () => {
  const { desk, trader, clock, dir } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 20, usd: 5, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  const r = await desk.place(o, false);
  const cost = r.kind === "FILLED" ? r.position.costUsd : 0;
  clock.t = (Number(o.slug.split("-").pop()) + 300) * 1000 + 1_000;
  trader.cash = 50 - cost + 20;
  await desk.tick();
  await desk.tick();
  assert.ok(!existsSync(join(dir, "HALT")), "the wallet ran ahead by exactly the ended bet's payout");
  trader.cash = 50 - cost - 10;
  await desk.tick();
  await desk.tick();
  assert.ok(existsSync(join(dir, "HALT")), "money missing from the wallet still stops live");
});

test("desk: a win paid before a wallet re-read is not counted twice when it settles", async () => {
  const { desk, trader, store, clock, dir } = setup();
  await desk.start();
  trader.answers.push({ status: "FILLED", shares: 20, usd: 5, orderId: "o", signMs: 1, postMs: 1 });
  const o = order();
  const r = await desk.place(o, false);
  const cost = r.kind === "FILLED" ? r.position.costUsd : 0;
  const end = (Number(o.slug.split("-").pop()) + 300) * 1000;
  trader.cash = 50 - cost + 20;
  writeFileSync(join(dir, "HALT"), "manual\n");
  clock.t = end + 10 * 60_000;
  await desk.tick();
  rmSync(join(dir, "HALT"));
  await desk.tick();
  desk.onSettled(store.settle({ slug: o.slug, winner: "UP", priceToBeat: 1, finalPrice: 2, atMs: clock.t }));
  await desk.tick();
  await desk.tick();
  assert.ok(Math.abs(desk.status().expectedCashUsd! - trader.cash) < 1e-9);
  assert.ok(!existsSync(join(dir, "HALT")));
});

test("desk: a request that never answers times out, so the desk's checks keep running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { desk, trader } = setup();
  await desk.start();
  trader.cashUsd = () => new Promise<number>(() => {});
  const stuck = desk.tick();
  // Let the tick reach the balance read (several awaits in) before the clock moves past its deadline.
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(15_000);
  await stuck;
  trader.cashUsd = async () => 42;
  await desk.tick();
  assert.equal(desk.status().cashUsd, 42, "the next tick ran after the hung read gave up");
});

test("desk: markets announced before the login finishes are warmed right after it", async () => {
  const { desk, trader } = setup();
  const warmed: string[][] = [];
  trader.warm = async (ids: string[]) => { warmed.push(ids); };
  await desk.warm(["a", "b"]);
  assert.deepEqual(warmed, [], "nothing to warm with before the login");
  await desk.start();
  assert.deepEqual(warmed, [["a", "b"]]);
  await desk.warm(["c"]);
  assert.deepEqual(warmed, [["a", "b"], ["c"]], "after the login, at once");
});

test("desk: an order-error halt lifts itself after 10 minutes; a hand-written HALT does not", async () => {
  const { desk, trader, dir, clock } = setup();
  await desk.start();
  for (let i = 0; i < 3; i++) { trader.answers.push(new Error("timeout")); await desk.place(order(), false); }
  assert.equal((await desk.place(order(), false)).kind, "HALTED");
  assert.match(readFileSync(join(dir, "HALT"), "utf8"), /^AUTO 3 order errors/);
  clock.t += AUTO_HALT_MS - 1_000;
  assert.equal((await desk.place(order(), false)).kind, "SKIPPED", "still halted just before the deadline");
  clock.t += 2_000;
  trader.answers.push({ status: "NO_FILL", reason: "x", signMs: 1, postMs: 1 });
  assert.equal((await desk.place(order(), false)).kind, "NO_FILL", "orders flow again after the deadline");
  assert.ok(!existsSync(join(dir, "HALT")));
  assert.equal(desk.status().errorStreak, 0, "the error count starts over");
  writeFileSync(join(dir, "HALT"), "stopped by owner\n");
  clock.t += AUTO_HALT_MS * 2;
  assert.equal((await desk.place(order(), false)).kind, "SKIPPED", "a person's halt stays");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveDesk } from "../src/lag/desk.js";
import { LagEngine } from "../src/lag/engine.js";
import type { FairSnapshot } from "../src/lag/fair.js";
import { DEFAULT_LIMITS } from "../src/lag/guard.js";
import { DEFAULT_CONFIG } from "../src/lag/signal.js";
import type { BuyOrder, BuyResult, Trader } from "../src/lag/trader.js";
import { T } from "./lag-helpers.js";

class FakeTrader implements Trader {
  buys: BuyOrder[] = [];
  async start() {}
  async warm() {}
  async ping() {}
  async buy(o: BuyOrder): Promise<BuyResult> { this.buys.push(o); return { status: "FILLED", shares: 3.2, usd: 2, orderId: "0xo", signMs: 1, postMs: 1 }; }
  async cashUsd() { return 50; }
  async sharesOf() { return 0; }
  async redeem() {}
}

const START = Math.floor(T / 1000 / 300) * 300;
const info = {
  slug: `btc-updown-5m-${START}`, conditionId: "0xcond", startMs: START * 1000, endMs: (START + 300) * 1000,
  up: "tok-up", down: "tok-down", feeRate: 0.072, priceToBeat: 100_000, finalPrice: null, winner: null,
};

/** The engine's private signal path, reached the way evaluateWindow reaches it. */
type Fire = (a: unknown, d: unknown, w: unknown, i: typeof info, nowMs: number) => void;

test("engine: a signal on the live account goes to the desk as a real order and books Polymarket's fill", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-engine-"));
  const trader = new FakeTrader();
  let desk: LiveDesk | null = null;
  const engine = new LagEngine(DEFAULT_CONFIG, join(dir, "main"), {
    log: () => {}, now: () => T, record: false,
    live: {
      key: "live", cfg: { ...DEFAULT_CONFIG, stakePct: 0.05 }, outDir: join(dir, "live"),
      desk: (store) => (desk = new LiveDesk(store, trader, DEFAULT_LIMITS, { mode: "on", now: () => T, log: () => {} })),
    },
  });
  await desk!.tick();
  const e = engine as unknown as { accounts: { key: string; store: { open(): { shares: number; costUsd: number }[] } }[]; fire: Fire; geo: unknown };
  e.geo = { blocked: false, country: "CH", checkedAtMs: T };
  const [main, live] = [e.accounts.find((a) => a.key === "main")!, e.accounts.find((a) => a.key === "live")!];
  const fair = { secondsLeft: 120, binanceRxMs: T, fair: 0.75 } as FairSnapshot;
  const d = { kind: "signal", side: "UP", gap: 0.25, upMid: 0.5, decisionAsk: 0.6, fair };
  const w = { startSec: START, info, loading: false, lastFetchMs: 0, beat: { beat: 100_000, source: "gamma" } };

  e.fire.call(engine, live, d, w, info, T);
  await new Promise((r) => setImmediate(r));
  await engine.stop();

  assert.equal(trader.buys.length, 1);
  assert.deepEqual(trader.buys[0], { tokenId: "tok-up", stakeUsd: 2.5, limit: 0.62, tick: 0.01 }, "5% of the $50 wallet, as the paper rule sizes it");
  assert.equal(live.store.open()[0]!.shares, 3.2, "the bet is what Polymarket filled, not the paper estimate");
  assert.equal(main.store.open().length, 0, "paper strategies are untouched");
  const sig = JSON.parse(readFileSync(join(dir, "live", "signals.jsonl"), "utf8").trim()) as { live: { kind: string } };
  assert.equal(sig.live.kind, "FILLED", "the signal record keeps the live result");
});

test("engine: after a loss, a skipped under-$1 bet that would have won returns the live stake to full size", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-engine-"));
  const trader = new FakeTrader();
  let desk: LiveDesk | null = null;
  const cfg = { ...DEFAULT_CONFIG, stakePct: 0.02, stakeReducedPct: 0.005, lossStreak: 1, reducedBets: 4 };
  const engine = new LagEngine(DEFAULT_CONFIG, join(dir, "main"), {
    log: () => {}, now: () => T, record: false,
    live: { key: "live", cfg, outDir: join(dir, "live"), desk: (store) => (desk = new LiveDesk(store, trader, DEFAULT_LIMITS, { mode: "on", now: () => T, log: () => {} })) },
  });
  await desk!.tick();
  type Acc = { key: string; store: import("../src/lag/store.js").LagStore; winners: Map<string, string> };
  const e = engine as unknown as { accounts: Acc[]; geo: unknown; sizingResults(a: Acc, now: number): boolean[] };
  e.geo = { blocked: false, country: "CH", checkedAtMs: T };
  const live = e.accounts.find((a) => a.key === "live")!;
  const lost = `btc-updown-5m-${START - 600}`, skipped = `btc-updown-5m-${START - 300}`;
  live.store.addPosition({ id: `${lost}#1`, slug: lost, side: "UP", tokenId: "a", shares: 4, avgPrice: 0.5, costUsd: 2.1, feeUsd: 0.1, openedAtMs: T - 900_000, signalId: "s" });
  live.store.settle({ slug: lost, winner: "DOWN", priceToBeat: 1, finalPrice: 0.5, atMs: T - 600_000 });
  await desk!.place({ id: `${skipped}#1`, slug: skipped, side: "UP", tokenId: "b", conditionId: "0x", limit: 0.5, tick: 0.01, feeRate: 0.07, gap: 0.2, signalId: "t", stakeUsd: 0.25 }, false);

  assert.deepEqual(e.sizingResults.call(engine, live, T), [false], "the skipped bet's window has no winner yet");
  live.winners.set(skipped, "UP");
  assert.deepEqual(e.sizingResults.call(engine, live, T), [false, true], "its winner counts like a placed bet");
  await engine.stop();
});

test("engine: an open bet keeps the market's last price after its window closes, saved for a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-engine-"));
  let now = T;
  const engine = new LagEngine(DEFAULT_CONFIG, join(dir, "main"), { log: () => {}, now: () => now, record: false });
  type E = { accounts: { key: string; store: import("../src/lag/store.js").LagStore }[]; books: import("../src/lag/clob.js").Books; everySecond(): void };
  const e = engine as unknown as E;
  const main = e.accounts[0]!;
  const slug = `btc-updown-5m-${START}`, end = (START + 300) * 1000;
  main.store.addPosition({ id: `${slug}#1`, slug, side: "UP", tokenId: "tok", shares: 10, avgPrice: 0.4, costUsd: 4.2, feeUsd: 0.2, openedAtMs: T, signalId: "s" });
  const { parseClob } = await import("../src/lag/clob.js");
  const book = (bid: string, ask: string) => parseClob([{ event_type: "book", asset_id: "tok", market: "m", timestamp: "1", hash: "h", bids: [{ price: bid, size: "5" }], asks: [{ price: ask, size: "5" }] }]);
  now = end - 2_000;
  e.books.apply(book("0.97", "0.99"), now);
  e.everySecond.call(engine);
  now = end + 30_000;
  e.books.apply(parseClob([{ event_type: "book", asset_id: "tok", market: "m", timestamp: "2", hash: "h", bids: [], asks: [] }]), now);
  e.everySecond.call(engine);
  assert.equal(main.store.open()[0]!.closeWinChance, 0.98, "saved on the bet once the window closed");
  const v = engine.snapshot(now).positions[0]!;
  assert.equal(v.likely, "won");
  assert.ok(Math.abs(v.likelyPnlUsd! - 5.8) < 1e-9, "pays 10 shares on a $4.20 cost");
  await engine.stop();
  const reopened = new LagEngine(DEFAULT_CONFIG, join(dir, "main"), { log: () => {}, now: () => now, record: false });
  assert.equal(reopened.snapshot(now).positions[0]!.likely, "won", "after a restart, from the saved price");
  await reopened.stop();
});

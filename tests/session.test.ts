import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowSession } from "../src/session.js";
import type { CalibrationFile } from "../src/edge/calibration.js";
import type { DomainMarket, MarketSource, OrderExecutor, SessionConfig, SettlementFeed } from "../src/domain.js";
import { nowIso } from "../src/domain.js";
import { dryExecutor } from "../src/broker/dry.js";
import { mkMarket } from "./helpers.js";

const START = 1_790_000_100; // multiple of 300
const SLUG = `btc-updown-5m-${START}`;
const BEAT = 85_000;

/** Calibrator that trusts fair value fully, so a big lead produces an entry. */
const CAL: CalibrationFile = { fittedAt: "test", trainWindows: "test", volScale: 1, wFairMid: [0, 1, 0], wFairMidJev: null, minEdge: 0.02, minSecondsToEnter: 20, maxSecondsToEnter: 280, dataSuspectVeto: 0.7, note: "test" };

/** Fresh Chainlink prints at the virtual clock; spot oscillates +-1 around `spot`. */
function feed(spot: number, clock: () => number): SettlementFeed {
  return {
    start() {}, stop() {},
    latestTwap: () => ({ value: BEAT, tsMs: clock() - 1000 }),
    latestSpot: () => ({ value: spot, tsMs: clock() - 1000 }),
    twapAtSecond: (s) => (s === START ? BEAT : null),
    spotSeries: (from, to) => Array.from({ length: to - from }, (_, i) => spot + ((i % 2) - 0.5) * 2),
  };
}

function setup(o: { exec?: OrderExecutor; markets?: Record<string, DomainMarket>; dir?: string } = {}) {
  let clock = (START + 150) * 1000;
  const markets = o.markets ?? {};
  const src: MarketSource = {
    async pullActiveBtcUpDown(nowMs) {
      const slug = `btc-updown-5m-${Math.floor(nowMs / 300_000) * 300}`;
      return { value: markets[slug] ?? mkMarket({ eventSlug: slug, upAsk: 0.7, downAsk: 0.31 }), freshness: { pulledAt: nowIso(), ageMs: 0 }, source: "live" };
    },
    async pullBySlug(slug) {
      return { value: markets[slug] ?? mkMarket({ eventSlug: slug }), freshness: { pulledAt: nowIso(), ageMs: 0 }, source: "live" };
    },
  };
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "jev-"));
  const cfg: SessionConfig & { calibration: CalibrationFile } = {
    calibration: CAL, polymarket: src, feed: feed(BEAT + 150, () => clock), judge: null, pen: { async record() {} }, betUsd: 1,
    minEdge: CAL.minEdge, minSecondsToEnter: 20, maxSecondsToEnter: 280, jevEveryMs: 10_000, tickMs: 2000,
    pnlPath: join(dir, "pnl.jsonl"), liveTrading: false, executor: o.exec ?? dryExecutor(),
    risk: { maxDailyLossUsd: 5, maxConsecutiveLosses: 5, maxOpenExposureUsd: 5 }, now: () => clock,
  };
  return { cfg, dir, markets, setClock: (ms: number) => (clock = ms) };
}

test("one entry per window; an executor error never leads to a second buy (even after restart)", async () => {
  let calls = 0;
  const exec: OrderExecutor = { async buy() { calls++; throw new Error("timeout: unknown order state"); } };
  const s1 = setup({ exec });
  const a = new WindowSession(s1.cfg);
  await a.init();
  const t1 = await a.tick();
  assert.equal(t1.action.kind, "ENTER", JSON.stringify(t1.action));
  const t2 = await a.tick();
  assert.equal(t2.action.kind, "ABSTAIN");
  assert.equal(calls, 1);
  const b = new WindowSession(setup({ exec, dir: s1.dir }).cfg);
  await b.init();
  const t3 = await b.tick();
  assert.equal(t3.action.kind === "ABSTAIN" && t3.action.reason.code, "ALREADY_ENTERED");
  assert.equal(calls, 1);
});

test("beat comes from TWAP60 at start and the fill carries the Gamma fee; position is held until resolution", async () => {
  const s = setup();
  const sess = new WindowSession(s.cfg);
  await sess.init();
  const t1 = await sess.tick();
  assert.equal(t1.btc?.priceToBeat, BEAT);
  assert.equal(t1.btc?.beatSource, "rtds_twap_at_start");
  assert.equal(t1.action.kind, "ENTER");
  assert.equal(t1.position.kind, "open");
  if (t1.position.kind !== "open") return;
  assert.equal(t1.position.side, "UP");
  assert.ok(Math.abs(t1.position.feeUsd - t1.position.size * 0.07 * 0.7 * 0.3) < 1e-9);

  // Next window, market not resolved yet: position waits (not flattened, no PnL yet).
  s.setClock((START + 320) * 1000);
  const t2 = await sess.tick();
  assert.equal(t2.pending.length, 1);
  assert.equal(t2.cumulativePnLUsd, 0);

  // Gamma resolves UP -> PnL = size*(1-0.7) - fee, written to the ledger.
  s.markets[SLUG] = mkMarket({ eventSlug: SLUG, closed: true, outcomePrices: { UP: 1, DOWN: 0 } });
  s.setClock((START + 340) * 1000);
  const t3 = await sess.tick();
  assert.equal(t3.pending.length, 0);
  const pos = t1.position;
  assert.ok(Math.abs(t3.cumulativePnLUsd - (pos.size * 0.3 - pos.feeUsd)) < 1e-9);
  const lines = readFileSync(s.cfg.pnlPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
});

test("no beat -> no trade", async () => {
  const s = setup();
  s.cfg.feed = { ...s.cfg.feed, twapAtSecond: () => null };
  const sess = new WindowSession(s.cfg);
  await sess.init();
  const t = await sess.tick();
  assert.equal(t.action.kind === "ABSTAIN" && t.action.reason.code, "NO_PRICE_TO_BEAT");
});

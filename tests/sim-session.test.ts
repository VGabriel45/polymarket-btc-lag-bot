import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { WindowSession } from "../src/session.js";
import type { CalibrationFile } from "../src/edge/calibration.js";
import type { OrderExecutor, TickSnapshot } from "../src/domain.js";
import { Tape, TapeClock, TapeShelf, type TapeData } from "../src/sim/tape.js";
import { tapeMarketSource } from "../src/sim/market.js";
import { tapeSettlementFeed } from "../src/sim/feed.js";
import { T0, mutateAfter, synthTape } from "./sim-helpers.js";

const CAL: CalibrationFile = { fittedAt: "test", trainWindows: "test", volScale: 1, wFairMid: [0, 1, 0], wFairMidJev: null, minEdge: 0.02, minSecondsToEnter: 20, maxSecondsToEnter: 280, dataSuspectVeto: 0.7, note: "test" };

/** Fills every order in full at its limit, so the canary isolates what the bot reads from the tape view. */
const fullFill: OrderExecutor = {
  async buy(o) { return { price: o.price, shares: o.size, feeUsd: o.size * 0.07 * o.price * (1 - o.price) }; },
  async sell(o) { return { price: o.price, shares: o.size, feeUsd: o.size * 0.07 * o.price * (1 - o.price) }; },
};

async function runUntil(tapes: TapeData[], untilMs: number) {
  const clock = new TapeClock(T0 * 1000);
  const shelf = new TapeShelf(tapes.map((d) => new Tape(d)));
  const session = new WindowSession(loadConfig({}, {
    forceDry: true, calibration: CAL,
    overrides: {
      judge: null, polymarket: tapeMarketSource(shelf, clock), feed: tapeSettlementFeed(shelf, clock), executor: fullFill,
      pen: { async record() {} }, pnlPath: join(mkdtempSync(join(tmpdir(), "sim-canary-")), "pnl-v2.jsonl"), now: () => clock.now(),
    },
  }));
  await session.init();
  const seen: unknown[] = [];
  for (let ms = T0 * 1000; ms <= untilMs; ms += 1000) {
    clock.advanceTo(ms);
    const s: TickSnapshot = await session.tick();
    seen.push({
      at: s.at, phase: s.phase, plan: s.plan, fills: s.fills, lots: s.lots, cash: s.cashUsd, equity: s.equityUsd,
      fair: s.fairPUp, p: s.pFinalUp, btc: s.btc, market: s.market, state: s.state, pnl: s.cumulativePnLUsd,
    });
  }
  session.stop();
  return seen as Array<{ fills: unknown[]; pnl: number }>;
}

test("lookahead canary: rewriting every event after T does not change one decision up to T", async () => {
  const tapes = [synthTape(T0), synthTape(T0 + 300, { ptb: 85_200 }), synthTape(T0 + 600, { ptb: 85_350, drift: -0.4 })];
  // 30s into the third window: the first window's resolution is known, the second's is not.
  const T = (T0 + 630) * 1000;
  const before = await runUntil(tapes, T);
  const after = await runUntil(tapes.map((d) => mutateAfter(d, T)), T);
  assert.ok(before.some((s) => s.fills.length > 0), "the run must trade for the canary to mean anything");
  assert.ok(before[before.length - 1]!.pnl !== 0, "a lot must have settled before T");
  assert.deepEqual(after, before);
});

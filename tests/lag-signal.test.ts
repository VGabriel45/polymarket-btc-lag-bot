import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, decide, type DecisionInput } from "../src/lag/signal.js";
import { MID, T, mkBook, mkStore } from "./lag-helpers.js";

const nowSec = Math.floor(T / 1000);
const endMs = (nowSec + 120) * 1000;

/** Spot sits ~$50 above a beat $40 below it with 2 min left: fair is near 1, the UP book mid is 0.5. */
const base = (o: Partial<DecisionInput> = {}): DecisionInput => ({
  nowMs: T, window: { slug: "w", endMs }, beat: MID + 10, store: mkStore(),
  up: mkBook(T - 100, 0.49, 0.51), down: mkBook(T - 100, 0.49, 0.51), entered: 0, ...o,
});

test("signal: a gap above theta buys the favored side at its ask", () => {
  const d = decide(base(), DEFAULT_CONFIG);
  assert.equal(d.kind, "signal");
  if (d.kind !== "signal") return;
  assert.equal(d.side, "UP");
  assert.equal(d.decisionAsk, 0.51);
  assert.ok(d.gap > 0.2);
  const down = decide(base({ beat: MID + 100, up: mkBook(T, 0.79, 0.81), down: mkBook(T, 0.19, 0.21) }), DEFAULT_CONFIG);
  assert.equal(down.kind === "signal" && down.side, "DOWN");
  assert.equal(down.kind === "signal" && down.decisionAsk, 0.21);
});

const skipReason = (x: DecisionInput) => {
  const d = decide(x, DEFAULT_CONFIG);
  return d.kind === "skip" ? d.reason : "SIGNAL";
};

test("no signal without a beat", () => {
  assert.equal(skipReason(base({ beat: null })), "NO_BEAT");
});

test("no signal on stale Chainlink (>5s by payload time) or stale Binance (>2s)", () => {
  assert.equal(skipReason(base({ store: mkStore({ clAgeMs: 5_600 }) })), "CHAINLINK_STALE");
  assert.equal(skipReason(base({ store: mkStore({ clAgeMs: 4_000 }) })), "SIGNAL");
  assert.equal(skipReason(base({ store: mkStore({ bnAgeMs: 2_100 }) })), "BINANCE_STALE");
  assert.equal(skipReason(base({ store: mkStore({ bnAgeMs: 1_500 }) })), "SIGNAL");
});

test("no signal outside 10s..290s left", () => {
  assert.equal(skipReason(base({ window: { slug: "w", endMs: T + 9_000 } })), "OUT_OF_TIME_RANGE");
  assert.equal(skipReason(base({ window: { slug: "w", endMs: T + 291_000 } })), "OUT_OF_TIME_RANGE");
  assert.equal(skipReason(base({ window: { slug: "w", endMs: T + 11_000 } })), "SIGNAL");
});

test("no signal unless both books are two-sided", () => {
  const oneSided = { rxMs: T, exMs: null, bids: [], asks: [{ price: 0.51, size: 10 }] };
  assert.equal(skipReason(base({ down: oneSided })), "BOOK_NOT_TWO_SIDED");
  assert.equal(skipReason(base({ up: null })), "BOOK_NOT_TWO_SIDED");
});

test("no signal after the per-window cap", () => {
  assert.equal(skipReason(base({ entered: 1 })), "WINDOW_CAP");
  assert.equal(skipReason(base({ entered: 1 })), "WINDOW_CAP");
  const d = decide(base({ entered: 1 }), { ...DEFAULT_CONFIG, maxPerWindow: 2 });
  assert.equal(d.kind, "signal");
});

test("no signal when the gap is within theta", () => {
  assert.equal(skipReason(base({ up: mkBook(T, 0.97, 0.99), down: mkBook(T, 0.01, 0.03) })), "BELOW_THETA");
});

test("stakeFor: fixed stake, or a share of the balance, never above free cash", async () => {
  const { stakeFor } = await import("../src/lag/signal.js");
  assert.equal(stakeFor({ stakeUsd: 100, stakePct: null }, 10_000, 10_000), 100);
  assert.equal(stakeFor({ stakeUsd: 100, stakePct: 0.03 }, 10_455.9, 10_455.9).toFixed(4), (0.03 * 10_455.9).toFixed(4));
  assert.equal(stakeFor({ stakeUsd: 100, stakePct: 0.03 }, 10_000, 120), 120);
  assert.equal(stakeFor({ stakeUsd: 100, stakePct: 0.03 }, 10_000, -5), 0);
});

test("stakePctFor: 2%, 0.5% after 3 straight losses (a second 0.5% if that loses), then 2% again with a fresh count", async () => {
  const { stakePctFor } = await import("../src/lag/signal.js");
  const cfg = { stakePct: 0.02, stakeReducedPct: 0.005, lossStreak: 3, reducedBets: 2 };
  const at = (seq: string) => stakePctFor(cfg, [...seq].map((c) => c === "W"))!.toFixed(4);
  assert.equal(at(""), "0.0200");
  assert.equal(at("LL"), "0.0200");
  assert.equal(at("LLL"), "0.0050");
  assert.equal(at("LLLW"), "0.0200");
  assert.equal(at("LLLL"), "0.0050");
  assert.equal(at("LLLLL"), "0.0200");
  assert.equal(at("LLLLW"), "0.0200");
  assert.equal(at("LLLLLL"), "0.0200");
  assert.equal(at("LLLLLLL"), "0.0200");
  assert.equal(at("LLLLLLLL"), "0.0050");
  assert.equal(at("LLWLLL"), "0.0050");
  assert.equal(at("LLWLL"), "0.0200");
  assert.equal(stakePctFor({ ...cfg, stakeReducedPct: null }, [false, false, false]), 0.02);
});

test("stakePctFor with a 1-loss trigger and up to 4 reduced bets: stays at 0.5% while losing, back to 2% on a win or after the 4th", async () => {
  const { stakePctFor } = await import("../src/lag/signal.js");
  const cfg = { stakePct: 0.02, stakeReducedPct: 0.005, lossStreak: 1, reducedBets: 4 };
  const at = (seq: string) => stakePctFor(cfg, [...seq].map((c) => c === "W"))!.toFixed(4);
  assert.equal(at("W"), "0.0200");
  assert.equal(at("L"), "0.0050");
  assert.equal(at("LL"), "0.0050");
  assert.equal(at("LLL"), "0.0050");
  assert.equal(at("LLLL"), "0.0050");
  assert.equal(at("LLLLL"), "0.0200");
  assert.equal(at("LLW"), "0.0200");
  assert.equal(at("LLLLLL"), "0.0050");
  assert.equal(at("LLLLLW"), "0.0200");
});

test("orderLatencyMs: measured median round trip plus signing when enabled, fixed delay otherwise or before any sample", async () => {
  const { orderLatencyMs } = await import("../src/lag/signal.js");
  const cfg = { latencyMs: 250, latencyFromRtt: true, latencyExtraMs: 10 };
  assert.equal(orderLatencyMs(cfg, [45, 57, 41, 300, 44]), 55);
  assert.equal(orderLatencyMs(cfg, []), 250);
  assert.equal(orderLatencyMs({ ...cfg, latencyFromRtt: false }, [45, 57]), 250);
});

test("provisionalWon: market at >= 95c counts as won, <= 5c as lost, otherwise unknown", async () => {
  const { provisionalWon, stakePctFor } = await import("../src/lag/signal.js");
  assert.deepEqual([0.99, 0.95, 0.94, 0.5, 0.06, 0.05, 0.01, null].map(provisionalWon), [true, true, null, null, null, false, false, null]);
  const cfg = { stakePct: 0.02, stakeReducedPct: 0.005, lossStreak: 3, reducedBets: 2 };
  // two settled losses, then an unsettled bet the market already shows lost: third loss in a row -> 0.5%
  assert.equal(stakePctFor(cfg, [false, false, provisionalWon(0.02)!]), 0.005);
});

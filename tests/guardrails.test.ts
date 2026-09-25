import { test } from "node:test";
import assert from "node:assert/strict";
import { applyGuardrails, DEFAULT_LIMITS, type Held } from "../src/decide/guardrails.js";
import { parseDecision, type JevDecision } from "../src/decide/questions.js";
import { buildDecisionState } from "../src/decide/state.js";

const jev = (action: JevDecision["action"], o: Partial<JevDecision> = {}): JevDecision => ({
  action, confidence: 0.8, probs: { BUY_UP: 0, BUY_DOWN: 0, HOLD: 0, SELL: 0, WAIT: 0, [action]: 0.8 }, signalsAgree: 0.8, dataStale: 0.1, goodEntry: 0.7, goodExit: null, ...o,
});
const base = {
  jevError: null, feedAgeMs: 500, strikeKnown: true, held: null as Held,
  win: { spentUsd: 0, realizedUsd: 0, lossCapHit: false },
  up: { bid: 0.6, ask: 0.61 }, down: { bid: 0.39, ask: 0.4 }, feeRate: 0.07, limits: DEFAULT_LIMITS,
};
const holdUp: Held = { side: "UP", shares: 1.6, avgEntry: 0.6, feePaidUsd: 0.027 };

test("follows Jev's BUY within size/spend caps", () => {
  const a = applyGuardrails({ ...base, jev: jev("BUY_UP") });
  assert.equal(a.kind, "BUY");
  if (a.kind === "BUY") {
    assert.equal(a.side, "UP");
    assert.ok(a.shares * a.price <= DEFAULT_LIMITS.betUsd && a.shares <= DEFAULT_LIMITS.maxShares);
  }
});

test("stale feed or missing strike: no action at all, even a forced exit", () => {
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP"), feedAgeMs: 10_000 }).kind, "WAIT");
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP"), feedAgeMs: null }).kind, "WAIT");
  assert.equal(applyGuardrails({ ...base, jev: jev("SELL"), held: holdUp, feedAgeMs: 10_000, up: { bid: 0.1, ask: 0.11 } }).kind, "HOLD");
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP"), strikeKnown: false }).kind, "WAIT");
});

test("Jev failure: no new entries, but the loss-cap exit still runs", () => {
  assert.equal(applyGuardrails({ ...base, jev: null, jevError: "timeout" }).kind, "WAIT");
  assert.equal(applyGuardrails({ ...base, jev: null, jevError: "timeout", held: holdUp }).kind, "HOLD");
  const crash = applyGuardrails({ ...base, jev: null, jevError: "timeout", held: holdUp, up: { bid: 0.2, ask: 0.21 } });
  assert.equal(crash.kind, "SELL");
});

test("data_stale high blocks new entries", () => {
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP", { dataStale: 0.7 }) }).kind, "WAIT");
});

test("no double buys, no flips, spend cap and loss cap per window", () => {
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP"), held: holdUp }).kind, "HOLD");
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_DOWN"), held: holdUp }).kind, "HOLD");
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP"), win: { spentUsd: 0.99, realizedUsd: 0, lossCapHit: false } }).kind, "WAIT");
  assert.equal(applyGuardrails({ ...base, jev: jev("BUY_UP"), win: { spentUsd: 0, realizedUsd: -0.6, lossCapHit: true } }).kind, "WAIT");
  assert.equal(applyGuardrails({ ...base, jev: jev("SELL") }).kind, "WAIT", "SELL while flat does nothing");
  const s = applyGuardrails({ ...base, jev: jev("SELL"), held: holdUp });
  assert.equal(s.kind, "SELL");
});

test("parseDecision reads Choice + Noul answers and rejects junk", () => {
  const d = parseDecision({ action: { choice: "BUY_DOWN", confidence: 0.7, probabilities: { BUY_DOWN: 0.7, WAIT: 0.3 } }, signals_agree: { noul: 0.6 }, data_stale: { noul: 0.1 }, good_entry: { noul: 0.55 } });
  assert.equal(d.action, "BUY_DOWN");
  assert.equal(d.probs.BUY_UP, 0);
  assert.equal(d.goodExit, null);
  assert.throws(() => parseDecision({ action: { choice: "YOLO" }, signals_agree: { noul: 1 }, data_stale: { noul: 0 } }));
  assert.throws(() => parseDecision({ action: { choice: "WAIT" } }));
});

test("decision state: strike from Gamma, basis via TWAP-to-TWAP, compact", () => {
  const start = 1_790_000_100;
  const bn = Array.from({ length: 900 }, (_, i) => 85_000 + i * 0.05); // Binance ~$15 above Chainlink
  const b = buildDecisionState({
    nowMs: (start + 150) * 1000, windowStartSec: start, strike: 84_990, strikeSource: "gamma_price_to_beat",
    twap60: 84_995, twap60AgeMs: 400, binance1s: bn, binanceStartSec: start - 600,
    up: { bid: 0.6, ask: 0.61, mid: 0.605 }, down: { bid: 0.39, ask: 0.4, mid: 0.395 }, feeRate: 0.07, holding: null, basisEwma: null, volScale: 1,
  });
  assert.equal(b.state.strike.usd, 84_990);
  assert.ok(b.state.basis.chainlink_minus_binance_ewma_usd < -30, "Chainlink below Binance -> negative basis");
  assert.ok(Math.abs(b.state.chainlink.dist_to_strike_usd - 6.5) < 3, "distance measured Chainlink vs strike, not Binance level");
  assert.ok(JSON.stringify(b.state).length < 1100, "about 300 tokens");
});

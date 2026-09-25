import { test } from "node:test";
import assert from "node:assert/strict";
import { normalCdf, settleProbUp, takerFeePerShare } from "../src/edge/settle.js";
import { resolveBeat, winnerFromOutcomePrices } from "../src/edge/beat.js";
import { parseRtds, RtdsFeed } from "../src/adapters/polymarket/rtds.js";
import { planEntry } from "../src/policy.js";
import { riskHalt } from "../src/risk.js";
import { settlementPnlUsd } from "../src/pnl/ledger.js";
import { feeRateOf, domainMarketFromGamma } from "../src/adapters/polymarket/wire.js";
import { asIsoTime, asTokenId, type PnLRecord } from "../src/domain.js";
import { mkMarket } from "./helpers.js";

test("taker fee = rate * p * (1-p) per share", () => {
  assert.equal(takerFeePerShare(0.5, 0.07), 0.0175);
  assert.ok(Math.abs(takerFeePerShare(0.9, 0.07) - 0.0063) < 1e-12);
});

test("fair value tau>60 uses sigma*sqrt(tau-40)", () => {
  const e = settleProbUp({ beat: 100_000, spotNow: 100_020, secondsLeft: 140, finalWindowSum: 0, finalWindowCount: 0, sigmaPerSec: 2, volScale: 1 });
  assert.ok(Math.abs(e.finalSdUsd - 2 * Math.sqrt(100)) < 1e-9);
  assert.ok(Math.abs(e.pUp - normalCdf(20 / 20)) < 1e-9);
});

test("fair value tau<60 locks the observed part of the final average", () => {
  // 50 of 60 seconds observed at 100_100; spot now 100_000; beat 100_050 -> mean = (50*100100 + 10*100000)/60
  const e = settleProbUp({ beat: 100_050, spotNow: 100_000, secondsLeft: 10, finalWindowSum: 50 * 100_100, finalWindowCount: 50, sigmaPerSec: 2, volScale: 1 });
  assert.ok(Math.abs(e.expectedFinal - (50 * 100_100 + 10 * 100_000) / 60) < 1e-6);
  assert.ok(e.pUp > 0.99, "a locked lead cannot be flipped by 10s of noise");
});

test("price to beat is Gamma TWAP60, never the crypto-price open (real window btc-updown-5m-1789995000)", () => {
  // Gamma eventMetadata and outcome for that window; crypto-price endpoint open/close from the label audit.
  const gammaPtb = 85244.88383356572, gammaFinal = 85213.82960265716, cpOpen = 85252.51367148038, cpClose = 85273.38429258546;
  const beat = resolveBeat({ gammaPriceToBeat: gammaPtb, prevWindowFinalPrice: null, rtdsTwapAtStart: 85240 });
  assert.deepEqual(beat, { beat: gammaPtb, source: "gamma_price_to_beat" });
  assert.equal(gammaFinal >= beat!.beat ? "UP" : "DOWN", "DOWN"); // matches Gamma outcomePrices ["0","1"]
  assert.equal(cpClose >= cpOpen ? "UP" : "DOWN", "UP"); // the old labeler would have said UP: wrong
  assert.equal(winnerFromOutcomePrices({ UP: 0, DOWN: 1 }), "DOWN");
  assert.equal(winnerFromOutcomePrices({ UP: 0.5, DOWN: 0.5 }), null);
  assert.equal(resolveBeat({ gammaPriceToBeat: null, prevWindowFinalPrice: null, rtdsTwapAtStart: null }), null);
  assert.equal(resolveBeat({ gammaPriceToBeat: null, prevWindowFinalPrice: 85000, rtdsTwapAtStart: 85001 })!.source, "prev_window_final_price");
});

test("Gamma wire: feeSchedule and eventMetadata are read, not hardcoded", () => {
  assert.equal(feeRateOf({ feeSchedule: { exponent: 1, rate: 0.07, takerOnly: true, rebateRate: 0.2 } }), 0.07);
  assert.equal(feeRateOf({ feesEnabled: false }), 0);
  assert.equal(feeRateOf({ feeSchedule: { exponent: 2, rate: 0.07 } }), null);
  assert.equal(feeRateOf({}), null);
  const m = domainMarketFromGamma(
    { slug: "btc-updown-5m-1", eventMetadata: { priceToBeat: 1000.5, finalPrice: "999.5" }, markets: [{ outcomes: '["Up","Down"]', clobTokenIds: '["a","b"]', outcomePrices: '["0","1"]', closed: true, feeSchedule: { exponent: 1, rate: 0.05 } }] },
    {},
  );
  assert.equal(m.priceToBeat, 1000.5);
  assert.equal(m.finalPrice, 999.5);
  assert.equal(m.feeRate, 0.05);
  assert.deepEqual(m.outcomePrices, { UP: 0, DOWN: 1 });
});

test("RTDS parse is strict and freshness uses the payload timestamp", () => {
  const now = 1_790_000_000_000;
  const ok = parseRtds({ topic: "crypto_prices_twap_sixty", payload: { symbol: "btc/usd", value: 85000, timestamp: now - 2000 } }, now);
  assert.equal(ok?.kind, "twap");
  assert.equal(parseRtds({ topic: "crypto_prices_twap_sixty", payload: { symbol: "btc/usd", value: 85000, timestamp: 1_790_000_000 } }, now), null, "seconds ts rejected");
  assert.equal(parseRtds({ topic: "crypto_prices_chainlink", payload: { symbol: "eth/usd", value: 3000, timestamp: now } }, now), null);
  assert.equal(parseRtds({ topic: "crypto_prices_chainlink", payload: { symbol: "btc/usd", value: 1, timestamp: now - 3_600_000 } }, now), null, "skewed ts rejected");
  const f = new RtdsFeed();
  f.ingest(ok!);
  assert.equal(f.twapAtSecond((now - 2000) / 1000), 85000);
  assert.equal(f.twapAtSecond((now - 1000) / 1000), null, "only the exact second counts as TWAP-at-start");
});

test("entry gate: p_final - ask - fee must exceed the margin", () => {
  const base = { secondsLeft: 100, minSecondsToEnter: 30, maxSecondsToEnter: 200, minEdge: 0.02, betUsd: 1, nowMs: 1_790_000_000_000, dataSuspect: null, dataSuspectVeto: 0.7 };
  const m = mkMarket({ upAsk: 0.6, downAsk: 0.41 });
  // fee at 0.6 = 0.0168 -> need p > 0.6368
  assert.equal(planEntry({ ...base, market: m, pFinalUp: 0.63 }).kind, "ABSTAIN");
  const e = planEntry({ ...base, market: m, pFinalUp: 0.65 });
  assert.equal(e.kind, "ENTER");
  if (e.kind === "ENTER") {
    assert.equal(e.side, "UP");
    assert.equal(e.order.idempotencyKey, "btc-updown-5m-1790000000:ENTER");
  }
  assert.equal(planEntry({ ...base, market: m, pFinalUp: 0.3 }).kind, "ENTER"); // DOWN side
  assert.equal(planEntry({ ...base, market: m, pFinalUp: 0.65, secondsLeft: 250 }).kind, "ABSTAIN");
  assert.equal(planEntry({ ...base, market: m, pFinalUp: 0.65, dataSuspect: 0.9 }).kind, "ABSTAIN");
  assert.equal(planEntry({ ...base, market: mkMarket({ feeRate: null }), pFinalUp: 0.9 }).kind, "ABSTAIN", "no fee schedule -> no trade");
});

test("kill switches", () => {
  const limits = { maxDailyLossUsd: 3, maxConsecutiveLosses: 3, maxOpenExposureUsd: 2 };
  const r = (pnl: number, day = "2026-09-25"): PnLRecord => ({ slug: "s", settledAt: asIsoTime(`${day}T10:00:00Z`), winner: "UP", positionSide: "UP", entryPrice: 0.5, exitPrice: 1, size: 1, feeUsd: 0, pnlUsd: pnl, mode: "dry-run", reason: "settle" });
  const nowMs = Date.parse("2026-09-25T12:00:00Z");
  const x = { limits, open: [], nextCostUsd: 1, nowMs, executorErrors: 0 };
  assert.equal(riskHalt({ ...x, ledger: [r(1), r(-1)] }), null);
  assert.match(riskHalt({ ...x, limits: { ...limits, maxDailyLossUsd: 10 }, ledger: [r(-1), r(-1), r(-1)] })!, /consecutive/);
  assert.match(riskHalt({ ...x, ledger: [r(-2), r(1), r(-2)] })!, /daily loss/);
  assert.equal(riskHalt({ ...x, ledger: [r(-5, "2026-09-24"), r(1)] }), null, "yesterday's loss does not count");
  const open = [{ kind: "open" as const, side: "UP" as const, tokenId: asTokenId("t"), size: 2, entryPrice: 0.6, feeUsd: 0.03, openedAt: asIsoTime("x"), slug: "s" }];
  assert.match(riskHalt({ ...x, ledger: [], open })!, /exposure/);
  assert.match(riskHalt({ ...x, ledger: [], executorErrors: 3 })!, /order errors/);
});

test("settlement PnL subtracts the taker fee", () => {
  assert.ok(Math.abs(settlementPnlUsd({ side: "UP", size: 10, entryPrice: 0.6, feeUsd: 0.168 }, "UP") - (4 - 0.168)) < 1e-9);
  assert.ok(Math.abs(settlementPnlUsd({ side: "UP", size: 10, entryPrice: 0.6, feeUsd: 0.168 }, "DOWN") - (-6 - 0.168)) < 1e-9);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalCdf, settleProbUp, takerFeePerShare } from "../src/edge/settle.js";
import { resolveBeat, winnerFromOutcomePrices } from "../src/edge/beat.js";
import { parseRtds, RtdsFeed } from "../src/adapters/polymarket/rtds.js";
import { feeRateOf, domainMarketFromGamma } from "../src/adapters/polymarket/wire.js";
import { asIsoTime, asTokenId, lotIdOf, type IntendedOrder, type OpenLot, type PnLRecord } from "../src/domain.js";
import { riskHalt } from "../src/risk.js";
import { cashUsd, emptyBook, withClosed, withOpened, withSettled } from "../src/book.js";
import { dryExecutor } from "../src/broker/dry.js";
import { limitPrice } from "../src/broker/live.js";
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

test("Gamma wire: mid comes only from the live book, a missing top from the complement token", () => {
  const event = { slug: "btc-updown-5m-1791968100", markets: [{ outcomes: '["Up","Down"]', clobTokenIds: '["a","b"]', outcomePrices: '["0.185","0.815"]' }] };
  const q = (bids: number[], asks: number[]) => ({
    lastTrade: null, bestBid: bids[0] ?? null, bestAsk: asks[0] ?? null,
    bids: bids.map((price) => ({ price, size: 100 })), asks: asks.map((price) => ({ price, size: 100 })),
  });
  // Recorded one-sided book of btc-updown-5m-1791968100: Gamma's stale 0.185 must not become the UP mid.
  const oneSided = domainMarketFromGamma(event, { a: q([], [0.01]), b: q([0.99], []) });
  assert.deepEqual(
    [oneSided.bySide.UP.bestBid, oneSided.bySide.UP.bestAsk, oneSided.bySide.UP.mid, oneSided.bySide.DOWN.mid],
    [null, 0.01, null, null],
  );
  assert.equal(domainMarketFromGamma(event, {}).bySide.UP.mid, null, "no book at all: no mid");

  const complemented = domainMarketFromGamma(event, { a: q([], [0.4]), b: q([0.58], [0.62]) });
  assert.equal(complemented.bySide.UP.bestBid, 0.38, "UP bid = 1 - DOWN ask");
  assert.equal(complemented.bySide.UP.mid, 0.39);
  assert.equal(complemented.bySide.DOWN.mid, 0.6);
  assert.equal(complemented.bySide.UP.bids.length, 0, "levels stay the token's own book");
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

const SLUG = "btc-updown-5m-1790000000";
const lot = (n: number, shares: number, entryPrice: number): OpenLot => ({
  kind: "open", id: lotIdOf(SLUG, n), slug: SLUG, side: "UP", tokenId: asTokenId("up"), shares, entryPrice,
  entryFeeUsd: shares * takerFeePerShare(entryPrice, 0.07), openedAt: asIsoTime("2026-09-25T10:00:00Z"),
});

test("kill switches count per ledger record and gate on open-lot exposure", () => {
  const limits = { maxDailyLossUsd: 3, maxConsecutiveLosses: 3, maxOpenExposureUsd: 2 };
  const r = (pnl: number, day = "2026-09-25"): PnLRecord => ({
    ...lot(1, 1, 0.5), kind: "closed", exitPrice: 1, exitFeeUsd: 0, closedAt: asIsoTime(`${day}T10:00:00Z`), pnlUsd: pnl, mode: "dry-run", reason: "close", winner: null,
  });
  const nowMs = Date.parse("2026-09-25T12:00:00Z");
  const x = { limits, exposureUsd: 0, nowMs, executorErrors: 0 };
  assert.equal(riskHalt({ ...x, ledger: [r(1), r(-1)] }), null);
  assert.match(riskHalt({ ...x, limits: { ...limits, maxDailyLossUsd: 10 }, ledger: [r(-1), r(-1), r(-1)] })!, /consecutive/);
  assert.match(riskHalt({ ...x, ledger: [r(-2), r(1), r(-2)] })!, /daily loss/);
  assert.equal(riskHalt({ ...x, ledger: [r(-5, "2026-09-24"), r(1)] }), null, "yesterday's loss does not count");
  assert.match(riskHalt({ ...x, ledger: [], exposureUsd: 2 })!, /exposure/);
  assert.equal(riskHalt({ ...x, ledger: [], exposureUsd: 1.99 }), null);
  assert.match(riskHalt({ ...x, ledger: [], executorErrors: 3 })!, /order errors/);
});

test("lot accounting: partial close splits the entry fee, settlement pays 1/0, cash is derived exactly", () => {
  const l = lot(1, 100, 0.6);
  const at = asIsoTime("2026-09-25T10:01:00Z");
  let book = withOpened(emptyBook(), l);
  assert.ok(Math.abs(cashUsd(1000, [], book) - (1000 - 60 - l.entryFeeUsd)) < 1e-9);

  const part = withClosed(book, l.id, { shares: 40, price: 0.7, feeUsd: 0.5 }, at);
  book = part.book;
  assert.ok(Math.abs(part.closed.pnlUsd - (40 * 0.1 - 0.4 * l.entryFeeUsd - 0.5)) < 1e-9);
  const rest = book.lots.find((x) => x.kind === "open")!;
  assert.equal(rest.shares, 60);
  assert.ok(Math.abs(rest.entryFeeUsd - 0.6 * l.entryFeeUsd) < 1e-9);
  const rec = (c: typeof part.closed): PnLRecord => ({ ...c, mode: "dry-run", reason: "close", winner: null });
  assert.ok(Math.abs(cashUsd(1000, [rec(part.closed)], book) - (1000 - 60 - l.entryFeeUsd + 40 * 0.7 - 0.5)) < 1e-9, "cash = start - cost + proceeds");

  const settled = withSettled(book, l.id, "DOWN", at);
  assert.ok(Math.abs(settled.closed.pnlUsd - (-60 * 0.6 - 0.6 * l.entryFeeUsd)) < 1e-9);
  const total = cashUsd(1000, [rec(part.closed), rec(settled.closed)], settled.book);
  assert.ok(Math.abs(total - (1000 - 60 - l.entryFeeUsd + 40 * 0.7 - 0.5)) < 1e-9, "a lost lot returns nothing");
});

test("dry fills walk the book: VWAP with per-level fees, never past the limit, liquidity taken once", async () => {
  const market = mkMarket({ asks: { UP: [{ price: 0.5, size: 100 }, { price: 0.52, size: 100 }, { price: 0.6, size: 1000 }] } });
  const order = (size: number, price: number, side: "BUY" | "SELL" = "BUY"): IntendedOrder => ({
    side, tokenId: asTokenId("up"), outcome: "UP", price, size, at: asIsoTime("2026-09-25T10:00:00Z"), idempotencyKey: "k", rationale: "",
  });
  const fill = await dryExecutor().buy(order(150, 0.52), market, asIsoTime("x"));
  assert.equal(fill?.shares, 150);
  assert.ok(Math.abs(fill!.price - (100 * 0.5 + 50 * 0.52) / 150) < 1e-12, "VWAP across two levels");
  assert.ok(Math.abs(fill!.feeUsd - (100 * takerFeePerShare(0.5, 0.07) + 50 * takerFeePerShare(0.52, 0.07))) < 1e-12, "fee per level");

  const capped = await dryExecutor().buy(order(500, 0.52), market, asIsoTime("x"));
  assert.equal(capped?.shares, 200, "the 0.60 level is past the limit");

  const exec = dryExecutor();
  await exec.buy(order(100, 0.5), market, asIsoTime("x"));
  assert.equal(await exec.buy(order(100, 0.5), market, asIsoTime("x")), null, "the 0.50 level was already taken from this snapshot");
  const sold = await exec.sell(order(10, 0.54, "SELL"), market, asIsoTime("x"));
  assert.equal(sold?.price, 0.54, "sells walk the bids");

  assert.equal(limitPrice(order(1, 0.615), 0.01), 0.61, "a live BUY limit is never rounded up past the plan");
  assert.equal(limitPrice(order(1, 0.615, "SELL"), 0.01), 0.62, "a live SELL limit is never rounded down past the plan");
  assert.equal(limitPrice(order(1, 0.615), 0.001), 0.615);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { planTrades, type PlanInput } from "../src/policy.js";
import { bookLevels } from "../src/adapters/polymarket/wire.js";
import { asIsoTime, asTokenId, lotIdOf, type OpenLot, type Side, type TradeRules } from "../src/domain.js";
import { mkMarket } from "./helpers.js";

const NOW = 1_790_000_150_000;
const SLUG = "btc-updown-5m-1790000000";
const RULES: TradeRules = {
  minEdge: 0.02, exitEdge: 0.02, stopLossPct: 0, minSecondsToEnter: 20, maxSecondsToEnter: 280, maxEntriesPerWindow: 6, maxWindowSpendUsd: 3000,
  entryCooldownSec: 5, kellyFraction: 0.25, minTradeUsd: 100, maxTradeUsd: 1000, dataSuspectVeto: 0.7,
};
const fee = (px: number) => 0.07 * px * (1 - px);

function lot(n: number, side: Side, shares: number, entryPrice: number): OpenLot {
  return { kind: "open", id: lotIdOf(SLUG, n), slug: SLUG, side, tokenId: asTokenId(side), shares, entryPrice, entryFeeUsd: shares * fee(entryPrice), openedAt: asIsoTime(new Date(NOW - 60_000).toISOString()) };
}

/** UP ask 0.60 with p_UP 0.70: evBuy(UP) = 0.70 - 0.60 - 0.0168 = 0.0832 > minEdge. */
function input(o: Partial<PlanInput> = {}): PlanInput {
  return {
    market: mkMarket({ upAsk: 0.6, downAsk: 0.41 }), pFinalUp: 0.7, fairPUp: 0.7, secondsLeft: 150, nowMs: NOW, rules: RULES, openLots: [],
    window: { entries: 0, spentUsd: 0, lastEntryMs: null, realizedUsd: 0 }, inDoubt: [], cashUsd: 10_000, equityUsd: 10_000,
    exposureHeadroomUsd: 3000, halt: null, dataSuspect: null, ...o,
  };
}
const opens = (p: ReturnType<typeof planTrades>) => p.intents.filter((i) => i.kind === "OPEN");
const closes = (p: ReturnType<typeof planTrades>) => p.intents.filter((i) => i.kind === "CLOSE");

test("opens the side whose evBuy beats minEdge, sized by fractional Kelly", () => {
  const p = planTrades(input());
  assert.equal(p.reason.code, "OPENED");
  const [o] = opens(p);
  assert.ok(o?.kind === "OPEN");
  assert.equal(o.side, "UP");
  assert.equal(o.price, 0.6);
  // f* = (0.7 - 0.6168) / (1 - 0.6168); stake = 0.25 * f* * 10000 = 542.80
  const stake = 0.25 * ((0.7 - 0.6168) / 0.3832) * 10_000;
  const cost = o.shares * 0.6168;
  assert.ok(cost <= stake && cost > stake - 0.6168 * 0.011, `cost ${cost} vs stake ${stake}`);
  assert.ok(Math.abs(o.ev - (0.7 - 0.6168)) < 1e-9);
  assert.equal(planTrades(input({ pFinalUp: 0.63 })).reason.code, "NO_EDGE", "0.63 - 0.6168 < 0.02");
});

test("refuses to open when a gate blocks, and opens just past it", () => {
  const cases: Array<[string, Partial<PlanInput>, Partial<PlanInput>]> = [
    ["COOLDOWN", { window: { entries: 1, spentUsd: 500, lastEntryMs: NOW - 4_000, realizedUsd: 0 } }, { window: { entries: 1, spentUsd: 500, lastEntryMs: NOW - 5_000, realizedUsd: 0 } }],
    ["ENTRY_CAP", { window: { entries: 6, spentUsd: 0, lastEntryMs: null, realizedUsd: 0 } }, { window: { entries: 5, spentUsd: 0, lastEntryMs: null, realizedUsd: 0 } }],
    ["WINDOW_SPEND_CAP", { window: { entries: 1, spentUsd: 2950, lastEntryMs: null, realizedUsd: 0 } }, { window: { entries: 1, spentUsd: 2850, lastEntryMs: null, realizedUsd: 0 } }],
    ["EXPOSURE_CAP", { exposureHeadroomUsd: 99 }, { exposureHeadroomUsd: 150 }],
    ["NO_CASH", { cashUsd: 50 }, { cashUsd: 150 }],
    ["OUT_OF_TIME_RANGE", { secondsLeft: 281 }, { secondsLeft: 280 }],
    ["OUT_OF_TIME_RANGE", { secondsLeft: 19 }, { secondsLeft: 20 }],
    ["KILL_SWITCH", { halt: "daily loss" }, { halt: null }],
    ["DATA_SUSPECT", { dataSuspect: 0.8 }, { dataSuspect: 0.6 }],
    ["ORDER_IN_DOUBT", { inDoubt: [lotIdOf(SLUG, 1)] }, { inDoubt: [] }],
  ];
  for (const [code, blocked, passes] of cases) {
    const b = planTrades(input(blocked));
    assert.equal(b.reason.code, code, JSON.stringify(blocked));
    assert.equal(opens(b).length, 0, code);
    assert.equal(opens(planTrades(input(passes))).length, 1, `${code} boundary ${JSON.stringify(passes)}`);
  }
  const capped = opens(planTrades(input({ window: { entries: 1, spentUsd: 2850, lastEntryMs: null, realizedUsd: 0 } })))[0]!;
  assert.ok(capped.shares * 0.6168 <= 150 + 1e-9, "spend after the open stays within MAX_WINDOW_SPEND_USD");
});

test("opens only when the code fair value also prices the side above ask + fee", () => {
  // btc-updown-5m-1791968100: the calibrator said p_UP 0.16 off a phantom mid, the code fair value said 0.02.
  const market = mkMarket({ upAsk: 0.036, downAsk: 0.97, asks: { UP: [{ price: 0.036, size: 10_000 }, { price: 0.049, size: 10_000 }] } });
  const lost = planTrades(input({ market, pFinalUp: 0.16, fairPUp: 0.02 }));
  assert.equal(lost.reason.code, "FAIR_DISAGREES");
  assert.equal(lost.reason.detail, `UP fair=0.020 - ask 0.036 - fee ${fee(0.036).toFixed(4)} = ${(0.02 - 0.036 - fee(0.036)).toFixed(3)} <= 0`);
  assert.equal(opens(lost).length, 0);
  assert.equal(opens(planTrades(input({ market, pFinalUp: 0.16, fairPUp: 0.04 }))).length, 1, "0.04 - 0.036 - 0.0024 > 0");
  const down = planTrades(input({ market: mkMarket({ upAsk: 0.6, downAsk: 0.2 }), pFinalUp: 0.5, fairPUp: 0.8 }));
  assert.equal(down.reason.code, "FAIR_DISAGREES", "fair_DOWN 0.2 - ask 0.2 - fee <= 0");
  assert.ok(down.reason.detail.startsWith("DOWN fair=0.200"), down.reason.detail);
});

test("never opens against a lot still open on the other side", () => {
  // DOWN bid 0.25 is far below DOWN's hold value (0.30): the DOWN lot is kept, so UP must not open.
  const market = mkMarket({ upAsk: 0.6, downAsk: 0.41, bids: { DOWN: [{ price: 0.25, size: 5000 }] } });
  const p = planTrades(input({ market, openLots: [lot(1, "DOWN", 300, 0.4)] }));
  assert.equal(p.reason.code, "OPPOSITE_SIDE");
  assert.equal(p.intents.length, 0);
});

test("closes a lot when the bid beats its hold value by EXIT_EDGE, keeps it otherwise", () => {
  const held = lot(1, "UP", 500, 0.6);
  // bid 0.75: 0.75 - fee 0.0131 - p 0.70 = 0.0369 > 0.02 -> sell all 500
  const sell = planTrades(input({ market: mkMarket({ upAsk: 0.76, downAsk: 0.25 }), openLots: [held] }));
  const [c] = closes(sell);
  assert.ok(c?.kind === "CLOSE");
  assert.equal(c.lotId, held.id);
  assert.equal(c.shares, 500);
  assert.equal(c.price, 0.75);
  assert.ok(Math.abs(c.ev - (0.75 - fee(0.75) - 0.7)) < 1e-9);
  // bid 0.72: 0.72 - 0.0141 - 0.70 = 0.0059 < 0.02 -> hold
  assert.equal(closes(planTrades(input({ market: mkMarket({ upAsk: 0.73, downAsk: 0.28 }), openLots: [held] }))).length, 0);
  // a lot whose last order is in doubt is never sold again
  assert.equal(closes(planTrades(input({ market: mkMarket({ upAsk: 0.76, downAsk: 0.25 }), openLots: [held], inDoubt: [held.id] }))).length, 0);
});

test("closes walk bids: partial close down to the exit edge, and lots on one side share the liquidity", () => {
  const bids = { UP: [{ price: 0.75, size: 400 }, { price: 0.7, size: 5000 }] };
  const market = mkMarket({ upAsk: 0.76, downAsk: 0.25, bids });
  const [partial] = closes(planTrades(input({ market, openLots: [lot(1, "UP", 1000, 0.6)] })));
  assert.equal(partial?.shares, 400, "0.70 bid is below hold value: only the 0.75 level is sold");
  const two = closes(planTrades(input({ market, openLots: [lot(1, "UP", 300, 0.6), lot(2, "UP", 300, 0.6)] })));
  assert.deepEqual(two.map((c) => c.kind === "CLOSE" && [c.lotId, c.shares]), [[lotIdOf(SLUG, 1), 300]],
    "lot 2 would get only 100 shares (< MIN_TRADE_USD) of what lot 1 left");
});

test("closes are planned before opens, and a closed opposite lot no longer blocks", () => {
  // DOWN bid 0.40: 0.40 - 0.0168 - p_DOWN 0.30 = 0.083 > exit edge -> close DOWN, then UP opens.
  const p = planTrades(input({ openLots: [lot(1, "DOWN", 300, 0.45)] }));
  assert.deepEqual(p.intents.map((i) => i.kind), ["CLOSE", "OPEN"]);
  assert.equal(p.reason.code, "OPENED");
});

test("Kelly sizes the window's total exposure on one outcome; MAX_TRADE_USD caps each lot", () => {
  const target = 0.25 * ((0.7 - 0.6168) / 0.3832) * 10_000; // 542.80
  const costOf = (p: ReturnType<typeof planTrades>) => {
    const o = opens(p)[0];
    return o ? o.shares * 0.6168 : 0;
  };
  const after = (held: OpenLot[]) => planTrades(input({ openLots: held, window: { entries: held.length, spentUsd: 0, lastEntryMs: null, realizedUsd: 0 } }));

  const topUp = costOf(after([lot(1, "UP", 500, 0.6)])); // 500 sh cost 308.40
  assert.ok(topUp <= target - 308.4 && topUp > target - 308.4 - 0.6168, `second lot tops up to the target, cost ${topUp}`);

  const full = after([lot(1, "UP", 400, 0.6), lot(2, "UP", 300, 0.6)]); // 431.76 held, 111.04 left
  assert.ok(costOf(full) > 100 && costOf(full) <= 111.04, "remainder above MIN_TRADE_USD still opens");
  const filled = after([lot(1, "UP", 400, 0.6), lot(2, "UP", 330, 0.6)]); // 450.26 held, 92.53 left
  assert.deepEqual(filled.reason, { code: "KELLY_FILLED", detail: "Kelly target $542.80 - $450.26 open on UP = $92.53 < min trade $100.00" });
  assert.equal(opens(filled).length, 0);

  const small = planTrades(input({ pFinalUp: 0.64, fairPUp: 0.64, equityUsd: 5000 }));
  assert.equal(small.reason.code, "KELLY_FILLED", "a first lot whose whole target (0.25 * 0.0605 * 5000 = 75.68) is under 100 is not rounded up");
  assert.ok(Math.abs(costOf(planTrades(input({ pFinalUp: 0.95, fairPUp: 0.95 }))) - 1000) < 0.6168, "big target, one lot capped at 1000");
});

test("a thin book caps the fill, and blocks it below MIN_TRADE_USD", () => {
  // 0.68 level: 0.70 - 0.68 - 0.0152 = 0.0048 < minEdge, so only the 0.60 level is fillable.
  const thin = (size: number) => mkMarket({ upAsk: 0.6, downAsk: 0.41, asks: { UP: [{ price: 0.6, size }, { price: 0.68, size: 5000 }] } });
  const capped = planTrades(input({ market: thin(200) }));
  assert.equal(opens(capped)[0]?.shares, 200, "fill stops where the marginal edge ends, below the 542 USD stake");
  const blocked = planTrades(input({ market: thin(100) }));
  assert.equal(blocked.reason.code, "THIN_BOOK", "100 shares cost 61.68 < 100");
  assert.equal(blocked.intents.length, 0);
  const deep = planTrades(input({ market: mkMarket({ upAsk: 0.6, downAsk: 0.41, asks: { UP: [{ price: 0.6, size: 300 }, { price: 0.62, size: 5000 }] } }) }));
  const o = opens(deep)[0]!;
  assert.ok(o.shares > 300 && o.price === 0.62, "walks into the next level while its marginal edge clears minEdge");
});

test("CLOB /book rows are sorted best first with sizes", () => {
  const b = bookLevels({ bids: [{ price: "0.01", size: "900" }, { price: "0.55", size: "12.5" }], asks: [{ price: "0.99", size: "5" }, { price: "0.57", size: "40" }] });
  assert.deepEqual(b.bids, [{ price: 0.55, size: 12.5 }, { price: 0.01, size: 900 }]);
  assert.deepEqual(b.asks, [{ price: 0.57, size: 40 }, { price: 0.99, size: 5 }]);
});

test("stop-loss sells a lot whose bid fell STOP_LOSS_PCT below entry even when holding is worth more; off holds it", () => {
  // UP lot bought at 0.60; bid now 0.39 (35% below). p_UP 0.45 says holding (0.45) beats selling (0.39 - fee).
  const market = mkMarket({ upAsk: 0.4, downAsk: 0.61, bids: { UP: [{ price: 0.39, size: 5000 }] } });
  const base = { market, pFinalUp: 0.45, fairPUp: 0.45, openLots: [lot(1, "UP", 200, 0.6)] };
  const off = planTrades(input(base));
  assert.equal(closes(off).length, 0);
  const on = planTrades(input({ ...base, rules: { ...RULES, stopLossPct: 0.3 } }));
  const [c] = closes(on);
  assert.ok(c && c.kind === "CLOSE");
  assert.equal(c.shares, 200);
  assert.equal(c.price, 0.39);
  assert.match(c.why, /^STOP UP/);
  const notYet = planTrades(input({ ...base, rules: { ...RULES, stopLossPct: 0.4 } }));
  assert.equal(closes(notYet).length, 0);
});

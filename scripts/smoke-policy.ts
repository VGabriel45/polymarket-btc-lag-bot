/**
 * Smoke: Jev stance drives action; policy only risk-gates.
 */
import assert from "node:assert/strict";
import {
  asIsoTime,
  asTokenId,
  parseConfidence,
  type DomainMarket,
  type Position,
} from "../src/domain.js";
import { planTrade, type PlanTradeOpts } from "../src/policy.js";

const at = asIsoTime("2026-01-01T00:00:00.000Z");
const market: DomainMarket = {
  eventSlug: "btc-updown-5m-smoke",
  question: "smoke",
  conditionId: "0x1",
  endsAt: asIsoTime("2099-01-01T00:00:00.000Z"),
  volume24hUsd: 1,
  closed: false,
  active: true,
  outcomePrices: null,
  bySide: {
    UP: {
      tokenId: asTokenId("up"),
      outcomeLabel: "Up",
      mid: 0.55,
      bestBid: 0.54,
      bestAsk: 0.56,
      spread: 0.02,
      lastTrade: 0.55,
    },
    DOWN: {
      tokenId: asTokenId("down"),
      outcomeLabel: "Down",
      mid: 0.45,
      bestBid: 0.44,
      bestAsk: 0.46,
      spread: 0.02,
      lastTrade: 0.45,
    },
  },
};

const confHi = parseConfidence(0.91)!;
const confLo = parseConfidence(0.4)!;
const nowMs = Date.parse(at);
const opts: PlanTradeOpts = {
  threshold: 0.9,
  betUsd: 5,
  maxAsk: 0.7,
  minEdge: 0.1,
  minSecondsToEnter: 45,
  secondsRemaining: 200,
  maxEntersPerWindow: 3,
  entersThisWindow: 0,
  takeProfitPct: 0.15,
  reenterCooldownSec: 40,
  lastTradeAtMs: null,
  nowMs,
  fairPHeld: null,
  openedAtMs: null,
  distanceBps: 20,
};
const flat: Position = { kind: "flat" };
/** Entry near the bid so +15% bank does not fire before flip/hold guards. */
const openUp: Position = {
  kind: "open",
  side: "UP",
  tokenId: asTokenId("up"),
  size: 10,
  entryPrice: 0.52,
  openedAt: at,
  slug: market.eventSlug,
};

{
  const a = planTrade(
    flat,
    { side: "UP", confidence: confLo, stance: "ABSTAIN" },
    market,
    at,
    opts,
  );
  assert.equal(a.kind, "ABSTAIN");
  console.log("ok stance=ABSTAIN → ABSTAIN");
}

{
  const a = planTrade(
    flat,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.91, DOWN: 0.09 },
      stance: "ENTER",
    },
    market,
    at,
    opts,
  );
  assert.equal(a.kind, "ENTER");
  console.log("ok stance=ENTER + edge → ENTER");
}

{
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.8, DOWN: 0.2 },
      stance: "HOLD",
    },
    market,
    at,
    opts,
  );
  assert.equal(a.kind, "HOLD");
  console.log("ok stance=HOLD (mark still cheap) → HOLD");
}

{
  // Entry 0.50, bid 0.54 is only +8% — under 15% bank.
  const rich: DomainMarket = {
    ...market,
    bySide: {
      ...market.bySide,
      UP: { ...market.bySide.UP, mid: 0.66, bestBid: 0.65, bestAsk: 0.67 },
    },
  };
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.7, DOWN: 0.3 },
      stance: "HOLD",
    },
    rich,
    at,
    opts,
  );
  assert.equal(a.kind, "EXIT");
  if (a.kind === "EXIT") assert.equal(a.reason, "take_profit");
  console.log("ok +15% mark while Jev HOLD → BANK");
}

{
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.7, DOWN: 0.3 },
      stance: "EXIT",
    },
    market,
    at,
    opts,
  );
  assert.equal(a.kind, "HOLD");
  console.log("ok Jev EXIT while not a bank → HOLD to settlement");
}

{
  const a = planTrade(
    openUp,
    {
      side: "DOWN",
      confidence: confHi,
      probs: { UP: 0.2, DOWN: 0.8 },
      stance: "ENTER",
    },
    market,
    at,
    opts,
  );
  assert.equal(a.kind, "HOLD");
  console.log("ok open + want other side → HOLD (no flip sell)");
}

{
  const a = planTrade(
    openUp,
    {
      side: "DOWN",
      confidence: confHi,
      probs: { UP: 0.2, DOWN: 0.8 },
      stance: "ENTER",
    },
    market,
    at,
    { ...opts, openedAtMs: nowMs - 5_000, distanceBps: 1.3 },
  );
  assert.equal(a.kind, "HOLD");
  console.log("ok fresh + tiny bps still HOLD");
}

{
  const underwater: DomainMarket = {
    ...market,
    bySide: {
      ...market.bySide,
      UP: { ...market.bySide.UP, mid: 0.3, bestBid: 0.29, bestAsk: 0.31 },
    },
  };
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confLo,
      probs: { UP: 0.2, DOWN: 0.8 },
      stance: "EXIT",
    },
    underwater,
    at,
    { ...opts, openedAtMs: nowMs - 5_000 },
  );
  assert.equal(a.kind, "EXIT");
  if (a.kind === "EXIT") assert.equal(a.reason, "adverse");
  console.log("ok bid 23¢ under entry → CUT, even inside 20s");
}

{
  const dip: DomainMarket = {
    ...market,
    bySide: {
      ...market.bySide,
      UP: { ...market.bySide.UP, mid: 0.47, bestBid: 0.46, bestAsk: 0.48 },
    },
  };
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confLo,
      probs: { UP: 0.4, DOWN: 0.6 },
      stance: "EXIT",
    },
    dip,
    at,
    { ...opts, openedAtMs: nowMs - 5_000 },
  );
  assert.equal(a.kind, "HOLD");
  console.log("ok 6¢ dip inside 20s → HOLD (under the 15¢ cut)");
}

{
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.7, DOWN: 0.3 },
      stance: "HOLD",
    },
    market,
    at,
    { ...opts, openedAtMs: nowMs - 91_000 },
  );
  assert.equal(a.kind, "EXIT");
  if (a.kind === "EXIT") assert.equal(a.reason, "time_stop");
  console.log("ok held 91s → FLAT (scalp timer)");
}

{
  const a = planTrade(
    openUp,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.7, DOWN: 0.3 },
      stance: "HOLD",
    },
    market,
    at,
    { ...opts, openedAtMs: nowMs - 25_000, secondsRemaining: 40 },
  );
  assert.equal(a.kind, "EXIT");
  if (a.kind === "EXIT") assert.equal(a.reason, "time_stop");
  console.log("ok 40s left after min hold → FLAT before settlement");
}

{
  const a = planTrade(
    flat,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.6, DOWN: 0.4 },
      stance: "ENTER",
    },
    market,
    at,
    opts,
  );
  assert.equal(a.kind, "ABSTAIN");
  console.log("ok ENTER but P too low vs ask → NO_EDGE (risk gate)");
}

{
  const a = planTrade(
    flat,
    {
      side: "UP",
      confidence: confHi,
      probs: { UP: 0.91, DOWN: 0.09 },
      stance: "ENTER",
    },
    market,
    at,
    { ...opts, secondsRemaining: 20 },
  );
  assert.equal(a.kind, "ABSTAIN");
  console.log("ok ENTER but too late → TOO_LATE");
}

console.log("smoke-policy: all passed");

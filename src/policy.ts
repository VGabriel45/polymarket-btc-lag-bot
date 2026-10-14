/**
 * Hold-to-resolution entry policy: at most one entry per window; buy the side whose calibrated
 * p_final beats ask + taker fee + margin. No scalping (each round trip pays two fees + spread).
 */
import type { BookLevel, DomainMarket, IntendedOrder, LotId, OpenLot, Plan, Reason, ReasonCode, Side, TradeAction, TradeIntent, TradeRules } from "./domain.js";
import { isoAt } from "./domain.js";
import type { WindowStats } from "./book.js";
import { consumeLevels, walkLevels } from "./depth.js";
import { takerFeePerShare } from "./edge/settle.js";

export type EntryInputs = {
  market: DomainMarket;
  pFinalUp: number;
  secondsLeft: number;
  minSecondsToEnter: number;
  maxSecondsToEnter: number;
  minEdge: number;
  betUsd: number;
  nowMs: number;
  dataSuspect: number | null;
  dataSuspectVeto: number;
};

export function planEntry(x: EntryInputs): TradeAction {
  if (x.secondsLeft < x.minSecondsToEnter || x.secondsLeft > x.maxSecondsToEnter)
    return { kind: "ABSTAIN", reason: { code: "OUT_OF_TIME_RANGE", detail: `${Math.round(x.secondsLeft)}s left, entry window ${x.minSecondsToEnter}-${x.maxSecondsToEnter}s` } };
  if (x.dataSuspect != null && x.dataSuspect > x.dataSuspectVeto)
    return { kind: "ABSTAIN", reason: { code: "STALE_INPUTS", detail: `Jev data_suspect ${x.dataSuspect.toFixed(2)} > ${x.dataSuspectVeto}` } };
  const rate = x.market.feeRate;
  if (rate == null) return { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: "no feeSchedule on market" } };
  const cands = (["UP", "DOWN"] as Side[]).map((side) => {
    const ask = x.market.bySide[side].bestAsk;
    const p = side === "UP" ? x.pFinalUp : 1 - x.pFinalUp;
    if (ask == null || !(ask > 0 && ask < 1)) return null;
    const fee = takerFeePerShare(ask, rate);
    return { side, ask, p, fee, ev: p - ask - fee };
  }).filter((c): c is NonNullable<typeof c> => c != null);
  if (!cands.length) return { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: "no asks" } };
  const best = cands.reduce((a, b) => (b.ev > a.ev ? b : a));
  if (best.ev <= x.minEdge)
    return { kind: "ABSTAIN", reason: { code: "NO_EDGE", side: best.side, pFinal: best.p, ask: best.ask, need: best.ask + best.fee + x.minEdge } };
  const size = Math.floor((x.betUsd / best.ask) * 100) / 100;
  if (size < 1) return { kind: "ABSTAIN", reason: { code: "MARKET_UNAVAILABLE", message: `bet too small for ask ${best.ask}` } };
  const order: IntendedOrder = {
    side: "BUY",
    tokenId: x.market.bySide[best.side].tokenId,
    outcome: best.side,
    price: best.ask,
    size,
    at: isoAt(x.nowMs),
    idempotencyKey: `${x.market.eventSlug}:ENTER`,
    rationale: `p_final ${best.p.toFixed(3)} - ask ${best.ask.toFixed(3)} - fee ${best.fee.toFixed(4)} = ${best.ev.toFixed(3)} > ${x.minEdge}`,
  };
  return { kind: "ENTER", side: best.side, order, pFinal: best.p, evPerShare: best.ev, why: order.rationale };
}

export type PlanInput = {
  market: DomainMarket;
  pFinalUp: number;
  secondsLeft: number;
  nowMs: number;
  rules: TradeRules;
  /** Open lots of this window. */
  openLots: ReadonlyArray<OpenLot>;
  window: WindowStats;
  /** Orders of this window with unknown outcome: their lots are not closed again and no lot is opened. */
  inDoubt: ReadonlyArray<LotId>;
  cashUsd: number;
  equityUsd: number;
  /** Room left under the open-exposure kill switch. */
  exposureHeadroomUsd: number;
  halt: string | null;
  dataSuspect: number | null;
};

/**
 * Fractional Kelly stake for a $1-payout share bought at all-in cost c = price + fee:
 * f* = (p - c) / (1 - c), stake = clamp(kellyFraction * f* * equity, minTradeUsd, maxTradeUsd).
 */
export function kellyStakeUsd(x: {
  p: number;
  price: number;
  rate: number;
  equityUsd: number;
  rules: Pick<TradeRules, "kellyFraction" | "minTradeUsd" | "maxTradeUsd">;
}): number {
  const c = x.price + takerFeePerShare(x.price, x.rate);
  const f = c < 1 ? (x.p - c) / (1 - c) : 0;
  return Math.min(x.rules.maxTradeUsd, Math.max(x.rules.minTradeUsd, x.rules.kellyFraction * f * x.equityUsd));
}

const SIDES: readonly Side[] = ["UP", "DOWN"];
const opposite = (s: Side): Side => (s === "UP" ? "DOWN" : "UP");
const usd = (v: number) => `$${v.toFixed(2)}`;

/**
 * Pure decision for one tick. Closes every open lot whose bid beats its expected hold value by more than
 * exitEdge (walking bids level by level), then opens at most one lot on the side with the best edge, sized by
 * fractional Kelly and by the depth that keeps the marginal edge above minEdge.
 */
export function planTrades(x: PlanInput): Plan {
  const rate = x.market.feeRate;
  if (rate == null) return { intents: [], reason: { code: "NO_FEE_SCHEDULE", detail: "no feeSchedule on market" }, evBuy: null };
  const r = x.rules;
  const pOf = (s: Side) => (s === "UP" ? x.pFinalUp : 1 - x.pFinalUp);
  const fee = (px: number) => takerFeePerShare(px, rate);
  const evBuyAt = (s: Side, px: number) => pOf(s) - px - fee(px);
  const evSellAt = (s: Side, px: number) => px - fee(px) - pOf(s);
  const evBuy = {} as Record<Side, number | null>;
  for (const s of SIDES) {
    const a = x.market.bySide[s].asks[0];
    evBuy[s] = a ? evBuyAt(s, a.price) : null;
  }

  // Lots on one side compete for the same bids, so each close walks what earlier closes left.
  const bids: Record<Side, BookLevel[]> = { UP: [...x.market.bySide.UP.bids], DOWN: [...x.market.bySide.DOWN.bids] };
  const closes: TradeIntent[] = [];
  const stillOpen: OpenLot[] = [];
  for (const lot of x.openLots) {
    const w = x.inDoubt.includes(lot.id)
      ? null
      : walkLevels(bids[lot.side], { rate, maxShares: lot.shares, take: (px) => evSellAt(lot.side, px) > r.exitEdge });
    const full = w != null && w.shares >= lot.shares;
    if (!w || (!full && w.notionalUsd - w.feeUsd < r.minTradeUsd)) {
      stillOpen.push(lot);
      continue;
    }
    bids[lot.side] = consumeLevels(bids[lot.side], w.legs);
    if (!full) stillOpen.push(lot);
    const ev = (w.notionalUsd - w.feeUsd) / w.shares - pOf(lot.side);
    closes.push({
      kind: "CLOSE", lotId: lot.id, shares: w.shares, price: w.worstPrice, ev,
      why: `SELL ${lot.side} ${w.shares}/${lot.shares} @${w.vwap.toFixed(3)}: bid-fee beats hold p=${pOf(lot.side).toFixed(3)} by ${ev.toFixed(3)}`,
    });
  }
  const done = (reason: Reason, open?: TradeIntent): Plan => ({ intents: open ? [...closes, open] : closes, reason, evBuy });

  const gates: Array<[ReasonCode, () => string | null]> = [
    ["KILL_SWITCH", () => x.halt],
    ["ORDER_IN_DOUBT", () => (x.inDoubt.length ? `order ${x.inDoubt[0]} has unknown state` : null)],
    ["OUT_OF_TIME_RANGE", () => (x.secondsLeft < r.minSecondsToEnter || x.secondsLeft > r.maxSecondsToEnter
      ? `${Math.round(x.secondsLeft)}s left, entry window ${r.minSecondsToEnter}-${r.maxSecondsToEnter}s`
      : null)],
    ["DATA_SUSPECT", () => (x.dataSuspect != null && x.dataSuspect > r.dataSuspectVeto
      ? `Jev data_suspect ${x.dataSuspect.toFixed(2)} > ${r.dataSuspectVeto}`
      : null)],
    ["ENTRY_CAP", () => (x.window.entries >= r.maxEntriesPerWindow ? `${x.window.entries}/${r.maxEntriesPerWindow} entries this window` : null)],
    ["COOLDOWN", () => {
      const since = x.window.lastEntryMs == null ? Infinity : (x.nowMs - x.window.lastEntryMs) / 1000;
      return since < r.entryCooldownSec ? `${since.toFixed(1)}s since last entry < ${r.entryCooldownSec}s` : null;
    }],
  ];
  for (const [code, blocked] of gates) {
    const detail = blocked();
    if (detail != null) return done({ code, detail });
  }

  const priced = SIDES.filter((s) => evBuy[s] != null);
  if (!priced.length) return done({ code: "NO_ASKS", detail: "no asks on either side" });
  const side = priced.reduce((a, b) => (evBuy[b]! > evBuy[a]! ? b : a));
  const top = x.market.bySide[side].asks[0]!;
  if (evBuy[side]! <= r.minEdge)
    return done({ code: "NO_EDGE", detail: `${side} p=${pOf(side).toFixed(3)} - ask ${top.price.toFixed(3)} - fee = ${evBuy[side]!.toFixed(3)} <= ${r.minEdge}` });
  if (stillOpen.some((l) => l.side === opposite(side)))
    return done({ code: "OPPOSITE_SIDE", detail: `${side} has edge but ${opposite(side)} lots are open` });

  const stake = kellyStakeUsd({ p: pOf(side), price: top.price, rate, equityUsd: x.equityUsd, rules: r });
  const caps: Array<[ReasonCode, number]> = [
    ["NO_CASH", x.cashUsd],
    ["WINDOW_SPEND_CAP", r.maxWindowSpendUsd - x.window.spentUsd],
    ["EXPOSURE_CAP", x.exposureHeadroomUsd],
  ];
  const [bindCode, room] = caps.reduce((a, b) => (b[1] < a[1] ? b : a));
  if (room < r.minTradeUsd) return done({ code: bindCode, detail: `${usd(room)} room < min trade ${usd(r.minTradeUsd)}` });
  const w = walkLevels(x.market.bySide[side].asks, {
    rate, maxShares: Infinity, maxSpendUsd: Math.min(stake, room), take: (px) => evBuyAt(side, px) > r.minEdge,
  });
  const cost = w ? w.notionalUsd + w.feeUsd : 0;
  if (!w || cost < r.minTradeUsd)
    return done({ code: "THIN_BOOK", detail: `${usd(cost)} fillable at edge > ${r.minEdge} < min trade ${usd(r.minTradeUsd)}` });
  const ev = pOf(side) - cost / w.shares;
  return done(
    { code: "OPENED", detail: `${side} ${w.shares} sh for ${usd(cost)} (stake ${usd(stake)})` },
    {
      kind: "OPEN", side, shares: w.shares, price: w.worstPrice, ev,
      why: `BUY ${side} ${w.shares} @${w.vwap.toFixed(3)}: p=${pOf(side).toFixed(3)} edge ${ev.toFixed(3)}/sh, stake ${usd(stake)}`,
    },
  );
}

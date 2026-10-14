/**
 * Multi-lot trade policy. With p_S the calibrated p_final of side S and fee(x) = rate*x*(1-x) per share:
 *   evBuy(S)  = p_S - ask - fee(ask)          (buy and hold to resolution)
 *   evSell(S) = (bid - fee(bid)) - p_S        (sell an open lot now instead of holding it)
 * Open lots are sold while evSell > exitEdge; a lot is opened while evBuy > minEdge, the code fair value alone
 * also prices the side above ask + fee, and every gate allows it.
 */
import type { BookLevel, DomainMarket, LotId, OpenLot, Plan, Reason, ReasonCode, Side, TradeIntent, TradeRules } from "./domain.js";
import { lotCostUsd, type WindowStats } from "./book.js";
import { consumeLevels, walkLevels } from "./depth.js";
import { takerFeePerShare } from "./edge/settle.js";

export type PlanInput = {
  market: DomainMarket;
  pFinalUp: number;
  /** Code fair value of UP, independent of the market: an open also needs it to price the side above its cost. */
  fairPUp: number;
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
 * Fractional Kelly target for a $1-payout share bought at all-in cost c = price + fee:
 * f* = (p - c) / (1 - c). The target is kellyFraction * f* * equity of total cost on that outcome in the window:
 * lots on one outcome are one bet on one event, so each open only tops up what the open lots leave.
 */
export function kellyTargetUsd(x: { p: number; price: number; rate: number; equityUsd: number; kellyFraction: number }): number {
  const c = x.price + takerFeePerShare(x.price, x.rate);
  const f = c < 1 ? (x.p - c) / (1 - c) : 0;
  return x.kellyFraction * f * x.equityUsd;
}

/** A rule that blocks an open: the detail when it blocks, null when it allows. Tables run in order. */
type Gate = [ReasonCode, () => string | null];
function firstBlock(gates: ReadonlyArray<Gate>): Reason | null {
  for (const [code, blocked] of gates) {
    const detail = blocked();
    if (detail != null) return { code, detail };
  }
  return null;
}

const SIDES: readonly Side[] = ["UP", "DOWN"];
const opposite = (s: Side): Side => (s === "UP" ? "DOWN" : "UP");
const usd = (v: number) => `$${v.toFixed(2)}`;

/**
 * Pure decision for one tick. Closes every open lot whose bid beats its expected hold value by more than
 * exitEdge (walking bids level by level), then opens at most one lot on the side with the best edge, sized by
 * what the window's fractional Kelly target leaves after the open lots on that side, and by the depth that
 * keeps the marginal edge above minEdge.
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
    const top = bids[lot.side][0]?.price;
    const stopped = r.stopLossPct > 0 && top != null && top <= lot.entryPrice * (1 - r.stopLossPct);
    const w = x.inDoubt.includes(lot.id)
      ? null
      : walkLevels(bids[lot.side], { rate, maxShares: lot.shares, take: (px) => stopped || evSellAt(lot.side, px) > r.exitEdge });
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
      why: stopped
        ? `STOP ${lot.side} ${w.shares}/${lot.shares} @${w.vwap.toFixed(3)}: bid ${top!.toFixed(3)} <= entry ${lot.entryPrice.toFixed(3)} - ${r.stopLossPct * 100}%`
        : `SELL ${lot.side} ${w.shares}/${lot.shares} @${w.vwap.toFixed(3)}: bid-fee beats hold p=${pOf(lot.side).toFixed(3)} by ${ev.toFixed(3)}`,
    });
  }
  const done = (reason: Reason, open?: TradeIntent): Plan => ({ intents: open ? [...closes, open] : closes, reason, evBuy });

  const gates: Gate[] = [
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
  const accountBlock = firstBlock(gates);
  if (accountBlock) return done(accountBlock);

  const priced = SIDES.filter((s) => evBuy[s] != null);
  if (!priced.length) return done({ code: "NO_ASKS", detail: "no asks on either side" });
  const side = priced.reduce((a, b) => (evBuy[b]! > evBuy[a]! ? b : a));
  const top = x.market.bySide[side].asks[0]!;
  const fairS = side === "UP" ? x.fairPUp : 1 - x.fairPUp;
  const fairEv = fairS - top.price - fee(top.price);
  const sideGates: Gate[] = [
    ["NO_EDGE", () => (evBuy[side]! <= r.minEdge
      ? `${side} p=${pOf(side).toFixed(3)} - ask ${top.price.toFixed(3)} - fee = ${evBuy[side]!.toFixed(3)} <= ${r.minEdge}`
      : null)],
    ["FAIR_DISAGREES", () => (fairEv <= 0
      ? `${side} fair=${fairS.toFixed(3)} - ask ${top.price.toFixed(3)} - fee ${fee(top.price).toFixed(4)} = ${fairEv.toFixed(3)} <= 0`
      : null)],
    ["OPPOSITE_SIDE", () => (stillOpen.some((l) => l.side === opposite(side)) ? `${side} has edge but ${opposite(side)} lots are open` : null)],
  ];
  const sideBlock = firstBlock(sideGates);
  if (sideBlock) return done(sideBlock);

  const target = kellyTargetUsd({ p: pOf(side), price: top.price, rate, equityUsd: x.equityUsd, kellyFraction: r.kellyFraction });
  const held = x.openLots.filter((l) => l.side === side).reduce((s, l) => s + lotCostUsd(l), 0);
  const caps: Array<[ReasonCode, number, string]> = [
    ["KELLY_FILLED", target - held, `Kelly target ${usd(target)} - ${usd(held)} open on ${side}`],
    ["NO_CASH", x.cashUsd, "cash"],
    ["WINDOW_SPEND_CAP", r.maxWindowSpendUsd - x.window.spentUsd, "window spend left"],
    ["EXPOSURE_CAP", x.exposureHeadroomUsd, "exposure headroom"],
  ];
  const [bindCode, room, what] = caps.reduce((a, b) => (b[1] < a[1] ? b : a));
  if (room < r.minTradeUsd) return done({ code: bindCode, detail: `${what} = ${usd(room)} < min trade ${usd(r.minTradeUsd)}` });
  const stake = Math.min(r.maxTradeUsd, room);
  const w = walkLevels(x.market.bySide[side].asks, {
    rate, maxShares: Infinity, maxSpendUsd: stake, take: (px) => evBuyAt(side, px) > r.minEdge,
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

import type {
  DomainMarket,
  FactsForJev,
  IsoTime,
  Position,
  QuoteSlice,
  Sample,
  Side,
  SpotPulse,
} from "./domain.js";
import { secondsRemaining } from "./adapters/polymarket/wire.js";
import type { TwapSnap } from "./adapters/polymarket/twapFeed.js";
import { buildCrowd, buildEdge, buildOdds } from "./edge/fair.js";
import { buildTape, type RefTapeSample } from "./edge/tape.js";
import { markBid } from "./policy.js";

export type SettlementRef = {
  priceToBeat: number | null;
  chainlinkLast: number | null;
  completed: boolean;
  source: "polymarket_crypto_price" | "unavailable";
};

export type OddsMomentum = {
  upMidDelta: number | null;
  downMidDelta: number | null;
  upMids: number[];
  downMids: number[];
  spanMs: number | null;
};

function ageMsOf(pulledAt: IsoTime, now: IsoTime): number {
  return Math.max(0, Date.parse(now) - Date.parse(pulledAt));
}

function quoteSlice(
  market: DomainMarket,
  side: "UP" | "DOWN",
): QuoteSlice {
  const q = market.bySide[side];
  return {
    mid: q.mid,
    bid: q.bestBid,
    ask: q.bestAsk,
    spread: q.spread,
    lastTrade: q.lastTrade,
  };
}

function sideImplied(last: number, beat: number): Side {
  return last >= beat ? "UP" : "DOWN";
}

export function composeFacts(
  market: Sample<DomainMarket>,
  spot: Sample<SpotPulse>,
  now: IsoTime,
  staleAfterMs: number,
  position: Position,
  windowLengthSec: number,
  windowOpenBtc: number | null,
  settlement: SettlementRef | null = null,
  twap: TwapSnap | null = null,
  odds: OddsMomentum | null = null,
  tapeSamples: RefTapeSample[] = [],
):
  | { ok: true; facts: FactsForJev }
  | { ok: false; reason: "stale_inputs" | "actor_unhealthy"; detail: string } {
  const marketAge = ageMsOf(market.freshness.pulledAt, now);
  const spotAge = ageMsOf(spot.freshness.pulledAt, now);

  if (marketAge > staleAfterMs || spotAge > staleAfterMs) {
    return {
      ok: false,
      reason: "stale_inputs",
      detail: `marketAgeMs=${marketAge} spotAgeMs=${spotAge} staleAfterMs=${staleAfterMs}`,
    };
  }

  const m = market.value;
  const s = spot.value;
  const priceToBeat =
    settlement?.priceToBeat != null && settlement.priceToBeat > 0
      ? settlement.priceToBeat
      : windowOpenBtc != null && windowOpenBtc > 0
        ? windowOpenBtc
        : null;

  const twap60 = twap != null && twap.value > 0 ? twap.value : null;
  const twap60AgeMs =
    twap != null ? Math.max(0, Date.now() - twap.receivedAtMs) : null;

  let refSource = "binance_last";
  let refLast = s.last;
  if (twap60 != null) {
    refLast = twap60;
    refSource = "rtds_twap60";
  } else if (settlement?.chainlinkLast != null && settlement.chainlinkLast > 0) {
    refLast = settlement.chainlinkLast;
    refSource = "crypto_price_close";
  }

  const movePct =
    priceToBeat != null && priceToBeat > 0
      ? ((refLast - priceToBeat) / priceToBeat) * 100
      : 0;
  const distanceUsd = priceToBeat != null ? refLast - priceToBeat : null;
  const distanceBps =
    priceToBeat != null && priceToBeat > 0
      ? ((refLast - priceToBeat) / priceToBeat) * 10_000
      : null;
  const returnVsBeat =
    priceToBeat != null && priceToBeat > 0
      ? (refLast - priceToBeat) / priceToBeat
      : null;

  const secs = secondsRemaining(m.endsAt, now);
  const timeFrac =
    secs != null && windowLengthSec > 0
      ? Math.max(0, Math.min(1, secs / windowLengthSec))
      : null;

  const crowd = buildCrowd({
    return15mPct: s.context?.return15mPct ?? null,
    upMidDelta: odds?.upMidDelta ?? null,
    downMidDelta: odds?.downMidDelta ?? null,
  });
  const edge = buildEdge({
    upMid: m.bySide.UP.mid,
    downMid: m.bySide.DOWN.mid,
    upAsk: m.bySide.UP.bestAsk,
    downAsk: m.bySide.DOWN.bestAsk,
    returnVsBeat,
    secondsRemaining: secs,
    windowLengthSec,
    sigma5m: s.context?.sigma5m ?? null,
    return15mPct: crowd.return15mPct,
    flashCrashSide: crowd.flashCrashSide,
  });
  const oddsBook = buildOdds({
    upMids: odds?.upMids?.length ? odds.upMids : [m.bySide.UP.mid],
    downMids: odds?.downMids?.length ? odds.downMids : [m.bySide.DOWN.mid],
    spanMs: odds?.spanMs ?? null,
    fairPUp: edge.fairPUp,
    fairPDown: edge.fairPDown,
    upMid: m.bySide.UP.mid,
    downMid: m.bySide.DOWN.mid,
    upAsk: m.bySide.UP.bestAsk,
    downAsk: m.bySide.DOWN.bestAsk,
    flashCrashSide: crowd.flashCrashSide,
  });

  let pos: FactsForJev["position"];
  if (position.kind === "flat") {
    pos = { kind: "flat" };
  } else {
    const mark = markBid(m, position.side);
    const uPnLUsd = position.size * (mark - position.entryPrice);
    const uPnLPct =
      position.entryPrice > 0
        ? ((mark - position.entryPrice) / position.entryPrice) * 100
        : 0;
    pos = {
      kind: "open",
      side: position.side,
      size: position.size,
      entryPrice: position.entryPrice,
      mark,
      uPnLUsd,
      uPnLPct,
      inProfit: uPnLUsd > 0,
    };
  }

  const facts: FactsForJev = {
    rules: {
      market: "btc_updown_5m",
      settlement:
        "Chainlink TWAP vs priceToBeat. UP if final TWAP >= priceToBeat else DOWN. Winners pay $1.",
      yourJob:
        "Choose side and stance. Read settlement and tape before helpers. tape.leadInSigma is the probability scale; sideImplied is only who the lagging TWAP is on right now. Confidence must match that scale.",
    },
    clock: {
      secondsRemaining: secs,
      windowLengthSec,
      timeFrac,
    },
    settlement: {
      priceToBeat,
      refPrice: refLast,
      refSource,
      twap60,
      twap60AgeMs,
      distanceUsd,
      distanceBps,
      sideImplied: priceToBeat != null ? sideImplied(refLast, priceToBeat) : null,
      movePct: Number.isFinite(movePct) ? movePct : 0,
    },
    tape: buildTape({
      binanceLast: s.last,
      twap: twap60,
      priceToBeat,
      sideImplied: priceToBeat != null ? sideImplied(refLast, priceToBeat) : null,
      distanceUsd,
      zScore: edge.zScore,
      sigma: edge.sigma5mUsed,
      secondsRemaining: secs,
      windowLengthSec,
      path: s.path,
      samples: tapeSamples,
      nowMs: Date.parse(now),
    }),
    path: {
      window1m: s.path,
      return15mPct: s.context?.return15mPct ?? null,
      sigma5m: s.context?.sigma5m ?? null,
    },
    book: {
      up: quoteSlice(m, "UP"),
      down: quoteSlice(m, "DOWN"),
      upMidTrail: oddsBook.upMids,
      downMidTrail: oddsBook.downMids,
      upVelPerMin: oddsBook.upVelocityPerMin,
      downVelPerMin: oddsBook.downVelocityPerMin,
      upMidDelta8s: crowd.upMidDelta,
      downMidDelta8s: crowd.downMidDelta,
    },
    helpers: {
      fairPUp: edge.fairPUp,
      fairPDown: edge.fairPDown,
      zScore: edge.zScore,
      edgeUpVsAsk: edge.edgeUpVsAsk,
      edgeDownVsAsk: edge.edgeDownVsAsk,
      mispricingUp: oddsBook.mispricingUp,
      mispricingDown: oddsBook.mispricingDown,
      flashCrashSide: crowd.flashCrashSide,
      overextendedSide: crowd.overextendedSide,
      regime: oddsBook.regime,
    },
    position: pos,
    meta: {
      slug: m.eventSlug,
      marketSource: market.source,
      spotSource: spot.source,
      composedAt: now,
    },
  };

  return { ok: true, facts };
}

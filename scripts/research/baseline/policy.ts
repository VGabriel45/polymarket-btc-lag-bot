import type {
  Confidence,
  DomainMarket,
  HighConfidence,
  IntendedOrder,
  IsoTime,
  JudgeOpinion,
  JudgeStance,
  Position,
  Side,
  TradeAction,
} from "./domain.js";

/** Brand confidence only when strictly above threshold. */
export function gate(c: Confidence, threshold: number): HighConfidence | null {
  if (!(c > threshold)) return null;
  return c as HighConfidence;
}

function priceBand(price: number): string {
  return (Math.round(price * 100) / 100).toFixed(2);
}

export function buildIdempotencyKey(args: {
  side: "BUY" | "SELL";
  tokenId: string;
  outcome: Side;
  size: number;
  price: number;
}): string {
  return `${args.side}:${args.tokenId}:${args.outcome}:${args.size}:${priceBand(args.price)}`;
}

export function sizeSharesForUsd(usd: number, price: number): number {
  if (!(usd > 0) || !(price > 0)) return 0;
  return Math.floor((usd / price) * 100) / 100;
}

function buyOrder(
  market: DomainMarket,
  outcome: Side,
  betUsd: number,
  at: IsoTime,
  rationale: string,
): IntendedOrder {
  const quote = market.bySide[outcome];
  const price = quote.bestAsk ?? quote.mid;
  const size = sizeSharesForUsd(betUsd, price);
  return {
    side: "BUY",
    tokenId: quote.tokenId,
    outcome,
    price,
    size,
    at,
    idempotencyKey: buildIdempotencyKey({
      side: "BUY",
      tokenId: quote.tokenId,
      outcome,
      size,
      price,
    }),
    rationale,
  };
}

function sellOrder(
  market: DomainMarket,
  outcome: Side,
  size: number,
  at: IsoTime,
  rationale: string,
): IntendedOrder {
  const quote = market.bySide[outcome];
  const price = markBid(market, outcome);
  return {
    side: "SELL",
    tokenId: quote.tokenId,
    outcome,
    price,
    size,
    at,
    idempotencyKey: buildIdempotencyKey({
      side: "SELL",
      tokenId: quote.tokenId,
      outcome,
      size,
      price,
    }),
    rationale,
  };
}

export function markBid(market: DomainMarket, side: Side): number {
  const q = market.bySide[side];
  const gamma = market.outcomePrices?.[side];
  if (
    q.bestBid != null &&
    Number.isFinite(q.bestBid) &&
    Math.abs(q.bestBid - q.mid) <= 0.25
  ) {
    return q.bestBid;
  }
  if (q.lastTrade != null && Number.isFinite(q.lastTrade)) return q.lastTrade;
  if (gamma != null && Number.isFinite(gamma)) return gamma;
  return q.mid;
}

/** Cheap entry we bank once the book reprices hard. */
export const CHEAP_ENTRY_MAX = 0.6;
export const CHEAP_TP_MARK = 0.85;
/** Near-certain mark: bank anytime we're in profit at/above this. */
export const NEAR_CERTAIN_MARK = 0.9;
/** Ignore dust moves even if % looks ok. */
const MIN_ABS_EDGE = 0.04;
/** How far mark can lag fairP and still count as "caught up". */
const ODDS_CATCH_SLACK = 0.03;
/** Don't cut or flip a fresh fill on tick noise (journal: −$0.43 in 8s). */
export const MIN_HOLD_MS = 20_000;
/**
 * Journal wins banked within 73s (median ~20s). The settlement hold
 * ran 208s and expired at 1¢. Flat a scalp after this long.
 */
export const SCALP_MAX_HOLD_MS = 90_000;
/** Don't carry a scalp into the last stretch, where the bid goes to 0 or 1. */
export const SCALP_FLATTEN_SEC = 45;
/**
 * Air-pocket cut. A 69¢ scalp that is allowed to go to 3¢ loses more than
 * a dozen banks. 15¢ under entry clears the wick that recovered (69→55)
 * and fires once the bid actually breaks (69→40).
 */
export const SCALP_ADVERSE = 0.15;
/** Flip only when settlement is clearly through the beat, not a few dollars. */
export const FLIP_MIN_BPS = 8;

export type PlanTradeOpts = {
  threshold: number;
  betUsd: number;
  maxAsk: number;
  minEdge: number;
  minSecondsToEnter: number;
  secondsRemaining: number | null;
  maxEntersPerWindow: number;
  entersThisWindow: number;
  /**
   * Bank when mark ≥ entry × (1+takeProfitPct) and abs edge ≥ 0.02.
   * Default 0.15. Set ≤0 to disable % bank.
   */
  takeProfitPct: number;
  reenterCooldownSec: number;
  lastTradeAtMs: number | null;
  nowMs: number;
  /** Fair-P of the held side, when known. Used for odds catch-up bank. */
  fairPHeld: number | null;
  /** Epoch ms the current position was opened. Null when flat. */
  openedAtMs: number | null;
  /** |distance to beat| in bps. Used to block noise flips. */
  distanceBps: number | null;
};

/**
 * Quant bank rules (asymmetric: lock the odds trade, don't scalp dust).
 * 1. Bought ≤ 0.60 and mark ≥ 0.85 → bank (captured the cheap mispricing).
 * 2. Mark ≥ 0.90 and above entry → bank (near-certain; $1 residual isn't worth the flip risk).
 * 3. Mark ≥ fairP−0.03 and profit ≥ 0.02 → bank (odds caught the model).
 * 4. uPnL % > takeProfitPct and abs edge ≥ 0.04 → bank (skip +3¢ dust).
 */
export function shouldTakeProfit(
  entry: number,
  mark: number,
  takeProfitPct: number,
  fairPHeld: number | null = null,
): { ok: true; why: string } | { ok: false } {
  if (!(entry > 0) || !(mark > 0)) return { ok: false };
  const edge = mark - entry;
  if (!(edge > 0)) return { ok: false };
  const pct = edge / entry;

  if (entry <= CHEAP_ENTRY_MAX && mark >= CHEAP_TP_MARK) {
    return {
      ok: true,
      why: `cheap entry ${entry.toFixed(3)} ≤ ${CHEAP_ENTRY_MAX} and mark ${mark.toFixed(3)} ≥ ${CHEAP_TP_MARK}`,
    };
  }
  if (mark >= NEAR_CERTAIN_MARK) {
    return {
      ok: true,
      why: `near-certain mark ${mark.toFixed(3)} ≥ ${NEAR_CERTAIN_MARK} (entry ${entry.toFixed(3)})`,
    };
  }
  if (
    fairPHeld != null &&
    fairPHeld >= 0.55 &&
    mark >= fairPHeld - ODDS_CATCH_SLACK &&
    edge >= MIN_ABS_EDGE
  ) {
    return {
      ok: true,
      why: `odds caught fairP: mark ${mark.toFixed(3)} ≥ fair ${fairPHeld.toFixed(3)}−${ODDS_CATCH_SLACK}`,
    };
  }
  if (takeProfitPct > 0 && pct > takeProfitPct && edge >= MIN_ABS_EDGE) {
    return {
      ok: true,
      why: `uPnL ${(pct * 100).toFixed(1)}% > ${(takeProfitPct * 100).toFixed(0)}% and edge ${edge.toFixed(3)}`,
    };
  }
  return { ok: false };
}

export function heldWinProb(opinion: JudgeOpinion, side: Side): number {
  const fromProbs = opinion.probs?.[side];
  if (fromProbs != null && Number.isFinite(fromProbs)) return fromProbs;
  return opinion.side === side ? opinion.confidence : 1 - opinion.confidence;
}

function inferStance(
  position: Position,
  opinion: JudgeOpinion,
  threshold: number,
): JudgeStance {
  if (opinion.stance) return opinion.stance;
  const hi = gate(opinion.confidence, threshold);
  if (position.kind === "flat") return hi ? "ENTER" : "ABSTAIN";
  if (hi && opinion.side !== position.side) return "ENTER"; // flip intent
  return "HOLD";
}

function riskEnter(
  opinion: JudgeOpinion,
  market: DomainMarket,
  opts: PlanTradeOpts,
):
  | { ok: true; ask: number; pWin: number; why: string; hi: HighConfidence }
  | { ok: false; action: TradeAction } {
  const {
    threshold,
    betUsd,
    maxAsk,
    minEdge,
    minSecondsToEnter,
    secondsRemaining,
    maxEntersPerWindow,
    entersThisWindow,
    reenterCooldownSec,
    lastTradeAtMs,
    nowMs,
  } = opts;
  const hi = gate(opinion.confidence, threshold);
  if (!hi) {
    return {
      ok: false,
      action: {
        kind: "ABSTAIN",
        reason: {
          code: "LOW_CONFIDENCE",
          side: opinion.side,
          confidence: opinion.confidence,
        },
      },
    };
  }
  if (
    maxEntersPerWindow > 0 &&
    entersThisWindow >= maxEntersPerWindow
  ) {
    return {
      ok: false,
      action: {
        kind: "ABSTAIN",
        reason: {
          code: "MAX_TRADES",
          detail: `${entersThisWindow}/${maxEntersPerWindow} fills this window`,
        },
      },
    };
  }
  if (
    lastTradeAtMs != null &&
    reenterCooldownSec > 0 &&
    nowMs - lastTradeAtMs < reenterCooldownSec * 1000
  ) {
    const leftSec = Math.ceil(
      (reenterCooldownSec * 1000 - (nowMs - lastTradeAtMs)) / 1000,
    );
    return {
      ok: false,
      action: {
        kind: "ABSTAIN",
        reason: {
          code: "COOLDOWN",
          detail: `re-enter cooldown ${leftSec}s left`,
        },
      },
    };
  }
  if (secondsRemaining != null && secondsRemaining < minSecondsToEnter) {
    return {
      ok: false,
      action: {
        kind: "ABSTAIN",
        reason: {
          code: "TOO_LATE",
          detail: `${secondsRemaining}s left < ${minSecondsToEnter}s`,
        },
      },
    };
  }
  const ask =
    market.bySide[opinion.side].bestAsk ?? market.bySide[opinion.side].mid;
  const pWin = heldWinProb(opinion, opinion.side);
  const need = ask + minEdge;
  if (ask > maxAsk) {
    return {
      ok: false,
      action: {
        kind: "ABSTAIN",
        reason: { code: "NO_EDGE", side: opinion.side, pWin, ask, need: maxAsk },
      },
    };
  }
  if (!(pWin >= need)) {
    return {
      ok: false,
      action: {
        kind: "ABSTAIN",
        reason: { code: "NO_EDGE", side: opinion.side, pWin, ask, need },
      },
    };
  }
  const why = `ENTER ${opinion.side}: Jev P=${pWin.toFixed(3)} vs ask ${ask.toFixed(3)} (edge ${(pWin - ask).toFixed(3)}) · conf ${opinion.confidence.toFixed(3)} · stance=${opinion.stance ?? "inferred"} · ≤$${betUsd}`;
  return { ok: true, ask, pWin, why, hi };
}

function heldTooFresh(opts: PlanTradeOpts): boolean {
  return (
    opts.openedAtMs != null &&
    opts.nowMs - opts.openedAtMs < MIN_HOLD_MS
  );
}

function flipIsNoise(opts: PlanTradeOpts): boolean {
  const bps = opts.distanceBps;
  if (bps == null || !Number.isFinite(bps)) return true;
  return Math.abs(bps) < FLIP_MIN_BPS;
}

/**
 * Jev decides side + stance. Policy enforces risk limits plus
 * journal-driven guards: no dust banks, no 8s panic exits, no flips
 * on a few bps of TWAP noise.
 */
export function planTrade(
  position: Position,
  opinion: JudgeOpinion,
  market: DomainMarket,
  at: IsoTime,
  opts: PlanTradeOpts,
): TradeAction {
  const stance = inferStance(position, opinion, opts.threshold);
  const mark =
    position.kind === "open" ? markBid(market, position.side) : null;

  if (position.kind === "open" && mark != null) {
    const tp = shouldTakeProfit(
      position.entryPrice,
      mark,
      opts.takeProfitPct,
      opts.fairPHeld,
    );
    if (tp.ok) {
      const uPnL = position.size * (mark - position.entryPrice);
      const why = `BANK ${position.side}: ${tp.why} · $${uPnL.toFixed(2)}`;
      return {
        kind: "EXIT",
        side: position.side,
        reason: "take_profit",
        why,
        order: sellOrder(market, position.side, position.size, at, why),
      };
    }

    const adverse = position.entryPrice - mark;
    if (adverse >= SCALP_ADVERSE) {
      const uPnL = position.size * (mark - position.entryPrice);
      const why = `CUT ${position.side}: bid ${mark.toFixed(3)} is ${adverse.toFixed(3)} under entry ${position.entryPrice.toFixed(3)} · $${uPnL.toFixed(2)}`;
      return {
        kind: "EXIT",
        side: position.side,
        reason: "adverse",
        why,
        order: sellOrder(market, position.side, position.size, at, why),
      };
    }

    const ageMs =
      opts.openedAtMs != null ? opts.nowMs - opts.openedAtMs : null;
    const heldLongEnough = ageMs != null && ageMs >= SCALP_MAX_HOLD_MS;
    const windowClosing =
      opts.secondsRemaining != null &&
      opts.secondsRemaining <= SCALP_FLATTEN_SEC &&
      (ageMs == null || ageMs >= MIN_HOLD_MS);
    if (heldLongEnough || windowClosing) {
      const uPnL = position.size * (mark - position.entryPrice);
      const why = heldLongEnough
        ? `FLAT ${position.side}: held ${Math.round((ageMs ?? 0) / 1000)}s ≥ ${SCALP_MAX_HOLD_MS / 1000}s · mark ${mark.toFixed(3)} entry ${position.entryPrice.toFixed(3)} · $${uPnL.toFixed(2)}`
        : `FLAT ${position.side}: ${opts.secondsRemaining}s left ≤ ${SCALP_FLATTEN_SEC}s · mark ${mark.toFixed(3)} entry ${position.entryPrice.toFixed(3)} · $${uPnL.toFixed(2)}`;
      return {
        kind: "EXIT",
        side: position.side,
        reason: "time_stop",
        why,
        order: sellOrder(market, position.side, position.size, at, why),
      };
    }
  }

  if (stance === "ABSTAIN") {
    return {
      kind: "ABSTAIN",
      reason: {
        code: "LOW_CONFIDENCE",
        side: opinion.side,
        confidence: opinion.confidence,
      },
    };
  }

  if (position.kind === "open") {
    const pHeld = heldWinProb(opinion, position.side);
    const uPnL =
      mark != null
        ? position.size * (mark - position.entryPrice)
        : 0;

    // Jev EXIT after the mark has already fallen is how the journal
    // gave the small banks back. Time stop above is the exit. This is not.
    if (stance === "EXIT" || (stance === "ENTER" && opinion.side !== position.side)) {
      const why = `HOLD ${position.side}: Jev ${stance}${stance === "ENTER" ? ` ${opinion.side}` : ""} ignored — not a bank · mark ${mark?.toFixed(3)} entry ${position.entryPrice.toFixed(3)} · $${uPnL.toFixed(2)}`;
      return {
        kind: "HOLD",
        side: position.side,
        confidence: opinion.confidence,
        why,
      };
    }

    const why = `HOLD ${position.side}: Jev stance=${stance} · P(held)=${pHeld.toFixed(3)} · mark ${mark?.toFixed(3)} entry ${position.entryPrice.toFixed(3)}`;
    return {
      kind: "HOLD",
      side: position.side,
      confidence: opinion.confidence,
      why,
    };
  }

  // Flat
  if (stance === "HOLD" || stance === "EXIT") {
    return {
      kind: "ABSTAIN",
      reason: {
        code: "LOW_CONFIDENCE",
        side: opinion.side,
        confidence: opinion.confidence,
      },
    };
  }

  const gates = riskEnter(opinion, market, opts);
  if (!gates.ok) return gates.action;
  return {
    kind: "ENTER",
    side: opinion.side,
    confidence: gates.hi,
    why: gates.why,
    order: buyOrder(market, opinion.side, opts.betUsd, at, gates.why),
  };
}

export function planWindowEndExit(
  position: Extract<Position, { kind: "open" }>,
  market: DomainMarket,
  at: IsoTime,
): TradeAction {
  const mark = markBid(market, position.side);
  const why = `WINDOW END: force sell ${position.side} @ bid ${mark.toFixed(3)}`;
  return {
    kind: "EXIT",
    side: position.side,
    reason: "window_end",
    why,
    order: sellOrder(market, position.side, position.size, at, why),
  };
}

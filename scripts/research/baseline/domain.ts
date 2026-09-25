export type Confidence = number & { readonly __brand: "Confidence" };

/**
 * Confidence strictly greater than the session threshold (default 0.90).
 * Only constructible via gate(); ENTER requires this brand.
 */
export type HighConfidence = Confidence & { readonly __high: "HighConfidence" };

export type Side = "UP" | "DOWN";

export type TokenId = string & { readonly __brand: "TokenId" };

export type IsoTime = string & { readonly __brand: "IsoTime" };

export function asTokenId(s: string): TokenId {
  return s as TokenId;
}

export function asIsoTime(s: string): IsoTime {
  return s as IsoTime;
}

export function nowIso(): IsoTime {
  return asIsoTime(new Date().toISOString());
}

/** Finite probability in (0, 1]. */
export function parseConfidence(n: number): Confidence | null {
  if (!Number.isFinite(n) || n <= 0 || n > 1) return null;
  return n as Confidence;
}

export type Freshness = {
  pulledAt: IsoTime;
  ageMs: number;
};

export type Sample<T> = {
  value: T;
  freshness: Freshness;
  source: "live" | "fixture" | "stub";
};

export type DomainMarket = {
  eventSlug: string;
  question: string;
  conditionId: string;
  endsAt: IsoTime | null;
  volume24hUsd: number;
  closed: boolean;
  active: boolean;
  /** Parallel to Up/Down outcomes when Gamma provides them; used at settle. */
  outcomePrices: { UP: number | null; DOWN: number | null } | null;
  bySide: Record<
    Side,
    {
      tokenId: TokenId;
      outcomeLabel: string;
      mid: number;
      bestBid: number | null;
      bestAsk: number | null;
      spread: number | null;
      lastTrade: number | null;
    }
  >;
};

export type SpotPath = {
  interval: "1m";
  bars: number;
  open: number;
  high: number;
  low: number;
  close: number;
  returnPct: number;
  rangePct: number;
  lastBarReturnPct: number;
  /** 1m closes inside the window, oldest first. */
  closes: number[];
};

/** Broader BTC context for crowd / vol models (Binance proxy). */
export type SpotContext = {
  return15mPct: number | null;
  /** Realized ~5m return vol (fraction), from 1m log-return stdev × √5. */
  sigma5m: number | null;
  barsUsed: number;
};

export type SpotPulse = {
  symbol: "BTCUSDT";
  last: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  volume24hQuote: number;
  /** Filled by compose from price-to-beat when available. */
  moveVsWindowOpenPct: number;
  /** In-window 1m path (Binance). Shape only; not the settlement oracle. */
  path: SpotPath | null;
  context: SpotContext | null;
};

export type ActorHealth =
  | { ok: true }
  | { ok: false; code: "transport" | "parse" | "empty" | "stale"; detail: string };

export type WindowPhase = "awaiting_window" | "trading" | "settling" | "recorded";

export type Position =
  | { kind: "flat" }
  | {
      kind: "open";
      side: Side;
      tokenId: TokenId;
      size: number;
      entryPrice: number;
      openedAt: IsoTime;
      slug: string;
    };

export type IntendedOrder = {
  side: "BUY" | "SELL";
  tokenId: TokenId;
  outcome: Side;
  price: number;
  size: number;
  at: IsoTime;
  idempotencyKey: string;
  rationale: string;
};

export type AbstainReason =
  | { code: "LOW_CONFIDENCE"; side: Side; confidence: Confidence }
  | {
      code: "NO_EDGE";
      side: Side;
      pWin: number;
      ask: number;
      need: number;
    }
  | { code: "TOO_LATE"; detail: string }
  | { code: "COOLDOWN"; detail: string }
  | { code: "MAX_TRADES"; detail: string }
  | { code: "WORLD_INCOMPLETE"; missing: ReadonlyArray<"market" | "spot"> }
  | { code: "JUDGE_FAILED"; message: string }
  | { code: "MARKET_UNAVAILABLE"; message: string }
  | { code: "STALE_INPUTS"; detail: string }
  | { code: "AWAITING_WINDOW"; detail: string }
  | { code: "SETTLING"; detail: string };

export type TradeAction =
  | { kind: "ABSTAIN"; reason: AbstainReason }
  | { kind: "ENTER"; side: Side; confidence: HighConfidence; order: IntendedOrder; why: string }
  | { kind: "HOLD"; side: Side; confidence: Confidence; why: string }
  | {
      kind: "EXIT";
      side: Side;
      order: IntendedOrder;
      reason: "confidence_floor" | "window_end" | "switch" | "take_profit" | "odds_bank" | "time_stop" | "adverse";
      why: string;
    }
  | {
      kind: "SWITCH";
      from: Side;
      to: Side;
      confidence: HighConfidence;
      exit: IntendedOrder;
      enter: IntendedOrder;
      why: string;
    };

export type PnLRecord = {
  slug: string;
  settledAt: IsoTime;
  winner: Side | null;
  positionSide: Side | null;
  entryPrice: number | null;
  exitPrice: number | null;
  size: number;
  pnlUsd: number;
  mode: "dry-run" | "live";
  reason:
    | "exit"
    | "switch"
    | "window_end"
    | "settle"
    | "take_profit"
    | "odds_bank"
    | "time_stop"
    | "adverse"
    | "confidence_floor";
};

export type QuoteSlice = {
  mid: number;
  bid: number | null;
  ask: number | null;
  spread: number | null;
  lastTrade: number | null;
};

/**
 * Compact briefing for Jev. Helpers are math, not orders —
 * Jev chooses side + stance; the app only enforces risk limits.
 */
export type FactsForJev = {
  rules: {
    market: "btc_updown_5m";
    settlement: string;
    yourJob: string;
  };
  clock: {
    secondsRemaining: number | null;
    windowLengthSec: number;
    timeFrac: number | null;
  };
  settlement: {
    priceToBeat: number | null;
    refPrice: number | null;
    refSource: string;
    twap60: number | null;
    twap60AgeMs: number | null;
    distanceUsd: number | null;
    distanceBps: number | null;
    sideImplied: Side | null;
    movePct: number;
  };
  /**
   * Spot vs the lagging settlement TWAP, and whether the current lead
   * is bigger than the noise still left in the window.
   */
  tape: {
    binanceLast: number;
    /** Binance minus 60s TWAP, bps. Positive = spot above the average settlement uses. */
    spotLeadBps: number | null;
    /** Binance vs priceToBeat, bps. Live lead; settlement still prints the TWAP. */
    spotDistanceBps: number | null;
    /** Side after the 60s TWAP catches Binance, capped by seconds left. */
    projectedSide: Side | null;
    projectedDistanceBps: number | null;
    /** False when sideImplied and projectedSide disagree — the print is stale. */
    printAgreesWithSpot: boolean | null;
    /** Change in settlement distance bps. Positive = moving up through the beat. */
    leadBpsDelta: number | null;
    leadWindowMs: number | null;
    /** Typical remaining move (1σ) in USD. */
    oneSigmaUsd: number | null;
    /** Signed lead in units of remaining vol. Same scale as helpers.zScore. */
    leadInSigma: number | null;
    /** |leadInSigma| < 0.35 noise, < 0.8 lean, else decisive. */
    leadQuality: "noise" | "lean" | "decisive" | "unknown";
    /** High and low of this window are on opposite sides of the beat. */
    straddledBeat: boolean | null;
    minutesClosedUp: number | null;
    minutesClosedDown: number | null;
    lastMinuteSide: Side | null;
    note: string;
  };
  path: {
    window1m: SpotPath | null;
    return15mPct: number | null;
    sigma5m: number | null;
  };
  book: {
    up: QuoteSlice;
    down: QuoteSlice;
    upMidTrail: number[];
    downMidTrail: number[];
    upVelPerMin: number | null;
    downVelPerMin: number | null;
    upMidDelta8s: number | null;
    downMidDelta8s: number | null;
  };
  /** Precomputed signals Jev may use or override. */
  helpers: {
    fairPUp: number | null;
    fairPDown: number | null;
    zScore: number | null;
    edgeUpVsAsk: number | null;
    edgeDownVsAsk: number | null;
    mispricingUp: number | null;
    mispricingDown: number | null;
    flashCrashSide: Side | null;
    overextendedSide: Side | null;
    regime: string;
  };
  position:
    | { kind: "flat" }
    | {
        kind: "open";
        side: Side;
        size: number;
        entryPrice: number;
        mark: number;
        uPnLUsd: number;
        uPnLPct: number;
        inProfit: boolean;
      };
  meta: {
    slug: string;
    marketSource: "live" | "fixture" | "stub";
    spotSource: "live" | "fixture" | "stub";
    composedAt: string;
  };
};

/** What Jev wants the bot to do this tick. */
export type JudgeStance = "ENTER" | "HOLD" | "EXIT" | "ABSTAIN";

export type JudgeOpinion = {
  side: Side;
  confidence: Confidence;
  probs?: { UP: number; DOWN: number };
  /** Stance from Jev; if omitted, policy infers from conf + position. */
  stance?: JudgeStance;
};

export interface MarketSource {
  pullActiveBtcUpDown(): Promise<Sample<DomainMarket>>;
  /** Optional: fetch a specific slug (for settle after rollover). */
  pullBySlug?(slug: string): Promise<Sample<DomainMarket>>;
}

export interface SpotSource {
  /** Optional windowStartUnix scopes 1m path to the active 5m slug. */
  pullBtcPulse(opts?: { windowStartUnix?: number }): Promise<Sample<SpotPulse>>;
}

export interface Judge {
  ask(facts: FactsForJev): Promise<JudgeOpinion>;
}

export interface DryRunPen {
  record(order: IntendedOrder): Promise<void>;
  /** Recent recorded intents for TUI / snapshot (newest last). */
  tail?(limit?: number): ReadonlyArray<IntendedOrder>;
}

export type OrderExecutor = {
  apply(
    position: Position,
    action: TradeAction,
    market: DomainMarket,
    at: IsoTime,
  ): Promise<{ position: Position; orders: IntendedOrder[] }>;
};

export type SessionConfig = {
  polymarket: MarketSource;
  spot: SpotSource;
  judge: Judge;
  pen: DryRunPen;
  /** ENTER only when conf > this (default 0.90). */
  threshold: number;
  /** Max USD notional per ENTER. */
  betUsd: number;
  /** Refuse ENTER if ask above this (default 0.60). */
  maxAsk: number;
  /** Require P(win) ≥ ask + minEdge (default 0.10). */
  minEdge: number;
  /** Abstain from new ENTER when fewer seconds remain (default 45). */
  minSecondsToEnter: number;
  /** 0 = unlimited ENTER/SWITCH fills per window. */
  maxEntersPerWindow: number;
  /**
   * Scalp take-profit fraction; ≤0 disables (prediction / ride-to-settle mode).
   */
  takeProfitPct: number;
  /** Min seconds between filled ENTER/SWITCH in the same window. */
  reenterCooldownSec: number;
  tickMs: number;
  staleAfterMs: number;
  windowLengthSec: number;
  pnlPath: string;
  liveTrading: boolean;
  executor: OrderExecutor;
};

export type PnLSummary = {
  count: number;
  cumulativeUsd: number;
  last: PnLRecord | null;
};

export type TickSnapshot = {
  tickId: number;
  at: IsoTime;
  phase: WindowPhase;
  secondsRemaining: number | null;
  position: Position;
  action: TradeAction;
  market: {
    slug: string;
    question: string;
    upMid: number;
    downMid: number;
    upBid: number | null;
    upAsk: number | null;
    downBid: number | null;
    downAsk: number | null;
    upSpread: number | null;
    downSpread: number | null;
    volume24hUsd: number;
    closed: boolean;
    active: boolean;
    source: Sample<DomainMarket>["source"];
    conditionId: string;
  } | null;
  btc: {
    last: number;
    change24hPct: number;
    high24h: number;
    low24h: number;
    volume24hQuote: number;
    moveVsWindowOpenPct: number;
    source: Sample<SpotPulse>["source"];
  } | null;
  health: {
    market: ActorHealth;
    spot: ActorHealth;
  };
  factsPreview: FactsForJev | null;
  opinion: JudgeOpinion | null;
  lastOrder: IntendedOrder | null;
  intentLogTail: ReadonlyArray<IntendedOrder>;
  lastPnL: PnLRecord | null;
  cumulativePnLUsd: number;
  /** Mark-to-market on open position (bid), null when flat. */
  unrealizedPnLUsd: number | null;
  /** Ring of recent policy decisions (newest last). */
  decisionLog: ReadonlyArray<{
    at: IsoTime;
    tickId: number;
    kind: string;
    summary: string;
    conf?: number;
    side?: Side;
  }>;
  /** Ring of recent API / tool activity (newest last). */
  activityLog: ReadonlyArray<{
    at: IsoTime;
    channel: string;
    op: string;
    detail: string;
    ms?: number;
    ok: boolean;
  }>;
  /** Session tick interval (for next-decision countdown). */
  tickMs: number;
  /** Pit-trader one-liner for this tick. */
  voice: string;
};

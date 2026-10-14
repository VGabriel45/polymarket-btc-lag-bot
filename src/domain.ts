import type { JevFeatures } from "./adapters/jev/questions.js";

export type Side = "UP" | "DOWN";
export type TokenId = string & { readonly __brand: "TokenId" };
export type IsoTime = string & { readonly __brand: "IsoTime" };

export function asTokenId(s: string): TokenId {
  return s as TokenId;
}
export function asIsoTime(s: string): IsoTime {
  return s as IsoTime;
}
export function isoAt(ms: number): IsoTime {
  return asIsoTime(new Date(ms).toISOString());
}

/** One price level of a CLOB book side. */
export type BookLevel = { price: number; size: number };

export type Freshness = { pulledAt: IsoTime; ageMs: number };
export type Sample<T> = { value: T; freshness: Freshness; source: "live" | "fixture" | "stub" | "recorded" };

export type DomainMarket = {
  eventSlug: string;
  question: string;
  conditionId: string;
  endsAt: IsoTime | null;
  volume24hUsd: number;
  closed: boolean;
  active: boolean;
  /** Resolved payout per outcome (1/0) once Gamma marks the market closed. */
  outcomePrices: { UP: number | null; DOWN: number | null } | null;
  /** Taker fee rate from Gamma feeSchedule (fee = shares*rate*p*(1-p)); null if not published. */
  feeRate: number | null;
  /** Gamma eventMetadata: TWAP60 at start / end (published around resolution). */
  priceToBeat: number | null;
  finalPrice: number | null;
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
      /** Top levels of the CLOB book, best first (bids descending, asks ascending). */
      bids: ReadonlyArray<BookLevel>;
      asks: ReadonlyArray<BookLevel>;
    }
  >;
};

export type ActorHealth =
  | { ok: true }
  | { ok: false; code: "transport" | "parse" | "empty" | "stale"; detail: string };

export type WindowPhase = "awaiting_window" | "trading" | "settling";

/** A bought position. It stays open until the market resolves; it is never marked flat on a timer. */
export type OpenPosition = {
  kind: "open";
  side: Side;
  tokenId: TokenId;
  size: number;
  entryPrice: number;
  feeUsd: number;
  openedAt: IsoTime;
  slug: string;
};
export type Position = { kind: "flat" } | OpenPosition;

export type LotId = string & { readonly __brand: "LotId" };
export function lotIdOf(slug: string, n: number): LotId {
  return `${slug}:${n}` as LotId;
}

type LotFields = {
  id: LotId;
  slug: string;
  side: Side;
  tokenId: TokenId;
  shares: number;
  entryPrice: number;
  entryFeeUsd: number;
  openedAt: IsoTime;
};
/** Shares bought by one OPEN. A partial close shrinks it; leftovers at window end are held to resolution. */
export type OpenLot = LotFields & { kind: "open" };
/** A closed slice of a lot (sold early, or settled at 1/0). Partial closes give several slices one lot id. */
export type ClosedLot = LotFields & { kind: "closed"; exitPrice: number; exitFeeUsd: number; closedAt: IsoTime; pnlUsd: number };
export type Lot = OpenLot | ClosedLot;

/** An order whose outcome is not recorded yet. Persisted before sending; its lot id is never sent again. */
export type InDoubtOrder = { lotId: LotId; op: "OPEN" | "CLOSE"; side: Side; tokenId: TokenId; shares: number; price: number; at: IsoTime };

/**
 * Everything the session owns about its trades: open lots of every window, closed slices of the current
 * window, the last lot number allocated per window, and the orders sent but not yet recorded.
 */
export type Book = { lots: Lot[]; seq: Record<string, number>; inDoubt: InDoubtOrder[] };

export type TradeIntent =
  | { kind: "OPEN"; side: Side; shares: number; price: number; ev: number; why: string }
  | { kind: "CLOSE"; lotId: LotId; shares: number; price: number; ev: number; why: string };

export type ReasonCode =
  | "OPENED"
  | "NO_EDGE"
  | "NO_ASKS"
  | "NO_FEE_SCHEDULE"
  | "OUT_OF_TIME_RANGE"
  | "KILL_SWITCH"
  | "DATA_SUSPECT"
  | "ORDER_IN_DOUBT"
  | "ENTRY_CAP"
  | "COOLDOWN"
  | "OPPOSITE_SIDE"
  | "NO_CASH"
  | "WINDOW_SPEND_CAP"
  | "EXPOSURE_CAP"
  | "THIN_BOOK"
  | "NO_PRICE_TO_BEAT"
  | "STALE_INPUTS"
  | "MARKET_UNAVAILABLE"
  | "SETTLING";
export type Reason = { code: ReasonCode; detail: string };

/** One tick's plan: closes first, then at most one open. `reason` explains the open decision. */
export type Plan = { intents: TradeIntent[]; reason: Reason; evBuy: Record<Side, number | null> | null };

/** Planner rules from config. USD amounts are bankroll dollars. */
export type TradeRules = {
  /** Required expected profit per share after the taker fee, over the ask. */
  minEdge: number;
  /** Close when (bid - fee) beats the expected hold value by more than this, per share. */
  exitEdge: number;
  minSecondsToEnter: number;
  maxSecondsToEnter: number;
  maxEntriesPerWindow: number;
  maxWindowSpendUsd: number;
  entryCooldownSec: number;
  kellyFraction: number;
  minTradeUsd: number;
  maxTradeUsd: number;
  /** Veto opens when Jev's data_suspect exceeds this. */
  dataSuspectVeto: number;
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
  | { code: "NO_EDGE"; side: Side; pFinal: number; ask: number; need: number }
  | { code: "OUT_OF_TIME_RANGE"; detail: string }
  | { code: "ALREADY_ENTERED"; detail: string }
  | { code: "KILL_SWITCH"; detail: string }
  | { code: "NO_PRICE_TO_BEAT"; detail: string }
  | { code: "STALE_INPUTS"; detail: string }
  | { code: "MARKET_UNAVAILABLE"; message: string }
  | { code: "AWAITING_WINDOW"; detail: string }
  | { code: "SETTLING"; detail: string };

export type TradeAction =
  | { kind: "ABSTAIN"; reason: AbstainReason }
  | { kind: "ENTER"; side: Side; order: IntendedOrder; pFinal: number; evPerShare: number; why: string }
  | { kind: "HOLD"; side: Side; why: string };

export type PnLRecord = {
  slug: string;
  settledAt: IsoTime;
  winner: Side | null;
  positionSide: Side;
  entryPrice: number;
  /** 1 for a winning share, 0 for a losing one. */
  exitPrice: number;
  size: number;
  feeUsd: number;
  pnlUsd: number;
  mode: "dry-run" | "live";
  reason: "settle";
};

export type JudgeResult = { features: JevFeatures; inputTokens: number; outputTokens: number; ms: number };

export interface Judge {
  ask(state: Record<string, unknown>): Promise<JudgeResult>;
}

export interface MarketSource {
  pullActiveBtcUpDown(nowMs: number): Promise<Sample<DomainMarket>>;
  pullBySlug(slug: string): Promise<Sample<DomainMarket>>;
}

/** Chainlink BTC/USD settlement source (RTDS in production, recorded ticks in replay). */
export interface SettlementFeed {
  start(): void;
  stop(): void;
  latestTwap(): { value: number; tsMs: number } | null;
  latestSpot(): { value: number; tsMs: number } | null;
  twapAtSecond(sec: number): number | null;
  spotSeries(fromSec: number, toSec: number): number[];
}

export interface DryRunPen {
  record(order: IntendedOrder): Promise<void>;
  tail?(limit?: number): ReadonlyArray<IntendedOrder>;
}

export type OrderExecutor = {
  /** Buy for an ENTER. Returns the filled position (or flat when not filled). */
  buy(action: Extract<TradeAction, { kind: "ENTER" }>, market: DomainMarket, at: IsoTime): Promise<{ position: Position; orders: IntendedOrder[] }>;
  /** Shares of a token held on the exchange (live only); null when unknown. */
  balanceOf?(tokenId: TokenId): Promise<number | null>;
};

export type RiskLimits = {
  /** Stop new entries once realized PnL for the UTC day is <= -maxDailyLossUsd. */
  maxDailyLossUsd: number;
  /** Stop new entries after this many losing resolutions in a row. */
  maxConsecutiveLosses: number;
  /** Max USD cost of open + unresolved positions. */
  maxOpenExposureUsd: number;
};

export type SessionConfig = {
  polymarket: MarketSource;
  feed: SettlementFeed;
  judge: Judge | null;
  pen: DryRunPen;
  betUsd: number;
  /** Required expected profit per share after fee, over the ask. */
  minEdge: number;
  minSecondsToEnter: number;
  maxSecondsToEnter: number;
  /** Min ms between Jev calls inside one window. */
  jevEveryMs: number;
  tickMs: number;
  pnlPath: string;
  liveTrading: boolean;
  executor: OrderExecutor;
  risk: RiskLimits;
  /** Wall clock; replaced by a virtual clock in replay/tests. */
  now: () => number;
};

export type PnLSummary = { count: number; cumulativeUsd: number; last: PnLRecord | null };

export type TickSnapshot = {
  tickId: number;
  at: IsoTime;
  phase: WindowPhase;
  secondsRemaining: number | null;
  position: Position;
  pending: ReadonlyArray<OpenPosition>;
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
  btc: { spot: number | null; twap60: number | null; priceToBeat: number | null; beatSource: string | null } | null;
  health: { market: ActorHealth; feed: ActorHealth };
  state: Record<string, unknown> | null;
  fairPUp: number | null;
  pFinalUp: number | null;
  jev: JevFeatures | null;
  lastOrder: IntendedOrder | null;
  intentLogTail: ReadonlyArray<IntendedOrder>;
  lastPnL: PnLRecord | null;
  cumulativePnLUsd: number;
  unrealizedPnLUsd: number | null;
  riskHalt: string | null;
  decisionLog: ReadonlyArray<{ at: IsoTime; tickId: number; kind: string; summary: string; conf?: number; side?: Side }>;
  activityLog: ReadonlyArray<{ at: IsoTime; channel: string; op: string; detail: string; ms?: number; ok: boolean }>;
  tickMs: number;
  voice: string;
};
export function nowIso(): IsoTime {
  return asIsoTime(new Date().toISOString());
}

import {
  asIsoTime,
  asTokenId,
  type BookLevel,
  type DomainMarket,
  type IsoTime,
  type Side,
} from "../../domain.js";

export type GammaMarketWire = {
  question?: string;
  conditionId?: string;
  condition_id?: string;
  clobTokenIds?: string | string[];
  outcomes?: string | string[];
  outcomePrices?: string | string[] | number[];
  endDate?: string;
  end_date_iso?: string;
  volume24hr?: number | string;
  volume_24hr?: number | string;
  closed?: boolean;
  active?: boolean;
  feesEnabled?: boolean;
  feeSchedule?: { exponent?: number; rate?: number; takerOnly?: boolean; rebateRate?: number } | null;
};

export type GammaEventWire = {
  slug?: string;
  title?: string;
  closed?: boolean;
  active?: boolean;
  markets?: GammaMarketWire[];
  /** Official settlement values (Chainlink TWAP60 at start / end); absent while the window is live. */
  eventMetadata?: { priceToBeat?: number | string | null; finalPrice?: number | string | null } | null;
};

export type ClobSideQuotes = {
  lastTrade: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  /** Best first. */
  bids: BookLevel[];
  asks: BookLevel[];
};

const WINDOW_SEC = 300;

function parseJsonArray(v: string | string[] | number[] | undefined): string[] {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(String);
  try {
    const parsed = JSON.parse(v) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function toNum(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function classifyOutcome(label: string): Side | null {
  const t = label.trim().toLowerCase();
  if (t === "up" || t === "yes") return "UP";
  if (t === "down" || t === "no") return "DOWN";
  return null;
}

/** Active Polymarket BTC Up/Down 5-minute window slug. */
export function activeBtcUpDownSlug(nowMs = Date.now()): string {
  const windowSec = Math.floor(nowMs / 1000 / WINDOW_SEC) * WINDOW_SEC;
  return `btc-updown-5m-${windowSec}`;
}

export function secondsRemaining(
  endsAt: IsoTime | string | null,
  now: IsoTime | string | number = Date.now(),
): number | null {
  if (endsAt == null) return null;
  const endMs = Date.parse(String(endsAt));
  if (!Number.isFinite(endMs)) return null;
  const nowMs = typeof now === "number" ? now : Date.parse(String(now));
  if (!Number.isFinite(nowMs)) return null;
  return Math.max(0, Math.floor((endMs - nowMs) / 1000));
}

/** Derive window end from `btc-updown-5m-{unixStart}` when Gamma omits endDate. */
export function endsAtFromSlug(slug: string): IsoTime | null {
  const m = /btc-updown-(?:5m|15m)-(\d+)$/.exec(slug);
  if (!m) return null;
  const startSec = Number(m[1]);
  if (!Number.isFinite(startSec)) return null;
  const windowSec = slug.includes("-15m-") ? 900 : WINDOW_SEC;
  return asIsoTime(new Date((startSec + windowSec) * 1000).toISOString());
}

export function effectiveEndsAt(market: DomainMarket): IsoTime | null {
  return market.endsAt ?? endsAtFromSlug(market.eventSlug);
}

export function windowHasEnded(
  market: DomainMarket,
  now: IsoTime | string | number = Date.now(),
): boolean {
  if (market.closed) return true;
  const rem = secondsRemaining(effectiveEndsAt(market), now);
  return rem !== null && rem <= 0;
}

function mapOutcomePrices(
  outcomes: string[],
  rawPrices: string[],
): DomainMarket["outcomePrices"] {
  if (rawPrices.length === 0) return null;
  const mapped: { UP: number | null; DOWN: number | null } = {
    UP: null,
    DOWN: null,
  };
  for (let i = 0; i < outcomes.length; i++) {
    const side = classifyOutcome(outcomes[i]!);
    if (!side) continue;
    mapped[side] = toNum(rawPrices[i]);
  }
  return mapped;
}

type Top = { bestBid: number | null; bestAsk: number | null };
type QuotedTop = Top & { mid: number | null; spread: number | null };

const complement = (px: number | null) => (px == null ? null : +(1 - px).toFixed(6));

/**
 * Each outcome's best bid/ask from its own book, else from the complement token: a DOWN bid at x is an offer
 * to sell UP at 1 - x, and a DOWN ask at x is a bid for UP at 1 - x. mid exists only when both are priced.
 */
export function quotedTops(up: Top, down: Top): Record<Side, QuotedTop> {
  const quote = (own: Top, other: Top): QuotedTop => {
    const bestBid = own.bestBid ?? complement(other.bestAsk);
    const bestAsk = own.bestAsk ?? complement(other.bestBid);
    const both = bestBid != null && bestAsk != null;
    return { bestBid, bestAsk, mid: both ? (bestBid + bestAsk) / 2 : null, spread: both ? bestAsk - bestBid : null };
  };
  return { UP: quote(up, down), DOWN: quote(down, up) };
}

/**
 * Map a Gamma event (+ optional CLOB quotes) into DomainMarket.
 * Outcomes matched by name (Up/Down); token IDs from clobTokenIds.
 */
export function domainMarketFromGamma(
  event: GammaEventWire,
  quotesByToken: Record<string, ClobSideQuotes>,
): DomainMarket {
  const market = event.markets?.[0];
  if (!market) {
    throw new Error("gamma event has no markets");
  }

  const outcomes = parseJsonArray(market.outcomes);
  const tokenIds = parseJsonArray(market.clobTokenIds);
  if (outcomes.length < 2 || tokenIds.length < 2) {
    throw new Error("gamma market missing outcomes or clobTokenIds");
  }

  const mappedPrices = mapOutcomePrices(
    outcomes,
    parseJsonArray(market.outcomePrices),
  );

  const raw: Partial<Record<Side, { tokenId: string; label: string; q: ClobSideQuotes | undefined }>> = {};
  for (let i = 0; i < outcomes.length; i++) {
    const side = classifyOutcome(outcomes[i]!);
    if (side) raw[side] = { tokenId: tokenIds[i]!, label: outcomes[i]!, q: quotesByToken[tokenIds[i]!] };
  }
  const { UP, DOWN } = raw;
  if (!UP || !DOWN) {
    throw new Error("could not map Up/Down outcomes from gamma market");
  }
  const none = { bestBid: null, bestAsk: null };
  const tops = quotedTops(UP.q ?? none, DOWN.q ?? none);
  const side = (s: Side, r: typeof UP): DomainMarket["bySide"][Side] => ({
    tokenId: asTokenId(r.tokenId),
    outcomeLabel: r.label,
    ...tops[s],
    lastTrade: r.q?.lastTrade ?? null,
    bids: r.q?.bids ?? [],
    asks: r.q?.asks ?? [],
  });
  const bySide = { UP: side("UP", UP), DOWN: side("DOWN", DOWN) };

  const endsRaw = market.endDate ?? market.end_date_iso ?? null;
  const vol = toNum(market.volume24hr ?? market.volume_24hr) ?? 0;
  const closed = Boolean(market.closed ?? event.closed ?? false);
  const active = market.active ?? event.active ?? !closed;
  const eventSlug = event.slug ?? "unknown";
  const endsAt = endsRaw
    ? asIsoTime(endsRaw)
    : endsAtFromSlug(eventSlug);

  return {
    eventSlug,
    question: market.question ?? event.title ?? "Bitcoin Up or Down",
    conditionId: String(market.conditionId ?? market.condition_id ?? ""),
    endsAt,
    volume24hUsd: vol,
    closed,
    active: Boolean(active),
    outcomePrices: closed ? mappedPrices : null,
    feeRate: feeRateOf(market),
    priceToBeat: toNum(event.eventMetadata?.priceToBeat),
    finalPrice: toNum(event.eventMetadata?.finalPrice),
    bySide,
  };
}

/** Taker fee rate from Gamma feeSchedule (fee = shares * rate * p * (1-p) for exponent 1); 0 when fees are disabled. */
export function feeRateOf(m: GammaMarketWire): number | null {
  if (m.feesEnabled === false) return 0;
  const fs = m.feeSchedule;
  if (!fs || typeof fs.rate !== "number" || !Number.isFinite(fs.rate)) return null;
  if (fs.exponent != null && fs.exponent !== 1) return null; // unknown fee curve: refuse to trade
  return fs.rate;
}

/** Domain-shaped fixture JSON → DomainMarket (re-brands token ids). */
export function domainMarketFromDomainJson(raw: unknown): DomainMarket {
  const o = raw as DomainMarket;
  if (!o?.bySide?.UP?.tokenId || !o?.bySide?.DOWN?.tokenId) {
    throw new Error("fixture missing bySide.UP/DOWN");
  }
  const levels = (s: Side) => ({ bids: levelsOf(o.bySide[s].bids), asks: levelsOf(o.bySide[s].asks) });
  const book = { UP: levels("UP"), DOWN: levels("DOWN") };
  const topOf = (s: Side) => ({ bestBid: book[s].bids[0]?.price ?? null, bestAsk: book[s].asks[0]?.price ?? null });
  const tops = quotedTops(topOf("UP"), topOf("DOWN"));
  const side = (s: Side): DomainMarket["bySide"][Side] => ({
    ...o.bySide[s],
    tokenId: asTokenId(String(o.bySide[s].tokenId)),
    ...tops[s],
    ...book[s],
  });
  return {
    eventSlug: o.eventSlug,
    question: o.question,
    conditionId: o.conditionId,
    endsAt: o.endsAt ? asIsoTime(o.endsAt) : null,
    volume24hUsd: o.volume24hUsd,
    closed: Boolean(o.closed ?? false),
    active: o.active !== false,
    outcomePrices: o.outcomePrices ?? null,
    feeRate: o.feeRate ?? null,
    priceToBeat: o.priceToBeat ?? null,
    finalPrice: o.finalPrice ?? null,
    bySide: { UP: side("UP"), DOWN: side("DOWN") },
  };
}

function levelsOf(raw: unknown): BookLevel[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((l) => {
    const price = toNum((l as { price?: unknown })?.price), size = toNum((l as { size?: unknown })?.size);
    return price != null && size != null && price > 0 && price < 1 && size > 0 ? [{ price, size }] : [];
  });
}

/** Keep at most this many levels per book side. */
export const BOOK_DEPTH = 10;

/** CLOB /book rows ({price, size} strings, often worst-first) -> sorted levels, best first, top BOOK_DEPTH. */
export function bookLevels(book: unknown): { bids: BookLevel[]; asks: BookLevel[] } {
  const o = (book ?? {}) as { bids?: unknown; asks?: unknown };
  return {
    bids: levelsOf(o.bids).sort((a, b) => b.price - a.price).slice(0, BOOK_DEPTH),
    asks: levelsOf(o.asks).sort((a, b) => a.price - b.price).slice(0, BOOK_DEPTH),
  };
}

export class TransportError extends Error {
  readonly kind = "transport" as const;
  readonly status: number;
  readonly code?: string;

  constructor(message: string, opts?: { status?: number; code?: string; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "TransportError";
    this.status = opts?.status ?? 0;
    this.code = opts?.code;
  }
}

export function isTransportFailure(err: unknown): boolean {
  if (err instanceof TransportError) return err.status === 0;
  if (err == null) return false;
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code: unknown }).code)
      : "";
  return /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|UND_ERR/.test(code);
}

export async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(12_000),
    });
  } catch (e) {
    const code =
      typeof e === "object" && e !== null && "code" in e
        ? String((e as { code: unknown }).code)
        : undefined;
    throw new TransportError(`fetch failed: ${url}`, {
      status: 0,
      code,
      cause: e,
    });
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}`);
  }
  return res.json();
}

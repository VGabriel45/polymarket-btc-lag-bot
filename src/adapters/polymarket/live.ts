import {
  asIsoTime,
  nowIso,
  type DomainMarket,
  type MarketSource,
  type Sample,
} from "../../domain.js";
import {
  activeBtcUpDownSlug,
  domainMarketFromGamma,
  fetchJson,
  type ClobSideQuotes,
  type GammaEventWire,
} from "./wire.js";

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB_HOST = "https://clob.polymarket.com";

async function resolveEvent(slug: string): Promise<GammaEventWire> {
  const data = await fetchJson(`${GAMMA}/events?slug=${encodeURIComponent(slug)}`);
  if (Array.isArray(data) && data.length > 0) {
    return data[0] as GammaEventWire;
  }
  const markets = await fetchJson(
    `${GAMMA}/markets?slug=${encodeURIComponent(slug)}`,
  );
  if (Array.isArray(markets) && markets.length > 0) {
    return { slug, markets: markets as GammaEventWire["markets"] };
  }
  throw new Error(`no gamma event/market for slug=${slug}`);
}

function numField(v: unknown, key: string): number | null {
  if (v == null || typeof v !== "object") return null;
  const raw = (v as Record<string, unknown>)[key];
  if (raw == null) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

const CLOB_TIMEOUT_MS = 4_000;

/** One /book call per token (with a hard timeout); mid = (bid+ask)/2 of the real top of book. */
async function clobQuotes(tokenId: string): Promise<ClobSideQuotes> {
  const book = await fetchJson(`${CLOB_HOST}/book?token_id=${encodeURIComponent(tokenId)}`, {
    signal: AbortSignal.timeout(CLOB_TIMEOUT_MS),
  });
  const { bestBid, bestAsk } = bestBidAskFromBook(book);
  const mid = bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : null;
  const spread = bestBid != null && bestAsk != null ? bestAsk - bestBid : null;
  const lastTrade = numField(book, "last_trade_price");
  return { mid, spread, lastTrade, bestBid, bestAsk };
}

/** CLOB books are often worst-first. Take the actual top of book. */
export function bestBidAskFromBook(book: unknown): {
  bestBid: number | null;
  bestAsk: number | null;
} {
  if (book == null || typeof book !== "object") {
    return { bestBid: null, bestAsk: null };
  }
  const o = book as {
    bids?: unknown;
    asks?: unknown;
    market?: string;
  };
  const bids = priceLevels(o.bids);
  const asks = priceLevels(o.asks);
  return {
    bestBid: bids.length > 0 ? Math.max(...bids) : null,
    bestAsk: asks.length > 0 ? Math.min(...asks) : null,
  };
}

function priceLevels(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const row of raw) {
    let p: number | null = null;
    if (typeof row === "number") p = row;
    else if (typeof row === "string") p = Number(row);
    else if (Array.isArray(row) && row.length > 0) p = Number(row[0]);
    else if (row != null && typeof row === "object" && "price" in row) {
      p = Number((row as { price: unknown }).price);
    }
    if (p != null && Number.isFinite(p) && p > 0 && p <= 1) out.push(p);
  }
  return out;
}

async function sampleForSlug(slug: string): Promise<Sample<DomainMarket>> {
  const event = await resolveEvent(slug);
  const market = event.markets?.[0];
  if (!market) throw new Error("live gamma: empty markets");

  let tokenIds: string[] = [];
  const raw = market.clobTokenIds;
  if (typeof raw === "string") {
    try {
      tokenIds = JSON.parse(raw) as string[];
    } catch {
      tokenIds = [];
    }
  } else if (Array.isArray(raw)) {
    tokenIds = raw.map(String);
  }

  const quotesByToken: Record<string, ClobSideQuotes> = {};
  if (!market.closed) await Promise.all(
    tokenIds.map(async (tid) => {
      quotesByToken[tid] = await clobQuotes(tid);
    }),
  );

  const value = domainMarketFromGamma(event, quotesByToken);
  const pulledAt = nowIso();
  return {
    value,
    freshness: { pulledAt: asIsoTime(pulledAt), ageMs: 0 },
    source: "live",
  };
}

export function liveMarketSource(opts: {
  slugOverride?: string;
}): MarketSource {
  return {
    async pullActiveBtcUpDown(nowMs: number): Promise<Sample<DomainMarket>> {
      const slug = opts.slugOverride ?? activeBtcUpDownSlug(nowMs);
      return sampleForSlug(slug);
    },
    async pullBySlug(slug: string): Promise<Sample<DomainMarket>> {
      return sampleForSlug(slug);
    },
  };
}

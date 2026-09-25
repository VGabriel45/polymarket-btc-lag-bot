/**
 * Rebuild the OWNER's original Jev facts (baseline commit 365cc73) for a past
 * decision time, using the frozen copies in scripts/research/baseline/.
 * Same inputs the live bot had: crypto-price open as "priceToBeat" (a spot
 * price, not the settlement TWAP), a 60s TWAP print, Binance 1m path/context.
 */
import { composeFacts } from "./baseline/compose.js";
import type { DomainMarket, SpotPath, SpotContext, Sample, SpotPulse, IsoTime, TokenId } from "./baseline/domain.js";
import { PRE_SEC, type Book, type HistWindow } from "./reconstruct.js";

const iso = (sec: number) => new Date(sec * 1000).toISOString() as IsoTime;

function bars1m(bin: number[], fromIdx: number, toIdx: number) {
  const out: Array<{ o: number; h: number; l: number; c: number }> = [];
  for (let i = fromIdx; i < toIdx; i += 60) {
    const seg = bin.slice(i, Math.min(i + 60, toIdx));
    if (!seg.length) break;
    out.push({ o: seg[0]!, h: Math.max(...seg), l: Math.min(...seg), c: seg[seg.length - 1]! });
  }
  return out;
}

function path(b: ReturnType<typeof bars1m>): SpotPath | null {
  if (!b.length) return null;
  const open = b[0]!.o, close = b[b.length - 1]!.c;
  const high = Math.max(...b.map((x) => x.h)), low = Math.min(...b.map((x) => x.l));
  const last = b[b.length - 1]!;
  return {
    interval: "1m", bars: b.length, open, high, low, close,
    returnPct: ((close - open) / open) * 100,
    rangePct: ((high - low) / open) * 100,
    lastBarReturnPct: ((last.c - last.o) / last.o) * 100,
    closes: b.map((x) => x.c),
  };
}

function context(b: ReturnType<typeof bars1m>): SpotContext | null {
  if (b.length < 3) return null;
  const closes = b.map((x) => x.c);
  const rets = closes.slice(1).map((c, i) => (c - closes[i]!) / closes[i]!);
  const m = rets.reduce((s, x) => s + x, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - m) ** 2, 0) / rets.length;
  return {
    return15mPct: ((closes[closes.length - 1]! - b[0]!.o) / b[0]!.o) * 100,
    sigma5m: Math.sqrt(v) * Math.sqrt(5),
    barsUsed: b.length,
  };
}

export function baselineFacts(w: HistWindow, cl: number[], t: number, book: Book) {
  const pUp = book.mid;
  const bin = w.spot1s;
  const i = t - (w.start - PRE_SEC); // index of second t
  const market: DomainMarket = {
    eventSlug: w.slug, question: "Bitcoin Up or Down 5m", conditionId: "", endsAt: iso(w.start + 300),
    volume24hUsd: 0, closed: false, active: true, outcomePrices: null,
    bySide: {
      UP: { tokenId: "up" as TokenId, outcomeLabel: "Up", mid: pUp, bestBid: book.upBid, bestAsk: book.upAsk, spread: book.upAsk - book.upBid, lastTrade: pUp },
      DOWN: { tokenId: "down" as TokenId, outcomeLabel: "Down", mid: 1 - pUp, bestBid: book.downBid, bestAsk: book.downAsk, spread: book.downAsk - book.downBid, lastTrade: 1 - pUp },
    },
  };
  const spot: SpotPulse = {
    symbol: "BTCUSDT", last: bin[i - 1]!, change24hPct: 0, high24h: 0, low24h: 0, volume24hQuote: 0, moveVsWindowOpenPct: 0,
    path: path(bars1m(bin, PRE_SEC, i)),
    context: context(bars1m(bin, Math.max(0, i - PRE_SEC), i)),
  };
  const now = iso(t);
  const ms: Sample<DomainMarket> = { value: market, freshness: { pulledAt: now, ageMs: 0 }, source: "live" };
  const ss: Sample<SpotPulse> = { value: spot, freshness: { pulledAt: now, ageMs: 0 }, source: "live" };
  const twapAt = (k: number) => cl.slice(k - 60, k).reduce((s, x) => s + x, 0) / 60;
  const samples = [] as Array<{ atMs: number; binance: number; twap: number | null }>;
  for (let k = 44; k >= 2; k -= 2) samples.push({ atMs: (t - k) * 1000, binance: bin[i - k]!, twap: twapAt(i - k) });
  const out = composeFacts(
    ms, ss, now, 120_000, { kind: "flat" }, 300, w.open,
    { priceToBeat: w.open, chainlinkLast: null, completed: false, source: "polymarket_crypto_price" },
    { value: twapAt(i), observedAtMs: t * 1000, receivedAtMs: Date.now(), windowSeconds: 60 },
    { upMidDelta: null, downMidDelta: null, upMids: [pUp], downMids: [1 - pUp], spanMs: null },
    samples,
  );
  if (!out.ok) throw new Error(out.detail);
  // Wall-clock fields vary run to run; pin them so the Jev cache is reproducible.
  out.facts.settlement.twap60AgeMs = 500;
  return { facts: out.facts, market };
}

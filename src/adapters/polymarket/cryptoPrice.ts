/** Polymarket settlement-aligned BTC open/close for 5m up/down windows. */

export type CryptoPriceSnap = {
  openPrice: number | null;
  closePrice: number | null;
  completed: boolean;
  eventStartUnix: number;
};

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Parse `btc-updown-5m-{unix}` → window start seconds, or null. */
export function windowStartFromSlug(slug: string): number | null {
  const m = /^btc-updown-5m-(\d+)$/.exec(slug);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Official-ish Price to Beat + live Chainlink print for a 5m window.
 * Falls back to nulls on transport failure (caller keeps Binance proxy).
 */
export async function fetchCryptoPrice(
  eventStartUnix: number,
): Promise<CryptoPriceSnap | null> {
  const url =
    `https://polymarket.com/api/crypto/crypto-price?symbol=btc` +
    `&eventStartTime=${eventStartUnix}&variant=fiveminute`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    return {
      openPrice: num(body.openPrice),
      closePrice: num(body.closePrice),
      completed: Boolean(body.completed),
      eventStartUnix,
    };
  } catch {
    return null;
  }
}

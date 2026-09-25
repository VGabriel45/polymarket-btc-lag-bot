import {
  asIsoTime,
  nowIso,
  type Sample,
  type SpotContext,
  type SpotPath,
  type SpotPulse,
  type SpotSource,
} from "../../domain.js";

const BINANCE = "https://api.binance.com";

async function getJson(path: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${BINANCE}${path}`, {
      signal: AbortSignal.timeout(12_000),
    });
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    (err as Error & { status?: number }).status = 0;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} binance ${path}`);
  }
  return res.json();
}

type Kline = [
  number, // openTime
  string, // open
  string, // high
  string, // low
  string, // close
  string, // volume
  ...unknown[],
];

function buildPath(klines: Kline[]): SpotPath | null {
  if (klines.length === 0) return null;
  const open = Number(klines[0]![1]);
  const close = Number(klines[klines.length - 1]![4]);
  let high = -Infinity;
  let low = Infinity;
  for (const k of klines) {
    const h = Number(k[2]);
    const l = Number(k[3]);
    if (h > high) high = h;
    if (l < low) low = l;
  }
  const last = klines[klines.length - 1]!;
  const lastOpen = Number(last[1]);
  const lastClose = Number(last[4]);
  const closes: number[] = [];
  for (const k of klines) {
    const c = Number(k[4]);
    if (Number.isFinite(c) && c > 0) closes.push(c);
  }
  if (![open, close, high, low, lastOpen, lastClose].every(Number.isFinite)) {
    return null;
  }
  return {
    interval: "1m",
    bars: klines.length,
    open,
    high,
    low,
    close,
    returnPct: open > 0 ? ((close - open) / open) * 100 : 0,
    rangePct: open > 0 ? ((high - low) / open) * 100 : 0,
    lastBarReturnPct: lastOpen > 0 ? ((lastClose - lastOpen) / lastOpen) * 100 : 0,
    closes,
  };
}

/** Realized 5m σ from 1m simple returns stdev × √5. */
function buildContext(klines15: Kline[]): SpotContext | null {
  if (klines15.length < 3) return null;
  const firstOpen = Number(klines15[0]![1]);
  const lastClose = Number(klines15[klines15.length - 1]![4]);
  const return15mPct =
    firstOpen > 0 && Number.isFinite(firstOpen) && Number.isFinite(lastClose)
      ? ((lastClose - firstOpen) / firstOpen) * 100
      : null;

  const closes: number[] = [];
  for (const k of klines15) {
    const c = Number(k[4]);
    if (Number.isFinite(c) && c > 0) closes.push(c);
  }
  let sigma5m: number | null = null;
  if (closes.length >= 4) {
    const rets: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      rets.push((closes[i]! - closes[i - 1]!) / closes[i - 1]!);
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    const sigma1m = Math.sqrt(varSum);
    if (Number.isFinite(sigma1m) && sigma1m > 0) {
      sigma5m = sigma1m * Math.sqrt(5);
    }
  }

  return {
    return15mPct,
    sigma5m,
    barsUsed: klines15.length,
  };
}

export function binanceSpotSource(): SpotSource {
  return {
    async pullBtcPulse(opts?: {
      windowStartUnix?: number;
    }): Promise<Sample<SpotPulse>> {
      const windowStartMs =
        opts?.windowStartUnix != null && opts.windowStartUnix > 0
          ? opts.windowStartUnix * 1000
          : Date.now() - 5 * 60_000;
      const contextStartMs = Date.now() - 15 * 60_000;

      const [ticker24, price, klinesWin, klines15] = await Promise.all([
        getJson("/api/v3/ticker/24hr?symbol=BTCUSDT") as Promise<
          Record<string, string>
        >,
        getJson("/api/v3/ticker/price?symbol=BTCUSDT") as Promise<{
          price: string;
        }>,
        getJson(
          `/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=${windowStartMs}&limit=6`,
        ) as Promise<Kline[]>,
        getJson(
          `/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=${contextStartMs}&limit=15`,
        ) as Promise<Kline[]>,
      ]);

      const last = Number(price.price);
      const change24hPct = Number(ticker24.priceChangePercent);
      const high24h = Number(ticker24.highPrice);
      const low24h = Number(ticker24.lowPrice);
      const volume24hQuote = Number(ticker24.quoteVolume);
      const path = buildPath(Array.isArray(klinesWin) ? klinesWin : []);
      const context = buildContext(Array.isArray(klines15) ? klines15 : []);

      if (
        ![last, change24hPct, high24h, low24h, volume24hQuote].every(Number.isFinite)
      ) {
        throw new Error("binance ticker parse failed");
      }

      const openPx = path?.open ?? last;
      const moveVsWindowOpenPct =
        openPx > 0 ? ((last - openPx) / openPx) * 100 : 0;

      const value: SpotPulse = {
        symbol: "BTCUSDT",
        last,
        change24hPct,
        high24h,
        low24h,
        volume24hQuote,
        moveVsWindowOpenPct: Number.isFinite(moveVsWindowOpenPct)
          ? moveVsWindowOpenPct
          : 0,
        path,
        context,
      };
      const pulledAt = nowIso();
      return {
        value,
        freshness: { pulledAt: asIsoTime(pulledAt), ageMs: 0 },
        source: "live",
      };
    },
  };
}

/**
 * Outcome labeler + historical input reconstruction for BTC 5m Up/Down.
 * Public, read-only endpoints only (no keys, no orders):
 *   - polymarket.com crypto-price: official open (price to beat) and close (Chainlink TWAP-60)
 *   - gamma-api: token ids, resolved outcomePrices, rules config
 *   - clob prices-history: ~1-minute UP token price trail
 *   - data-api.binance.vision: BTCUSDT 1s klines (spot proxy)
 * Usage: tsx scripts/research/fetch-history.ts --from 2026-09-17T00:00Z --to 2026-09-25T12:00Z
 * Appends to data/history/windows.jsonl, skipping windows already present.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";

const OUT_DIR = "data/history";
const OUT = process.env.HIST_OUT ?? `${OUT_DIR}/windows.jsonl`;
/** Seconds of 1s spot kept before window start (vol + TWAP at open). */
export const PRE_SEC = 600;

export type HistWindow = {
  start: number;
  slug: string;
  open: number | null;
  close: number | null;
  completed: boolean;
  /** Chainlink SPOT at start/end (crypto-price endpoint; NOT the settlement TWAP). Winner = close >= open. */
  winner: "UP" | "DOWN" | null;
  /** Winner from Gamma outcomePrices (resolved market) — the payout truth. */
  gammaWinner: "UP" | "DOWN" | null;
  /** Official Gamma eventMetadata: TWAP-60 at window start (beat) and at end. */
  ptb: number | null;
  final: number | null;
  config: string | null;
  upToken: string | null;
  /** [unixSec, price] UP token trail from CLOB prices-history. */
  upPrices: Array<[number, number]>;
  /** BTCUSDT 1s closes for [start-PRE_SEC, start+300), forward-filled. */
  spot1s: number[];
};

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]!;
  if (fallback != null) return fallback;
  throw new Error(`missing ${name}`);
}

async function getJson(url: string, tries = 6): Promise<unknown> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function fetchWindow(start: number): Promise<HistWindow> {
  const slug = `btc-updown-5m-${start}`;
  const [cp, ev, kl] = await Promise.all([
    getJson(`https://polymarket.com/api/crypto/crypto-price?symbol=btc&eventStartTime=${start}&variant=fiveminute`),
    getJson(`https://gamma-api.polymarket.com/events?slug=${slug}`),
    getJson(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&startTime=${(start - PRE_SEC) * 1000}&limit=${PRE_SEC + 300}`),
  ]);
  const c = (cp ?? {}) as Record<string, unknown>;
  const open = Number.isFinite(Number(c.openPrice)) && c.openPrice != null ? Number(c.openPrice) : null;
  const close = Number.isFinite(Number(c.closePrice)) && c.closePrice != null ? Number(c.closePrice) : null;
  const completed = Boolean(c.completed);
  const winner = completed && open != null && close != null ? (close >= open ? "UP" : "DOWN") : null;

  let gammaWinner: HistWindow["gammaWinner"] = null;
  let upToken: string | null = null;
  let config: string | null = null;
  const m = Array.isArray(ev) && ev[0]?.markets?.[0];
  const meta = (Array.isArray(ev) && ev[0]?.eventMetadata) || {};
  const ptb = Number.isFinite(Number(meta.priceToBeat)) && meta.priceToBeat != null ? Number(meta.priceToBeat) : null;
  const final = Number.isFinite(Number(meta.finalPrice)) && meta.finalPrice != null ? Number(meta.finalPrice) : null;
  if (m) {
    config = m.cryptoMarketConfigId ?? null;
    try {
      const outcomes = JSON.parse(m.outcomes ?? "[]") as string[];
      const prices = JSON.parse(m.outcomePrices ?? "[]").map(Number) as number[];
      const tokens = JSON.parse(m.clobTokenIds ?? "[]") as string[];
      const iUp = outcomes.findIndex((o) => o.toLowerCase() === "up");
      if (iUp >= 0) upToken = tokens[iUp] ?? null;
      if (m.closed && iUp >= 0) {
        if (prices[iUp] === 1) gammaWinner = "UP";
        else if (prices[iUp] === 0) gammaWinner = "DOWN";
      }
    } catch {
      /* leave nulls */
    }
  }

  let upPrices: Array<[number, number]> = [];
  if (upToken) {
    const ph = (await getJson(
      `https://clob.polymarket.com/prices-history?market=${upToken}&startTs=${start - 600}&endTs=${start + 360}&fidelity=1`,
    )) as { history?: Array<{ t: number; p: number }> } | null;
    upPrices = (ph?.history ?? []).map((h) => [h.t, h.p]);
  }

  const spot1s: number[] = new Array(PRE_SEC + 300).fill(NaN);
  if (Array.isArray(kl)) {
    for (const k of kl as unknown[][]) {
      const i = Math.round(Number(k[0]) / 1000) - (start - PRE_SEC);
      if (i >= 0 && i < spot1s.length) spot1s[i] = Number(k[4]);
    }
  }
  let prev = spot1s.find((x) => Number.isFinite(x)) ?? NaN;
  for (let i = 0; i < spot1s.length; i++) {
    if (Number.isFinite(spot1s[i]!)) prev = spot1s[i]!;
    else spot1s[i] = prev;
  }
  return { start, slug, open, close, completed, winner, gammaWinner, ptb, final, config, upToken, upPrices, spot1s };
}

async function main(): Promise<void> {
  const from = Math.floor(Date.parse(arg("--from")) / 1000 / 300) * 300;
  const to = Math.floor(Date.parse(arg("--to")) / 1000 / 300) * 300;
  const conc = Number(arg("--concurrency", "6"));
  mkdirSync(OUT_DIR, { recursive: true });
  const have = new Set<number>();
  if (existsSync(OUT)) {
    for (const l of readFileSync(OUT, "utf8").split("\n")) {
      if (l) have.add((JSON.parse(l) as HistWindow).start);
    }
  }
  const todo: number[] = [];
  for (let s = from; s < to; s += 300) if (!have.has(s)) todo.push(s);
  console.log(`windows to fetch: ${todo.length} (already have ${have.size})`);
  let done = 0;
  let failed = 0;
  const worker = async () => {
    while (todo.length) {
      const s = todo.shift()!;
      try {
        const w = await fetchWindow(s);
        appendFileSync(OUT, JSON.stringify(w) + "\n");
      } catch (e) {
        failed++;
        console.error(`fail ${s}: ${e instanceof Error ? e.message : e}`);
      }
      if (++done % 100 === 0) console.log(`${done} done, ${failed} failed`);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  console.log(`finished: ${done} processed, ${failed} failed`);
}

if (process.argv[1]?.endsWith("fetch-history.ts")) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

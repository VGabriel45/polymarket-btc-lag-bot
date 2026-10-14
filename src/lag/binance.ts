/**
 * Binance BTCUSDT bookTicker (mid) and trades on one combined stream, with a silence watchdog and a fallback host.
 * bookTicker carries no exchange time; trades carry event (E) and trade (T) time, which is what latency is measured on.
 */

const HOSTS = ["wss://stream.binance.com:9443", "wss://data-stream.binance.vision"];
const PATH = "/stream?streams=btcusdt@bookTicker/btcusdt@trade";
const REST = ["https://api.binance.com", "https://data-api.binance.vision"];
const SILENT_MS = 10_000;

export type BinanceMsg =
  | { kind: "ticker"; bid: number; ask: number; mid: number }
  | { kind: "trade"; price: number; eventMs: number; tradeMs: number };

export function parseBinance(raw: unknown): BinanceMsg | null {
  const o = raw as { stream?: string; data?: Record<string, unknown> } | null;
  const d = o?.data;
  if (!d || typeof o?.stream !== "string") return null;
  if (o.stream.endsWith("@bookTicker")) {
    const bid = Number(d.b), ask = Number(d.a);
    return bid > 0 && ask >= bid ? { kind: "ticker", bid, ask, mid: (bid + ask) / 2 } : null;
  }
  if (o.stream.endsWith("@trade")) {
    const price = Number(d.p), eventMs = Number(d.E), tradeMs = Number(d.T);
    return price > 0 && eventMs > 1e12 && tradeMs > 1e12 ? { kind: "trade", price, eventMs, tradeMs } : null;
  }
  return null;
}

export type BinanceHandlers = { onMsg: (m: BinanceMsg, rxMs: number) => void; onStatus: (s: string) => void };

export class BinanceFeed {
  private ws: WebSocket | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private lastMsgMs = 0;
  private host = 0;
  private stopped = true;
  reconnects = 0;

  constructor(private readonly h: BinanceHandlers, private readonly now: () => number = Date.now) {}

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog ??= setInterval(() => {
      if (this.stopped || this.now() - this.lastMsgMs < SILENT_MS) return;
      this.h.onStatus(`binance silent ${((this.now() - this.lastMsgMs) / 1000).toFixed(0)}s on ${HOSTS[this.host]}, switching host`);
      this.reconnects++;
      this.teardown();
      this.host = (this.host + 1) % HOSTS.length;
      this.connect();
    }, 1_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.teardown();
  }

  private teardown(): void {
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch { /* already closed */ }
  }

  private connect(): void {
    if (this.stopped) return;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null;
    this.lastMsgMs = this.now();
    const url = HOSTS[this.host]! + PATH;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.host = (this.host + 1) % HOSTS.length;
      this.reconnect = setTimeout(() => this.connect(), 2_000);
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => this.h.onStatus(`binance open ${HOSTS[this.host]}`));
    ws.addEventListener("message", (ev) => {
      const rxMs = this.now();
      let parsed: unknown;
      try { parsed = JSON.parse(String(ev.data)); } catch { return; }
      const m = parseBinance(parsed);
      if (!m) return;
      this.lastMsgMs = rxMs;
      this.h.onMsg(m, rxMs);
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.reconnects++;
      this.h.onStatus(`binance closed on ${HOSTS[this.host]}`);
      this.host = (this.host + 1) % HOSTS.length;
      if (!this.stopped) this.reconnect = setTimeout(() => this.connect(), 1_000);
    });
    ws.addEventListener("error", () => {
      try { ws.close(); } catch { /* ignore */ }
    });
  }
}

async function getJson(path: string): Promise<unknown> {
  let last: unknown;
  for (const base of REST) {
    try {
      const r = await fetch(base + path, { signal: AbortSignal.timeout(5_000) });
      if (r.ok) return await r.json();
      last = new Error(`HTTP ${r.status} ${base}${path}`);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** 1s kline closes for the last `seconds` seconds (oldest first), keyed by epoch second, to seed the vol window. */
export async function binanceCloses1s(seconds: number): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const rows = (await getJson(`/api/v3/klines?symbol=BTCUSDT&interval=1s&limit=${Math.min(1000, seconds)}`)) as unknown[][];
  for (const r of rows) {
    const openMs = Number(r[0]), close = Number(r[4]);
    if (openMs > 1e12 && close > 0) out.set(Math.floor(openMs / 1000), close);
  }
  return out;
}

/** serverTime - local midpoint of the round trip; positive means the local clock is behind Binance. */
export async function binanceClockOffset(now: () => number = Date.now): Promise<{ offsetMs: number; rttMs: number }> {
  let best: { offsetMs: number; rttMs: number } | null = null;
  for (let i = 0; i < 5; i++) {
    const t0 = now();
    const j = (await getJson("/api/v3/time")) as { serverTime?: number };
    const t1 = now();
    if (typeof j.serverTime !== "number") continue;
    const cand = { offsetMs: j.serverTime - (t0 + t1) / 2, rttMs: t1 - t0 };
    if (!best || cand.rttMs < best.rttMs) best = cand;
  }
  if (!best) throw new Error("binance /time gave no serverTime");
  return best;
}

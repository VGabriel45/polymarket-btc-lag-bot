/**
 * Polymarket RTDS feed for the settlement source of BTC 5m markets:
 *   crypto_prices_twap_sixty  -> Chainlink BTC/USD 60s TWAP (settlement value)
 *   crypto_prices_chainlink   -> Chainlink BTC/USD spot (what the TWAP averages)
 * Freshness is judged by the payload timestamp, and everything is cleared on disconnect.
 */

export type Print = { value: number; tsMs: number; rxMs: number };

const RTDS_URL = "wss://ws-live-data.polymarket.com";
const PING_MS = 5_000;
/** Reconnect when no price has arrived for this long (a socket can stay open but go silent). */
const SILENT_MS = 15_000;
const KEEP_SEC = 900;

/** Strict parse of one RTDS message for btc/usd. Timestamps must be epoch ms. */
export function parseRtds(raw: unknown, nowMs = Date.now()): { kind: "twap" | "spot"; print: Print } | null {
  if (raw == null || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  const topic = msg.topic;
  const kind = topic === "crypto_prices_twap_sixty" ? "twap" : topic === "crypto_prices_chainlink" ? "spot" : null;
  if (!kind) return null;
  const p = msg.payload as Record<string, unknown> | undefined;
  if (!p || String(p.symbol ?? "").toLowerCase() !== "btc/usd") return null;
  const value = typeof p.value === "number" ? p.value : Number(p.value);
  const ts = typeof p.timestamp === "number" ? p.timestamp : NaN;
  // Reject non-ms timestamps (seconds would be ~1.7e9) and absurd clock skew.
  if (!(value > 0) || !Number.isFinite(ts) || ts < 1e12 || Math.abs(ts - nowMs) > 10 * 60_000) return null;
  return { kind, print: { value, tsMs: ts, rxMs: nowMs } };
}

export class RtdsFeed {
  private ws: WebSocket | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastPrintMs = 0;
  private stopped = true;
  private twap: Print | null = null;
  private spot: Print | null = null;
  /** Chainlink spot by epoch second (last print in that second). */
  private readonly spotBySec = new Map<number, number>();
  /** TWAP60 by epoch second of its payload timestamp. */
  private readonly twapBySec = new Map<number, number>();

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog ??= setInterval(() => {
      if (this.stopped || Date.now() - this.lastPrintMs < SILENT_MS) return;
      this.teardown();
      if (this.reconnect) clearTimeout(this.reconnect);
      this.reconnect = null;
      this.connect();
    }, PING_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.teardown();
  }

  latestTwap(): Print | null {
    return this.twap;
  }

  latestSpot(): Print | null {
    return this.spot;
  }

  /** TWAP60 printed at exactly `sec` (the price to beat when sec = window start). */
  twapAtSecond(sec: number): number | null {
    return this.twapBySec.get(sec) ?? null;
  }

  /** Forward-filled 1s Chainlink spot for [fromSec, toSec); NaN where no print yet. */
  spotSeries(fromSec: number, toSec: number): number[] {
    const out: number[] = [];
    let last = NaN;
    for (let s = fromSec - 30; s < fromSec; s++) last = this.spotBySec.get(s) ?? last;
    for (let s = fromSec; s < toSec; s++) {
      last = this.spotBySec.get(s) ?? last;
      out.push(last);
    }
    return out;
  }

  /** Feed an already-parsed message (also used by tests). */
  ingest(m: { kind: "twap" | "spot"; print: Print }): void {
    const sec = Math.floor(m.print.tsMs / 1000);
    if (m.kind === "twap") {
      this.twap = m.print;
      this.twapBySec.set(sec, m.print.value);
    } else {
      this.spot = m.print;
      this.spotBySec.set(sec, m.print.value);
    }
    const cutoff = sec - KEEP_SEC;
    for (const map of [this.spotBySec, this.twapBySec]) {
      if (map.size > KEEP_SEC + 60) for (const k of map.keys()) if (k < cutoff) map.delete(k);
    }
  }

  private teardown(): void {
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    // Never serve a pre-disconnect print as current.
    this.twap = null;
    this.spot = null;
  }

  private connect(): void {
    if (this.stopped) return;
    this.lastPrintMs = Date.now();
    let ws: WebSocket;
    try {
      ws = new WebSocket(RTDS_URL);
    } catch {
      this.reconnect = setTimeout(() => this.connect(), 5_000);
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          action: "subscribe",
          subscriptions: [
            { topic: "crypto_prices_twap_sixty", type: "update", filters: JSON.stringify({ symbol: "btc/usd" }) },
            { topic: "crypto_prices_chainlink", type: "*", filters: JSON.stringify({ symbol: "btc/usd" }) },
          ],
        }),
      );
      this.ping = setInterval(() => {
        try {
          if (ws.readyState === WebSocket.OPEN) ws.send("PING");
        } catch {
          /* ignore */
        }
      }, PING_MS);
    });
    ws.addEventListener("message", (ev) => {
      const data = typeof ev.data === "string" ? ev.data : String(ev.data);
      if (!data.startsWith("{") && !data.startsWith("[")) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      for (const c of Array.isArray(parsed) ? parsed : [parsed]) {
        const m = parseRtds(c);
        if (m) {
          this.lastPrintMs = Date.now();
          this.ingest(m);
        }
      }
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.teardown();
      if (!this.stopped) this.reconnect = setTimeout(() => this.connect(), 2_000);
    });
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    });
  }
}

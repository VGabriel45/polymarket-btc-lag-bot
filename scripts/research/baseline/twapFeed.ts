/**
 * Live Chainlink 60s TWAP via Polymarket RTDS.
 * Settlement for BTC 5m up/down is vs this feed (verify on market rules).
 */

export type TwapSnap = {
  value: number;
  observedAtMs: number;
  receivedAtMs: number;
  windowSeconds: 60;
};

const RTDS_URL = "wss://ws-live-data.polymarket.com";
const PING_MS = 5_000;
const SYMBOL = "btc/usd";

function parseTwapPayload(raw: unknown): TwapSnap | null {
  if (raw == null || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  const topic = String(msg.topic ?? "");
  if (
    topic !== "crypto_prices_twap_sixty" &&
    !topic.includes("twap") &&
    msg.payload == null
  ) {
    return null;
  }
  const payload = (msg.payload ?? msg) as Record<string, unknown>;
  const symbol = String(payload.symbol ?? "").toLowerCase();
  if (symbol && symbol !== SYMBOL) return null;

  let value: number | null = null;
  if (typeof payload.value === "number" && Number.isFinite(payload.value)) {
    value = payload.value;
  } else if (typeof payload.value === "string") {
    const n = Number(payload.value);
    if (Number.isFinite(n)) value = n;
  } else if (typeof payload.full_accuracy_value === "string") {
    try {
      const bi = BigInt(payload.full_accuracy_value);
      value = Number(bi) / 1e18;
    } catch {
      value = null;
    }
  }
  if (value == null || !(value > 0)) return null;

  const observedAtMs =
    typeof payload.timestamp === "number"
      ? payload.timestamp
      : Date.now();

  return {
    value,
    observedAtMs,
    receivedAtMs: Date.now(),
    windowSeconds: 60,
  };
}

/**
 * Background TWAP-60 feed. Non-fatal: latest() returns null until first tick.
 */
export class Twap60Feed {
  private ws: WebSocket | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private snap: TwapSnap | null = null;
  private stopped = false;
  private reconnect: ReturnType<typeof setTimeout> | null = null;

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null;
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }

  latest(): TwapSnap | null {
    return this.snap;
  }

  private connect(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(RTDS_URL);
      this.ws = ws;

      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            action: "subscribe",
            subscriptions: [
              {
                topic: "crypto_prices_twap_sixty",
                type: "update",
                filters: JSON.stringify({ symbol: SYMBOL }),
              },
            ],
          }),
        );
        if (this.ping) clearInterval(this.ping);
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
        if (data === "PONG" || data === "pong") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        // RTDS may batch or wrap
        const candidates = Array.isArray(parsed) ? parsed : [parsed];
        for (const c of candidates) {
          const snap = parseTwapPayload(c);
          if (snap) this.snap = snap;
        }
      });

      ws.addEventListener("close", () => {
        if (this.ping) clearInterval(this.ping);
        this.ping = null;
        this.ws = null;
        if (!this.stopped) {
          this.reconnect = setTimeout(() => this.connect(), 2_000);
        }
      });

      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      });
    } catch {
      if (!this.stopped) {
        this.reconnect = setTimeout(() => this.connect(), 5_000);
      }
    }
  }
}

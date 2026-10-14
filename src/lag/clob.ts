/**
 * Polymarket CLOB market channel: wire parsing, the per-token book registry, and a reconnecting socket with a
 * silence watchdog. Books are cleared on disconnect so a pre-disconnect book is never served as current.
 */
import { BookTape, TokenBook, type BookState, type Level } from "./book.js";

const CLOB_WS = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const PING_MS = 10_000;
const SILENT_MS = 15_000;

export type ClobEvent =
  | { kind: "book"; assetId: string; exMs: number | null; bids: Level[]; asks: Level[] }
  | { kind: "change"; assetId: string; exMs: number | null; side: "bids" | "asks"; price: number; size: number }
  | { kind: "tick"; assetId: string; tick: number }
  | { kind: "trade"; assetId: string; exMs: number | null; price: number; size: number; side: string };

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const ms = (v: unknown): number | null => {
  const n = num(v);
  return Number.isFinite(n) && n > 1e12 ? n : null;
};
const levels = (raw: unknown): Level[] =>
  Array.isArray(raw)
    ? raw.flatMap((l) => {
        const price = num((l as { price?: unknown }).price), size = num((l as { size?: unknown }).size);
        return price > 0 && price < 1 && size >= 0 ? [{ price, size }] : [];
      })
    : [];

/** One socket frame (object or array) to typed events; unknown or malformed parts are dropped. */
export function parseClob(raw: unknown): ClobEvent[] {
  const out: ClobEvent[] = [];
  for (const m of Array.isArray(raw) ? raw : [raw]) {
    if (m == null || typeof m !== "object") continue;
    const o = m as Record<string, unknown>;
    const assetId = typeof o.asset_id === "string" ? o.asset_id : "";
    const exMs = ms(o.timestamp);
    // Snapshots on the initial subscribe arrive without event_type.
    const type = o.event_type ?? (Array.isArray(o.bids) && Array.isArray(o.asks) ? "book" : undefined);
    if (type === "book" && assetId) out.push({ kind: "book", assetId, exMs, bids: levels(o.bids), asks: levels(o.asks) });
    else if (type === "price_change" && Array.isArray(o.price_changes)) {
      for (const c of o.price_changes as Record<string, unknown>[]) {
        const price = num(c.price), size = num(c.size);
        const side = c.side === "BUY" ? "bids" : c.side === "SELL" ? "asks" : null;
        if (typeof c.asset_id === "string" && side && price > 0 && price < 1 && size >= 0)
          out.push({ kind: "change", assetId: c.asset_id, exMs, side, price, size });
      }
    } else if (type === "tick_size_change" && assetId) {
      const tick = num(o.new_tick_size);
      if (tick > 0 && tick < 1) out.push({ kind: "tick", assetId, tick });
    } else if (type === "last_trade_price" && assetId) {
      const price = num(o.price), size = num(o.size);
      if (price > 0 && price < 1) out.push({ kind: "trade", assetId, exMs, price, size, side: String(o.side ?? "") });
    }
  }
  return out;
}

const TAPE_KEEP_MS = 45_000;

/** Books and tapes for every subscribed token. */
export class Books {
  private readonly byAsset = new Map<string, { book: TokenBook; tape: BookTape }>();

  private entry(assetId: string) {
    let e = this.byAsset.get(assetId);
    if (!e) this.byAsset.set(assetId, (e = { book: new TokenBook(), tape: new BookTape() }));
    return e;
  }

  /**
   * Apply one frame's events; returns the new state of each token the frame touched. A frame's deltas for one
   * token become a single version, so the tape never holds a half-applied frame.
   */
  apply(events: ClobEvent[], rxMs: number): Map<string, BookState> {
    const touched = new Map<string, number | null>();
    for (const ev of events) {
      if (ev.kind === "trade") continue;
      const e = this.entry(ev.assetId);
      if (ev.kind === "tick") { e.book.tick = ev.tick; continue; }
      if (ev.kind === "book") e.book.snapshot(ev.bids, ev.asks);
      else e.book.change(ev.side, ev.price, ev.size);
      touched.set(ev.assetId, ev.exMs);
    }
    const out = new Map<string, BookState>();
    for (const [id, exMs] of touched) {
      const e = this.byAsset.get(id)!;
      const s = e.book.state(rxMs, exMs);
      e.tape.push(s);
      out.set(id, s);
      e.tape.prune(rxMs - TAPE_KEEP_MS);
    }
    return out;
  }

  /** Disconnect: every book becomes empty from rxMs on. */
  clearAll(rxMs: number): void {
    for (const e of this.byAsset.values()) {
      e.book.clear();
      e.tape.push(e.book.state(rxMs, null));
    }
  }

  forget(assetId: string): void {
    this.byAsset.delete(assetId);
  }

  latest(assetId: string): BookState | null {
    return this.byAsset.get(assetId)?.tape.latest() ?? null;
  }

  at(assetId: string, tMs: number): BookState | null {
    return this.byAsset.get(assetId)?.tape.at(tMs) ?? null;
  }

  tick(assetId: string): number {
    return this.byAsset.get(assetId)?.book.tick ?? 0.01;
  }
}

export type ClobHandlers = {
  onEvents: (events: ClobEvent[], rxMs: number) => void;
  onDisconnect: (rxMs: number) => void;
  onStatus: (s: string) => void;
};

export class ClobFeed {
  private ws: WebSocket | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private lastMsgMs = 0;
  private stopped = true;
  private readonly assets = new Set<string>();
  reconnects = 0;

  constructor(private readonly h: ClobHandlers, private readonly now: () => number = Date.now) {}

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog ??= setInterval(() => {
      if (this.stopped || this.now() - this.lastMsgMs < SILENT_MS) return;
      this.h.onStatus(`clob silent ${((this.now() - this.lastMsgMs) / 1000).toFixed(0)}s, reconnecting`);
      this.restart();
    }, 1_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.teardown();
  }

  subscribe(ids: string[]): void {
    const fresh = ids.filter((id) => !this.assets.has(id));
    if (!fresh.length) return;
    for (const id of fresh) this.assets.add(id);
    this.send({ assets_ids: fresh, operation: "subscribe", custom_feature_enabled: true });
  }

  unsubscribe(ids: string[]): void {
    const gone = ids.filter((id) => this.assets.delete(id));
    if (gone.length) this.send({ assets_ids: gone, operation: "unsubscribe" });
  }

  ageMs(): number {
    return this.now() - this.lastMsgMs;
  }

  private send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private restart(): void {
    this.reconnects++;
    this.teardown();
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null;
    this.connect();
  }

  private teardown(): void {
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch { /* already closed */ }
    if (ws) this.h.onDisconnect(this.now());
  }

  private connect(): void {
    if (this.stopped) return;
    this.lastMsgMs = this.now();
    let ws: WebSocket;
    try {
      ws = new WebSocket(CLOB_WS);
    } catch {
      this.reconnect = setTimeout(() => this.connect(), 3_000);
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.h.onStatus(`clob open (${this.assets.size} assets)`);
      ws.send(JSON.stringify({ assets_ids: [...this.assets], type: "market", custom_feature_enabled: true }));
      this.ping = setInterval(() => {
        try { if (ws.readyState === WebSocket.OPEN) ws.send("PING"); } catch { /* closing */ }
      }, PING_MS);
    });
    ws.addEventListener("message", (ev) => {
      const rxMs = this.now();
      this.lastMsgMs = rxMs;
      const data = typeof ev.data === "string" ? ev.data : String(ev.data);
      if (!data.startsWith("{") && !data.startsWith("[")) return;
      let parsed: unknown;
      try { parsed = JSON.parse(data); } catch { return; }
      const events = parseClob(parsed);
      if (events.length) this.h.onEvents(events, rxMs);
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.h.onStatus("clob closed");
      this.teardown();
      this.reconnects++;
      if (!this.stopped) this.reconnect = setTimeout(() => this.connect(), 2_000);
    });
    ws.addEventListener("error", () => {
      try { ws.close(); } catch { /* ignore */ }
    });
  }
}

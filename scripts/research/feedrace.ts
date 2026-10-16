/**
 * Which Bitcoin price feed moves first, and which best predicts the Chainlink price that settles the windows?
 * Records best bid/ask mids from several exchanges next to Chainlink's RTDS prints. Paper research only: no orders.
 *
 *   npx tsx scripts/research/feedrace.ts --out data/feedrace [--hours 6]
 *
 * Writes <out>/ticks-<start>.jsonl: [feed, rxMs, mid] whenever a feed's mid changes, and ["cl", rxMs, tsMs, value]
 * for every Chainlink print. Analyse with scripts/research/feedrace-report.ts.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { TappedRtds } from "../../src/lag/chainlink.js";

const argv = process.argv.slice(2);
const opt = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1]! : d);
const OUT = opt("--out", "data/feedrace");
const HOURS = Number(opt("--hours", "6"));
mkdirSync(OUT, { recursive: true });
const file = `${OUT}/ticks-${new Date().toISOString().slice(0, 16).replace(/[:]/g, "")}.jsonl`;

type Feed = {
  name: string; url: string; subscribe?: unknown; ping?: { everyMs: number; msg: string };
  mid: (m: any) => number | null;
};
const num = (x: unknown) => (x == null ? NaN : Number(x));
const midOf = (b: unknown, a: unknown) => { const x = num(b), y = num(a); return x > 0 && y > 0 ? (x + y) / 2 : null; };

const FEEDS: Feed[] = [
  { name: "bn_spot", url: "wss://stream.binance.com:9443/ws/btcusdt@bookTicker", mid: (m) => midOf(m.b, m.a) },
  { name: "bn_fut", url: "wss://fstream.binance.com/ws/btcusdt@bookTicker", mid: (m) => midOf(m.b, m.a) },
  {
    name: "coinbase", url: "wss://ws-feed.exchange.coinbase.com",
    subscribe: { type: "subscribe", product_ids: ["BTC-USD"], channels: ["ticker"] },
    mid: (m) => (m.type === "ticker" ? midOf(m.best_bid, m.best_ask) : null),
  },
  {
    name: "okx", url: "wss://ws.okx.com:8443/ws/v5/public",
    subscribe: { op: "subscribe", args: [{ channel: "bbo-tbt", instId: "BTC-USDT" }] }, ping: { everyMs: 20_000, msg: "ping" },
    mid: (m) => (m.data?.[0] ? midOf(m.data[0].bids?.[0]?.[0], m.data[0].asks?.[0]?.[0]) : null),
  },
  {
    name: "bybit", url: "wss://stream.bybit.com/v5/public/spot",
    subscribe: { op: "subscribe", args: ["orderbook.1.BTCUSDT"] }, ping: { everyMs: 20_000, msg: JSON.stringify({ op: "ping" }) },
    mid: (m) => (m.data ? midOf(m.data.b?.[0]?.[0], m.data.a?.[0]?.[0]) : null),
  },
  {
    name: "kraken", url: "wss://ws.kraken.com/v2",
    subscribe: { method: "subscribe", params: { channel: "ticker", symbol: ["BTC/USD"], event_trigger: "bbo" } },
    mid: (m) => (m.channel === "ticker" && m.data?.[0] ? midOf(m.data[0].bid, m.data[0].ask) : null),
  },
];

let buf: string[] = [];
const counts: Record<string, number> = {};
const write = (row: unknown[]) => { buf.push(JSON.stringify(row)); counts[row[0] as string] = (counts[row[0] as string] ?? 0) + 1; };
setInterval(() => { if (buf.length) { appendFileSync(file, buf.join("\n") + "\n"); buf = []; } }, 1_000);

function run(f: Feed): void {
  let last: number | null = null, lastMsg = Date.now(), ping: ReturnType<typeof setInterval> | null = null;
  const open = () => {
    const ws = new WebSocket(f.url);
    ws.onopen = () => {
      console.log(`${f.name} open`);
      if (f.subscribe) ws.send(JSON.stringify(f.subscribe));
      if (f.ping) ping = setInterval(() => { try { ws.send(f.ping!.msg); } catch { /* reconnecting */ } }, f.ping.everyMs);
    };
    ws.onmessage = (e) => {
      const rx = Date.now();
      lastMsg = rx;
      let m: unknown;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      const mid = f.mid(m);
      if (mid == null || mid === last) return;
      last = mid;
      write([f.name, rx, mid]);
    };
    ws.onclose = () => { if (ping) clearInterval(ping); ping = null; console.log(`${f.name} closed, reconnecting`); setTimeout(open, 2_000); };
    ws.onerror = () => { try { ws.close(); } catch { /* closing */ } };
    const watchdog = setInterval(() => {
      if (Date.now() - lastMsg > 30_000) { clearInterval(watchdog); lastMsg = Date.now(); try { ws.close(); } catch { /* closing */ } }
    }, 5_000);
  };
  open();
}

for (const f of FEEDS) run(f);
const rtds = new TappedRtds((kind, p) => { if (kind === "spot") write(["cl", p.rxMs, p.tsMs, p.value]); });
rtds.start();
setInterval(() => console.log(`counts ${JSON.stringify(counts)}`), 60_000);
setTimeout(() => { appendFileSync(file, buf.join("\n") + (buf.length ? "\n" : "")); console.log(`done ${JSON.stringify(counts)}`); process.exit(0); }, HOURS * 3_600_000);
console.log(`recording to ${file} for ${HOURS}h`);

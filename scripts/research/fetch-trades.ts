/**
 * Public taker trade prints (data-api.polymarket.com/trades, takerOnly) for each
 * 5m window, used to reconstruct the executable ask/bid at decision time.
 * Usage: tsx scripts/research/fetch-trades.ts --from ISO --to ISO [--concurrency 4]
 * Appends {start, trades:[[ts, outcome(0=Up,1=Down), side(1=BUY,-1=SELL), price, size]]}
 * to data/history/trades*.jsonl (HIST_OUT overrides the file).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";

const OUT = process.env.HIST_OUT ?? "data/history/trades.jsonl";
export type WindowTrades = { start: number; conditionId: string | null; trades: Array<[number, 0 | 1, 1 | -1, number, number]> };

function arg(n: string, d?: string): string {
  const i = process.argv.indexOf(n);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]!;
  if (d != null) return d;
  throw new Error(`missing ${n}`);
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
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function fetchTrades(start: number): Promise<WindowTrades> {
  const ev = (await getJson(`https://gamma-api.polymarket.com/events?slug=btc-updown-5m-${start}`)) as Array<{ markets?: Array<{ conditionId?: string }> }> | null;
  const cid = ev?.[0]?.markets?.[0]?.conditionId ?? null;
  const trades: WindowTrades["trades"] = [];
  if (!cid) return { start, conditionId: null, trades };
  for (let off = 0; off < 10_000; off += 1000) {
    const page = (await getJson(`https://data-api.polymarket.com/trades?market=${cid}&limit=1000&offset=${off}&takerOnly=true`)) as Array<Record<string, unknown>> | null;
    if (!Array.isArray(page) || page.length === 0) break;
    let oldest = Infinity;
    for (const t of page) {
      const ts = Number(t.timestamp);
      oldest = Math.min(oldest, ts);
      if (ts < start - 60 || ts > start + 300) continue;
      trades.push([ts, Number(t.outcomeIndex) === 0 ? 0 : 1, String(t.side) === "BUY" ? 1 : -1, Number(t.price), Number(t.size)]);
    }
    if (oldest < start - 60 || page.length < 1000) break;
  }
  trades.sort((a, b) => a[0] - b[0]);
  return { start, conditionId: cid, trades };
}

async function main(): Promise<void> {
  const from = Math.floor(Date.parse(arg("--from")) / 300_000) * 300;
  const to = Math.floor(Date.parse(arg("--to")) / 300_000) * 300;
  const conc = Number(arg("--concurrency", "4"));
  mkdirSync("data/history", { recursive: true });
  const have = new Set<number>();
  if (existsSync(OUT)) for (const l of readFileSync(OUT, "utf8").split("\n")) if (l) have.add((JSON.parse(l) as WindowTrades).start);
  const todo: number[] = [];
  for (let s = from; s < to; s += 300) if (!have.has(s)) todo.push(s);
  console.log(`windows to fetch: ${todo.length}`);
  let done = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (todo.length) {
      const s = todo.shift()!;
      try { appendFileSync(OUT, JSON.stringify(await fetchTrades(s)) + "\n"); }
      catch (e) { console.error(`fail ${s}: ${e instanceof Error ? e.message : e}`); }
      if (++done % 100 === 0) console.log(`${done} done`);
    }
  }));
  console.log(`finished ${done}`);
}

if (process.argv[1]?.endsWith("fetch-trades.ts")) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

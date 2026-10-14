/**
 * One row per 5m window the bot saw, built from its own logs plus the Gamma outcome: why it skipped, how many
 * lots it opened, sold early and held to settlement, and the PnL split between early closes and settlement.
 *
 *   npm run windows                 # reads data/paper/
 *   npm run windows -- data/other   # another PNL_PATH directory
 *   npm run windows -- data/other --offline   # outcomes from outcomes.json only, no Gamma calls
 *
 * Writes <dir>/windows.csv and <dir>/windows.jsonl; Gamma outcomes are cached in <dir>/outcomes.json.
 * Log lines from the single-position format (no plan / no lotId) are ignored.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type Side = "UP" | "DOWN";
type Decision = {
  at: string;
  slug: string | null;
  secondsRemaining: number | null;
  plan: { reason: { code: string }; evBuy: Record<Side, number | null> | null };
  beat: number | null;
  beatSource: string | null;
};
type Trade = {
  kind: "entry" | "exit" | "settle";
  at: string;
  lotId: string;
  slug: string;
  side: Side;
  shares: number;
  price: number;
  feeUsd: number;
  pnlUsd?: number;
  winner?: Side;
  context: { fairPUp: number; midUp: number; pFinalUp: number; ev: number; state?: { market?: { secs_remaining?: number } } } | null;
};
type Outcome = { winner: Side | null; priceToBeat: number | null; finalPrice: number | null };

const dir = resolve(process.argv[2] ?? "data/paper");
const offline = process.argv.includes("--offline");
/** Line by line from a Buffer: a long sim's decision log is larger than the longest string V8 allows. */
const readJsonl = <T>(name: string, keep: (row: T) => T = (r) => r): T[] => {
  const p = `${dir}/${name}`;
  if (!existsSync(p)) return [];
  const buf = readFileSync(p);
  const out: T[] = [];
  for (let at = 0; at < buf.length; ) {
    const nl = buf.indexOf(10, at);
    const end = nl < 0 ? buf.length : nl;
    try {
      if (end > at) out.push(keep(JSON.parse(buf.toString("utf8", at, end)) as T));
    } catch {
      // skip corrupt lines
    }
    at = end + 1;
  }
  return out;
};

const decisions = readJsonl<Decision>("decisions-v2.jsonl", (d) => ({
  at: d.at, slug: d.slug, secondsRemaining: d.secondsRemaining, beat: d.beat, beatSource: d.beatSource,
  plan: d.plan && { reason: { code: d.plan.reason.code }, evBuy: d.plan.evBuy },
})).filter((d) => d.slug && d.plan);
const trades = readJsonl<Trade>("trades-v2.jsonl").filter((t) => t.lotId);
if (!decisions.length) throw new Error(`no lot-model rows in ${dir}/decisions-v2.jsonl`);

const cachePath = `${dir}/outcomes.json`;
const cache: Record<string, Outcome> = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};

async function outcome(slug: string): Promise<Outcome> {
  if (cache[slug]?.winner) return cache[slug]!;
  const none = { winner: null, priceToBeat: null, finalPrice: null };
  if (offline) return none;
  try {
    const r = await fetch(`https://gamma-api.polymarket.com/events?slug=${slug}`);
    const e = ((await r.json()) as any[])[0];
    const m = e?.markets?.[0];
    if (!m) return none;
    const names = (JSON.parse(m.outcomes ?? "[]") as string[]).map((s) => s.toUpperCase());
    const prices = (JSON.parse(m.outcomePrices ?? "[]") as string[]).map(Number);
    const up = prices[names.indexOf("UP")], down = prices[names.indexOf("DOWN")];
    const winner: Side | null = up >= 0.99 && down <= 0.01 ? "UP" : down >= 0.99 && up <= 0.01 ? "DOWN" : null;
    const o = { winner, priceToBeat: e.eventMetadata?.priceToBeat ?? null, finalPrice: e.eventMetadata?.finalPrice ?? null };
    cache[slug] = o;
    return o;
  } catch {
    return none;
  }
}

const bySlug = new Map<string, Decision[]>();
for (const d of decisions) bySlug.set(d.slug!, [...(bySlug.get(d.slug!) ?? []), d]);
const sum = (ts: Trade[], f: (t: Trade) => number) => ts.reduce((s, t) => s + f(t), 0);
const r4 = (v: number) => +v.toFixed(4);

const nowSec = Date.now() / 1000;
const rows: Record<string, unknown>[] = [];
for (const [slug, ds] of [...bySlug].sort((a, b) => a[0].localeCompare(b[0]))) {
  const start = Number(slug.split("-").pop());
  const finished = start + 300 < nowSec;
  const reasons: Record<string, number> = {};
  let best: { ev: number; side: Side; secsLeft: number | null } | null = null;
  for (const d of ds) {
    reasons[d.plan.reason.code] = (reasons[d.plan.reason.code] ?? 0) + 1;
    for (const side of ["UP", "DOWN"] as const) {
      const ev = d.plan.evBuy?.[side];
      if (ev != null && (!best || ev > best.ev)) best = { ev, side, secsLeft: d.secondsRemaining };
    }
  }
  const priced = ds.find((d) => d.beat != null);
  const mine = trades.filter((t) => t.slug === slug);
  const entries = mine.filter((t) => t.kind === "entry");
  const exits = mine.filter((t) => t.kind === "exit");
  const settles = mine.filter((t) => t.kind === "settle");
  const o = finished ? await outcome(slug) : { winner: null, priceToBeat: null, finalPrice: null };
  const winner = settles[0]?.winner ?? o.winner;
  const closePnl = sum(exits, (t) => t.pnlUsd ?? 0);
  const settlePnl = sum(settles, (t) => t.pnlUsd ?? 0);
  const soldOut = (e: Trade) => sum(exits.filter((x) => x.lotId === e.lotId), (x) => x.shares) >= e.shares - 1e-9;
  const unresolved = entries.filter((e) => !settles.some((s) => s.lotId === e.lotId) && !soldOut(e)).length;
  const nonTimeReasons = Object.entries(reasons).filter(([k]) => k !== "OUT_OF_TIME_RANGE" || Object.keys(reasons).length === 1);
  rows.push({
    window_start: new Date(start * 1000).toISOString(),
    slug,
    status: !finished ? "in_progress" : unresolved > 0 || !winner ? "awaiting_resolution" : "resolved",
    ticks: ds.length,
    joined_secs_left: ds[0]!.secondsRemaining,
    beat: priced?.beat ?? null,
    beat_source: priced?.beatSource ?? null,
    gamma_price_to_beat: o.priceToBeat,
    beat_error_usd: priced?.beat != null && o.priceToBeat != null ? +(priced.beat - o.priceToBeat).toFixed(2) : null,
    final_twap: o.finalPrice,
    winner,
    entries: entries.length,
    exits: exits.length,
    settled_lots: settles.length,
    sides: [...new Set(entries.map((t) => t.side))].join("+") || null,
    first_entry_at: entries[0]?.at ?? null,
    first_entry_secs_left: entries[0]?.context?.state?.market?.secs_remaining ?? null,
    spent_usd: entries.length ? r4(sum(entries, (t) => t.shares * t.price + t.feeUsd)) : null,
    fees_usd: mine.length ? r4(sum(mine, (t) => t.feeUsd)) : null,
    main_skip_reason: entries.length ? null : nonTimeReasons.sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    reason_counts: JSON.stringify(reasons),
    best_ev_buy: best ? r4(best.ev) : null,
    best_ev_side: best?.side ?? null,
    best_ev_secs_left: best?.secsLeft ?? null,
    settled_won: settles.length ? settles.filter((t) => t.side === t.winner).length : null,
    close_pnl_usd: exits.length ? r4(closePnl) : null,
    settle_pnl_usd: settles.length ? r4(settlePnl) : null,
    total_pnl_usd: exits.length || settles.length ? r4(closePnl + settlePnl) : null,
  });
}
writeFileSync(cachePath, JSON.stringify(cache, null, 1));

const cols = Object.keys(rows[0]!);
const cell = (v: unknown) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
writeFileSync(`${dir}/windows.csv`, [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n");
writeFileSync(`${dir}/windows.jsonl`, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

const n = (r: Record<string, unknown>, k: string) => (r[k] as number | null) ?? 0;
const traded = rows.filter((r) => n(r, "entries") > 0);
const total = (k: string) => rows.reduce((s, r) => s + n(r, k), 0);
const pnl = total("total_pnl_usd"), staked = total("spent_usd");
const skips: Record<string, number> = {};
for (const r of rows) if (!n(r, "entries") && r.status !== "in_progress") skips[r.main_skip_reason as string] = (skips[r.main_skip_reason as string] ?? 0) + 1;
const signed = (v: number) => `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`;
console.log(`windows seen ${rows.length} · priced ${rows.filter((r) => r.beat != null).length} · traded ${traded.length}`);
console.log(`lots: ${total("entries")} entries · ${total("exits")} early exits · ${total("settled_lots")} settled (${total("settled_won")} won)`);
console.log(`PnL: closes ${signed(total("close_pnl_usd"))} · settlement ${signed(total("settle_pnl_usd"))} · total ${signed(pnl)} on $${staked.toFixed(2)} staked (${staked ? ((pnl / staked) * 100).toFixed(1) : "0"}%)`);
for (const s of ["UP", "DOWN"] as const) {
  const t = trades.filter((x) => x.side === s && x.kind !== "entry");
  if (t.length) console.log(`  ${s}: ${t.filter((x) => x.kind === "exit").length} exits, ${t.filter((x) => x.kind === "settle").length} settled, ${signed(sum(t, (x) => x.pnlUsd ?? 0))}`);
}
const bestRow = rows.reduce<Record<string, unknown> | null>((a, r) => (r.best_ev_buy != null && (!a || n(r, "best_ev_buy") > n(a, "best_ev_buy")) ? r : a), null);
if (bestRow) console.log(`best edge: ${bestRow.best_ev_side} evBuy ${bestRow.best_ev_buy} in ${bestRow.slug} (${bestRow.best_ev_secs_left}s left)`);
console.log(`skipped windows by main reason: ${JSON.stringify(skips)}`);
console.log(`wrote ${dir}/windows.csv and windows.jsonl`);

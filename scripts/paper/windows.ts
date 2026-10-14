/**
 * One row per 5m window the bot saw, built from its own logs plus the Gamma outcome:
 * what it decided (and why it skipped), what it bought, how the window resolved, and the PnL.
 *
 *   npm run windows                 # reads data/paper/
 *   npm run windows -- data/other   # another PNL_PATH directory
 *
 * Writes <dir>/windows.csv and <dir>/windows.jsonl; Gamma outcomes are cached in <dir>/outcomes.json.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type Side = "UP" | "DOWN";
type Decision = {
  at: string;
  slug: string | null;
  secondsRemaining: number | null;
  action: { kind: string; side?: Side; evPerShare?: number; reason?: { code: string; side?: Side; pFinal?: number; need?: number } };
  fairPUp: number | null;
  midUp: number | null;
  pFinalUp: number | null;
  beat: number | null;
  beatSource: string | null;
};
type Trade = {
  kind: "entry" | "settle";
  at: string;
  slug: string;
  side: Side;
  size: number;
  entryPrice: number;
  feeUsd: number;
  winner?: Side;
  pnlUsd?: number;
  context?: { fairPUp: number; midUp: number; pFinalUp: number; state?: { market?: { secs_remaining?: number } } };
};
type Outcome = { winner: Side | null; priceToBeat: number | null; finalPrice: number | null };

const dir = resolve(process.argv[2] ?? "data/paper");
const readJsonl = <T>(name: string): T[] => {
  const p = `${dir}/${name}`;
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as T];
    } catch {
      return [];
    }
  });
};

const decisions = readJsonl<Decision>("decisions-v2.jsonl").filter((d) => d.slug);
const trades = readJsonl<Trade>("trades-v2.jsonl");
if (!decisions.length) throw new Error(`no decisions-v2.jsonl in ${dir}`);

const cachePath = `${dir}/outcomes.json`;
const cache: Record<string, Outcome> = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};

async function outcome(slug: string): Promise<Outcome> {
  if (cache[slug]?.winner) return cache[slug]!;
  const none = { winner: null, priceToBeat: null, finalPrice: null };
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

const nowSec = Date.now() / 1000;
const rows: Record<string, unknown>[] = [];
for (const [slug, ds] of [...bySlug].sort((a, b) => a[0].localeCompare(b[0]))) {
  const start = Number(slug.split("-").pop());
  const finished = start + 300 < nowSec;
  const reasons: Record<string, number> = {};
  let best: { edge: number; side: Side | undefined; secsLeft: number | null } | null = null;
  for (const d of ds) {
    const code = d.action.kind === "ABSTAIN" ? d.action.reason?.code ?? "ABSTAIN" : d.action.kind;
    reasons[code] = (reasons[code] ?? 0) + 1;
    const r = d.action.reason;
    const edge = d.action.kind === "ENTER" ? d.action.evPerShare! : r?.code === "NO_EDGE" ? r.pFinal! - r.need! : null;
    if (edge != null && (!best || edge > best.edge)) best = { edge, side: d.action.side ?? r?.side, secsLeft: d.secondsRemaining };
  }
  const priced = ds.find((d) => d.beat != null);
  const entry = trades.find((t) => t.kind === "entry" && t.slug === slug);
  const settle = trades.find((t) => t.kind === "settle" && t.slug === slug);
  const o = finished ? await outcome(slug) : { winner: null, priceToBeat: null, finalPrice: null };
  const winner = settle?.winner ?? o.winner;
  const pnl = settle?.pnlUsd ?? null;
  rows.push({
    window_start: new Date(start * 1000).toISOString(),
    slug,
    status: !finished ? "in_progress" : winner ? "resolved" : "awaiting_resolution",
    ticks: ds.length,
    joined_secs_left: ds[0]!.secondsRemaining,
    beat: priced?.beat ?? null,
    beat_source: priced?.beatSource ?? null,
    gamma_price_to_beat: o.priceToBeat,
    beat_error_usd: priced?.beat != null && o.priceToBeat != null ? +(priced.beat - o.priceToBeat).toFixed(2) : null,
    final_twap: o.finalPrice,
    winner,
    decision: entry ? `BUY_${entry.side}` : "SKIP",
    main_skip_reason: entry ? null : Object.entries(reasons).filter(([k]) => k !== "OUT_OF_TIME_RANGE" || Object.keys(reasons).length === 1).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    reason_counts: JSON.stringify(reasons),
    best_edge_vs_margin: best ? +best.edge.toFixed(4) : null,
    best_edge_side: best?.side ?? null,
    best_edge_secs_left: best?.secsLeft ?? null,
    entry_at: entry?.at ?? null,
    entry_secs_left: entry?.context?.state?.market?.secs_remaining ?? null,
    entry_side: entry?.side ?? null,
    entry_price: entry?.entryPrice ?? null,
    shares: entry?.size ?? null,
    cost_usd: entry ? +(entry.size * entry.entryPrice).toFixed(4) : null,
    fee_usd: entry ? +entry.feeUsd.toFixed(4) : null,
    fair_p_up: entry?.context?.fairPUp ?? null,
    mid_up: entry?.context?.midUp ?? null,
    p_final_up: entry?.context?.pFinalUp ?? null,
    won: entry && winner ? entry.side === winner : null,
    pnl_usd: pnl != null ? +pnl.toFixed(4) : null,
  });
}
writeFileSync(cachePath, JSON.stringify(cache, null, 1));

const cols = Object.keys(rows[0]!);
const cell = (v: unknown) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
writeFileSync(`${dir}/windows.csv`, [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n");
writeFileSync(`${dir}/windows.jsonl`, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

const traded = rows.filter((r) => r.decision !== "SKIP");
const settled = traded.filter((r) => r.pnl_usd != null);
const won = settled.filter((r) => r.won).length;
const pnl = settled.reduce((s, r) => s + (r.pnl_usd as number), 0);
const cost = settled.reduce((s, r) => s + (r.cost_usd as number) + (r.fee_usd as number), 0);
const skips: Record<string, number> = {};
for (const r of rows) if (r.decision === "SKIP" && r.status !== "in_progress") skips[r.main_skip_reason as string] = (skips[r.main_skip_reason as string] ?? 0) + 1;
console.log(`windows seen ${rows.length} · priced ${rows.filter((r) => r.beat != null).length} · traded ${traded.length} · settled ${settled.length}`);
console.log(`won ${won}/${settled.length} · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} on $${cost.toFixed(2)} staked (${cost ? ((pnl / cost) * 100).toFixed(1) : "0"}%)`);
for (const s of ["UP", "DOWN"] as const) {
  const t = settled.filter((r) => r.entry_side === s);
  if (t.length) console.log(`  ${s}: ${t.filter((r) => r.won).length}/${t.length} won, ${t.reduce((a, r) => a + (r.pnl_usd as number), 0).toFixed(2)} USD`);
}
console.log(`skipped windows by main reason: ${JSON.stringify(skips)}`);
console.log(`wrote ${dir}/windows.csv and windows.jsonl`);

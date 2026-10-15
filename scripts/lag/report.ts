/**
 * Summary of a lag paper run.   npm run lag:report [-- --dir data/lag-paper]
 *
 * Signals, fills, misses, settled PnL with 95% CIs, PnL by time left and by gap, the 250ms vs 1s vs 3s fill
 * comparison held to the Gamma outcome, the measured lag (book-mid change after a gap, by gap bucket, from the
 * signals and from the 1s tick rows), and feed latencies.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createReadStream } from "node:fs";

import { speedSummary } from "../../src/lag/speed.js";

const argv = process.argv.slice(2);
const DIR = resolve(argv.includes("--dir") ? argv[argv.indexOf("--dir") + 1]! : process.env.LAG_OUT || "data/lag-paper");

type Fill =
  | { status: "FILLED"; shares: number; avgPrice: number; costUsd: number; feeUsd: number; partial: boolean }
  | { status: "MISSED"; reason: string };
type Priced = { fill: Fill; book: { ask: number | null; bid: number | null }; arrivalMs: number };
type Signal = {
  id: string; slug: string; side: "UP" | "DOWN"; decidedAtMs: number; secondsLeft: number; gap: number; upMid: number;
  decisionAsk: number; limit: number; latencyMs: number; fill?: Priced; shadow: Record<string, Priced>;
  followUpMid: Record<string, number | null>; complete: boolean; ages: { binanceMs: number; chainlinkMs: number; bookMs: number | null };
};
type Ledger = { id: string; slug: string; side: string; shares: number; avgPrice: number; costUsd: number; pnlUsd: number; pnlPerShare: number; winner: string };
type Outcome = { slug: string; winner: "UP" | "DOWN" };

const jsonl = <T>(f: string): T[] =>
  existsSync(join(DIR, f))
    ? readFileSync(join(DIR, f), "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as T] : []; } catch { return []; } })
    : [];

const signals = jsonl<Signal>("signals.jsonl");
const ledger = jsonl<Ledger>("ledger.jsonl");
const winner = new Map(jsonl<Outcome>("outcomes.jsonl").map((o) => [o.slug, o.winner]));

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const ci = (a: number[]) => {
  if (a.length < 2) return a.length ? `${a[0]!.toFixed(4)} (n=1)` : "-";
  const m = mean(a), sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)), se = sd / Math.sqrt(a.length);
  return `${m.toFixed(4)} [95% ${(m - 1.96 * se).toFixed(4)}, ${(m + 1.96 * se).toFixed(4)}] n=${a.length}`;
};
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "-");
const bucketOf = (x: number, edges: number[]) => edges.findIndex((e, i) => x >= e && x < edges[i + 1]!);
const label = (edges: number[], i: number) => `[${edges[i]}, ${edges[i + 1]})`;

console.log(`lag paper report: ${DIR}`);
const filled = signals.filter((s) => s.fill?.fill.status === "FILLED");
const missed = signals.filter((s) => s.fill?.fill.status === "MISSED");
const missReasons: Record<string, number> = {};
for (const s of missed) if (s.fill?.fill.status === "MISSED") missReasons[s.fill.fill.reason] = (missReasons[s.fill.fill.reason] ?? 0) + 1;
console.log(`\nsignals ${signals.length} (incomplete ${signals.filter((s) => !s.complete).length}), windows with a signal ${new Set(signals.map((s) => s.slug)).size}`);
console.log(`filled ${filled.length} (${pct(filled.length, signals.length)}), partial ${filled.filter((s) => s.fill?.fill.status === "FILLED" && s.fill.fill.partial).length}, missed ${missed.length} ${JSON.stringify(missReasons)}`);
console.log(`sides UP ${signals.filter((s) => s.side === "UP").length} DOWN ${signals.filter((s) => s.side === "DOWN").length}; |gap| mean ${signals.length ? mean(signals.map((s) => Math.abs(s.gap))).toFixed(3) : "-"}`);

console.log(`\nsettled paper trades (ledger.jsonl): ${ledger.length}`);
if (ledger.length) {
  const won = ledger.filter((r) => r.side === r.winner).length;
  const pnl = ledger.reduce((s, r) => s + r.pnlUsd, 0), cost = ledger.reduce((s, r) => s + r.costUsd, 0);
  console.log(`win rate ${pct(won, ledger.length)} (${won}/${ledger.length})`);
  console.log(`pnl/share ${ci(ledger.map((r) => r.pnlPerShare))}`);
  console.log(`pnl/trade USD ${ci(ledger.map((r) => r.pnlUsd))}`);
  console.log(`total pnl $${pnl.toFixed(2)} on $${cost.toFixed(2)} cost (${pct(pnl, cost)} return on cost)`);
}

const settledSig = (s: Signal) => (winner.has(s.slug) ? winner.get(s.slug)! : null);
/** Hold-to-settlement PnL per share of a priced fill, net of fees. */
const perShare = (s: Signal, p: Priced | undefined) => {
  const w = settledSig(s);
  if (!w || !p || p.fill.status !== "FILLED") return null;
  return ((s.side === w ? 1 : 0) * p.fill.shares - p.fill.costUsd) / p.fill.shares;
};

const LEFT = [10, 60, 120, 180, 240, 291];
const GAPS = [0, 0.1, 0.2, 0.25, 0.3, 0.4, 1.01];
for (const [name, edges, key] of [["seconds left", LEFT, (s: Signal) => s.secondsLeft], ["|gap|", GAPS, (s: Signal) => Math.abs(s.gap)]] as const) {
  console.log(`\npnl/share at ${signals[0]?.latencyMs ?? 250}ms by ${name}`);
  edges.slice(0, -1).forEach((_, i) => {
    const xs = signals.filter((s) => bucketOf(key(s), edges) === i);
    if (!xs.length) return;
    const ps = xs.map((s) => perShare(s, s.fill)).filter((x): x is number => x != null);
    console.log(`  ${label(edges, i).padEnd(14)} signals ${String(xs.length).padStart(3)} filled ${String(xs.filter((s) => s.fill?.fill.status === "FILLED").length).padStart(3)}  ${ci(ps)}`);
  });
}

{
  const sp = speedSummary(signals, winner);
  console.log(`\nspeed check: every resolved signal valued as an instant fill at the decision ask, held to settlement`);
  console.log(`  filled at ${signals[0]?.latencyMs ?? 250}ms  n ${sp.filled.n}  won ${pct(sp.filled.won, sp.filled.n)}  pnl/share ${ci(sp.filled.perShare)}`);
  console.log(`  missed            n ${sp.missed.n}  won ${pct(sp.missed.won, sp.missed.n)}  pnl/share ${ci(sp.missed.perShare)}`);
  console.log(`  (missed clearly above filled = a faster bot would earn more; unresolved ${sp.unresolved})`);
}
console.log(`\nshadow comparison (same limit, held to settlement)`);
const lats: [string, (s: Signal) => Priced | undefined][] = [
  [`${signals[0]?.latencyMs ?? 250}ms`, (s) => s.fill], ["1000ms", (s) => s.shadow["1000"]], ["3000ms", (s) => s.shadow["3000"]],
];
for (const [name, get] of lats) {
  const priced = signals.filter((s) => get(s));
  const f = priced.filter((s) => get(s)!.fill.status === "FILLED");
  const avgPx = f.length ? mean(f.map((s) => (get(s)!.fill as Extract<Fill, { status: "FILLED" }>).avgPrice)) : NaN;
  const slip = f.length ? mean(f.map((s) => (get(s)!.fill as Extract<Fill, { status: "FILLED" }>).avgPrice - s.decisionAsk)) : NaN;
  const ps = f.map((s) => perShare(s, get(s))).filter((x): x is number => x != null);
  console.log(`  ${name.padEnd(7)} fill rate ${pct(f.length, priced.length).padStart(6)} (${f.length}/${priced.length})  avg px ${avgPx.toFixed(4)}  vs decision ask ${slip >= 0 ? "+" : ""}${slip.toFixed(4)}  pnl/share ${ci(ps)}`);
}

const KS = ["1", "2", "3", "5", "10", "30"];
const FOLLOW = [-1, -0.2, -0.1, -0.05, 0.05, 0.1, 0.2, 1];
console.log(`\nmeasured lag from signals: mean UP book-mid change k s after the decision, by gap = fair - mid`);
console.log(`  gap bucket        n ${KS.map((k) => `+${k}s`.padStart(8)).join("")}`);
FOLLOW.slice(0, -1).forEach((_, b) => {
  const xs = signals.filter((s) => bucketOf(s.gap, FOLLOW) === b);
  if (!xs.length) return;
  const cells = KS.map((k) => {
    const d = xs.flatMap((s) => (s.followUpMid[k] != null ? [s.followUpMid[k]! - s.upMid] : []));
    return (d.length ? mean(d).toFixed(4) : "-").padStart(8);
  });
  console.log(`  ${label(FOLLOW, b).padEnd(15)} ${String(xs.length).padStart(3)} ${cells.join("")}`);
});

type Tick = { k: "tick"; rx: number; slug: string | null; fair: number | null; mid: number | null; gap: number | null; left: number | null };
type Lat = { k: "lat"; clockOffsetMs: number | null } & Record<string, { n: number; p10: number; p50: number; p90: number; max: number } | null | number | string>;
const ticks: Tick[] = [];
const latRows: Lat[] = [];
const prints: { w: number; s: "UP" | "DOWN"; px: number; rx: number; ex: number | null }[] = [];
const counts: Record<string, number> = {};
const conn: string[] = [];
if (existsSync(join(DIR, "events.jsonl"))) {
  const rl = createInterface({ input: createReadStream(join(DIR, "events.jsonl")) });
  for await (const line of rl) {
    const k = /"k":"(\w+)"/.exec(line)?.[1];
    if (!k) continue;
    counts[k] = (counts[k] ?? 0) + 1;
    if (k !== "tick" && k !== "lat" && k !== "conn" && k !== "pt") continue;
    try {
      const r = JSON.parse(line);
      if (k === "tick") ticks.push(r as Tick);
      else if (k === "lat") latRows.push(r as Lat);
      else if (k === "pt") prints.push(r);
      else conn.push(`${new Date(r.rx).toISOString().slice(11, 19)} ${r.feed}: ${r.s}`);
    } catch { /* partial last line */ }
  }
}

console.log(`\nmeasured lag from 1s ticks (all seconds with a fair value, like leadlag.ts follow): mean UP mid change k s later`);
const bySec = new Map<string, Tick>();
for (const t of ticks) if (t.slug && t.mid != null) bySec.set(`${t.slug}|${Math.round(t.rx / 1000)}`, t);
console.log(`  gap bucket          n ${KS.map((k) => `+${k}s`.padStart(8)).join("")}`);
FOLLOW.slice(0, -1).forEach((_, b) => {
  const xs = ticks.filter((t) => t.gap != null && t.mid != null && t.slug && t.left != null && t.left >= 10 && bucketOf(t.gap, FOLLOW) === b);
  if (!xs.length) return;
  const cells = KS.map((k) => {
    const d = xs.flatMap((t) => {
      const later = bySec.get(`${t.slug}|${Math.round(t.rx / 1000) + Number(k)}`);
      return later?.mid != null ? [later.mid - t.mid!] : [];
    });
    return (d.length ? mean(d).toFixed(4) : "-").padStart(8);
  });
  console.log(`  ${label(FOLLOW, b).padEnd(15)} ${String(xs.length).padStart(5)} ${cells.join("")}`);
});

// leadlag.ts measured the gap against pm = median UP-equivalent taker print of the latest second with prints.
// Rebuilding that from the recorded prints shows whether large gaps come from stale prints rather than the book.
console.log(`\ngap against the book mid vs against the last print second (leadlag.ts pm), per 1s tick with a fair value`);
const printSecs = new Map<number, Map<number, number[]>>();
for (const p of prints) {
  const secs = printSecs.get(p.w) ?? printSecs.set(p.w, new Map()).get(p.w)!;
  const sec = Math.floor((p.ex ?? p.rx) / 1000);
  (secs.get(sec) ?? secs.set(sec, []).get(sec)!).push(p.s === "UP" ? p.px : 1 - p.px);
}
const GAP_HIST = [0, 0.05, 0.1, 0.15, 0.2, 0.3, 1.01];
const histBook = GAP_HIST.slice(0, -1).map(() => 0), histPrint = GAP_HIST.slice(0, -1).map(() => 0);
let printAgeSum = 0, printN = 0;
for (const t of ticks) {
  if (t.fair == null || t.gap == null || !t.slug || t.left == null || t.left < 10) continue;
  const secs = printSecs.get(Number(t.slug.split("-").pop()));
  const nowSec = Math.floor(t.rx / 1000);
  let pm: number | null = null, age = 0;
  for (let s = nowSec; secs && s > nowSec - 300; s--) {
    const xs = secs.get(s);
    if (xs) { pm = [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!; age = nowSec - s; break; }
  }
  histBook[bucketOf(Math.abs(t.gap), GAP_HIST)]!++;
  if (pm == null) continue;
  histPrint[bucketOf(Math.abs(t.fair - pm), GAP_HIST)]!++;
  printAgeSum += age;
  printN++;
}
console.log(`  |gap| bucket   ${GAP_HIST.slice(0, -1).map((_, i) => label(GAP_HIST, i).padStart(12)).join("")}`);
console.log(`  vs book mid    ${histBook.map((n) => String(n).padStart(12)).join("")}`);
console.log(`  vs last print  ${histPrint.map((n) => String(n).padStart(12)).join("")}   (mean print age ${printN ? (printAgeSum / printN).toFixed(1) : "-"}s)`);

console.log(`\nfeed latency, local receive - exchange timestamp (ms): median of per-minute quantiles; "corrected" adds that minute's Binance clock offset`);
const offsets = latRows.map((r) => r.clockOffsetMs).filter((x): x is number => typeof x === "number");
console.log(`  local clock offset vs Binance (server - local): ${offsets.length ? `${Math.min(...offsets).toFixed(0)}..${Math.max(...offsets).toFixed(0)}ms over ${offsets.length} minutes` : "not measured"}`);
const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
type Q = { n: number; p10: number; p50: number; p90: number; max: number };
for (const feed of ["binanceTrade", "clob", "chainlinkSpot", "chainlinkTwap"]) {
  const rows = latRows.flatMap((r) => { const q = r[feed]; return q && typeof q === "object" ? [{ q: q as Q, off: r.clockOffsetMs }] : []; });
  if (!rows.length) { console.log(`  ${feed.padEnd(14)} no data`); continue; }
  const n = rows.reduce((s, x) => s + x.q.n, 0);
  const raw = (k: "p10" | "p50" | "p90") => med(rows.map((x) => x.q[k]));
  const fixed = rows.filter((x) => typeof x.off === "number");
  const corr = (k: "p50" | "p90") => (fixed.length ? med(fixed.map((x) => x.q[k] + x.off!)).toFixed(0) : "-");
  console.log(`  ${feed.padEnd(14)} n ${String(n).padStart(8)}  raw p10 ${raw("p10")} p50 ${raw("p50")} p90 ${raw("p90")} max ${Math.max(...rows.map((x) => x.q.max))}   corrected p50 ${corr("p50")} p90 ${corr("p90")}`);
}

console.log(`\nrecorder rows ${JSON.stringify(counts)}`);
console.log(`connection events ${conn.length}${conn.length ? `:\n  ${conn.slice(-20).join("\n  ")}` : ""}`);

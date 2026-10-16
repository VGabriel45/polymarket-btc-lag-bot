/**
 * Report on a feedrace recording: which feed (or blend) best predicts the Chainlink price a few seconds ahead,
 * and how far each feed's moves lead Binance spot (the bot's current input).
 *
 *   npx tsx scripts/research/feedrace-report.ts data/feedrace/ticks-*.jsonl
 *
 * Prediction: at local time t = T - h, predict the Chainlink print stamped T from a feed's latest mid at t plus that
 * feed's basis (median Chainlink minus feed over the prints received in the 60s before t). Scored as RMSE in dollars
 * against "Chainlink stays where its last received print was". Lead: the shift of a feed's 250ms returns that best
 * correlates with Binance spot's (positive = the feed moves first).
 */
import { readFileSync } from "node:fs";

type Series = { t: number[]; v: number[] };
const feeds = new Map<string, Series>();
const cl: { rx: number; ts: number; v: number }[] = [];
for (const path of process.argv.slice(2)) {
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let r: unknown[];
    try { r = JSON.parse(line) as unknown[]; } catch { continue; }
    if (r[0] === "cl") { cl.push({ rx: r[1] as number, ts: r[2] as number, v: r[3] as number }); continue; }
    const s = feeds.get(r[0] as string) ?? feeds.set(r[0] as string, { t: [], v: [] }).get(r[0] as string)!;
    s.t.push(r[1] as number);
    s.v.push(r[2] as number);
  }
}
cl.sort((a, b) => a.ts - b.ts);
const byRx = [...cl].sort((a, b) => a.rx - b.rx);
/** Index of the last print received at or before t, or -1. */
function lastRx(t: number): number {
  let lo = 0, hi = byRx.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (byRx[m]!.rx <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

/** Latest value at or before time t (binary search), or null. */
function at(s: Series, t: number): number | null {
  let lo = 0, hi = s.t.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (s.t[m]! <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans < 0 ? null : s.v[ans]!;
}
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1]! : null; };

const names = [...feeds.keys()].sort();
const hours = cl.length ? (cl[cl.length - 1]!.ts - cl[0]!.ts) / 3_600_000 : 0;
console.log(`Chainlink prints ${cl.length} over ${hours.toFixed(1)}h; feed updates ${names.map((n) => `${n} ${feeds.get(n)!.t.length}`).join(", ")}`);

/** Basis-adjusted prediction of a feed (or the mean of several) for the print stamped T, made at local time t. */
function predict(group: string[], t: number): number | null {
  const end = lastRx(t), known = byRx.slice(lastRx(t - 60_000) + 1, end + 1);
  if (known.length < 10) return null;
  const preds: number[] = [];
  for (const n of group) {
    const s = feeds.get(n);
    if (!s) return null;
    const diffs = known.map((p) => { const f = at(s, p.ts); return f == null ? null : p.v - f; }).filter((x): x is number => x != null);
    const basis = median(diffs), now = at(s, t);
    if (basis == null || now == null) return null;
    preds.push(now + basis);
  }
  return preds.reduce((a, b) => a + b, 0) / preds.length;
}

const sample = cl.filter((_, i) => i % 3 === 0);
const groups: [string, string[]][] = [
  ...names.map((n) => [n, [n]] as [string, string[]]),
  ["blend: all", names],
  ["blend: USD (coinbase, kraken)", names.filter((n) => n === "coinbase" || n === "kraken")],
  ["blend: bn_spot + coinbase", names.filter((n) => n === "bn_spot" || n === "coinbase")],
  ["blend: bn_fut + coinbase", names.filter((n) => n === "bn_fut" || n === "coinbase")],
];
for (const h of [1_000, 2_000, 5_000]) {
  console.log(`\npredicting Chainlink ${h / 1000}s ahead (RMSE in $, lower is better; n prints):`);
  const stay = sample.map((p) => { const i = lastRx(p.ts - h); return i < 0 ? null : (p.v - byRx[i]!.v) ** 2; }).filter((x): x is number => x != null);
  const base = Math.sqrt(stay.reduce((a, b) => a + b, 0) / stay.length);
  console.log(`  ${"last Chainlink print".padEnd(32)} $${base.toFixed(2)}  n=${stay.length}`);
  const rows = groups.map(([label, g]) => {
    const e = sample.map((p) => { const x = predict(g, p.ts - h); return x == null ? null : (p.v - x) ** 2; }).filter((x): x is number => x != null);
    return { label, rmse: Math.sqrt(e.reduce((a, b) => a + b, 0) / e.length), n: e.length };
  }).sort((a, b) => a.rmse - b.rmse);
  for (const r of rows) console.log(`  ${r.label.padEnd(32)} $${r.rmse.toFixed(2)}  ${((1 - r.rmse / base) * 100).toFixed(0).padStart(3)}% better  n=${r.n}`);
}

const STEP = 50, BIN = 250;
function returns(s: Series, from: number, to: number, shift: number): number[] {
  const out: number[] = [];
  for (let t = from; t + BIN <= to; t += BIN) {
    const a = at(s, t + shift), b = at(s, t + BIN + shift);
    out.push(a == null || b == null ? 0 : Math.log(b / a));
  }
  return out;
}
const corr = (a: number[], b: number[]) => {
  const n = Math.min(a.length, b.length), ma = a.reduce((x, y) => x + y, 0) / n, mb = b.reduce((x, y) => x + y, 0) / n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { const x = a[i]! - ma, y = b[i]! - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return sab / Math.sqrt(saa * sbb);
};
const ref = feeds.get("bn_spot");
if (ref && ref.t.length > 100) {
  const from = ref.t[0]! + 5_000, to = ref.t[ref.t.length - 1]! - 5_000;
  const r0 = returns(ref, from, to, 0);
  console.log(`\nlead over Binance spot (250ms returns; positive = moves first), best shift and correlation:`);
  for (const n of names.filter((x) => x !== "bn_spot")) {
    let best = { shift: 0, c: -1 };
    for (let shift = -1_000; shift <= 1_000; shift += STEP) {
      const c = corr(r0, returns(feeds.get(n)!, from, to, -shift));
      if (c > best.c) best = { shift, c };
    }
    console.log(`  ${n.padEnd(10)} ${best.shift >= 0 ? "+" : ""}${best.shift}ms  corr ${best.c.toFixed(2)}`);
  }
}

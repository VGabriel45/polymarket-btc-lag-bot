/**
 * Does the Polymarket UP price lag a Binance-driven fair value, and is the lag tradable at 1-second speed?
 *
 *   npx tsx scripts/research/leadlag.ts --from ISO --to ISO [--history data/history]
 *
 * Per second t of each window: fair_t from Binance 1s spot (shifted to the official price to beat at start) through
 * settleProbUp, and pm_t = median UP-equivalent price of real taker prints in the latest second <= t.
 * gap_t = fair_t - pm_t.
 *  1. Follow: mean pm_{t+k} - pm_t by gap bucket. If Polymarket lags, it moves toward fair after a gap.
 *  2. Trade: when |gap_t| > theta, buy the favored side at real taker-BUY prints of that side in seconds (t+1, t+3],
 *     at most one entry per window, hold to the Gamma outcome, pay 0.07 p (1-p) per share.
 * Only data visible at the end of second t feeds the decision; prints after t are used only as fill evidence.
 */
import { readFileSync } from "node:fs";
import { settleProbUp, sigmaPerSec, takerFeePerShare } from "../../src/edge/settle.js";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1]! : d);
const FROM = Date.parse(opt("--from")!) / 1000, TO = Date.parse(opt("--to")!) / 1000;
const DIR = opt("--history", "data/history")!;
const PRE = 600, VOL_SCALE = 1.2;
/** Seconds after the decision before the first print that counts as a fill. */
const LAT = Number(opt("--lat", "1"));

type W = { start: number; ptb: number | null; gammaWinner: "UP" | "DOWN" | null; config: string | null; spot1s: number[] };
type Print = [number, 0 | 1, 1 | -1, number, number];
const byStart = new Map<number, W>();
for (const l of readFileSync(`${DIR}/windows.jsonl`, "utf8").split("\n")) {
  if (!l) continue;
  try {
    const w = JSON.parse(l) as W;
    if (w.start >= FROM && w.start < TO) byStart.set(w.start, w);
  } catch { /* partial line */ }
}
const prints = new Map<number, Print[]>();
for (const l of readFileSync(`${DIR}/trades.jsonl`, "utf8").split("\n")) {
  if (!l) continue;
  try {
    const t = JSON.parse(l) as { start: number; trades: Print[] };
    if (byStart.has(t.start) && t.trades?.length) prints.set(t.start, t.trades);
  } catch { /* partial line */ }
}

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]!; };
const KS = [1, 2, 3, 5, 10, 30];
const BUCKETS = [-1, -0.2, -0.1, -0.05, 0.05, 0.1, 0.2, 1];
const follow = BUCKETS.slice(0, -1).map(() => ({ n: 0, sum: KS.map(() => 0), cnt: KS.map(() => 0) }));
const THETAS = [0.05, 0.1, 0.15, 0.2, 0.3];
const trades = THETAS.map(() => ({ n: 0, won: 0, pnl: 0, cost: 0, perShare: [] as number[] }));
let windows = 0;

for (const [start, w] of byStart) {
  const tr = prints.get(start);
  if (!tr || w.ptb == null || !w.gammaWinner || w.config !== "btc-5m-twap-60" || w.spot1s.length !== PRE + 300) continue;
  if (!w.spot1s.every(Number.isFinite)) continue;
  windows++;
  const basis = w.ptb - w.spot1s.slice(PRE - 59, PRE + 1).reduce((s, x) => s + x, 0) / 60;
  const spotAt = (sec: number) => w.spot1s[sec - (start - PRE)]! + basis;
  const upAtSec = new Map<number, number[]>();
  for (const [ts, oc, , px] of tr) {
    const up = oc === 0 ? px : 1 - px;
    (upAtSec.get(ts) ?? upAtSec.set(ts, []).get(ts)!).push(up);
  }
  const pm: (number | null)[] = [];
  let last: number | null = null;
  for (let s = start; s < start + 300; s++) {
    const a = upAtSec.get(s);
    if (a) last = median(a);
    pm.push(last);
  }
  const fair: (number | null)[] = [];
  for (let s = start; s < start + 300; s++) {
    const tau = start + 300 - s - 1;
    const hist = w.spot1s.slice(s - (start - PRE) - 600 + 1, s - (start - PRE) + 1);
    const sig = sigmaPerSec(hist);
    if (sig == null) { fair.push(null); continue; }
    let fs = 0, fc = 0;
    for (let j = start + 240; j <= s; j++) { fs += spotAt(j); fc++; }
    fair.push(settleProbUp({ beat: w.ptb, spotNow: spotAt(s), secondsLeft: tau, finalWindowSum: fs, finalWindowCount: fc, sigmaPerSec: sig, volScale: VOL_SCALE }).pUp);
  }
  const entered = THETAS.map(() => false);
  for (let i = 0; i < 300; i++) {
    const f = fair[i], p = pm[i];
    if (f == null || p == null) continue;
    const gap = f - p;
    const b = BUCKETS.findIndex((x, j) => gap >= x && gap < BUCKETS[j + 1]!);
    if (b >= 0) {
      follow[b]!.n++;
      KS.forEach((k, j) => { const q = pm[i + k]; if (q != null) { follow[b]!.sum[j] += q - p; follow[b]!.cnt[j]++; } });
    }
    const tau = 300 - i - 1;
    if (tau < 10 + LAT) continue;
    THETAS.forEach((th, j) => {
      if (entered[j] || Math.abs(gap) <= th) return;
      const side: 0 | 1 = gap > 0 ? 0 : 1;
      const t = start + i;
      const fills = tr.filter(([ts, oc, sd]) => ts >= t + LAT && ts <= t + LAT + 2 && oc === side && sd === 1);
      if (!fills.length) return;
      entered[j] = true;
      const px = fills[0]![3];
      const won = (side === 0 ? "UP" : "DOWN") === w.gammaWinner;
      const per = (won ? 1 : 0) - px - takerFeePerShare(px);
      const x = trades[j]!;
      x.n++; if (won) x.won++; x.pnl += per; x.cost += px + takerFeePerShare(px); x.perShare.push(per);
    });
  }
}

console.log(`windows ${windows} (${new Date(FROM * 1000).toISOString()} .. ${new Date(TO * 1000).toISOString()})`);
console.log(`\nfollow: mean change of Polymarket UP price k seconds after, by gap = fair - pm`);
console.log(`gap bucket        n      ${KS.map((k) => `+${k}s`.padStart(8)).join("")}`);
follow.forEach((f, b) => {
  const lab = `[${BUCKETS[b]}, ${BUCKETS[b + 1]})`.padEnd(15);
  console.log(`${lab} ${String(f.n).padStart(7)}  ${f.sum.map((s, j) => (f.cnt[j] ? (s / f.cnt[j]!).toFixed(4) : "-").padStart(8)).join("")}`);
});
console.log(`\ntrade: buy favored side at real taker-BUY prints 1-3s after a gap > theta, one per window, hold to settlement`);
trades.forEach((t, j) => {
  const m = t.n ? t.pnl / t.n : 0;
  const sd = t.n > 1 ? Math.sqrt(t.perShare.reduce((s, x) => s + (x - m) ** 2, 0) / (t.n - 1)) : NaN;
  const se = sd / Math.sqrt(t.n);
  console.log(`theta ${THETAS[j]!.toFixed(2)}  trades ${String(t.n).padStart(4)}  win ${(t.n ? (100 * t.won) / t.n : 0).toFixed(1)}%  pnl/share ${m.toFixed(4)} [95% ${(m - 1.96 * se).toFixed(4)}, ${(m + 1.96 * se).toFixed(4)}]  return on cost ${(t.cost ? (100 * t.pnl) / t.cost : 0).toFixed(1)}%`);
});

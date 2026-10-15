/**
 * Idea 3: does Polymarket over- or under-react to sharp moves? Market-only signals, same fill rule as lagsim.
 *
 *   npx tsx scripts/research/movesim.ts --from ISO --to ISO [--history data/history] [--pick "<variant name>"]
 *
 * pm_t = median UP-equivalent price of the latest second of taker prints (timestamps shifted back PRINT_DELAY_SEC).
 * A move at second t: pm_t - pm_{t-k} >= delta (or <= -delta). "excess" variants require the move to exceed the
 * Binance-driven fair change over the same k seconds by delta (Polymarket moving more than Bitcoin justifies).
 * "fade" bets against the move, "follow" with it. One bet per window per variant. Fill: first taker BUY print of the
 * chosen side in (t+1, t+3] at or below ask + 0.02, held to the Gamma winner, taker fee charged.
 */
import { readFileSync } from "node:fs";
import { settleProbUp, sigmaPerSec, takerFeePerShare } from "../../src/edge/settle.js";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1]! : d);
const FROM = Date.parse(opt("--from")!) / 1000, TO = Date.parse(opt("--to")!) / 1000;
const DIR = opt("--history", "data/history")!;
const PICK = opt("--pick");
const PRE = 600, VOL_SCALE = 1.2, SLIPPAGE = 0.02, ASK_FRESH_SEC = 30, PRINT_DELAY_SEC = 3, MIN_LEFT = 10;

type W = { start: number; ptb: number | null; gammaWinner: "UP" | "DOWN" | null; config: string | null; spot1s: number[] };
type Print = [number, 0 | 1, 1 | -1, number, number];
const windows = new Map<number, W>();
for (const l of readFileSync(`${DIR}/windows.jsonl`, "utf8").split("\n")) {
  try { const w = JSON.parse(l) as W; if (w.start >= FROM && w.start < TO) windows.set(w.start, w); } catch { /* partial line */ }
}
const prints = new Map<number, Print[]>();
for (const l of readFileSync(`${DIR}/trades.jsonl`, "utf8").split("\n")) {
  try {
    const t = JSON.parse(l) as { start: number; trades: Print[] };
    if (windows.has(t.start) && t.trades?.length) prints.set(t.start, t.trades.map((p) => [p[0] - PRINT_DELAY_SEC, p[1], p[2], p[3], p[4]] as Print).sort((a, b) => a[0] - b[0]));
  } catch { /* partial line */ }
}

type Variant = { name: string; k: number; delta: number; excess: boolean; fade: boolean };
const VARIANTS: Variant[] = [];
for (const k of [5, 10]) for (const delta of [0.1, 0.15, 0.2]) for (const excess of [false, true]) for (const fade of [true, false])
  VARIANTS.push({ name: `${fade ? "fade" : "follow"} ${excess ? "excess" : "move"} k=${k}s d=${delta.toFixed(2)}`, k, delta, excess, fade });

type Bet = { perShare: number; won: boolean; price: number };
const bets = new Map<string, Bet[]>(VARIANTS.map((v) => [v.name, []]));
const AFTER = [5, 10, 30];
const follow = { n: 0, sums: AFTER.map(() => 0), cnt: AFTER.map(() => 0) };
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
let used = 0;

for (const [start, w] of windows) {
  const tr = prints.get(start);
  if (!tr || w.ptb == null || !w.gammaWinner || w.config !== "btc-5m-twap-60" || w.spot1s.length !== PRE + 300 || !w.spot1s.every(Number.isFinite)) continue;
  used++;
  const basis = w.ptb - w.spot1s.slice(PRE - 59, PRE + 1).reduce((s, x) => s + x, 0) / 60;
  const spotAt = (sec: number) => w.spot1s[sec - (start - PRE)]! + basis;
  const upBySec = new Map<number, number[]>();
  for (const [ts, oc, , px] of tr) (upBySec.get(ts) ?? upBySec.set(ts, []).get(ts)!).push(oc === 0 ? px : 1 - px);
  const pm: (number | null)[] = [], fair: (number | null)[] = [];
  let last: number | null = null;
  for (let s = start; s < start + 300; s++) {
    const here = upBySec.get(s);
    if (here) last = median(here);
    pm.push(last);
    const i = s - (start - PRE);
    const sig = sigmaPerSec(w.spot1s.slice(i - 599, i + 1));
    if (sig == null) { fair.push(null); continue; }
    let fs = 0, fc = 0;
    for (let j = start + 240; j <= s; j++) { fs += spotAt(j); fc++; }
    fair.push(settleProbUp({ beat: w.ptb, spotNow: spotAt(s), secondsLeft: start + 300 - s - 1, finalWindowSum: fs, finalWindowCount: fc, sigmaPerSec: sig, volScale: VOL_SCALE }).pUp);
  }
  const done = new Set<string>();
  for (let i = 10; i < 300; i++) {
    const s = start + i, left = 300 - i - 1;
    if (left < MIN_LEFT) break;
    for (const v of VARIANTS) {
      if (done.has(v.name)) continue;
      const p0 = pm[i - v.k], p1 = pm[i];
      if (p0 == null || p1 == null) continue;
      let move = p1 - p0;
      if (v.excess) {
        const f0 = fair[i - v.k], f1 = fair[i];
        if (f0 == null || f1 == null) continue;
        move -= f1 - f0;
      }
      if (Math.abs(move) < v.delta) continue;
      if (v === VARIANTS[0]) {
        follow.n++;
        AFTER.forEach((a, j) => { const q = pm[i + a]; if (q != null) { follow.sums[j] += (q - p1) * Math.sign(move); follow.cnt[j]++; } });
      }
      const upMoved = move > 0;
      const side: 0 | 1 = (upMoved !== v.fade) ? 0 : 1;
      let ask: number | null = null;
      for (const [ts, oc, sd, px] of tr) { if (ts > s) break; if (oc === side && sd === 1 && ts >= s - ASK_FRESH_SEC) ask = px; }
      if (ask == null) continue;
      done.add(v.name);
      const fill = tr.find(([ts, oc, sd, px]) => ts > s && ts <= s + 3 && oc === side && sd === 1 && px <= ask! + SLIPPAGE);
      if (!fill) continue;
      const won = (side === 0 ? "UP" : "DOWN") === w.gammaWinner;
      bets.get(v.name)!.push({ perShare: (won ? 1 : 0) - fill[3] - takerFeePerShare(fill[3]), won, price: fill[3] });
    }
  }
}

const stat = (b: Bet[]) => {
  if (b.length < 2) return { n: b.length, m: NaN, lo: NaN, hi: NaN, txt: `n=${b.length}` };
  const m = b.reduce((s, x) => s + x.perShare, 0) / b.length;
  const se = Math.sqrt(b.reduce((s, x) => s + (x.perShare - m) ** 2, 0) / (b.length - 1)) / Math.sqrt(b.length);
  return { n: b.length, m, lo: m - 1.96 * se, hi: m + 1.96 * se,
    txt: `n=${String(b.length).padStart(4)}  won ${((100 * b.filter((x) => x.won).length) / b.length).toFixed(1)}%  avg px ${(b.reduce((s, x) => s + x.price, 0) / b.length).toFixed(3)}  per share ${(m * 100).toFixed(2)}c [${((m - 1.96 * se) * 100).toFixed(2)}, ${((m + 1.96 * se) * 100).toFixed(2)}]` };
};
console.log(`windows used ${used} (${new Date(FROM * 1000).toISOString().slice(0, 16)} .. ${new Date(TO * 1000).toISOString().slice(0, 16)})`);
console.log(`after a move of >= 0.10 in 5s (first per window, n=${follow.n}): price change in the move's direction at +${AFTER.join("s/+")}s: ` +
  AFTER.map((_, j) => (follow.cnt[j] ? `${((100 * follow.sums[j]) / follow.cnt[j]).toFixed(2)}c` : "-")).join(" / ") + "  (negative = snaps back)");
const rows = VARIANTS.map((v) => ({ v, s: stat(bets.get(v.name)!) }));
for (const { v, s } of rows) if (!PICK || v.name === PICK) console.log(`${v.name.padEnd(32)} ${s.txt}`);
if (!PICK) {
  const best = rows.filter((r) => r.s.n >= 200).sort((a, b) => b.s.lo - a.s.lo)[0];
  console.log(`\nrule (n >= 200, highest lower bound): ${best ? `"${best.v.name}"  lower bound ${(best.s.lo * 100).toFixed(2)}c` : "nothing with n >= 200"}`);
} else {
  const s = rows.find((r) => r.v.name === PICK)!.s;
  console.log(`pass bar (n >= 500 and 95% lower bound > 0): ${s.n >= 500 && s.lo > 0 ? "PASS" : "FAIL"}`);
}

/**
 * Replay of the live lag bot's rules on historical windows, to test rule changes on thousands of bets.
 *
 *   npx tsx scripts/research/lagsim.ts --from ISO --to ISO [--history data/history]
 *
 * Per second t: fair = settleProbUp on Binance 1s spot shifted to the official start TWAP (no Chainlink 1s history),
 * pm = median UP-equivalent price of the latest second of real taker prints, gap = fair - pm. A bet on the favored
 * side needs |gap| > theta and time left within the variant's range; one bet per window. Decision ask = latest taker
 * BUY print of that side within 30s; fill = first taker BUY print of that side in seconds (t+1, t+3] at or below
 * ask + 0.02, at that print's price; held to the Gamma winner with the taker fee. Same caveats as leadlag.ts:
 * Binance stands in for Chainlink and prints stand in for the book.
 */
import { readFileSync } from "node:fs";
import { settleProbUp, sigmaPerSec, takerFeePerShare } from "../../src/edge/settle.js";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1]! : d);
const FROM = Date.parse(opt("--from")!) / 1000, TO = Date.parse(opt("--to")!) / 1000;
const DIR = opt("--history", "data/history")!;
const PRE = 600, VOL_SCALE = 1.2, SLIPPAGE = 0.02, ASK_FRESH_SEC = 30;
/** data-api print timestamps trail the live book by ~2-3s (measured against live book mids on Oct 14-15); shift them back. */
const PRINT_DELAY_SEC = Number(opt("--print-delay", "3"));

type W = { start: number; ptb: number | null; gammaWinner: "UP" | "DOWN" | null; config: string | null; spot1s: number[] };
type Print = [number, 0 | 1, 1 | -1, number, number];
const windows = new Map<number, W>();
for (const l of readFileSync(`${DIR}/windows.jsonl`, "utf8").split("\n")) {
  try { const w = JSON.parse(l) as W; if (w.start >= FROM && w.start < TO) windows.set(w.start, w); } catch { /* partial line */ }
}
const prints = new Map<number, Print[]>();
for (const l of readFileSync(`${DIR}/trades.jsonl`, "utf8").split("\n")) {
  try { const t = JSON.parse(l) as { start: number; trades: Print[] }; if (windows.has(t.start) && t.trades?.length) prints.set(t.start, t.trades.map((p) => [p[0] - PRINT_DELAY_SEC, p[1], p[2], p[3], p[4]] as Print).sort((a, b) => a[0] - b[0])); } catch { /* partial line */ }
}

type Variant = { name: string; theta: number; minLeft: number; maxLeft: number };
const VARIANTS: Variant[] = [];
const LAST_MINUTE = argv.includes("--last-minute");
const THETAS = LAST_MINUTE ? [0.05, 0.1, 0.15, 0.2] : [0.1, 0.15, 0.2];
const RANGES = LAST_MINUTE ? ([[10, 60, "last60"], [10, 30, "last30"]] as const) : ([[10, 290, "all"], [180, 290, "early"], [10, 180, "late"]] as const);
for (const theta of THETAS)
  for (const [minLeft, maxLeft, tag] of RANGES)
    VARIANTS.push({ name: `theta ${theta.toFixed(2)} ${tag} (${minLeft}-${maxLeft}s left)`, theta, minLeft, maxLeft });
/** Brier score of the bot's fair and of the market price against the winner, sampled once per window at these seconds left. */
const BRIER_AT = [60, 45, 30, 15];
const brier = new Map<number, { n: number; fair: number; pm: number }>(BRIER_AT.map((k) => [k, { n: 0, fair: 0, pm: 0 }]));

type Bet = { start: number; left: number; side: "UP" | "DOWN"; ask: number; price: number; won: boolean; perDollar: number; fair: number; pm: number };
const DUMP = opt("--dump");
const bets = new Map<string, Bet[]>(VARIANTS.map((v) => [v.name, []]));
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
  const done = new Set<string>();
  let pm: number | null = null;
  for (let s = start; s < start + 300; s++) {
    const here = upBySec.get(s);
    if (here) pm = median(here);
    if (pm == null) continue;
    const left = start + 300 - s - 1;
    const i = s - (start - PRE);
    const sig = sigmaPerSec(w.spot1s.slice(i - 599, i + 1));
    if (sig == null) continue;
    let fs = 0, fc = 0;
    for (let j = start + 240; j <= s; j++) { fs += spotAt(j); fc++; }
    const fair = settleProbUp({ beat: w.ptb, spotNow: spotAt(s), secondsLeft: left, finalWindowSum: fs, finalWindowCount: fc, sigmaPerSec: sig, volScale: VOL_SCALE }).pUp;
    const gap = fair - pm;
    const bz = brier.get(left);
    if (bz) { const y = w.gammaWinner === "UP" ? 1 : 0; bz.n++; bz.fair += (fair - y) ** 2; bz.pm += (pm - y) ** 2; }
    const side: 0 | 1 = gap > 0 ? 0 : 1;
    for (const v of VARIANTS) {
      if (done.has(v.name) || Math.abs(gap) <= v.theta || left < v.minLeft || left > v.maxLeft) continue;
      let ask: number | null = null;
      for (const [ts, oc, sd, px] of tr) { if (ts > s) break; if (oc === side && sd === 1 && ts >= s - ASK_FRESH_SEC) ask = px; }
      if (ask == null) continue;
      const fill = tr.find(([ts, oc, sd, px]) => ts > s && ts <= s + 3 && oc === side && sd === 1 && px <= ask! + SLIPPAGE);
      done.add(v.name);
      if (!fill) continue;
      const price = fill[3], cost = price + takerFeePerShare(price);
      const won = (side === 0 ? "UP" : "DOWN") === w.gammaWinner;
      bets.get(v.name)!.push({ start, left, side: side === 0 ? "UP" : "DOWN", ask, price, won, perDollar: ((won ? 1 : 0) - cost) / cost, fair, pm });
    }
  }
}

const summary = (b: Bet[]) => {
  if (b.length < 2) return `n=${b.length}`;
  const m = b.reduce((s, x) => s + x.perDollar, 0) / b.length;
  const sd = Math.sqrt(b.reduce((s, x) => s + (x.perDollar - m) ** 2, 0) / (b.length - 1)), se = sd / Math.sqrt(b.length);
  return `n=${String(b.length).padStart(4)}  won ${((100 * b.filter((x) => x.won).length) / b.length).toFixed(1)}%  avg price ${(b.reduce((s, x) => s + x.price, 0) / b.length).toFixed(3)}  return/$ ${m >= 0 ? "+" : ""}${m.toFixed(3)} [95% ${(m - 1.96 * se).toFixed(3)}, ${(m + 1.96 * se).toFixed(3)}]`;
};
const perShare = (b: Bet[]) => {
  if (b.length < 2) return "";
  const xs = b.map((x) => (x.won ? 1 : 0) - x.price - takerFeePerShare(x.price)), m = xs.reduce((a, y) => a + y, 0) / xs.length;
  const se = Math.sqrt(xs.reduce((a, y) => a + (y - m) ** 2, 0) / (xs.length - 1)) / Math.sqrt(xs.length);
  return `  per share ${m >= 0 ? "+" : ""}${(m * 100).toFixed(2)}c [${((m - 1.96 * se) * 100).toFixed(2)}, ${((m + 1.96 * se) * 100).toFixed(2)}]`;
};
console.log(`windows used ${used} (${new Date(FROM * 1000).toISOString().slice(0, 16)} .. ${new Date(TO * 1000).toISOString().slice(0, 16)})`);
for (const v of VARIANTS) console.log(`${v.name.padEnd(34)} ${summary(bets.get(v.name)!)}${perShare(bets.get(v.name)!)}`);
console.log(`\nwho predicts the winner better (Brier score, lower is better), once per window at k seconds left:`);
for (const [k, b] of brier) if (b.n) console.log(`  ${String(k).padStart(2)}s left  n=${b.n}  bot fair ${(b.fair / b.n).toFixed(4)}  market ${(b.pm / b.n).toFixed(4)}`);
const all = bets.get(VARIANTS[0]!.name)!;
console.log(`\ntheta 0.10, all times, by seconds left at entry:`);
for (const [a, b] of [[240, 300], [180, 240], [120, 180], [60, 120], [10, 60]]) console.log(`  [${a}, ${b})`.padEnd(14) + summary(all.filter((x) => x.left >= a! && x.left < b!)));

if (DUMP) (await import("node:fs")).writeFileSync(DUMP, JSON.stringify(bets.get(VARIANTS[0]!.name)));

/**
 * Trade-tape backtest: the real WindowSession (planner, calibration, risk, ledger) over recorded past windows on a
 * virtual clock. The bot reads the market and the settlement feed only through Tape.view(clock); orders fill only
 * against real taker prints after they arrive (src/sim/fill.ts). No Jev, no network, no orders.
 *
 *   npm run sim -- --from 2026-09-17T00:00Z --to 2026-09-20T00:00Z [--latency 1] [--fill-window 2]
 *     [--participation 0.5] [--view-sec 30] [--history data/history] [--out data/sim/<name>] [--allow-in-sample]
 *
 * Rules and limits come from the env exactly as in live (MIN_EDGE, MAX_TRADE_USD, TICK_MS, ...).
 * Writes the session's decisions-v2/trades-v2/pnl-v2 logs, summary.json and equity.csv under --out, then runs
 * the windows report on it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadDotEnv } from "../../src/loadEnv.js";
import { loadConfig } from "../../src/config.js";
import { WindowSession } from "../../src/session.js";
import { loadCalibration } from "../../src/edge/calibration.js";
import { WINDOW_SEC } from "../../src/edge/settle.js";
import { flushJournals } from "../../src/pnl/journal.js";
import { readRecords } from "../../src/pnl/ledger.js";
import { loadBook, positionsPath } from "../../src/pnl/positions.js";
import { openLots } from "../../src/book.js";
import { RESOLVE_DELAY_SEC, TapeClock, TapeShelf } from "../../src/sim/tape.js";
import { tapeMarketSource, VIEW_SEC } from "../../src/sim/market.js";
import { tapeSettlementFeed } from "../../src/sim/feed.js";
import { DEFAULT_FILL, tapeExecutor } from "../../src/sim/fill.js";
import { assertOutOfSample, loadTapes, trainRange } from "../../src/sim/history.js";
import { summarize, type EquityPoint } from "../../src/sim/summary.js";

const argv = process.argv.slice(2);
const opt = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const numOpt = (n: string, d: number) => {
  const v = opt(n);
  if (v == null) return d;
  const x = Number(v);
  if (!Number.isFinite(x)) throw new Error(`${n} must be a number, got ${v}`);
  return x;
};
const isoSec = (n: string) => {
  const v = opt(n);
  const ms = v ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`${n} ISO time is required`);
  return ms / 1000;
};
const iso = (sec: number) => new Date(sec * 1000).toISOString();

loadDotEnv();
const fromSec = isoSec("--from"), toSec = isoSec("--to");
const fillParams = {
  latencySec: numOpt("--latency", DEFAULT_FILL.latencySec),
  fillWindowSec: numOpt("--fill-window", DEFAULT_FILL.fillWindowSec),
  participation: numOpt("--participation", DEFAULT_FILL.participation),
};
const viewSec = numOpt("--view-sec", VIEW_SEC);
const historyDir = resolve(opt("--history") ?? "data/history");
const outDir = resolve(opt("--out") ?? `data/sim/${new Date().toISOString().replace(/[:.]/g, "-")}`);

const cal = loadCalibration(opt("--calibration") ? resolve(opt("--calibration")!) : undefined);
const train = trainRange(cal);
const { tapes, skipped } = loadTapes(historyDir, fromSec, toSec);
if (!tapes.length) throw new Error(`no usable windows in ${historyDir} for ${iso(fromSec)}..${iso(toSec)} (skipped ${JSON.stringify(skipped)})`);
assertOutOfSample(tapes.map((t) => t.start), train, argv.includes("--allow-in-sample"));
if (existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} is not empty; pick another --out`);
mkdirSync(outDir, { recursive: true });

const shelf = new TapeShelf(tapes);
const clock = new TapeClock(tapes[0]!.start * 1000);
const executor = tapeExecutor(shelf, fillParams);
const pnlPath = `${outDir}/pnl-v2.jsonl`;
const cfg = loadConfig(process.env, {
  forceDry: true, calibration: cal,
  overrides: {
    judge: null, polymarket: tapeMarketSource(shelf, clock, { viewSec }), feed: tapeSettlementFeed(shelf, clock), executor,
    pen: { async record() {} }, pnlPath, now: () => clock.now(),
  },
});
const session = new WindowSession(cfg);
await session.init();

const equity: EquityPoint[] = [];
const reasons: Record<string, number> = {};
const tick = async (ms: number) => {
  clock.advanceTo(ms);
  const s = await session.tick();
  equity.push({ ms, cash: s.cashUsd, equity: s.equityUsd });
  reasons[s.plan.reason.code] = (reasons[s.plan.reason.code] ?? 0) + 1;
};

const t0 = Date.now();
console.error(`[sim] ${tapes.length} windows ${iso(tapes[0]!.start)}..${iso(tapes[tapes.length - 1]!.start + WINDOW_SEC)} -> ${outDir}`);
for (const [i, tape] of tapes.entries()) {
  const end = (tape.start + WINDOW_SEC) * 1000;
  for (let ms = tape.start * 1000; ms < end; ms += cfg.tickMs) await tick(ms);
  // Gap or last window: keep ticking (slower) until the open lots can see their resolution.
  if (tapes[i + 1]?.start !== tape.start + WINDOW_SEC)
    for (let ms = end; ms <= end + (RESOLVE_DELAY_SEC + 30) * 1000; ms += 15_000) await tick(ms);
  await flushJournals();
  if (i % 50 === 49) console.error(`[sim] ${i + 1}/${tapes.length} windows, equity ${equity[equity.length - 1]!.equity.toFixed(2)}, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
session.stop();
await flushJournals();

const ledger = await readRecords(pnlPath);
const summary = {
  trainRange: `${iso(train.fromSec)}..${iso(train.toSec)}`,
  testRange: `${iso(tapes[0]!.start)}..${iso(tapes[tapes.length - 1]!.start + WINDOW_SEC)}`,
  requestedRange: `${iso(fromSec)}..${iso(toSec)}`,
  params: { ...fillParams, viewSec, resolveDelaySec: RESOLVE_DELAY_SEC, tickMs: cfg.tickMs, rules: cfg.rules, risk: cfg.risk, calibration: cal.fittedAt },
  ...summarize({
    windowSlugs: tapes.map((t) => t.slug), skipped, ledger, stillOpen: openLots(loadBook(positionsPath(pnlPath))).length,
    fillStats: executor.stats, equity, reasons, startingBalanceUsd: cfg.startingBalanceUsd,
  }),
};
writeFileSync(`${outDir}/summary.json`, JSON.stringify(summary, null, 1));
writeFileSync(`${outDir}/equity.csv`, ["time,cash,equity", ...equity.map((p) => `${new Date(p.ms).toISOString()},${p.cash.toFixed(4)},${p.equity.toFixed(4)}`)].join("\n") + "\n");
// The run is over, so the report may read the resolutions; this keeps it offline.
const outcomes = Object.fromEntries(tapes.map((t) => {
  const v = t.view(Infinity);
  return [t.slug, { winner: v.resolution!.winner, priceToBeat: v.ptb, finalPrice: v.resolution!.final }];
}));
writeFileSync(`${outDir}/outcomes.json`, JSON.stringify(outcomes, null, 1));

const usd = (v: number) => `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`;
const pct = (v: number | null) => (v == null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const s = summary;
console.log(`train ${s.trainRange} | test ${s.testRange}`);
console.log(`fill model: latency ${fillParams.latencySec}s, window ${fillParams.fillWindowSec}s, participation ${fillParams.participation}; book from prints in the last ${viewSec}s; tick ${cfg.tickMs}ms`);
console.log(`windows: ${s.windows.withData} with data, ${s.windows.traded} traded; skipped ${JSON.stringify(s.windows.skipped)}`);
console.log(`lots: ${s.lots.total} (${s.lots.settled} held to settlement, ${s.lots.soldBeforeEnd} sold early, ${s.lots.stillOpen} still open), won ${s.lots.won} = ${pct(s.lots.winRate)}`);
for (const k of ["BUY", "SELL"] as const) {
  const f = s.fills[k];
  console.log(`fills ${k}: ${f.filledOrders}/${f.orders} orders, ${f.filledShares.toFixed(2)}/${f.intendedShares.toFixed(2)} shares = ${pct(f.shareFillRate)}`);
}
console.log(`PnL ${usd(s.pnl.totalUsd)} on $${s.pnl.stakedUsd.toFixed(2)} staked = ${pct(s.pnl.returnOnStaked)} (fees $${s.pnl.feesUsd.toFixed(2)}); equity $${s.startEquityUsd.toFixed(2)} -> $${s.endEquityUsd.toFixed(2)}`);
console.log(`PnL per window ${usd(s.perWindowUsd.mean)} [95% CI ${usd(s.perWindowUsd.lo)}, ${usd(s.perWindowUsd.hi)}] n=${s.perWindowUsd.n}; per traded window ${usd(s.perTradedWindowUsd.mean)} [${usd(s.perTradedWindowUsd.lo)}, ${usd(s.perTradedWindowUsd.hi)}] n=${s.perTradedWindowUsd.n}`);
console.log(`max drawdown $${s.maxDrawdown.usd.toFixed(2)} (${s.maxDrawdown.from ?? "-"} -> ${s.maxDrawdown.to ?? "-"})`);
for (const k of ["UP", "DOWN"] as const) {
  const b = s.bySide[k];
  console.log(`  ${k}: ${b.lots} lots, ${b.won} won, ${usd(b.pnlUsd)} on $${b.stakedUsd.toFixed(2)}`);
}
console.log(`reasons (ticks): ${JSON.stringify(Object.fromEntries(Object.entries(s.reasons).sort((a, b) => b[1] - a[1])))}`);
console.log(`wrote ${outDir}/{summary.json,equity.csv,decisions-v2.jsonl,trades-v2.jsonl,pnl-v2.jsonl} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

execFileSync(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), "scripts/paper/windows.ts", outDir, "--offline"], { stdio: "inherit" });

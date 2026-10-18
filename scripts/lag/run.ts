/**
 * Live paper test of the Binance-lead ("lag") edge. Paper only: no order code, no wallet, no .env.
 *
 *   npm run lag:paper
 *   LAG_THETA=0.2 LAG_LATENCY_MS=250 LAG_SLIPPAGE=0.02 LAG_STAKE_USD=100 LAG_MAX_PER_WINDOW=1 LAG_OUT=data/lag-paper
 *   LAG_DURATION_SEC=1200   stop by itself after this many seconds (default: run until SIGINT)
 *   LAG_START_BALANCE=10000 LAG_STAKE_PCT=0.03   stake 3% of the balance per bet instead of a fixed LAG_STAKE_USD
 *   PORT or LAG_WEB_PORT=8080 [LAG_WEB_PASSWORD=...]   serve the live web view (Railway sets PORT)
 *   LAG_LATENCY_MS=auto [LAG_LATENCY_EXTRA_MS=10]   paper order delay = measured CLOB round trip + extra (250 until measured)
 *   LAG_STAKE_REDUCED=0.005 LAG_LOSS_STREAK=3 LAG_REDUCED_BETS=2   after 3 straight losses bet 0.5% while losing, at most 2 bets, then back to LAG_STAKE_PCT
 *   LAG_MIN_LEFT=10 LAG_MAX_LEFT=290   only bet with this many seconds left in the window
 *   LAG_HOUR_STAKES="0-5:0.05,5-8:0.005" [LAG_HOUR_TZ=Europe/Bucharest]   stake 5% from 00:00 to 05:00 and 0.5% from
 *     05:00 to 08:00 local time instead of LAG_STAKE_PCT; a reduced stake after losses is never above the range's
 *     (every strategy)
 *   LAG_NAME="Lag bot"   title of the web view
 *   LAG_RECORD=1   also write the millisecond recorder (events.jsonl, ~2.5 GB/day); off by default
 *   LAG_VARIANTS="gap15:0.15,gap20:0.20,btc15m:0.10:15"   more strategies on the same feeds, same settings but this
 *     trigger (and optionally window length in minutes, 5 or 15); each keeps its own bets in LAG_OUT-<key> and gets a
 *     tab in the web view
 *   --headless or LAG_HEADLESS=1   one console line per second instead of the dashboard (the default off a TTY)
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { render, type Instance } from "ink";
import { LagEngine } from "../../src/lag/engine.js";
import { startWeb } from "../../src/lag/web.js";
import { DEFAULT_CONFIG, type LagConfig } from "../../src/lag/signal.js";
import { LagApp, type LagFrame } from "../../src/tui/LagApp.js";

function envNum(name: string, dflt: number, ok: (x: number) => boolean): number {
  const raw = process.env[name];
  if (raw == null || raw === "") return dflt;
  const x = Number(raw);
  if (!Number.isFinite(x) || !ok(x)) throw new Error(`${name}=${raw} is out of range`);
  return x;
}

const calibration = JSON.parse(readFileSync(new URL("../../src/edge/calibration.json", import.meta.url), "utf8")) as { volScale?: number };
const cfg: LagConfig = {
  ...DEFAULT_CONFIG,
  theta: envNum("LAG_THETA", DEFAULT_CONFIG.theta, (x) => x > 0 && x < 1),
  maxPerWindow: envNum("LAG_MAX_PER_WINDOW", DEFAULT_CONFIG.maxPerWindow, (x) => Number.isInteger(x) && x >= 1),
  latencyMs: process.env.LAG_LATENCY_MS === "auto" ? DEFAULT_CONFIG.latencyMs : envNum("LAG_LATENCY_MS", DEFAULT_CONFIG.latencyMs, (x) => x >= 0 && x <= 10_000),
  latencyFromRtt: process.env.LAG_LATENCY_MS === "auto",
  latencyExtraMs: envNum("LAG_LATENCY_EXTRA_MS", DEFAULT_CONFIG.latencyExtraMs, (x) => x >= 0 && x <= 1_000),
  slippage: envNum("LAG_SLIPPAGE", DEFAULT_CONFIG.slippage, (x) => x >= 0 && x < 1),
  stakeUsd: envNum("LAG_STAKE_USD", DEFAULT_CONFIG.stakeUsd, (x) => x > 0),
  startBalanceUsd: envNum("LAG_START_BALANCE", DEFAULT_CONFIG.startBalanceUsd, (x) => x > 0),
  stakePct: process.env.LAG_STAKE_PCT ? envNum("LAG_STAKE_PCT", 0, (x) => x > 0 && x <= 1) : null,
  stakeReducedPct: process.env.LAG_STAKE_REDUCED ? envNum("LAG_STAKE_REDUCED", 0, (x) => x > 0 && x <= 1) : null,
  lossStreak: envNum("LAG_LOSS_STREAK", DEFAULT_CONFIG.lossStreak, (x) => Number.isInteger(x) && x >= 1),
  site: process.env.LAG_SITE || undefined,
  reducedBets: envNum("LAG_REDUCED_BETS", DEFAULT_CONFIG.reducedBets, (x) => Number.isInteger(x) && x >= 1),
  minLeftSec: envNum("LAG_MIN_LEFT", DEFAULT_CONFIG.minLeftSec, (x) => x >= 0 && x < 300),
  maxLeftSec: envNum("LAG_MAX_LEFT", DEFAULT_CONFIG.maxLeftSec, (x) => x > 0 && x <= 300),
  volScale: calibration.volScale ?? DEFAULT_CONFIG.volScale,
  hourStakes: hourStakes(),
};

function hourStakes(): LagConfig["hourStakes"] {
  const raw = process.env.LAG_HOUR_STAKES;
  if (!raw) return null;
  const ranges = raw.split(",").map((part) => {
    const [hours, pct] = part.split(":");
    const [from, to] = (hours ?? "").split("-").map(Number);
    const stakePct = Number(pct);
    if (!(Number.isInteger(from) && Number.isInteger(to) && from! >= 0 && from! < 24 && to! >= 0 && to! <= 24 && from !== to && stakePct > 0 && stakePct <= 1))
      throw new Error(`LAG_HOUR_STAKES entry "${part}" should look like 0-5:0.05`);
    return { from: from!, to: to!, stakePct };
  });
  return { tz: process.env.LAG_HOUR_TZ || "Europe/Bucharest", ranges };
}
const out = resolve(process.env.LAG_OUT || "data/lag-paper");
const variants = (process.env.LAG_VARIANTS ?? "").split(",").filter(Boolean).map((v) => {
  const [key, theta, minutes = "5"] = v.split(":");
  const t = Number(theta), windowSec = Number(minutes) * 60;
  if (!key || !/^[a-z0-9-]+$/.test(key) || !(t > 0 && t < 1) || (windowSec !== 300 && windowSec !== 900))
    throw new Error(`LAG_VARIANTS entry "${v}" should look like gap15:0.15 or btc15m:0.10:15`);
  // Keep the same margins from the window's start and end as the 5m settings.
  return { key, cfg: { ...cfg, theta: t, windowSec, maxLeftSec: windowSec - (cfg.windowSec - cfg.maxLeftSec) }, outDir: `${out}-${key}` };
});
const durationSec = envNum("LAG_DURATION_SEC", 0, (x) => x >= 0);

const headless = process.argv.includes("--headless") || process.env.LAG_HEADLESS === "1" || !process.stdout.isTTY;
const LOG_KEEP = 200;
const logTail: string[] = [];
let emit: ((f: LagFrame) => void) | null = null;

const log = headless
  ? (line: string) => console.log(line)
  : (line: string) => {
      logTail.push(line);
      if (logTail.length > LOG_KEEP) logTail.splice(0, logTail.length - LOG_KEEP);
    };
log(`lag paper: out=${out} ${JSON.stringify(cfg)}${durationSec ? ` duration=${durationSec}s` : ""}`);
for (const v of variants) log(`strategy ${v.key}: theta=${v.cfg.theta} window=${v.cfg.windowSec}s out=${v.outDir}`);
const webPort = Number(process.env.LAG_WEB_PORT || process.env.PORT || 0);
// Only the terminal view wants a snapshot pushed 4x a second; the web view builds one per request.
let started = false;
const engine = new LagEngine(cfg, out, {
  log, record: process.env.LAG_RECORD === "1", variants,
  onSnapshot: headless ? undefined : (snap) => emit?.({ snap, log: logTail }),
});
const nameOf = (c: LagConfig) => `${c.windowSec === 300 ? "" : `${c.windowSec / 60}m `}Gap ${Math.round(c.theta * 100)}`;
if (webPort > 0) startWeb(webPort, engine.strategies().map(({ key, cfg: c }) => ({
  key, name: nameOf(c),
  snapshot: () => (started ? engine.snapshot(undefined, key) : null),
  ledger: () => engine.ledger(key), signals: () => engine.signals(key), outcomes: () => engine.outcomes(key), series: () => engine.chartSeries(key),
})), process.env.LAG_WEB_PASSWORD || null, log, process.env.LAG_NAME || "Lag Bot");

let ui: Instance | null = null;
let stopping = false;
async function shutdown(why: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  ui?.unmount();
  console.log(`stopping (${why}): ${JSON.stringify(engine.counts)}`);
  await engine.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
if (durationSec) setTimeout(() => void shutdown(`duration ${durationSec}s`), durationSec * 1000);

if (!headless) {
  ui = render(React.createElement(LagApp, { subscribe: (fn) => ((emit = fn), () => (emit = null)) }));
  void ui.waitUntilExit().then(() => shutdown("quit"));
}
await engine.start();
started = true;

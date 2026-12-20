import { resolve } from "node:path";
import { fixtureMarketSource } from "./adapters/polymarket/fixture.js";
import { liveMarketSource } from "./adapters/polymarket/live.js";
import { RtdsFeed } from "./adapters/polymarket/rtds.js";
import { typeSafeJudge } from "./adapters/jev/typesafe.js";
import { dryExecutor } from "./broker/dry.js";
import { LiveBroker, liveExecutor } from "./broker/live.js";
import { logPen } from "./dryrun/log-pen.js";
import { loadCalibration, type CalibrationFile } from "./edge/calibration.js";
import { defaultPnLPath } from "./pnl/ledger.js";
import type { Judge, MarketSource, OrderExecutor, SessionConfig } from "./domain.js";

export type EnvBag = {
  TYPESAFE_API_KEY?: string;
  USE_JEV?: string;
  POLYMARKET_SOURCE?: string;
  BTC_UPDOWN_SLUG?: string;
  TICK_MS?: string;
  MIN_EDGE?: string;
  EXIT_EDGE?: string;
  STOP_LOSS_PCT?: string;
  MIN_SECONDS_TO_ENTER?: string;
  MAX_SECONDS_TO_ENTER?: string;
  MAX_ENTRIES_PER_WINDOW?: string;
  MAX_WINDOW_SPEND_USD?: string;
  ENTRY_COOLDOWN_SEC?: string;
  STARTING_BALANCE_USD?: string;
  KELLY_FRACTION?: string;
  MIN_TRADE_USD?: string;
  MAX_TRADE_USD?: string;
  JEV_EVERY_MS?: string;
  MAX_DAILY_LOSS_USD?: string;
  MAX_CONSECUTIVE_LOSSES?: string;
  MAX_OPEN_EXPOSURE_USD?: string;
  FIXTURE_PATH?: string;
  LIVE_TRADING?: string;
  PNL_PATH?: string;
  WALLET_PVK?: string;
  POLYMARKET_FUNDER?: string;
  SIGNATURE_TYPE?: string;
  POLYGON_RPC_URL?: string;
};

export type LoadConfigOptions = {
  /** --dry-run: forces paper trading regardless of LIVE_TRADING. */
  forceDry?: boolean;
  /** --jev: ask Jev (TypeSafe) as well. Off by default; USE_JEV=1 does the same. */
  jev?: boolean;
  /** --no-jev: never ask Jev, even if USE_JEV=1. */
  noJev?: boolean;
  overrides?: Partial<SessionConfig>;
  calibration?: CalibrationFile;
};

function num(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Build SessionConfig from env. There is no silent fallback: the market source must be `live` (default)
 * or explicitly `fixture` (dry-run only). Jev is opt-in (--jev or USE_JEV=1), and then a missing key is an error.
 */
export function loadConfig(env: NodeJS.ProcessEnv | EnvBag, opts: LoadConfigOptions = {}): SessionConfig & { calibration: CalibrationFile } {
  const e = env as EnvBag;
  const cal = opts.calibration ?? loadCalibration();
  const liveTrading = !opts.forceDry && (e.LIVE_TRADING === "1" || e.LIVE_TRADING === "true");
  const source = (e.POLYMARKET_SOURCE ?? "live").toLowerCase();
  if (source !== "live" && source !== "fixture") throw new Error(`POLYMARKET_SOURCE must be live|fixture, got ${source}`);
  if (liveTrading && source !== "live") throw new Error("Refusing LIVE_TRADING with POLYMARKET_SOURCE=fixture (fake token IDs)");
  // Stakes scale with the bankroll; live must not size real orders off the 10k paper default.
  if (liveTrading && !e.STARTING_BALANCE_USD?.trim()) throw new Error("LIVE_TRADING=1 requires STARTING_BALANCE_USD (the real bankroll)");

  const useJev = !opts.noJev && (opts.jev === true || e.USE_JEV === "1");
  let judge: Judge | null = null;
  if (opts.overrides && "judge" in opts.overrides) {
    if (liveTrading) throw new Error("Refusing LIVE_TRADING with an injected judge");
    judge = opts.overrides.judge ?? null;
  } else if (useJev) {
    const apiKey = e.TYPESAFE_API_KEY?.trim();
    if (!apiKey) throw new Error("TYPESAFE_API_KEY is required when Jev is on (--jev / USE_JEV=1)");
    judge = typeSafeJudge({ apiKey, model: "jev-1.13.0" });
  }

  const polymarket: MarketSource =
    opts.overrides?.polymarket ??
    (source === "fixture" ? fixtureMarketSource(resolve(e.FIXTURE_PATH ?? "fixtures/btc-updown-active.json")) : liveMarketSource({ slugOverride: e.BTC_UPDOWN_SLUG || undefined }));

  let executor: OrderExecutor;
  if (opts.overrides?.executor) {
    if (liveTrading) throw new Error("Refusing LIVE_TRADING with an injected executor");
    executor = opts.overrides.executor;
  } else if (liveTrading) {
    const pk = e.WALLET_PVK?.trim();
    if (!pk) throw new Error("LIVE_TRADING=1 requires WALLET_PVK");
    executor = liveExecutor(new LiveBroker({ privateKey: pk, funderAddress: e.POLYMARKET_FUNDER?.trim(), rpcUrl: e.POLYGON_RPC_URL, signatureType: num(e.SIGNATURE_TYPE, 3) }));
  } else {
    executor = dryExecutor();
  }

  const o = opts.overrides ?? {};
  return {
    calibration: cal,
    polymarket,
    feed: o.feed ?? new RtdsFeed(),
    judge,
    pen: o.pen ?? logPen(),
    rules: o.rules ?? {
      minEdge: num(e.MIN_EDGE, cal.minEdge),
      exitEdge: num(e.EXIT_EDGE, 0.02),
      stopLossPct: num(e.STOP_LOSS_PCT, 0),
      minSecondsToEnter: num(e.MIN_SECONDS_TO_ENTER, cal.minSecondsToEnter),
      maxSecondsToEnter: num(e.MAX_SECONDS_TO_ENTER, cal.maxSecondsToEnter),
      maxEntriesPerWindow: num(e.MAX_ENTRIES_PER_WINDOW, 6),
      maxWindowSpendUsd: num(e.MAX_WINDOW_SPEND_USD, 3000),
      entryCooldownSec: num(e.ENTRY_COOLDOWN_SEC, 5),
      kellyFraction: num(e.KELLY_FRACTION, 0.25),
      minTradeUsd: num(e.MIN_TRADE_USD, 100),
      maxTradeUsd: num(e.MAX_TRADE_USD, 1000),
      dataSuspectVeto: cal.dataSuspectVeto,
    },
    startingBalanceUsd: o.startingBalanceUsd ?? num(e.STARTING_BALANCE_USD, 10_000),
    jevEveryMs: o.jevEveryMs ?? num(e.JEV_EVERY_MS, 10_000),
    tickMs: o.tickMs ?? num(e.TICK_MS, 1_000),
    pnlPath: o.pnlPath ?? resolve(e.PNL_PATH ?? defaultPnLPath()),
    liveTrading,
    executor,
    risk: o.risk ?? {
      maxDailyLossUsd: num(e.MAX_DAILY_LOSS_USD, 2000),
      maxConsecutiveLosses: num(e.MAX_CONSECUTIVE_LOSSES, 6),
      maxOpenExposureUsd: num(e.MAX_OPEN_EXPOSURE_USD, 3000),
    },
    now: o.now ?? (() => Date.now()),
  };
}

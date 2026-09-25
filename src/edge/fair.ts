import type { Side } from "../domain.js";

/** Default 5m BTC return vol (~28 bps) when realized σ is unavailable. */
export const DEFAULT_SIGMA_5M = 0.0028;

/** Abrupt odds drop that looks like crowd panic, not oracle move. */
export const FLASH_CRASH_DROP = 0.15;

/** Prior 15m move that often gets over-extrapolated into the next 5m. */
export const OVEREXTEND_15M_PCT = 0.4;

/**
 * Approximate standard normal CDF (Abramowitz & Stegun 26.2.17).
 * Good enough for fair-P in a trading loop; not for crypto proofs.
 */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return 0.5;
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p =
    d *
    t *
    (0.3193815 +
      t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

/**
 * Fair P(UP) assuming remaining move is Brownian with 5m vol σ.
 * z = returnVsBeat / (σ √(tRemaining/300)).
 */
export function fairPUp(args: {
  returnVsBeat: number;
  secondsRemaining: number | null;
  windowLengthSec: number;
  sigma5m: number | null;
}): { fairPUp: number; zScore: number; sigmaUsed: number } | null {
  const { returnVsBeat, secondsRemaining, windowLengthSec, sigma5m } = args;
  if (!Number.isFinite(returnVsBeat)) return null;
  const sigma =
    sigma5m != null && sigma5m > 1e-6 ? sigma5m : DEFAULT_SIGMA_5M;
  const window = windowLengthSec > 0 ? windowLengthSec : 300;
  const tSec =
    secondsRemaining == null
      ? window
      : Math.max(1, Math.min(window, secondsRemaining));
  const tFrac = tSec / window;
  const denom = sigma * Math.sqrt(tFrac);
  if (!(denom > 0)) return null;
  const zScore = returnVsBeat / denom;
  const p = normalCdf(zScore);
  return {
    fairPUp: Math.min(0.999, Math.max(0.001, p)),
    zScore,
    sigmaUsed: sigma,
  };
}

export type EdgeSlice = {
  secondsRemaining: number | null;
  timeFrac: number | null;
  marketImpliedUp: number;
  marketImpliedDown: number;
  upAsk: number | null;
  downAsk: number | null;
  fairPUp: number | null;
  fairPDown: number | null;
  zScore: number | null;
  sigma5mUsed: number | null;
  edgeUpVsAsk: number | null;
  edgeDownVsAsk: number | null;
  preferredSide: Side | null;
  preferredEdge: number | null;
  thesis: string;
};

export function buildEdge(args: {
  upMid: number;
  downMid: number;
  upAsk: number | null;
  downAsk: number | null;
  returnVsBeat: number | null;
  secondsRemaining: number | null;
  windowLengthSec: number;
  sigma5m: number | null;
  return15mPct: number | null;
  flashCrashSide: Side | null;
}): EdgeSlice {
  const marketImpliedUp = clamp01(args.upMid);
  const marketImpliedDown = clamp01(args.downMid);
  const secs = args.secondsRemaining;
  const timeFrac =
    secs != null && args.windowLengthSec > 0
      ? Math.max(0, Math.min(1, secs / args.windowLengthSec))
      : null;

  let fair: ReturnType<typeof fairPUp> = null;
  if (args.returnVsBeat != null) {
    fair = fairPUp({
      returnVsBeat: args.returnVsBeat,
      secondsRemaining: secs,
      windowLengthSec: args.windowLengthSec,
      sigma5m: args.sigma5m,
    });
  }

  const fairUp = fair?.fairPUp ?? null;
  const fairDown = fairUp != null ? 1 - fairUp : null;
  const edgeUpVsAsk =
    fairUp != null && args.upAsk != null && args.upAsk > 0
      ? fairUp - args.upAsk
      : null;
  const edgeDownVsAsk =
    fairDown != null && args.downAsk != null && args.downAsk > 0
      ? fairDown - args.downAsk
      : null;

  let preferredSide: Side | null = null;
  let preferredEdge: number | null = null;
  if (edgeUpVsAsk != null || edgeDownVsAsk != null) {
    const upE = edgeUpVsAsk ?? -Infinity;
    const downE = edgeDownVsAsk ?? -Infinity;
    if (upE >= downE && upE > 0) {
      preferredSide = "UP";
      preferredEdge = upE;
    } else if (downE > upE && downE > 0) {
      preferredSide = "DOWN";
      preferredEdge = downE;
    }
  }

  const thesis = buildThesis({
    preferredSide,
    preferredEdge,
    fairUp,
    marketImpliedUp,
    return15mPct: args.return15mPct,
    flashCrashSide: args.flashCrashSide,
    secondsRemaining: secs,
    zScore: fair?.zScore ?? null,
  });

  return {
    secondsRemaining: secs,
    timeFrac,
    marketImpliedUp,
    marketImpliedDown,
    upAsk: args.upAsk,
    downAsk: args.downAsk,
    fairPUp: fairUp,
    fairPDown: fairDown,
    zScore: fair?.zScore ?? null,
    sigma5mUsed: fair?.sigmaUsed ?? null,
    edgeUpVsAsk,
    edgeDownVsAsk,
    preferredSide,
    preferredEdge,
    thesis,
  };
}

export type CrowdSlice = {
  return15mPct: number | null;
  overextendedSide: Side | null;
  upMidDelta: number | null;
  downMidDelta: number | null;
  flashCrashSide: Side | null;
  flashCrashDrop: number | null;
  note: string;
};

export type OddsRegime =
  | "panic_up"
  | "panic_down"
  | "cheap_up"
  | "cheap_down"
  | "rich_up"
  | "rich_down"
  | "aligned"
  | "unknown";

export type OddsSlice = {
  upMids: number[];
  downMids: number[];
  upVelocityPerMin: number | null;
  downVelocityPerMin: number | null;
  mispricingUp: number | null;
  mispricingDown: number | null;
  regime: OddsRegime;
  /** What a sharp odds trader would do right now. */
  playbook: string;
};

/** How far mark can lag fairP before we call odds "caught up". */
export const ODDS_CATCH_SLACK = 0.03;
/** Min absolute profit to bank an odds catch-up. */
export const ODDS_BANK_MIN_EDGE = 0.02;

export function buildOdds(args: {
  upMids: number[];
  downMids: number[];
  spanMs: number | null;
  fairPUp: number | null;
  fairPDown: number | null;
  upMid: number;
  downMid: number;
  upAsk: number | null;
  downAsk: number | null;
  flashCrashSide: Side | null;
}): OddsSlice {
  const upVelocityPerMin = velocityPerMin(args.upMids, args.spanMs);
  const downVelocityPerMin = velocityPerMin(args.downMids, args.spanMs);
  const mispricingUp =
    args.fairPUp != null ? args.fairPUp - args.upMid : null;
  const mispricingDown =
    args.fairPDown != null ? args.fairPDown - args.downMid : null;

  let regime: OddsRegime = "unknown";
  if (args.flashCrashSide === "UP") regime = "panic_up";
  else if (args.flashCrashSide === "DOWN") regime = "panic_down";
  else if (mispricingUp != null && mispricingUp >= 0.1) regime = "cheap_up";
  else if (mispricingDown != null && mispricingDown >= 0.1) regime = "cheap_down";
  else if (mispricingUp != null && mispricingUp <= -0.1) regime = "rich_up";
  else if (mispricingDown != null && mispricingDown <= -0.1) regime = "rich_down";
  else if (mispricingUp != null) regime = "aligned";

  const playbook = buildPlaybook({
    regime,
    mispricingUp,
    mispricingDown,
    fairPUp: args.fairPUp,
    upAsk: args.upAsk,
    downAsk: args.downAsk,
    upVelocityPerMin,
    downVelocityPerMin,
  });

  return {
    upMids: args.upMids.slice(-8),
    downMids: args.downMids.slice(-8),
    upVelocityPerMin,
    downVelocityPerMin,
    mispricingUp,
    mispricingDown,
    regime,
    playbook,
  };
}

function velocityPerMin(
  mids: number[],
  spanMs: number | null,
): number | null {
  if (mids.length < 2 || spanMs == null || spanMs < 1_000) return null;
  const delta = mids[mids.length - 1]! - mids[0]!;
  return (delta / spanMs) * 60_000;
}

function buildPlaybook(args: {
  regime: OddsRegime;
  mispricingUp: number | null;
  mispricingDown: number | null;
  fairPUp: number | null;
  upAsk: number | null;
  downAsk: number | null;
  upVelocityPerMin: number | null;
  downVelocityPerMin: number | null;
}): string {
  const parts: string[] = [];
  switch (args.regime) {
    case "panic_up":
      parts.push("UP odds dumped — buy UP only if fairP(UP) still >> ask");
      break;
    case "panic_down":
      parts.push("DOWN odds dumped — buy DOWN only if fairP(DOWN) still >> ask");
      break;
    case "cheap_up":
      parts.push("UP shares cheap vs fairP — prefer BUY UP / hold UP");
      break;
    case "cheap_down":
      parts.push("DOWN shares cheap vs fairP — prefer BUY DOWN / hold DOWN");
      break;
    case "rich_up":
      parts.push("UP shares rich vs fairP — avoid BUY UP; bank if already long UP");
      break;
    case "rich_down":
      parts.push(
        "DOWN shares rich vs fairP — avoid BUY DOWN; bank if already long DOWN",
      );
      break;
    case "aligned":
      parts.push("odds ≈ fairP — no clear odds trade; require strong oracle z");
      break;
    default:
      parts.push("odds regime unclear — abstain unless edge.preferredSide set");
  }
  if (args.mispricingUp != null) {
    parts.push(`mispricingUp=${(args.mispricingUp * 100).toFixed(1)}pp`);
  }
  if (args.upVelocityPerMin != null) {
    parts.push(`UP mid vel ${args.upVelocityPerMin >= 0 ? "+" : ""}${args.upVelocityPerMin.toFixed(2)}/min`);
  }
  if (args.downVelocityPerMin != null) {
    parts.push(`DOWN mid vel ${args.downVelocityPerMin >= 0 ? "+" : ""}${args.downVelocityPerMin.toFixed(2)}/min`);
  }
  return parts.join(" · ");
}

export function buildCrowd(args: {
  return15mPct: number | null;
  upMidDelta: number | null;
  downMidDelta: number | null;
}): CrowdSlice {
  const r = args.return15mPct;
  let overextendedSide: Side | null = null;
  if (r != null && Math.abs(r) >= OVEREXTEND_15M_PCT) {
    overextendedSide = r > 0 ? "UP" : "DOWN";
  }

  let flashCrashSide: Side | null = null;
  let flashCrashDrop: number | null = null;
  const drops: Array<{ side: Side; drop: number }> = [];
  if (args.upMidDelta != null && args.upMidDelta <= -FLASH_CRASH_DROP) {
    drops.push({ side: "UP", drop: -args.upMidDelta });
  }
  if (args.downMidDelta != null && args.downMidDelta <= -FLASH_CRASH_DROP) {
    drops.push({ side: "DOWN", drop: -args.downMidDelta });
  }
  if (drops.length > 0) {
    drops.sort((a, b) => b.drop - a.drop);
    flashCrashSide = drops[0]!.side;
    flashCrashDrop = drops[0]!.drop;
  }

  const bits: string[] = [];
  if (overextendedSide) {
    bits.push(
      `15m move ${r!.toFixed(2)}% — crowd often overprices ${overextendedSide} continuation`,
    );
  }
  if (flashCrashSide && flashCrashDrop != null) {
    bits.push(
      `odds flash: ${flashCrashSide} mid −${flashCrashDrop.toFixed(2)} (panic ≠ oracle)`,
    );
  }
  if (bits.length === 0) {
    bits.push("no strong crowd extrapolation / odds-flash signal");
  }

  return {
    return15mPct: r,
    overextendedSide,
    upMidDelta: args.upMidDelta,
    downMidDelta: args.downMidDelta,
    flashCrashSide,
    flashCrashDrop,
    note: bits.join(" · "),
  };
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(0.999, Math.max(0.001, n));
}

function buildThesis(args: {
  preferredSide: Side | null;
  preferredEdge: number | null;
  fairUp: number | null;
  marketImpliedUp: number;
  return15mPct: number | null;
  flashCrashSide: Side | null;
  secondsRemaining: number | null;
  zScore: number | null;
}): string {
  const parts: string[] = [];
  if (args.fairUp != null) {
    parts.push(
      `fairP(UP)=${args.fairUp.toFixed(3)} vs mid ${args.marketImpliedUp.toFixed(3)}` +
        (args.zScore != null ? ` (z=${args.zScore.toFixed(2)})` : ""),
    );
  }
  if (args.preferredSide && args.preferredEdge != null) {
    parts.push(
      `+EV ${args.preferredSide} edge=${(args.preferredEdge * 100).toFixed(1)}pp vs ask`,
    );
  } else {
    parts.push("no clear ask-edge after fair-P");
  }
  if (args.secondsRemaining != null) {
    parts.push(`${args.secondsRemaining}s left`);
  }
  if (args.flashCrashSide) {
    parts.push(`fade panic on ${args.flashCrashSide} odds`);
  }
  if (
    args.return15mPct != null &&
    Math.abs(args.return15mPct) >= OVEREXTEND_15M_PCT
  ) {
    parts.push(`beware 15m extrapolation (${args.return15mPct.toFixed(2)}%)`);
  }
  return parts.join(" · ");
}

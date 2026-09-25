import type { Side, SpotPath } from "../domain.js";

/** A 60s TWAP fully catches a held spot in 60s, and no faster than time left. */
const TWAP_WINDOW_SEC = 60;

/**
 * |z| buckets from the live journal: under 0.35 was a coin flip,
 * 0.35–0.8 was where flipped prints got sold, 0.8+ was a real lead.
 */
const NOISE_SIGMA = 0.35;
const DECISIVE_SIGMA = 0.8;

export type LeadQuality = "noise" | "lean" | "decisive" | "unknown";

export type RefTapeSample = {
  atMs: number;
  binance: number;
  twap: number | null;
};

export type TapeBrief = {
  binanceLast: number;
  spotLeadBps: number | null;
  spotDistanceBps: number | null;
  projectedSide: Side | null;
  projectedDistanceBps: number | null;
  printAgreesWithSpot: boolean | null;
  leadBpsDelta: number | null;
  leadWindowMs: number | null;
  oneSigmaUsd: number | null;
  leadInSigma: number | null;
  leadQuality: LeadQuality;
  straddledBeat: boolean | null;
  minutesClosedUp: number | null;
  minutesClosedDown: number | null;
  lastMinuteSide: Side | null;
  note: string;
};

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function bps(px: number, beat: number): number {
  return ((px - beat) / beat) * 10_000;
}

function sideOf(px: number, beat: number): Side {
  return px >= beat ? "UP" : "DOWN";
}

function refPx(s: RefTapeSample): number | null {
  if (s.twap != null && s.twap > 0) return s.twap;
  if (s.binance > 0) return s.binance;
  return null;
}

function leadQualityOf(z: number | null): LeadQuality {
  if (z == null || !Number.isFinite(z)) return "unknown";
  const a = Math.abs(z);
  if (a < NOISE_SIGMA) return "noise";
  if (a < DECISIVE_SIGMA) return "lean";
  return "decisive";
}

export function buildTape(args: {
  binanceLast: number;
  twap: number | null;
  priceToBeat: number | null;
  sideImplied: Side | null;
  distanceUsd: number | null;
  zScore: number | null;
  sigma: number | null;
  secondsRemaining: number | null;
  windowLengthSec: number;
  path: SpotPath | null;
  samples: RefTapeSample[];
  nowMs: number;
}): TapeBrief {
  const beat =
    args.priceToBeat != null && args.priceToBeat > 0 ? args.priceToBeat : null;
  const twap = args.twap != null && args.twap > 0 ? args.twap : null;
  const binance = args.binanceLast;

  const spotLeadBps =
    twap != null && binance > 0 ? r2(((binance - twap) / twap) * 10_000) : null;
  const spotDistanceBps = beat != null && binance > 0 ? r2(bps(binance, beat)) : null;

  let projected: number | null = null;
  if (twap != null && binance > 0) {
    const horizon =
      args.secondsRemaining == null
        ? TWAP_WINDOW_SEC
        : Math.max(0, Math.min(TWAP_WINDOW_SEC, args.secondsRemaining));
    projected = twap + (horizon / 60) * (binance - twap);
  } else if (binance > 0) {
    projected = binance;
  }

  const projectedSide = projected != null && beat != null ? sideOf(projected, beat) : null;
  const projectedDistanceBps =
    projected != null && beat != null ? r2(bps(projected, beat)) : null;
  const printAgreesWithSpot =
    args.sideImplied != null && projectedSide != null
      ? args.sideImplied === projectedSide
      : null;

  let leadBpsDelta: number | null = null;
  let leadWindowMs: number | null = null;
  if (beat != null && args.samples.length >= 2) {
    const newestPx = twap ?? (binance > 0 ? binance : null);
    let older: RefTapeSample | null = null;
    for (const s of args.samples) {
      const age = args.nowMs - s.atMs;
      if (age >= 8_000 && age <= 45_000) {
        older = s;
        break;
      }
    }
    const olderPx = older != null ? refPx(older) : null;
    if (newestPx != null && olderPx != null && older != null) {
      leadBpsDelta = r2(bps(newestPx, beat) - bps(olderPx, beat));
      leadWindowMs = args.nowMs - older.atMs;
    }
  }

  const z =
    args.zScore != null && Number.isFinite(args.zScore) ? args.zScore : null;
  let oneSigmaUsd: number | null = null;
  if (z != null && Math.abs(z) >= 0.05 && args.distanceUsd != null) {
    oneSigmaUsd = Math.round(Math.abs(args.distanceUsd / z));
  } else if (beat != null && args.sigma != null && args.sigma > 0) {
    const window = args.windowLengthSec > 0 ? args.windowLengthSec : 300;
    const tSec =
      args.secondsRemaining == null
        ? window
        : Math.max(1, Math.min(window, args.secondsRemaining));
    oneSigmaUsd = Math.round(beat * args.sigma * Math.sqrt(tSec / window));
  }

  const leadInSigma = z != null ? r2(z) : null;
  const leadQuality = leadQualityOf(z);

  let straddledBeat: boolean | null = null;
  let minutesClosedUp: number | null = null;
  let minutesClosedDown: number | null = null;
  if (beat != null && args.path != null) {
    straddledBeat = args.path.high > beat && args.path.low < beat;
    if (args.path.closes.length > 0) {
      minutesClosedUp = args.path.closes.filter((c) => c >= beat).length;
      minutesClosedDown = args.path.closes.length - minutesClosedUp;
    }
  }

  let lastMinuteSide: Side | null = null;
  if (args.path != null && Number.isFinite(args.path.lastBarReturnPct)) {
    if (args.path.lastBarReturnPct > 0) lastMinuteSide = "UP";
    else if (args.path.lastBarReturnPct < 0) lastMinuteSide = "DOWN";
  }

  return {
    binanceLast: binance,
    spotLeadBps,
    spotDistanceBps,
    projectedSide,
    projectedDistanceBps,
    printAgreesWithSpot,
    leadBpsDelta,
    leadWindowMs,
    oneSigmaUsd,
    leadInSigma,
    leadQuality,
    straddledBeat,
    minutesClosedUp,
    minutesClosedDown,
    lastMinuteSide,
    note: tapeNote({
      sideImplied: args.sideImplied,
      leadQuality,
      leadInSigma,
      oneSigmaUsd,
      spotLeadBps,
      projectedSide,
      printAgreesWithSpot,
      straddledBeat,
      leadBpsDelta,
      leadWindowMs,
    }),
  };
}

function tapeNote(t: {
  sideImplied: Side | null;
  leadQuality: LeadQuality;
  leadInSigma: number | null;
  oneSigmaUsd: number | null;
  spotLeadBps: number | null;
  projectedSide: Side | null;
  printAgreesWithSpot: boolean | null;
  straddledBeat: boolean | null;
  leadBpsDelta: number | null;
  leadWindowMs: number | null;
}): string {
  const parts: string[] = [];
  if (t.leadQuality === "noise") {
    const z = t.leadInSigma != null ? `${t.leadInSigma.toFixed(2)}σ` : "tiny";
    const usd = t.oneSigmaUsd != null ? `, ±$${t.oneSigmaUsd} still typical` : "";
    parts.push(
      `printed side ${t.sideImplied ?? "?"} is noise (${z}${usd}) — not a high-confidence call`,
    );
  } else if (t.leadQuality === "lean") {
    parts.push(
      `lead is only ${t.leadInSigma?.toFixed(2) ?? "?"}σ (${t.sideImplied ?? "?"}) — can still flip`,
    );
  } else if (t.leadQuality === "decisive") {
    parts.push(
      `lead is ${t.leadInSigma?.toFixed(2) ?? "?"}σ on ${t.sideImplied ?? "?"}`,
    );
  }

  if (t.printAgreesWithSpot === false && t.projectedSide != null) {
    const lead =
      t.spotLeadBps != null ? ` (spot ${t.spotLeadBps >= 0 ? "+" : ""}${t.spotLeadBps.toFixed(1)} bps vs TWAP)` : "";
    parts.push(
      `TWAP print is stale: spot projects ${t.projectedSide}${lead}`,
    );
  } else if (t.spotLeadBps != null && Math.abs(t.spotLeadBps) >= 1) {
    parts.push(
      `spot is ${t.spotLeadBps >= 0 ? "above" : "below"} the 60s TWAP by ${Math.abs(t.spotLeadBps).toFixed(1)} bps`,
    );
  }

  if (t.straddledBeat) {
    parts.push("this window already traded both sides of the beat");
  }

  if (t.leadBpsDelta != null && t.leadWindowMs != null) {
    const sec = Math.round(t.leadWindowMs / 1000);
    const dir = t.leadBpsDelta >= 0 ? "up" : "down";
    parts.push(
      `settlement lead moved ${dir} ${Math.abs(t.leadBpsDelta).toFixed(1)} bps over ${sec}s`,
    );
  }

  return parts.join(". ");
}

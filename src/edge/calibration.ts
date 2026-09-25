/**
 * Logistic calibrator that turns code fair value + market mid (+ Jev's narrow answers) into p_final.
 * Weights are fitted offline on train windows by scripts/research/backtest.ts and stored in calibration.json.
 * Jev never outputs the final probability: its answers are only inputs here.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { JevFeatures } from "../adapters/jev/questions.js";
import { logit, predictLogistic } from "./calibrator.js";

export const REGIME_KEYS = ["calm_trend", "calm_chop", "volatile_trend", "volatile_chop"] as const;

export type CalibrationFile = {
  fittedAt: string;
  trainWindows: string;
  volScale: number;
  /** [1, logit(fair), logit(mid)] */
  wFairMid: number[];
  /** featFairMidJev order; null when Jev did not help on train. */
  wFairMidJev: number[] | null;
  /** Entry gate p - ask - fee > minEdge, tuned on train. */
  minEdge: number;
  minSecondsToEnter: number;
  maxSecondsToEnter: number;
  /** Veto an entry when Jev's data_suspect exceeds this. */
  dataSuspectVeto: number;
  note: string;
};

export function featFairMid(fair: number, mid: number): number[] {
  return [1, logit(fair), logit(mid)];
}

export function featFairMidJev(fair: number, mid: number, j: JevFeatures): number[] {
  const lf = logit(fair);
  return [
    1, lf, logit(mid), logit(j.upWins),
    (j.leadCanFlip - 0.5) * lf, (j.momentumAgrees - 0.5) * lf,
    j.dataSuspect, ...REGIME_KEYS.map((k) => (j.regime[k] ?? 0) * lf),
  ];
}

/** p_final(UP). Falls back to the fair+mid calibrator when Jev is unavailable. */
export function pFinalUp(c: CalibrationFile, fair: number, mid: number, jev: JevFeatures | null): { p: number; usedJev: boolean } {
  if (jev && c.wFairMidJev) return { p: predictLogistic(c.wFairMidJev, featFairMidJev(fair, mid, jev)), usedJev: true };
  return { p: predictLogistic(c.wFairMid, featFairMid(fair, mid)), usedJev: false };
}

export const CALIBRATION_PATH = fileURLToPath(new URL("./calibration.json", import.meta.url));

export function loadCalibration(path = CALIBRATION_PATH): CalibrationFile {
  const c = JSON.parse(readFileSync(path, "utf8")) as CalibrationFile;
  if (!Array.isArray(c.wFairMid) || c.wFairMid.length !== 3) throw new Error(`bad calibration file ${path}`);
  return c;
}

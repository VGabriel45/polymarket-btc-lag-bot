import { choice, noul } from "@typesafe-ai/sdk";

/**
 * Jev questions over the bucketed state from src/edge/state.ts.
 * Code computes every number; Jev answers narrow judgments. Answers are
 * features for the calibrator (src/edge/calibrator.ts), never orders.
 */
export const JEV_QUESTIONS = {
  /** The question the held position actually pays on. */
  up_wins: noul(
    "Will this 5-minute window resolve UP, meaning the final 60-second TWAP ends at or above the price to beat?",
  ),
  regime: choice("Which best describes current short-term BTC conditions for this window?", {
    calm_trend: "Low volatility and spot moving steadily in one direction",
    calm_chop: "Low volatility and spot moving back and forth without direction",
    volatile_trend: "High volatility and spot moving strongly in one direction",
    volatile_chop: "High volatility and spot swinging both ways",
    data_unreliable: "Inputs are stale, missing, or contradictory",
  }),
  momentum_agrees: noul(
    "Does recent spot momentum point in the same direction as the current lead over the price to beat?",
  ),
  lead_can_flip: noul(
    "Is the current lead small enough relative to the remaining volatility and time that the outcome could still flip?",
  ),
  data_suspect: noul("Is any input stale, missing, or inconsistent with the others?"),
};

export type JevFeatures = {
  upWins: number;
  momentumAgrees: number;
  leadCanFlip: number;
  dataSuspect: number;
  regime: Record<string, number>;
};

export function parseJevAnswers(a: Record<string, unknown>): JevFeatures {
  const n = (k: string) => {
    const v = Number((a[k] as { noul?: unknown } | undefined)?.noul);
    if (!Number.isFinite(v)) throw new Error(`Jev answer ${k} missing`);
    return v;
  };
  const reg = (a.regime as { probabilities?: Record<string, number> } | undefined)?.probabilities ?? {};
  return {
    upWins: n("up_wins"),
    momentumAgrees: n("momentum_agrees"),
    leadCanFlip: n("lead_can_flip"),
    dataSuspect: n("data_suspect"),
    regime: reg,
  };
}

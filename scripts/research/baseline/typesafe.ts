import { TypeSafeClient, choice, type EntryType } from "@typesafe-ai/sdk";
import {
  parseConfidence,
  type FactsForJev,
  type Judge,
  type JudgeOpinion,
  type JudgeStance,
  type Side,
} from "./domain.js";

export const SIDE_Q = [
  "Polymarket BTC Up/Down 5-minute market.",
  "Read state.settlement and state.tape before anything else.",
  "UP wins only if the final 60s TWAP is still >= priceToBeat. sideImplied is who that lagging average is on right now, not the probability.",
  "tape.leadInSigma is the lead in units of vol still left. tape.oneSigmaUsd is a typical remaining move in dollars.",
  "tape.leadQuality noise (|leadInSigma| < 0.35) is a coin flip: confidence near 0.55, probabilities near helpers.fairP, not 0.9+.",
  "tape.leadQuality lean can still flip. Only decisive (|leadInSigma| >= 0.8) supports confidence above 0.9.",
  "tape.spotLeadBps is Binance minus the 60s TWAP. The TWAP chases spot. If tape.printAgreesWithSpot is false, the printed side is stale — weight tape.projectedSide.",
  "tape.straddledBeat means price already traded both sides of the beat this window.",
  "The book is the price you pay. helpers.fairPUp and fairPDown are the probabilities to match unless the lead is decisive and the print agrees with spot.",
].join(" ");

export const STANCE_Q = [
  "Given state.position and your view of the window, what should the bot do NOW?",
  "ENTER = open/add the side you chose (flat or flip). HOLD = keep current open position. EXIT = sell open position. ABSTAIN = do nothing.",
  "If position.kind is open, choose HOLD. The app banks a small profit on its own and flats the trade on a short timer. EXIT and flipping are ignored.",
  "If flat and tape.leadQuality is noise, or tape.printAgreesWithSpot is false, choose ABSTAIN.",
  "Prefer ABSTAIN when edge is unclear. Prefer HOLD while a position is open.",
  "After an EXIT the bot can ENTER again this window (up to a few fills, with cooldown) if a new edge appears — do not refuse a second trade just because you already traded.",
].join(" ");

function parseStance(raw: string): JudgeStance | null {
  const s = raw.toUpperCase();
  if (s === "ENTER" || s === "HOLD" || s === "EXIT" || s === "ABSTAIN") {
    return s;
  }
  return null;
}

export function typeSafeJudge(opts: {
  apiKey: string;
  model: "jev-1.13.0";
}): Judge {
  if (!opts.apiKey) {
    throw new Error("TYPESAFE_API_KEY missing — refuse silent stub");
  }
  const client = new TypeSafeClient({ apiKey: opts.apiKey });

  return {
    async ask(facts: FactsForJev): Promise<JudgeOpinion> {
      const result = await client.systemOne({
        state: facts as unknown as EntryType,
        model: opts.model,
        questions: {
          side: choice(SIDE_Q, {
            UP: "UP is more likely / better +EV this window",
            DOWN: "DOWN is more likely / better +EV this window",
          }),
          stance: choice(STANCE_Q, {
            ENTER: "Open or flip into the chosen side now",
            HOLD: "Keep the current open position",
            EXIT: "Sell the current open position now",
            ABSTAIN: "Do nothing this tick",
          }),
        },
      });

      const sideAns = result.answers.side;
      const side = sideAns.choice as Side;
      if (side !== "UP" && side !== "DOWN") {
        throw new Error(`unexpected Jev side: ${String(sideAns.choice)}`);
      }
      const confidence = parseConfidence(sideAns.confidence);
      if (!confidence) {
        throw new Error(`invalid Jev confidence: ${sideAns.confidence}`);
      }
      const probs = {
        UP: Number(sideAns.probabilities.UP),
        DOWN: Number(sideAns.probabilities.DOWN),
      };

      const stanceAns = result.answers.stance;
      const stance = parseStance(String(stanceAns.choice));
      if (!stance) {
        throw new Error(`unexpected Jev stance: ${String(stanceAns.choice)}`);
      }

      return { side, confidence, probs, stance };
    },
  };
}

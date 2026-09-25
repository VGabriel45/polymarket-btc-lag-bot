import { choice, noul, type Questions } from "@typesafe-ai/sdk";

/** Jev is the decision engine: one Choice for the action plus narrow Noul checks. */
export const ACTIONS = ["BUY_UP", "BUY_DOWN", "HOLD", "SELL", "WAIT"] as const;
export type JevAction = (typeof ACTIONS)[number];

const ACTION_Q = choice(
  "You trade one Polymarket BTC 5-minute Up/Down window. Given the state, which single action is best right now? Buying pays $1 per share if that side wins at resolution; fee_at_ask is paid per share on buys and sells.",
  {
    BUY_UP: "Flat: buy UP shares at the UP ask now",
    BUY_DOWN: "Flat: buy DOWN shares at the DOWN ask now",
    HOLD: "Holding: keep the current position to resolution",
    SELL: "Holding: sell the current position at the bid now",
    WAIT: "Do nothing this check",
  },
);

export function decisionQuestions(holding: boolean): Questions {
  return {
    action: ACTION_Q,
    signals_agree: noul("Do the fair value, the distance to the strike, recent BTC returns and the Polymarket prices point the same way?"),
    data_stale: noul("Is any input stale, missing or inconsistent (check feed_age_ms and basis stability)?"),
    ...(holding
      ? { good_exit: noul("Is selling the current position now better than holding it to resolution, after the fee?") }
      : { good_entry: noul("Is buying now at the ask, after the fee, a good entry for a position held to resolution?") }),
  };
}

export type JevDecision = {
  action: JevAction;
  confidence: number;
  probs: Record<JevAction, number>;
  signalsAgree: number;
  dataStale: number;
  goodEntry: number | null;
  goodExit: number | null;
};

export function parseDecision(a: Record<string, unknown>): JevDecision {
  const act = a.action as { choice?: string; confidence?: number; probabilities?: Record<string, number> } | undefined;
  if (!act || !ACTIONS.includes(act.choice as JevAction)) throw new Error(`bad Jev action ${JSON.stringify(act)}`);
  const n = (k: string): number | null => {
    const v = (a[k] as { noul?: unknown } | undefined)?.noul;
    return v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const probs = Object.fromEntries(ACTIONS.map((k) => [k, Number(act.probabilities?.[k] ?? 0)])) as Record<JevAction, number>;
  const signalsAgree = n("signals_agree"), dataStale = n("data_stale");
  if (signalsAgree == null || dataStale == null) throw new Error("Jev Noul answers missing");
  return { action: act.choice as JevAction, confidence: Number(act.confidence ?? 0), probs, signalsAgree, dataStale, goodEntry: n("good_entry"), goodExit: n("good_exit") };
}

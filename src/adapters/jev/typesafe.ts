import { TypeSafeClient, type EntryType } from "@typesafe-ai/sdk";
import { JEV_QUESTIONS, parseJevAnswers } from "./questions.js";
import type { Judge, JudgeResult } from "../../domain.js";

/** Hard ceiling per Jev call; a late answer is useless for a 30s decision cadence. */
export const JEV_TIMEOUT_MS = 4_000;

export function typeSafeJudge(opts: { apiKey: string; model: "jev-1.13.0"; timeoutMs?: number }): Judge {
  if (!opts.apiKey) throw new Error("TYPESAFE_API_KEY missing — refuse silent stub");
  const timeout = opts.timeoutMs ?? JEV_TIMEOUT_MS;
  const client = new TypeSafeClient({
    apiKey: opts.apiKey,
    timeout,
    retry: { maxRetries: 0 },
    logLevel: "off",
  });
  return {
    async ask(state: Record<string, unknown>): Promise<JudgeResult> {
      const t0 = Date.now();
      const res = await client.systemOne(
        { state: state as EntryType, questions: JEV_QUESTIONS, model: opts.model },
        { signal: AbortSignal.timeout(timeout + 500) },
      );
      return {
        features: parseJevAnswers(res.answers as unknown as Record<string, unknown>),
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        ms: Date.now() - t0,
      };
    },
  };
}

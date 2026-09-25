/**
 * Cached, budget-capped Jev caller for research runs.
 * The API key is loaded with the project's .env loader and never printed.
 * Every real call appends token usage to data/research/jev-spend.jsonl.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { TypeSafeClient, type EntryType, type Questions } from "@typesafe-ai/sdk";
import { loadDotEnv } from "../../src/loadEnv.js";

const DIR = "data/research";
const CACHE = `${DIR}/jev-cache.jsonl`;
const SPEND = `${DIR}/jev-spend.jsonl`;
export const MODEL = "jev-1.13.0";
/** $ per 1M tokens (input price from the task brief; output assumed equal). */
export const USD_PER_M_TOKENS = 0.042;
export const BUDGET_USD = Number(process.env.JEV_BUDGET_USD ?? 1.8);

type Cached = { k: string; answers: Record<string, unknown>; usage: { input_tokens: number; output_tokens: number } };

const cache = new Map<string, Cached>();
let spentTokens = 0;
let client: TypeSafeClient | null = null;

function init(): void {
  if (client) return;
  mkdirSync(DIR, { recursive: true });
  if (existsSync(CACHE)) {
    for (const l of readFileSync(CACHE, "utf8").split("\n")) {
      if (!l) continue;
      const c = JSON.parse(l) as Cached;
      cache.set(c.k, c);
    }
  }
  if (existsSync(SPEND)) {
    for (const l of readFileSync(SPEND, "utf8").split("\n")) {
      if (!l) continue;
      const s = JSON.parse(l) as { input_tokens: number; output_tokens: number };
      spentTokens += s.input_tokens + s.output_tokens;
    }
  }
  loadDotEnv();
  const apiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) throw new Error("TYPESAFE_API_KEY not set in .env");
  client = new TypeSafeClient({ apiKey, timeout: 15_000, retry: { maxRetries: 2 }, logLevel: "off" });
}

export function spentUsd(): number {
  return (spentTokens / 1e6) * USD_PER_M_TOKENS;
}

export function cacheKey(state: unknown, questions: unknown): string {
  return createHash("sha256").update(JSON.stringify({ m: MODEL, state, questions })).digest("hex").slice(0, 32);
}

export function cachedOnly(state: unknown, questions: unknown): Cached | null {
  init();
  return cache.get(cacheKey(state, questions)) ?? null;
}

export async function askJev(
  state: unknown,
  questions: Questions,
  label: string,
): Promise<Cached & { cached: boolean }> {
  init();
  const k = cacheKey(state, questions);
  const hit = cache.get(k);
  if (hit) return { ...hit, cached: true };
  if (spentUsd() >= BUDGET_USD) throw new Error(`Jev budget reached ($${spentUsd().toFixed(4)})`);
  const res = await client!.systemOne({ state: state as EntryType, questions, model: MODEL });
  const entry: Cached = {
    k,
    answers: JSON.parse(JSON.stringify(res.answers)) as Record<string, unknown>,
    usage: { input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens },
  };
  cache.set(k, entry);
  appendFileSync(CACHE, JSON.stringify(entry) + "\n");
  appendFileSync(SPEND, JSON.stringify({ at: new Date().toISOString(), label, ...entry.usage }) + "\n");
  spentTokens += entry.usage.input_tokens + entry.usage.output_tokens;
  return { ...entry, cached: false };
}

/** Run tasks with bounded concurrency. */
export async function pool<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

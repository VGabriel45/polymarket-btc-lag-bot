/**
 * Dry replay of the Jev-decides loop on recorded market states.
 *   LIVE_TRADING=false npx tsx scripts/decide/replay.ts [data/replay/sep23-replay.json] [--every 5] [--estimate]
 * Every Jev call is logged (inputs, questions, answers, latency, market, final action) to data/jevlog/<name>.calls.jsonl;
 * simulated fills/closes to <name>.trades.jsonl. Fills happen at the NEXT recorded tick's ask/bid (latency), full size,
 * no queue/partial fills. Then run scripts/decide/score.ts.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { buildDecisionState, timeBucket, type Quote } from "../../src/decide/state.js";
import { decisionQuestions, parseDecision, type JevDecision } from "../../src/decide/questions.js";
import { applyGuardrails, DEFAULT_LIMITS, type FinalAction, type Held, type WindowBook } from "../../src/decide/guardrails.js";
import { takerFeePerShare } from "../../src/edge/settle.js";
import { askJev, pool, spentUsd, USD_PER_M_TOKENS } from "../research/jev.js";

type Tick = { at: number; up: Quote; down: Quote; twap60: number | null; twap60AgeMs: number | null; binanceLast: number | null };
type Win = { slug: string; start: number; priceToBeat: number; finalPrice: number; winner: "UP" | "DOWN"; feeSchedule: { rate: number; exponent: number }; binance1s: number[]; binance1sStart: number; ticks: Tick[] };

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--")) ?? "data/replay/sep23-replay.json";
const EVERY_MS = Number(args[args.indexOf("--every") + 1] ?? 5) * 1000 || 5000;
const ESTIMATE = args.includes("--estimate");
const JEV_TIMEOUT_MS = 4_000;
const name = basename(file, ".json");
const data = JSON.parse(readFileSync(file, "utf8")) as { windows: Win[] };
const windows = data.windows.filter((w) => w.ticks.length >= 1);
mkdirSync("data/jevlog", { recursive: true });

const calls: unknown[] = [];
const trades: unknown[] = [];
let nCalls = 0, tokensEst = 0;

async function runWindow(w: Win) {
  const ticks = [...w.ticks].sort((a, b) => a.at - b.at);
  const rate = w.feeSchedule.exponent === 1 ? w.feeSchedule.rate : NaN;
  if (!Number.isFinite(rate)) throw new Error(`${w.slug}: unknown fee curve`);
  let held: Held = null;
  let entry: { at: number; secsLeft: number; callId: string } | null = null;
  const book: WindowBook = { spentUsd: 0, realizedUsd: 0, lossCapHit: false };
  let basisEwma: number | null = null;
  let lastCall = -Infinity;
  let pending: { action: FinalAction; callId: string; secsLeft: number } | null = null;
  const end = w.start + 300;
  for (const t of ticks) {
    // 1) execute an order decided on the previous call, at this tick's quote
    if (pending && !ESTIMATE) {
      const a = pending.action;
      if (a.kind === "BUY" && !held) {
        const ask = a.side === "UP" ? t.up.ask : t.down.ask;
        if (ask != null && ask < 0.99) {
          const shares = Math.min(a.shares, Math.floor((Math.min(DEFAULT_LIMITS.betUsd, DEFAULT_LIMITS.maxSpendPerWindowUsd - book.spentUsd) / (ask + takerFeePerShare(ask, rate))) * 100) / 100);
          if (shares >= 1) {
            const fee = shares * takerFeePerShare(ask, rate);
            held = { side: a.side, shares, avgEntry: ask, feePaidUsd: fee };
            book.spentUsd += shares * ask + fee;
            entry = { at: t.at, secsLeft: pending.secsLeft, callId: pending.callId };
          }
        }
      } else if (a.kind === "SELL" && held && entry) {
        const bid = held.side === "UP" ? t.up.bid : t.down.bid;
        if (bid != null) {
          const exitFee = held.shares * takerFeePerShare(bid, rate);
          const pnl = held.shares * (bid - held.avgEntry) - held.feePaidUsd - exitFee;
          book.realizedUsd += pnl;
          if (a.reason.startsWith("window loss cap")) book.lossCapHit = true;
          trades.push({ slug: w.slug, side: held.side, shares: held.shares, entryPrice: held.avgEntry, entryFee: held.feePaidUsd, entrySecsLeft: entry.secsLeft, entryCallId: entry.callId, exit: "sell", exitPrice: bid, exitFee, exitReason: a.reason, pnlUsd: pnl, holdPnlUsd: held.shares * ((held.side === w.winner ? 1 : 0) - held.avgEntry) - held.feePaidUsd, winner: w.winner });
          held = null; entry = null;
        }
      }
      pending = null;
    }
    // 2) re-query Jev every EVERY_MS
    const secsLeft = end - t.at / 1000;
    if (secsLeft <= 2 || t.at - lastCall < EVERY_MS) continue;
    lastCall = t.at;
    const holding = held != null;
    const qs = decisionQuestions(holding);
    let built;
    try {
      if (t.twap60 == null || t.twap60AgeMs == null) throw new Error("no TWAP60 print");
      built = buildDecisionState({
        nowMs: t.at, windowStartSec: w.start, strike: w.priceToBeat, strikeSource: "gamma_price_to_beat",
        twap60: t.twap60, twap60AgeMs: t.twap60AgeMs, binance1s: w.binance1s, binanceStartSec: w.binance1sStart,
        up: t.up, down: t.down, feeRate: rate, holding: held, basisEwma, volScale: 1,
      });
      basisEwma = built.basisEwma;
    } catch (e) {
      calls.push({ slug: w.slug, at: new Date(t.at).toISOString(), secsLeft, error: String(e) });
      continue;
    }
    nCalls++;
    tokensEst += JSON.stringify(built.state).length / 3.6 + 330; // chars/token heuristic + questions/answers
    if (ESTIMATE) continue;
    let jev: JevDecision | null = null, jevError: string | null = null, raw: unknown = null, latencyMs = 0, cached = false, usage = null as unknown;
    const t0 = Date.now();
    try {
      const r = await askJev(built.state, qs, "decide-v1");
      latencyMs = Date.now() - t0; cached = r.cached; raw = r.answers; usage = r.usage;
      if (!cached && latencyMs > JEV_TIMEOUT_MS) throw new Error(`timeout ${latencyMs}ms > ${JEV_TIMEOUT_MS}ms`);
      jev = parseDecision(r.answers);
    } catch (e) {
      jevError = e instanceof Error ? e.message : String(e);
    }
    const final = applyGuardrails({ jev, jevError, feedAgeMs: t.twap60AgeMs, strikeKnown: true, held, win: book, up: t.up, down: t.down, feeRate: rate, limits: DEFAULT_LIMITS });
    const callId = `${w.slug}@${t.at}`;
    calls.push({
      callId, slug: w.slug, at: new Date(t.at).toISOString(), secsLeft: Math.round(secsLeft), bucket: timeBucket(secsLeft), holding: held,
      inputs: built.state, questions: Object.keys(qs), answer: raw, parsed: jev, jevError, latencyMs, cached, usage,
      market: { up: t.up, down: t.down, twap60: t.twap60, twap60AgeMs: t.twap60AgeMs }, fairPUp: built.fairPUp, z: built.z,
      finalAction: final, winner: w.winner, feeRate: rate,
    });
    if (final.kind === "BUY" || final.kind === "SELL") pending = { action: final, callId, secsLeft: Math.round(secsLeft) };
  }
  if (held && entry) {
    const pnl = held.shares * ((held.side === w.winner ? 1 : 0) - held.avgEntry) - held.feePaidUsd;
    trades.push({ slug: w.slug, side: held.side, shares: held.shares, entryPrice: held.avgEntry, entryFee: held.feePaidUsd, entrySecsLeft: entry.secsLeft, entryCallId: entry.callId, exit: "resolution", exitPrice: held.side === w.winner ? 1 : 0, exitFee: 0, pnlUsd: pnl, holdPnlUsd: pnl, winner: w.winner });
  }
}

const before = spentUsd();
await pool(windows, 4, runWindow);
if (ESTIMATE) {
  console.log(`estimate: ${nCalls} Jev calls x ~${Math.round(tokensEst / Math.max(1, nCalls))} tokens = ${Math.round(tokensEst)} tokens ~ $${((tokensEst / 1e6) * USD_PER_M_TOKENS).toFixed(4)}`);
} else {
  writeFileSync(`data/jevlog/${name}.calls.jsonl`, calls.map((c) => JSON.stringify(c)).join("\n") + "\n");
  writeFileSync(`data/jevlog/${name}.trades.jsonl`, trades.map((c) => JSON.stringify(c)).join("\n") + "\n");
  console.log(`windows ${windows.length}, Jev calls ${nCalls}, trades ${trades.length}; Jev spend this run $${(spentUsd() - before).toFixed(4)} (total research spend $${spentUsd().toFixed(4)})`);
}

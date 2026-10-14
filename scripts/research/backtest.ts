/**
 * Offline replay/backtest for BTC 5m Up/Down with real policy code and real (cached) Jev calls.
 *
 *   LIVE_TRADING=false npx tsx scripts/research/backtest.ts [--split 2026-09-21T00:00Z] [--no-jev] [--slip 0.005]
 *
 * Decision points: every 30s (tau 285..15) with the executable book rebuilt from public taker prints.
 * Train = windows before --split (all tuning), Test = windows at/after --split (reported).
 * Outputs data/research/report.md and data/research/results.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { choice, type Questions } from "@typesafe-ai/sdk";
import { buildJevState } from "../../src/edge/state.js";
import { takerFeePerShare } from "../../src/edge/settle.js";
import { fitLogistic, logit, predictLogistic } from "../../src/edge/calibrator.js";
import { CALIBRATION_PATH, featFairMid, featFairMidJev, type CalibrationFile } from "../../src/edge/calibration.js";
import { JEV_QUESTIONS, parseJevAnswers, type JevFeatures } from "../../src/adapters/jev/questions.js";
import { bookAt, chainlinkProxy, loadWindows, stateInputsAt, type Book, type HistWindow } from "./reconstruct.js";
import { baselineFacts } from "./baseline-facts.js";
import { SIDE_Q, STANCE_Q } from "./baseline/typesafe.js";
import { planTrade } from "./baseline/policy.js";
import type { IsoTime, JudgeOpinion, Position, TokenId, Confidence } from "./baseline/domain.js";
import { askJev, cachedOnly, pool, spentUsd } from "./jev.js";

const argv = process.argv;
const flag = (n: string) => argv.includes(n);
const opt = (n: string, d: string) => (argv.indexOf(n) >= 0 ? argv[argv.indexOf(n) + 1]! : d);
const SPLIT = Date.parse(opt("--split", "2026-09-21T00:00:00Z")) / 1000;
const SLIP = Number(opt("--slip", "0.005"));
const USE_JEV = !flag("--no-jev");
const BASELINE_EVERY = Number(opt("--baseline-every", "3"));
const TRAIN_JEV_EVERY = Number(opt("--train-jev-every", "2"));
/** Gamma feeSchedule {exponent 1, rate 0.07, takerOnly} on every sampled window of this period (live reads it per market). */
const FEE = 0.07;
const WRITE_CAL = flag("--write-calibration");

type Pt = {
  start: number; t: number; tau: number; test: boolean; y: number; mid: number; book: Book;
  fair: number; z: number; sigBp: number; jev?: JevFeatures; state?: Record<string, unknown>;
};

const iso = (s: number) => new Date(s * 1000).toISOString() as IsoTime;
const clamp = (p: number) => Math.min(0.999, Math.max(0.001, p));
/** Decision times every 30s (tau = 285, 255, ..., 15) where both sides have a recent print. */
const DECISION_TAUS = Array.from({ length: 10 }, (_, i) => 285 - 30 * i);
const pointsOf = (w: HistWindow): Array<[number, Book]> =>
  DECISION_TAUS.map((tau) => w.start + 300 - tau)
    .map((t) => [t, bookAt(w, t)] as [number, Book | null])
    .filter((x): x is [number, Book] => x[1] != null);

function brier(p: number[], y: number[]) { return p.reduce((s, x, i) => s + (x - y[i]!) ** 2, 0) / p.length; }
function logloss(p: number[], y: number[]) {
  return -p.reduce((s, x, i) => s + (y[i]! ? Math.log(clamp(x)) : Math.log(1 - clamp(x))), 0) / p.length;
}
function wilson(k: number, n: number) {
  if (!n) return [0, 0];
  const z = 1.96, ph = k / n, d = 1 + (z * z) / n;
  const c = (ph + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n))) / d;
  return [c - h, c + h];
}
function meanCi(xs: number[]) {
  if (xs.length < 2) return { mean: xs[0] ?? 0, lo: NaN, hi: NaN };
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
  const se = sd / Math.sqrt(xs.length);
  return { mean: m, lo: m - 1.96 * se, hi: m + 1.96 * se };
}
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "n/a");
const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "n/a");

// ---------- data ----------
const windows = loadWindows();
if (!windows.length) throw new Error("no history: run scripts/research/fetch-history.ts first");
const train = windows.filter((w) => w.start < SPLIT);
const test = windows.filter((w) => w.start >= SPLIT);
console.log(`windows: ${windows.length} (train ${train.length}, test ${test.length})`);

// ---------- 1. fit vol scale on train (fair model only) ----------
function buildPoints(ws: HistWindow[], volScale: number, isTest: boolean, keepState = false): Pt[] {
  const out: Pt[] = [];
  for (const w of ws) {
    const cl = chainlinkProxy(w);
    for (const [t, bk] of pointsOf(w)) {
      const b = buildJevState(stateInputsAt(w, cl, t, bk, volScale));
      out.push({
        start: w.start, t, tau: b.secondsLeft, test: isTest, y: w.gammaWinner === "UP" ? 1 : 0, mid: bk.mid, book: bk,
        fair: b.est.pUp, z: b.est.z, sigBp: Number((b.state.volatility as { sigma_bp_per_sqrt_sec: number }).sigma_bp_per_sqrt_sec),
        state: keepState ? b.state : undefined,
      });
    }
  }
  return out;
}
let bestK = 1, bestLL = Infinity;
for (const k of [0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.5, 1.7, 2.0]) {
  const pts = buildPoints(train, k, false);
  const ll = logloss(pts.map((p) => p.fair), pts.map((p) => p.y));
  if (ll < bestLL) { bestLL = ll; bestK = k; }
}
console.log(`volScale fitted on train: ${bestK} (logloss ${bestLL.toFixed(4)})`);
const trainPts = buildPoints(train, bestK, false, true);
const testPts = buildPoints(test, bestK, true, true);

// ---------- 2. Jev (v2 bucketed state, narrow questions) ----------
async function attachJev(pts: Pt[], label: string) {
  await pool(pts, 8, async (p) => {
    try {
      const r = USE_JEV ? await askJev(p.state, JEV_QUESTIONS, label) : cachedOnly(p.state, JEV_QUESTIONS);
      if (r) p.jev = parseJevAnswers(r.answers);
    } catch (e) {
      console.error(`jev ${label} ${p.start}/${p.t}: ${e instanceof Error ? e.message : e}`);
    }
  });
}
const trainStarts = [...new Set(trainPts.map((p) => p.start))];
const trainJevSet = new Set(trainStarts.filter((_, i) => i % TRAIN_JEV_EVERY === 0));
await attachJev(trainPts.filter((p) => trainJevSet.has(p.start)), "v2-train");
await attachJev(testPts, "v2-test");
console.log(`jev attached: train ${trainPts.filter((p) => p.jev).length}, test ${testPts.filter((p) => p.jev).length}; spent $${spentUsd().toFixed(4)}`);

// ---------- 3. calibrators (fit on train only) ----------
// Same feature builders as the live calibrator (src/edge/calibration.ts).
const featFM = (p: Pt) => featFairMid(p.fair, p.mid);
const featFMJ = (p: Pt) => featFairMidJev(p.fair, p.mid, p.jev!);
const featJ = (p: Pt) => [1, logit(p.jev!.upWins)];
const wFM = fitLogistic(trainPts.map(featFM), trainPts.map((p) => p.y));
const trJ = trainPts.filter((p) => p.jev);
const wFMJ = trJ.length > 50 ? fitLogistic(trJ.map(featFMJ), trJ.map((p) => p.y)) : null;
const wJ = trJ.length > 50 ? fitLogistic(trJ.map(featJ), trJ.map((p) => p.y)) : null;
console.log("calibrator fair+mid weights", wFM.map((x) => x.toFixed(3)).join(","));

type Src = { name: string; p: (x: Pt) => number | null };
const SOURCES: Src[] = [
  { name: "market mid", p: (x) => x.mid },
  { name: "fair (code, TWAP-aware)", p: (x) => x.fair },
  { name: "Jev up_wins raw", p: (x) => (x.jev ? x.jev.upWins : null) },
  { name: "Jev up_wins calibrated", p: (x) => (x.jev && wJ ? predictLogistic(wJ, featJ(x)) : null) },
  { name: "calibrated fair+mid", p: (x) => predictLogistic(wFM, featFM(x)) },
  { name: "calibrated fair+mid+Jev", p: (x) => (x.jev && wFMJ ? predictLogistic(wFMJ, featFMJ(x)) : null) },
  { name: "min(fair, Jev) (Jev as veto)", p: (x) => (x.jev ? (x.fair >= 0.5 ? Math.min(x.fair, x.jev.upWins) : Math.max(x.fair, x.jev.upWins)) : null) },
];

// ---------- 4. trading simulation (hold to resolution, one entry per window) ----------
type Trade = { start: number; tau: number; side: "UP" | "DOWN"; ask: number; win: boolean; pnlPerUsd: number; z: number; exitMode: string };
function simulate(pts: Pt[], src: Src, margin: number, tauMin: number, tauMax: number, scalp = false, slip = SLIP): Trade[] {
  const byW = new Map<number, Pt[]>();
  for (const p of pts) (byW.get(p.start) ?? byW.set(p.start, []).get(p.start)!).push(p);
  const trades: Trade[] = [];
  for (const [, ps] of byW) {
    ps.sort((a, b) => a.t - b.t);
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i]!;
      if (p.tau < tauMin || p.tau > tauMax) continue;
      const pu = src.p(p);
      if (pu == null) continue;
      const bk = p.book;
      const cands = [
        { side: "UP" as const, pw: pu, ask: bk.upAsk + slip, win: p.y === 1 },
        { side: "DOWN" as const, pw: 1 - pu, ask: bk.downAsk + slip, win: p.y === 0 },
      ].filter((c) => c.ask < 0.99)
        .map((c) => ({ ...c, ev: c.pw - c.ask - takerFeePerShare(c.ask, FEE) }))
        .filter((c) => c.ev > margin)
        .sort((a, b) => b.ev - a.ev);
      const c = cands[0];
      if (!c) continue;
      const shares = 1 / c.ask;
      const entryFee = shares * takerFeePerShare(c.ask, FEE);
      let payout = c.win ? shares : 0;
      let exitFee = 0;
      let exitMode = "resolution";
      if (scalp && ps[i + 1] && ps[i + 1]!.t - p.t <= 90) {
        const nb = ps[i + 1]!.book;
        const bid = Math.max(0.01, (c.side === "UP" ? nb.upBid : nb.downBid) - slip);
        payout = shares * bid;
        exitFee = shares * takerFeePerShare(bid, FEE);
        exitMode = "next-decision (~30s)";
      }
      trades.push({ start: p.start, tau: p.tau, side: c.side, ask: c.ask, win: payout - 1 - entryFee - exitFee > 0, pnlPerUsd: payout - 1 - entryFee - exitFee, z: p.z, exitMode });
      break;
    }
  }
  return trades;
}
function summarize(tr: Trade[]) {
  const k = tr.filter((t) => t.win).length;
  const [lo, hi] = wilson(k, tr.length);
  const ci = meanCi(tr.map((t) => t.pnlPerUsd));
  return { n: tr.length, winRate: tr.length ? k / tr.length : NaN, winLo: lo, winHi: hi, pnlPerUsd: ci.mean, pnlLo: ci.lo, pnlHi: ci.hi, totalUsd: tr.reduce((s, t) => s + t.pnlPerUsd, 0) };
}
const MARGINS = [0, 0.01, 0.02, 0.03, 0.05, 0.08];
const TAUS: Array<[number, number]> = [[15, 285], [45, 285], [75, 285], [15, 135], [135, 285], [15, 75]];
function tune(src: Src, scalp = false) {
  let best = { margin: 0.02, tau: [5, 290] as [number, number], score: -Infinity };
  for (const m of MARGINS) for (const tr of TAUS) {
    const s = summarize(simulate(trainPts, src, m, tr[0], tr[1], scalp));
    if (s.n < 30) continue;
    if (s.totalUsd > best.score) best = { margin: m, tau: tr, score: s.totalUsd };
  }
  return best;
}

// ---------- 5. baseline: owner's facts + owner's prompt + owner's policy ----------
const BASE_Q: Questions = {
  side: choice(SIDE_Q, { UP: "UP is more likely / better +EV this window", DOWN: "DOWN is more likely / better +EV this window" }),
  stance: choice(STANCE_Q, { ENTER: "Open or flip into the chosen side now", HOLD: "Keep the current open position", EXIT: "Sell the current open position now", ABSTAIN: "Do nothing this tick" }),
};
type BaseTrade = { start: number; tau: number; side: "UP" | "DOWN"; ask: number; pScalp: number; pHold: number; winHold: boolean; jevP: number; fair: number };
async function runBaseline(ws: HistWindow[]): Promise<{ trades: BaseTrade[]; points: Array<{ jevP: number; fairOwner: number; y: number; tau: number; mid: number }> }> {
  const sel = ws.filter((_, i) => i % BASELINE_EVERY === 0);
  const trades: BaseTrade[] = [];
  const points: Array<{ jevP: number; fairOwner: number; y: number; tau: number; mid: number }> = [];
  await pool(sel, 6, async (w) => {
    const cl = chainlinkProxy(w);
    const pts = pointsOf(w);
    let pos: Position = { kind: "flat" };
    let entry: { ask: number; shares: number; tau: number; side: "UP" | "DOWN"; jevP: number; fair: number } | null = null;
    let enters = 0, lastTradeAt: number | null = null;
    const y = w.gammaWinner === "UP" ? 1 : 0;
    for (const [t, bk] of pts) {
      const tau = w.start + 300 - t;
      const p = bk.mid;
      const { facts, market } = baselineFacts(w, cl, t, bk);
      let opinion: JudgeOpinion;
      if (pos.kind === "flat") {
        if (tau < 45) continue; // owner gate refuses entries under 45s regardless of Jev
        let r;
        try {
          r = USE_JEV ? await askJev(facts, BASE_Q, "baseline") : cachedOnly(facts, BASE_Q);
        } catch (e) { console.error(`baseline jev: ${e instanceof Error ? e.message : e}`); continue; }
        if (!r) continue;
        const a = r.answers as Record<string, { choice: string; confidence: number; probabilities: Record<string, number> }>;
        opinion = { side: a.side!.choice as "UP" | "DOWN", confidence: a.side!.confidence as Confidence, probs: { UP: a.side!.probabilities.UP!, DOWN: a.side!.probabilities.DOWN! }, stance: a.stance!.choice as JudgeOpinion["stance"] };
        points.push({ jevP: opinion.probs!.UP, fairOwner: facts.helpers.fairPUp ?? 0.5, y, tau, mid: p });
      } else {
        opinion = { side: pos.side, confidence: 0.5 as Confidence, stance: "HOLD" };
      }
      const act = planTrade(pos, opinion, market, iso(t), {
        threshold: 0.9, betUsd: 1, maxAsk: 0.6, minEdge: 0.1, minSecondsToEnter: 45, secondsRemaining: tau,
        maxEntersPerWindow: 0, entersThisWindow: enters, takeProfitPct: 0.15, reenterCooldownSec: 5,
        lastTradeAtMs: lastTradeAt, nowMs: t * 1000,
        fairPHeld: pos.kind === "open" ? (pos.side === "UP" ? facts.helpers.fairPUp : facts.helpers.fairPDown) : null,
        openedAtMs: pos.kind === "open" ? Date.parse(pos.openedAt) : null, distanceBps: facts.settlement.distanceBps,
      });
      if (act.kind === "ENTER") {
        const ask = act.order.price + SLIP;
        pos = { kind: "open", side: act.side, tokenId: "x" as TokenId, size: 1 / ask, entryPrice: ask, openedAt: iso(t), slug: w.slug };
        entry = { ask, shares: 1 / ask, tau, side: act.side, jevP: opinion.probs?.[act.side] ?? opinion.confidence, fair: (act.side === "UP" ? facts.helpers.fairPUp : facts.helpers.fairPDown) ?? NaN };
        enters++; lastTradeAt = t * 1000;
      } else if (act.kind === "EXIT" && pos.kind === "open" && entry) {
        const bid = Math.max(0.01, act.order.price - SLIP);
        const pScalp = entry.shares * bid - 1 - entry.shares * takerFeePerShare(entry.ask, FEE) - entry.shares * takerFeePerShare(bid, FEE);
        const win = (entry.side === "UP") === (y === 1);
        const pHold = (win ? entry.shares : 0) - 1 - entry.shares * takerFeePerShare(entry.ask, FEE);
        trades.push({ start: w.start, tau: entry.tau, side: entry.side, ask: entry.ask, pScalp, pHold, winHold: win, jevP: entry.jevP, fair: entry.fair });
        pos = { kind: "flat" }; entry = null;
      }
    }
    if (entry) { // still open at the last sample: rides to resolution
      const win = (entry.side === "UP") === (y === 1);
      const pHold = (win ? entry.shares : 0) - 1 - entry.shares * takerFeePerShare(entry.ask, FEE);
      trades.push({ start: w.start, tau: entry.tau, side: entry.side, ask: entry.ask, pScalp: pHold, pHold, winHold: win, jevP: entry.jevP, fair: entry.fair });
    }
  });
  return { trades, points };
}

// ---------- 6. run + report ----------
const L: string[] = [];
const results: Record<string, unknown> = { split: new Date(SPLIT * 1000).toISOString(), slip: SLIP, volScale: bestK, windows: { train: train.length, test: test.length } };
L.push(`# Backtest report (generated ${new Date().toISOString()})`, "");
L.push(`Windows: train ${train.length} (${iso(train[0]!.start)} .. ${iso(train[train.length - 1]!.start)}), test ${test.length} (${test.length ? iso(test[0]!.start) : "-"} .. ${test.length ? iso(test[test.length - 1]!.start) : "-"}).`);
L.push(`Decision points: train ${trainPts.length}, test ${testPts.length}. Taker fee 0.07·p(1−p) per share; entry at the print-derived ask + ${SLIP} slippage. volScale ${bestK} (fit on train).`, "");

L.push("## Calibration on TEST decision points", "", "| source | n | Brier | log-loss |", "|---|---|---|---|");
const calib: Record<string, unknown> = {};
for (const s of SOURCES) {
  const ok = testPts.filter((x) => s.p(x) != null);
  if (!ok.length) continue;
  const p = ok.map((x) => s.p(x)!), y = ok.map((x) => x.y);
  calib[s.name] = { n: ok.length, brier: brier(p, y), logloss: logloss(p, y) };
  L.push(`| ${s.name} | ${ok.length} | ${f4(brier(p, y))} | ${f4(logloss(p, y))} |`);
}
results.calibration = calib;

L.push("", "### Brier by time left (TEST, points that have Jev)", "", "| source | >180s | 120-180s | 60-120s | <60s |", "|---|---|---|---|---|");
const TB: Array<[number, number]> = [[180, 301], [120, 180], [60, 120], [0, 60]];
for (const s of SOURCES) {
  const cells = TB.map(([lo, hi]) => {
    const ok = testPts.filter((x) => x.jev && x.tau >= lo && x.tau < hi && s.p(x) != null);
    return ok.length ? `${f4(brier(ok.map((x) => s.p(x)!), ok.map((x) => x.y)))} (n=${ok.length})` : "-";
  });
  L.push(`| ${s.name} | ${cells.join(" | ")} |`);
}

L.push("", "### Reliability (TEST): predicted bin → observed UP rate (n)", "");
for (const s of SOURCES) {
  const bins = Array.from({ length: 10 }, () => ({ n: 0, y: 0, p: 0 }));
  for (const x of testPts) { const p = s.p(x); if (p == null) continue; const b = bins[Math.min(9, Math.floor(p * 10))]!; b.n++; b.y += x.y; b.p += p; }
  L.push(`- ${s.name}: ` + bins.map((b, i) => (b.n ? `${(i / 10).toFixed(1)}-${((i + 1) / 10).toFixed(1)}: ${(b.y / b.n).toFixed(2)} (${b.n})` : null)).filter(Boolean).join(" · "));
}

// residual test: does (fair - mid) predict outcome beyond mid?
{
  const X = testPts.map((p) => [1, logit(p.mid), logit(p.fair) - logit(p.mid)]);
  const w = fitLogistic(X, testPts.map((p) => p.y), 1e-6);
  // SE from inverse Hessian diagonal
  const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const x of X) { const p = predictLogistic(w, x); const r = p * (1 - p); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) H[i]![j]! += r * x[i]! * x[j]!; }
  const det = (m: number[][]) => m[0]![0]! * (m[1]![1]! * m[2]![2]! - m[1]![2]! * m[2]![1]!) - m[0]![1]! * (m[1]![0]! * m[2]![2]! - m[1]![2]! * m[2]![0]!) + m[0]![2]! * (m[1]![0]! * m[2]![1]! - m[1]![1]! * m[2]![0]!);
  const minor22 = H[0]![0]! * H[1]![1]! - H[0]![1]! * H[1]![0]!;
  const se = Math.sqrt(minor22 / det(H));
  L.push("", `Residual test (TEST): logit P(UP) = a + b·logit(mid) + c·(logit(fair) − logit(mid)); b = ${f3(w[1]!)}, c = ${f3(w[2]!)} ± ${f3(1.96 * se)} (95% CI). c > 0 means the fair model adds information beyond the mid.`);
  results.residual = { b: w[1], c: w[2], c95: 1.96 * se };
}

L.push("", "## Trading on TEST (tuned on train; hold to resolution unless noted; ≤1 entry per window, $1 per trade)", "",
  "| policy (entry probability) | margin | τ range | trades | win rate [95% CI] | PnL per $1 [95% CI] | total $ |", "|---|---|---|---|---|---|---|");
const trading: Record<string, unknown> = {};
const bySrcTrades: Record<string, Trade[]> = {};
const tuned: Record<string, { src: Src; scalp: boolean; t: ReturnType<typeof tune> }> = {};
for (const s of SOURCES) {
  for (const scalp of [false, true]) {
    if (scalp && s.name !== "calibrated fair+mid" && s.name !== "fair (code, TWAP-aware)") continue;
    const t = tune(s, scalp);
    const tr = simulate(testPts, s, t.margin, t.tau[0], t.tau[1], scalp);
    const m = summarize(tr);
    const name = s.name + (scalp ? " — SCALP (exit at next decision ~30s, 2 fees)" : "");
    bySrcTrades[name] = tr;
    trading[name] = { ...m, margin: t.margin, tau: t.tau };
    tuned[name] = { src: s, scalp, t };
    L.push(`| ${name} | ${t.margin} | ${t.tau[0]}-${t.tau[1]}s | ${m.n} | ${f3(m.winRate)} [${f3(m.winLo)}, ${f3(m.winHi)}] | ${f4(m.pnlPerUsd)} [${f4(m.pnlLo)}, ${f4(m.pnlHi)}] | ${m.totalUsd.toFixed(2)} |`);
  }
}
results.trading = trading;

// breakdown for the calibrated fair+mid+Jev and fair+mid policies
for (const nm of ["calibrated fair+mid", "calibrated fair+mid+Jev"]) {
  const tr = bySrcTrades[nm] ?? [];
  if (!tr.length) continue;
  L.push("", `### Breakdown: ${nm} (TEST)`, "", "| bucket | trades | win rate | PnL per $1 [95% CI] |", "|---|---|---|---|");
  const rows: Array<[string, (t: Trade) => boolean]> = [
    ["τ > 180s", (t) => t.tau > 180], ["τ 120-180s", (t) => t.tau > 120 && t.tau <= 180], ["τ 60-120s", (t) => t.tau > 60 && t.tau <= 120], ["τ ≤ 60s", (t) => t.tau <= 60],
    ["|lead| < 0.75σ", (t) => Math.abs(t.z) < 0.75], ["|lead| 0.75-1.5σ", (t) => Math.abs(t.z) >= 0.75 && Math.abs(t.z) < 1.5], ["|lead| ≥ 1.5σ", (t) => Math.abs(t.z) >= 1.5],
    ["bought favourite (ask ≥ 0.5)", (t) => t.ask >= 0.5], ["bought underdog (ask < 0.5)", (t) => t.ask < 0.5],
  ];
  for (const [lab, f] of rows) { const s = summarize(tr.filter(f)); if (s.n) L.push(`| ${lab} | ${s.n} | ${f3(s.winRate)} | ${f4(s.pnlPerUsd)} [${f4(s.pnlLo)}, ${f4(s.pnlHi)}] |`); }
}

// slippage sensitivity for the best non-Jev and Jev policies
L.push("", "### Slippage sensitivity (TEST, same tuned margins; PnL per $1 / trades)", "", "| policy | slip 0 | slip 0.005 | slip 0.01 | slip 0.02 |", "|---|---|---|---|---|");
for (const [name, v] of Object.entries(tuned)) {
  const cells = [0, 0.005, 0.01, 0.02].map((sl) => { const m = summarize(simulate(testPts, v.src, v.t.margin, v.t.tau[0], v.t.tau[1], v.scalp, sl)); return `${f4(m.pnlPerUsd)} / ${m.n}`; });
  L.push(`| ${name} | ${cells.join(" | ")} |`);
}

// baseline
const base = await runBaseline(test);
const bt = base.trades;
const bs = (sel: (t: BaseTrade) => number) => { const xs = bt.map(sel); const ci = meanCi(xs); const k = xs.filter((x) => x > 0).length; const [lo, hi] = wilson(k, xs.length); return { n: xs.length, winRate: xs.length ? k / xs.length : NaN, winLo: lo, winHi: hi, pnlPerUsd: ci.mean, pnlLo: ci.lo, pnlHi: ci.hi, totalUsd: xs.reduce((s, x) => s + x, 0) }; };
const bScalp = bs((t) => t.pScalp), bHold = bs((t) => t.pHold);
results.baseline = { windows: Math.ceil(test.length / BASELINE_EVERY), scalp: bScalp, hold: bHold };
L.push("", `## Baseline (owner's facts + owner's Jev prompt + owner's gate/exits), TEST every ${BASELINE_EVERY}rd window (${Math.ceil(test.length / BASELINE_EVERY)} windows)`, "",
  "| variant | trades | win rate [95% CI] | PnL per $1 [95% CI] | total $ |", "|---|---|---|---|---|",
  `| owner exits (TP / cut / 90s / 45s) checked every 30s | ${bScalp.n} | ${f3(bScalp.winRate)} [${f3(bScalp.winLo)}, ${f3(bScalp.winHi)}] | ${f4(bScalp.pnlPerUsd)} [${f4(bScalp.pnlLo)}, ${f4(bScalp.pnlHi)}] | ${bScalp.totalUsd.toFixed(2)} |`,
  `| same entries held to resolution | ${bHold.n} | ${f3(bHold.winRate)} [${f3(bHold.winLo)}, ${f3(bHold.winHi)}] | ${f4(bHold.pnlPerUsd)} [${f4(bHold.pnlLo)}, ${f4(bHold.pnlHi)}] | ${bHold.totalUsd.toFixed(2)} |`);
if (base.points.length) {
  const p = base.points;
  L.push("", `Owner-prompt Jev calibration on the same windows (${p.length} flat decision points): Brier Jev side-prob ${f4(brier(p.map((x) => x.jevP), p.map((x) => x.y)))}, owner fairPUp ${f4(brier(p.map((x) => x.fairOwner), p.map((x) => x.y)))}, market mid ${f4(brier(p.map((x) => x.mid), p.map((x) => x.y)))}; share of Jev probs ≥0.95 or ≤0.05: ${f3(p.filter((x) => x.jevP >= 0.95 || x.jevP <= 0.05).length / p.length)}.`);
  if (bt.length) L.push(`Mean Jev P(side) on owner entries ${f3(bt.reduce((s, t) => s + t.jevP, 0) / bt.length)} vs owner fair ${f3(bt.reduce((s, t) => s + t.fair, 0) / bt.length)} vs realized hold win rate ${f3(bHold.winRate)}.`);
}

// ---------- 7. freeze the live calibration from TRAIN only ----------
{
  const cands = ["calibrated fair+mid", "calibrated fair+mid+Jev"].filter((n) => tuned[n]);
  const pick = cands.map((n) => ({ n, t: tuned[n]!.t })).sort((a, b) => b.t.score - a.t.score)[0];
  const trade = pick != null && pick.t.score > 0;
  const cal: CalibrationFile = {
    fittedAt: new Date().toISOString(),
    trainWindows: `${iso(train[0]!.start)}..${iso(train[train.length - 1]!.start)} (${train.length})`,
    volScale: bestK,
    wFairMid: wFM,
    wFairMidJev: pick?.n === "calibrated fair+mid+Jev" ? wFMJ : null,
    minEdge: trade ? pick!.t.margin : 1,
    minSecondsToEnter: trade ? pick!.t.tau[0] : 30,
    maxSecondsToEnter: trade ? pick!.t.tau[1] : 240,
    dataSuspectVeto: 0.7,
    note: trade
      ? `policy ${pick!.n} picked on train PnL (${pick!.t.score.toFixed(2)} USD); see data/research/report.md for held-out results`
      : "no configuration was profitable on train after fees: minEdge=1 disables entries",
  };
  results.frozenCalibration = cal;
  L.push("", "## Frozen live calibration (train only)", "", "```json", JSON.stringify(cal, null, 1), "```");
  if (WRITE_CAL) writeFileSync(opt("--calibration-out", CALIBRATION_PATH.replace("/dist/", "/src/")), JSON.stringify(cal, null, 2) + "\n");
}

L.push("", `Jev spend so far (all research runs): $${spentUsd().toFixed(4)} at $0.042 per 1M tokens.`);
mkdirSync("data/research", { recursive: true });
writeFileSync("data/research/report.md", L.join("\n") + "\n");
writeFileSync("data/research/results.json", JSON.stringify({ ...results, weights: { fairMid: wFM, fairMidJev: wFMJ, jev: wJ } }, null, 2));
console.log(L.join("\n"));

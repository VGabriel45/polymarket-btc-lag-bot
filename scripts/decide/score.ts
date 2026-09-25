/**
 * Scorer + static dashboard for the Jev-decides loop.
 *   LIVE_TRADING=false npx tsx scripts/decide/score.ts [data/jevlog/sep23-replay]
 * Joins each logged Jev call to its window's Gamma winner and reports accuracy, Brier, ECE and fee-inclusive P&L
 * by decision type and time-remaining bucket, next to the Polymarket mid and the code fair value on the same points.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { takerFeePerShare } from "../../src/edge/settle.js";

const base = process.argv[2] ?? "data/jevlog/sep23-replay";
const read = (p: string) => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
type Call = {
  callId?: string; slug: string; secsLeft: number; bucket: string; holding: { side: "UP" | "DOWN"; shares: number; avgEntry: number; feePaidUsd: number } | null;
  parsed: null | { action: string; confidence: number; probs: Record<string, number>; signalsAgree: number; dataStale: number; goodEntry: number | null; goodExit: number | null };
  jevError: string | null; latencyMs: number; cached: boolean; usage: { input_tokens: number; output_tokens: number } | null;
  market: { up: { bid: number | null; ask: number | null; mid: number | null }; down: { bid: number | null; ask: number | null; mid: number | null } };
  fairPUp: number; finalAction: { kind: string; reason: string }; winner: "UP" | "DOWN"; feeRate: number; error?: string;
};
type Trade = { slug: string; side: string; entrySecsLeft: number; exit: string; pnlUsd: number; holdPnlUsd: number; winner: string; entryPrice: number; shares: number };
const calls = (read(`${base}.calls.jsonl`) as Call[]).filter((c) => !c.error);
const trades = read(`${base}.trades.jsonl`) as Trade[];
const BUCKETS = [">180s", "120-180s", "60-120s", "<60s"];
const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "–");

const brier = (p: number[], y: number[]) => p.reduce((s, v, i) => s + (v - y[i]!) ** 2, 0) / p.length;
function ece(p: number[], y: number[], bins = 10) {
  const b = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
  p.forEach((v, i) => { const k = b[Math.min(bins - 1, Math.floor(v * bins))]!; k.n++; k.p += v; k.y += y[i]!; });
  return b.reduce((s, k) => s + (k.n ? (k.n / p.length) * Math.abs(k.p / k.n - k.y / k.n) : 0), 0);
}
const acc = (p: number[], y: number[]) => p.filter((v, i) => (v >= 0.5 ? 1 : 0) === y[i]).length / p.length;
function meanCi(xs: number[]) {
  const n = xs.length; if (!n) return { m: NaN, lo: NaN, hi: NaN };
  const m = xs.reduce((s, x) => s + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) : NaN;
  return { m, lo: m - 1.96 * sd / Math.sqrt(n), hi: m + 1.96 * sd / Math.sqrt(n) };
}

const answered = calls.filter((c) => c.parsed);
/** Jev's implied P(UP) from its action distribution (BUY_UP vs BUY_DOWN mass); only where that mass is non-trivial. */
const jevPUp = (c: Call) => { const u = c.parsed!.probs.BUY_UP ?? 0, d = c.parsed!.probs.BUY_DOWN ?? 0; return u + d > 0.02 ? u / (u + d) : null; };
const tables: Array<{ title: string; head: string[]; rows: string[][]; note?: string }> = [];

// 1. summary
const uncached = answered.filter((c) => !c.cached);
const tok = calls.reduce((s, c) => s + (c.usage ? c.usage.input_tokens + c.usage.output_tokens : 0), 0);
const lat = uncached.map((c) => c.latencyMs).sort((a, b) => a - b);
tables.push({ title: "Run summary", head: ["windows", "Jev calls", "answered", "failed/timeout", "latency p50 / p90 ms (uncached)", "tokens logged", "cost @ $0.042/M"],
  rows: [[String(new Set(calls.map((c) => c.slug)).size), String(calls.length), String(answered.length), String(calls.length - answered.length),
    lat.length ? `${lat[Math.floor(lat.length * 0.5)]} / ${lat[Math.floor(lat.length * 0.9)]}` : "–", String(tok), `$${((tok / 1e6) * 0.042).toFixed(4)}`]] });

// 2. probability quality on identical points
const rowsCal: string[][] = [];
for (const b of ["all", ...BUCKETS]) {
  const pts = answered.filter((c) => (b === "all" || c.bucket === b) && jevPUp(c) != null && c.market.up.mid != null);
  if (!pts.length) continue;
  const y = pts.map((c) => (c.winner === "UP" ? 1 : 0));
  const windows = new Set(pts.map((c) => c.slug)).size;
  for (const [nm, p] of [["Jev (implied from BUY_UP vs BUY_DOWN)", pts.map((c) => jevPUp(c)!)], ["Polymarket mid", pts.map((c) => c.market.up.mid!)], ["code fair_p_up", pts.map((c) => c.fairPUp)]] as Array<[string, number[]]>)
    rowsCal.push([b, nm, String(pts.length), String(windows), f(acc(p, y)), f(brier(p, y), 4), f(ece(p, y), 4)]);
}
tables.push({ title: "Probability quality on the same decision points", head: ["time left", "source", "points", "windows", "accuracy", "Brier", "ECE"], rows: rowsCal,
  note: "Points are Jev calls where Jev put >2% mass on a BUY action. Points within a window are strongly correlated: the effective sample is closer to the number of windows." });

// 3. Jev's chosen action (before guardrails): accuracy and fee-inclusive signal P&L per $1
const sig = (c: Call): { correct: boolean | null; pnl: number | null } => {
  const a = c.parsed!.action, r = c.feeRate, win = c.winner;
  if (a === "BUY_UP" || a === "BUY_DOWN") {
    const side = a === "BUY_UP" ? "UP" : "DOWN", ask = side === "UP" ? c.market.up.ask : c.market.down.ask;
    if (ask == null) return { correct: side === win, pnl: null };
    const sh = 1 / (ask + takerFeePerShare(ask, r));
    return { correct: side === win, pnl: sh * ((side === win ? 1 : 0) - ask - takerFeePerShare(ask, r)) };
  }
  if ((a === "SELL" || a === "HOLD") && c.holding) {
    const h = c.holding, bid = h.side === "UP" ? c.market.up.bid : c.market.down.bid;
    const settle = h.side === win ? 1 : 0;
    if (bid == null) return { correct: a === "HOLD" ? settle === 1 : settle === 0, pnl: null };
    const sellMinusHold = h.shares * (bid - takerFeePerShare(bid, r) - settle); // per position; normalised per $1 of entry cost below
    const perUsd = sellMinusHold / (h.shares * h.avgEntry);
    return { correct: a === "HOLD" ? settle === 1 : settle === 0, pnl: a === "SELL" ? perUsd : -perUsd };
  }
  return { correct: null, pnl: null };
};
const rowsAct: string[][] = [];
for (const a of ["BUY_UP", "BUY_DOWN", "HOLD", "SELL", "WAIT"]) {
  for (const b of ["all", ...BUCKETS]) {
    const cs = answered.filter((c) => c.parsed!.action === a && (b === "all" || c.bucket === b));
    if (!cs.length) continue;
    const s = cs.map(sig), ok = s.filter((x) => x.correct != null), pn = s.map((x) => x.pnl).filter((x): x is number => x != null);
    const ci = meanCi(pn);
    rowsAct.push([a, b, String(cs.length), String(new Set(cs.map((c) => c.slug)).size), ok.length ? f(ok.filter((x) => x.correct).length / ok.length) : "–", pn.length ? `${f(ci.m, 4)} [${f(ci.lo, 3)}, ${f(ci.hi, 3)}]` : "–", f(cs.reduce((z, c) => z + c.parsed!.confidence, 0) / cs.length)]);
  }
}
tables.push({ title: "Jev's chosen action (raw, before guardrails)", head: ["action", "time left", "calls", "windows", "accuracy", "fee-incl. P&L per $1 [95% CI]", "mean confidence"], rows: rowsAct,
  note: "BUY_*: accuracy = side won; P&L = $1 bought at that call's ask incl. taker fee, held to resolution. HOLD/SELL: accuracy = held side won (HOLD) / lost (SELL); P&L = value of the choice vs the alternative (sell at bid incl. fee vs hold), per $1 of entry cost. WAIT: no P&L." });

// 4. executed trades after guardrails
const rowsTr: string[][] = [];
for (const b of ["all", ...BUCKETS]) {
  const ts = trades.filter((t) => b === "all" || (b === ">180s" ? t.entrySecsLeft > 180 : b === "120-180s" ? t.entrySecsLeft > 120 && t.entrySecsLeft <= 180 : b === "60-120s" ? t.entrySecsLeft > 60 && t.entrySecsLeft <= 120 : t.entrySecsLeft <= 60));
  if (!ts.length) continue;
  const ci = meanCi(ts.map((t) => t.pnlUsd));
  rowsTr.push([b, String(ts.length), f(ts.filter((t) => t.pnlUsd > 0).length / ts.length), `${f(ci.m, 4)} [${f(ci.lo, 3)}, ${f(ci.hi, 3)}]`, f(ts.reduce((s, t) => s + t.pnlUsd, 0), 2), f(ts.reduce((s, t) => s + t.holdPnlUsd, 0), 2), `${ts.filter((t) => t.exit === "sell").length}/${ts.filter((t) => t.exit === "resolution").length}`]);
}
tables.push({ title: "Executed paper trades (after guardrails; $1 max per window; fills at next tick)", head: ["entry time left", "trades", "win rate", "P&L per trade $ [95% CI]", "total P&L $ (fees incl.)", "total if held to resolution $", "exits sell/resolution"], rows: rowsTr });

// 5. guardrail outcomes
const reasons = new Map<string, number>();
for (const c of calls) { const k = `${c.finalAction.kind}: ${c.finalAction.reason.replace(/[\d.]+/g, "#")}`; reasons.set(k, (reasons.get(k) ?? 0) + 1); }
tables.push({ title: "Final actions after guardrails", head: ["final action / reason", "calls"], rows: [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, String(v)]) });

// 6. per-window
const rowsW: string[][] = [];
for (const slug of [...new Set(calls.map((c) => c.slug))].sort()) {
  const cs = calls.filter((c) => c.slug === slug), ts = trades.filter((t) => t.slug === slug);
  const acts = new Map<string, number>(); cs.forEach((c) => c.parsed && acts.set(c.parsed.action, (acts.get(c.parsed.action) ?? 0) + 1));
  rowsW.push([slug, cs[0]!.winner, String(cs.length), [...acts].map(([k, v]) => `${k}:${v}`).join(" "), ts.map((t) => `${t.side}@${t.entryPrice}→${t.exit}`).join("; ") || "–", f(ts.reduce((s, t) => s + t.pnlUsd, 0), 2)]);
}
tables.push({ title: "Per window", head: ["window", "winner", "calls", "Jev actions", "trades", "P&L $"], rows: rowsW });

const md = tables.map((t) => [`## ${t.title}`, "", `| ${t.head.join(" | ")} |`, `|${t.head.map(() => "---").join("|")}|`, ...t.rows.map((r) => `| ${r.join(" | ")} |`), t.note ? `\n${t.note}` : "", ""].join("\n")).join("\n");
writeFileSync(`${base}.report.md`, `# Jev decision loop: ${base}\n\n${md}`);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const html = `<!doctype html><meta charset="utf-8"><title>Jev decisions</title><style>body{font:14px system-ui;margin:24px;max-width:1200px}table{border-collapse:collapse;margin:8px 0 24px}td,th{border:1px solid #ccc;padding:4px 8px;text-align:right}td:first-child,th:first-child{text-align:left}th{background:#f3f3f3}p.n{color:#555;max-width:900px}</style>
<h1>Jev decision loop — ${esc(base)}</h1><p>Generated ${new Date().toISOString()}. Paper replay: no real orders.</p>
${tables.map((t) => `<h2>${esc(t.title)}</h2><table><tr>${t.head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>${t.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</table>${t.note ? `<p class="n">${esc(t.note)}</p>` : ""}`).join("\n")}`;
writeFileSync(`${base}.dashboard.html`, html);
console.log(md);

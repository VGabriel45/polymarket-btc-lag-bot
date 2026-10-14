/**
 * Forward test of the frozen live code path on books recorded in real time AFTER the code/calibration freeze.
 * (The Mac cannot reach Polymarket because of a DNS block, so a public read-only recorder on another host
 * captured CLOB books + RTDS Chainlink spot/TWAP every 2s; this script replays them through the real
 * WindowSession with a virtual clock, real Jev calls and the paper executor.)
 *
 *   LIVE_TRADING=false npx tsx scripts/research/forward-replay.ts <ticks.jsonl> <resolutions.json> [--from ISO] [--no-jev]
 * resolutions.json: { "<slug>": { "priceToBeat": n, "finalPrice": n, "outcomePrices": [up, down], "feeRate": n } }
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { loadDotEnv } from "../../src/loadEnv.js";
import { WindowSession } from "../../src/session.js";
import { loadCalibration } from "../../src/edge/calibration.js";
import { typeSafeJudge } from "../../src/adapters/jev/typesafe.js";
import { dryExecutor } from "../../src/broker/dry.js";
import { headlessLine } from "../../src/cli/run.js";
import { asIsoTime, asTokenId, type DomainMarket, type MarketSource, type SettlementFeed } from "../../src/domain.js";

type Top = { bid: number | null; ask: number | null };
type Tick = { at: number; start: number; up: Top | null; down: Top | null; twap: { value: number; ts: number } | null; chainlink: { value: number; ts: number } | null };
type Res = { priceToBeat: number | null; finalPrice: number | null; outcomePrices: [number, number] | null; feeRate: number | null };

const [ticksPath, resPath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const opt = (n: string) => (process.argv.indexOf(n) >= 0 ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const FROM = opt("--from") ? Date.parse(opt("--from")!) : 0;
const NO_JEV = process.argv.includes("--no-jev");
if (!ticksPath || !resPath) throw new Error("usage: forward-replay.ts <ticks.jsonl> <resolutions.json>");
loadDotEnv();

/** The recorder kept only top-of-book prices, so each side is replayed as one level of this many shares. */
const RECORDED_TOP_SIZE = 1000;

const ticks: Tick[] = readFileSync(ticksPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((t: Tick) => t.at >= FROM);
const res: Record<string, Res> = JSON.parse(readFileSync(resPath, "utf8"));
let clock = ticks[0]!.at;
let cur: Tick = ticks[0]!;
const spotBySec = new Map<number, number>();
const twapBySec = new Map<number, number>();

const market = (slug: string, t: Tick | null, closed: boolean): DomainMarket => {
  const r = res[slug];
  const side = (top: Top | null | undefined, id: string, label: string) => ({
    tokenId: asTokenId(`${slug}:${id}`), outcomeLabel: label, mid: top?.bid != null && top?.ask != null ? (top.bid + top.ask) / 2 : 0.5,
    bestBid: top?.bid ?? null, bestAsk: top?.ask ?? null, spread: top?.bid != null && top?.ask != null ? top.ask - top.bid : null, lastTrade: null,
    bids: top?.bid != null ? [{ price: top.bid, size: RECORDED_TOP_SIZE }] : [],
    asks: top?.ask != null ? [{ price: top.ask, size: RECORDED_TOP_SIZE }] : [],
  });
  return {
    eventSlug: slug, question: slug, conditionId: slug, endsAt: null, volume24hUsd: 0, closed, active: !closed,
    outcomePrices: closed && r?.outcomePrices ? { UP: r.outcomePrices[0], DOWN: r.outcomePrices[1] } : null,
    feeRate: r?.feeRate ?? null, priceToBeat: null, finalPrice: closed ? r?.finalPrice ?? null : null,
    bySide: { UP: side(t?.up, "up", "Up"), DOWN: side(t?.down, "down", "Down") },
  };
};
const src: MarketSource = {
  async pullActiveBtcUpDown(nowMs) {
    const slug = `btc-updown-5m-${Math.floor(nowMs / 300_000) * 300}`;
    if (!cur.up || !cur.down) throw new Error("no recorded book");
    return { value: market(slug, cur, false), freshness: { pulledAt: asIsoTime(new Date(cur.at).toISOString()), ageMs: 0 }, source: "recorded" };
  },
  async pullBySlug(slug) {
    const end = Number(slug.split("-").pop()) + 300;
    const resolved = clock / 1000 > end + 60 && res[slug]?.outcomePrices != null; // resolution becomes visible ~1 min after end
    return { value: market(slug, null, resolved), freshness: { pulledAt: asIsoTime(new Date(clock).toISOString()), ageMs: 0 }, source: "recorded" };
  },
};
const feed: SettlementFeed = {
  start() {}, stop() {},
  latestTwap: () => (cur.twap ? { value: cur.twap.value, tsMs: cur.twap.ts } : null),
  latestSpot: () => (cur.chainlink ? { value: cur.chainlink.value, tsMs: cur.chainlink.ts } : null),
  // The recorder samples every 2s and may miss the exact start second; use Gamma priceToBeat (= RTDS TWAP at start).
  twapAtSecond: (s) => twapBySec.get(s) ?? (res[`btc-updown-5m-${s}`]?.priceToBeat ?? null),
  spotSeries: (from, to) => {
    const out: number[] = [];
    let last = NaN;
    for (let s = from - 30; s < from; s++) last = spotBySec.get(s) ?? last;
    for (let s = from; s < to; s++) { last = spotBySec.get(s) ?? last; out.push(last); }
    return out;
  },
};

const cal = loadCalibration();
const dir = "data/forward";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const key = process.env.TYPESAFE_API_KEY?.trim();
const judge = !NO_JEV && key && cal.wFairMidJev ? typeSafeJudge({ apiKey: key, model: "jev-1.13.0" }) : null;
const session = new WindowSession({
  calibration: cal, polymarket: src, feed, judge, pen: { async record() {} }, betUsd: 1, minEdge: cal.minEdge,
  minSecondsToEnter: cal.minSecondsToEnter, maxSecondsToEnter: cal.maxSecondsToEnter, jevEveryMs: 10_000, tickMs: 2000,
  pnlPath: `${dir}/pnl.jsonl`, liveTrading: false, executor: dryExecutor(), risk: { maxDailyLossUsd: 5, maxConsecutiveLosses: 6, maxOpenExposureUsd: 5 },
  now: () => clock,
});
await session.init();
console.error(`[forward] ${ticks.length} ticks ${new Date(ticks[0]!.at).toISOString()} .. ${new Date(ticks[ticks.length - 1]!.at).toISOString()} jev=${judge ? "on" : "off"} cal=${cal.fittedAt}`);
for (const t of ticks) {
  cur = t;
  clock = t.at;
  if (t.chainlink) spotBySec.set(Math.floor(t.chainlink.ts / 1000), t.chainlink.value);
  if (t.twap) twapBySec.set(Math.floor(t.twap.ts / 1000), t.twap.value);
  const snap = await session.tick();
  if (snap.action.kind !== "ABSTAIN" || snap.tickId % 15 === 0) console.log(headlessLine(snap));
}
// let pending positions resolve (no book any more -> no new entries)
cur = { ...cur, up: null, down: null, chainlink: null };
for (let k = 1; k <= 60; k++) { clock += 5_000; await session.tick(); }
session.stop();
console.error("[forward] done; see data/forward/{decisions-v2,trades-v2,pnl}.jsonl");

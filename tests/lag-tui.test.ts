import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink";
import { feedsOf, type LagSnapshot } from "../src/lag/snapshot.js";
import { DEFAULT_CONFIG } from "../src/lag/signal.js";
import { LagApp, type LagFrame } from "../src/tui/LagApp.js";
import { mkSnapshot, SLUG, START } from "./lag-snapshot-helpers.js";

class FakeStdout extends EventEmitter {
  frames: string[] = [];
  constructor(readonly columns: number, readonly rows: number) {
    super();
  }
  write(s: string): boolean {
    this.frames.push(s);
    return true;
  }
}

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const tick = () => new Promise((r) => setTimeout(r, 30));

/** Render the app at a terminal size, push one frame, optionally press keys; returns the last frame's plain lines. */
async function frameOf(snap: LagSnapshot, cols = 80, rows = 40, keys: string[] = [], log: string[] = []): Promise<string[]> {
  const stdout = new FakeStdout(cols, rows);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let emit: ((f: LagFrame) => void) | null = null;
  const app = render(React.createElement(LagApp, { subscribe: (fn) => ((emit = fn), () => (emit = null)) }), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await tick();
  emit!({ snap, log });
  await tick();
  for (const k of keys) { stdin.write(k); await tick(); }
  app.unmount();
  const last = stdout.frames.filter((f) => f.trim()).at(-1) ?? "";
  return stripAnsi(last).replace(/\n+$/, "").split("\n");
}

const fits = (lines: string[], cols: number, rows: number) => {
  assert.ok(lines.length <= rows, `${lines.length} lines > ${rows}`);
  for (const l of lines) assert.ok(l.length <= cols, `line wider than ${cols}: ${JSON.stringify(l)}`);
};

const busy = (): LagSnapshot => {
  const s = mkSnapshot();
  const old = `btc-updown-5m-${START - 300}`;
  const awaiting = { ...s.positions[0]!, id: `${old}#1`, slug: old, status: "awaiting" as const, side: "DOWN" as const, winChance: 0.97 };
  return {
    ...s,
    positions: [awaiting, ...s.positions],
    lagCheck: {
      signals: 3,
      moves: [{ sec: 1, n: 3, mean: 0.012 }, { sec: 5, n: 3, mean: 0.031 }, { sec: 10, n: 2, mean: -0.004 }],
      fills: [{ label: "250ms", priced: 3, filled: 2, avgOverAsk: 0.004 }, { label: "1s", priced: 3, filled: 1, avgOverAsk: 0.03 }, { label: "3s", priced: 3, filled: 0, avgOverAsk: null }],
    },
    activity: Array.from({ length: 14 }, (_, i) => ({
      kind: "MISSED" as const, atMs: s.atMs - (14 - i) * 1000, id: `${SLUG}#1`, side: "UP" as const, reason: "NO_ASK_AT_LIMIT" as const,
      decisionAsk: 0.16, arrivalAsk: 0.19, limit: 0.18,
    })),
  };
};

test("dashboard at 80x40: what the user reads at a glance, inside the terminal", async () => {
  const lines = await frameOf(busy());
  const text = lines.join("\n");
  fits(lines, 80, 40);
  for (const want of [
    "PAPER MODE", "Gap too small, waiting", "Price to beat   $107,234.12", "(from Polymarket)", "Bot's UP chance 63%", "Polymarket UP price 0.56 (56%)",
    "waiting for result", "-$12.50", "won 2", "lost 2", "+$57.75", "price moved from 0.16 to 0.19 before our order arrived", "+0.012", "filled 2/3",
    "Polymarket book disconnected",
  ]) assert.ok(text.includes(want), `missing ${JSON.stringify(want)}\n${text}`);
});

test("dashboard with zero signals and no history renders its empty states", async () => {
  const s = mkSnapshot({
    positions: [], activity: [], feeds: feedsOf({ binance: 50, chainlink: 900, book: 120 }, DEFAULT_CONFIG),
    results: { trades: 0, wins: 0, losses: 0, winRate: null, pnlUsd: 0, avgPnlUsd: null, bestUsd: null, worstUsd: null, stakedUsd: 0, returnOnStaked: null, equity: [] },
  });
  const lines = await frameOf({ ...s, window: { ...s.window!, beat: null, fair: null, gap: null, reason: "NO_BEAT" } });
  const text = lines.join("\n");
  fits(lines, 80, 40);
  for (const want of ["No open bets", "No settled bets yet", "No signals yet", "Nothing yet", "Waiting for the window's starting price", "not known yet"]) {
    assert.ok(text.includes(want), `missing ${want}\n${text}`);
  }
  assert.ok(!text.includes("disconnected") && !text.includes("stale"), "no warning banner when every feed is fresh");
});

test("narrow terminals stack the side-by-side panels and never overflow", async () => {
  for (const [cols, rows] of [[60, 60], [44, 80]] as const) fits(await frameOf(busy(), cols, rows), cols, rows);
});

test("h swaps the dashboard panels for the raw headless log", async () => {
  const lines = await frameOf(busy(), 80, 40, ["h"], ["12:03:06 w=9200 left=114s fair=0.634 mid=0.555 gap=+0.079 bn=85ms cl=1.2s bk=80ms open=1 pnl=-12.50 (4) BELOW_THETA"]);
  const text = lines.join("\n");
  assert.ok(text.includes("RAW LOG") && text.includes("left=114s"), text);
  assert.ok(!text.includes("OPEN BETS"), "dashboard panels hidden in log view");
});

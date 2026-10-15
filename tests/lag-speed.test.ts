import { test } from "node:test";
import assert from "node:assert/strict";
import { instantPerShare, speedLine, speedSummary, type SpeedSignal } from "../src/lag/speed.js";

const sig = (slug: string, side: "UP" | "DOWN", ask: number, status: "FILLED" | "MISSED" | null): SpeedSignal => ({
  slug, side, decisionAsk: ask, feeRate: 0.07, ...(status ? { fill: { fill: { status } } } : {}),
});

test("values signals at the decision ask and splits filled from missed", () => {
  const winner = new Map([["a", "UP"], ["b", "DOWN"], ["c", "UP"]] as const);
  const s = speedSummary([sig("a", "UP", 0.3, "FILLED"), sig("b", "UP", 0.4, "MISSED"), sig("c", "UP", 0.2, "MISSED"), sig("d", "UP", 0.5, "MISSED"), sig("a", "UP", 0.3, null)], winner);
  assert.deepEqual([s.filled.n, s.filled.won, s.missed.n, s.missed.won, s.unresolved], [1, 1, 2, 1, 1]);
  assert.equal(s.filled.perShare[0]!.toFixed(4), (1 - 0.3 - 0.07 * 0.3 * 0.7).toFixed(4));
  assert.equal(s.missed.perShare[0]!.toFixed(4), (0 - 0.4 - 0.07 * 0.4 * 0.6).toFixed(4));
  assert.equal(s.missed.perShare[1]!.toFixed(4), (1 - 0.2 - 0.07 * 0.2 * 0.8).toFixed(4));
});

test("a DOWN signal wins when DOWN wins", () => {
  assert.equal(instantPerShare(sig("x", "DOWN", 0.25, "FILLED"), "DOWN").toFixed(4), (0.75 - 0.07 * 0.25 * 0.75).toFixed(4));
});

test("summary line names both groups with their per-share average", () => {
  const line = speedLine(speedSummary([sig("a", "UP", 0.3, "FILLED"), sig("b", "UP", 0.4, "MISSED")], new Map([["a", "UP"], ["b", "UP"]] as const)));
  assert.match(line, /^SPEED filled 1 \(won 1\) \+0\.685\/sh \| missed 1 \(won 1\) \+0\.583\/sh/);
});

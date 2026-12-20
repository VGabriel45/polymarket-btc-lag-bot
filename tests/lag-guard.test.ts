import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LIMITS, liveGate, type GateInput } from "../src/lag/guard.js";

const NOW = Date.parse("2026-10-18T12:00:00Z");
const ok: GateInput = {
  nowMs: NOW, halt: null, since: 0, geoBlocked: false, cashUsd: 100, equityUsd: 100, stakeUsd: 2, ledger: [], openCostUsd: 0,
  ordersToday: 0, errorStreak: 0,
};
const bet = (atMs: number, pnlUsd = -2) => ({ settledAtMs: atMs, pnlUsd });
const reason = (x: Partial<GateInput>) => {
  const g = liveGate({ ...ok, ...x }, DEFAULT_LIMITS);
  return g.kind === "skip" ? g.reason : g.kind;
};

test("gate: a healthy account may trade", () => {
  assert.deepEqual(liveGate(ok, DEFAULT_LIMITS), { kind: "ok" });
});

test("gate: an existing HALT file skips without raising a new halt", () => {
  assert.deepEqual(liveGate({ ...ok, halt: "manual" }, DEFAULT_LIMITS), { kind: "skip", reason: "HALTED: manual" });
});

test("gate: the daily loss limit is 20% of the day's starting value, counting only today's bets", () => {
  const yesterday = Array.from({ length: 5 }, (_, i) => bet(NOW - 86_400_000 + i, -10));
  assert.equal(reason({ ledger: yesterday, equityUsd: 50, cashUsd: 50 }), "ok");
  // Started the day at 100, now 81: down 19%.
  assert.equal(reason({ ledger: [bet(NOW - 2_000, -10), bet(NOW - 1_000, -9)], equityUsd: 81, cashUsd: 81 }), "ok");
  // Started the day at 100, now 80: down 20%.
  assert.equal(reason({ ledger: [bet(NOW - 2_000, -10), bet(NOW - 1_000, -10)], equityUsd: 80, cashUsd: 80 }), "halt");
});

test("gate: ten losses in a row halt; a win in between resets the count", () => {
  const ten = Array.from({ length: 10 }, (_, i) => bet(NOW - 86_400_000 * 2 + i, -0.1));
  assert.equal(reason({ ledger: ten }), "halt");
  assert.equal(reason({ ledger: ten.slice(1) }), "ok", "Gap 10's worst streak so far (7) passes");
  assert.equal(reason({ ledger: [...ten.slice(0, 5), bet(NOW - 5_000, 1), ...ten.slice(5)] }), "ok");
});

test("gate: clearing a halt starts the loss count over", () => {
  const ten = Array.from({ length: 10 }, (_, i) => bet(NOW - 10_000 + i, -0.1));
  assert.equal(reason({ ledger: ten, since: NOW - 1_000 }), "ok");
});

test("gate: repeated order errors and a blocked location halt", () => {
  assert.equal(reason({ errorStreak: 3 }), "halt");
  assert.equal(reason({ geoBlocked: true }), "halt");
});

test("gate: per-order limits skip without halting", () => {
  assert.equal(reason({ equityUsd: null, cashUsd: null }), "NO_BALANCE");
  assert.equal(reason({ geoBlocked: null }), "GEO_UNKNOWN");
  assert.equal(reason({ stakeUsd: 0.5 }), "BELOW_MIN_ORDER", "Polymarket takes no order under $1");
  assert.equal(reason({ ordersToday: 300 }), "ORDERS_PER_DAY");
  assert.equal(reason({ openCostUsd: 33.5 }), "MAX_OPEN", "35% of $100 is the most that may be riding");
  assert.equal(reason({ openCostUsd: 33 }), "ok");
  assert.equal(reason({ cashUsd: 2.1 }), "LOW_CASH", "the fee needs room on top of the stake");
});

test("gate: a 5% night stake on a $1,000 account is never blocked by the open limit", () => {
  assert.equal(reason({ equityUsd: 1000, cashUsd: 850, stakeUsd: 50, openCostUsd: 150 }), "ok");
});

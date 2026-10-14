import { test } from "node:test";
import assert from "node:assert/strict";
import { Tape, TapeClock } from "../src/sim/tape.js";
import { T0, mutateAfter, synthTape } from "./sim-helpers.js";

test("view canary: changing every event after T leaves view(T) unchanged", () => {
  const data = synthTape(T0);
  for (const asOf of [(T0 - 1) * 1000, T0 * 1000, T0 * 1000 + 500, (T0 + 137) * 1000, (T0 + 359) * 1000, (T0 + 360) * 1000, (T0 + 400) * 1000]) {
    const a = new Tape(data).view(asOf);
    const b = new Tape(mutateAfter(data, asOf)).view(asOf);
    assert.deepEqual(b, a, `view at ${asOf}`);
  }
});

test("view canary detects a mutation it should see", () => {
  const data = synthTape(T0);
  const asOf = (T0 + 100) * 1000;
  const b = new Tape(mutateAfter(data, asOf - 5000)).view(asOf);
  assert.notDeepEqual(b, new Tape(data).view(asOf));
});

test("a trade print is visible only from the end of its second", () => {
  const t = new Tape({ ...synthTape(T0), prints: [{ sec: T0 + 10, outcome: "UP", takerSide: "BUY", price: 0.6, size: 5 }] });
  assert.equal(t.view((T0 + 10) * 1000).prints.length, 0);
  assert.equal(t.view((T0 + 11) * 1000 - 1).prints.length, 0);
  assert.equal(t.view((T0 + 11) * 1000).prints.length, 1);
});

test("price to beat hidden before start, resolution hidden until start+300+delay", () => {
  const t = new Tape(synthTape(T0));
  assert.equal(t.view(T0 * 1000 - 1).ptb, null);
  assert.equal(t.view(T0 * 1000).ptb, 85_000);
  assert.equal(t.view((T0 + 360) * 1000 - 1).resolution, null);
  assert.deepEqual(t.view((T0 + 360) * 1000).resolution, { winner: "UP", final: 85_000 + 135 });
  const slow = new Tape(synthTape(T0), 120);
  assert.equal(slow.view((T0 + 360) * 1000).resolution, null);
  assert.notEqual(slow.view((T0 + 420) * 1000).resolution, null);
});

test("fillPrints reads only prints strictly after afterMs and up to untilMs", () => {
  const t = new Tape({
    ...synthTape(T0),
    prints: [10, 11, 12, 13].map((d) => ({ sec: T0 + d, outcome: "UP" as const, takerSide: "BUY" as const, price: 0.5, size: 1 })),
  });
  assert.deepEqual(t.fillPrints({ afterMs: (T0 + 10) * 1000, untilMs: (T0 + 12) * 1000 }).map((p) => p.sec - T0), [11, 12]);
});

test("the clock never moves back", () => {
  const c = new TapeClock(1000);
  c.advanceTo(2000);
  assert.throws(() => c.advanceTo(1999));
  assert.equal(c.now(), 2000);
});

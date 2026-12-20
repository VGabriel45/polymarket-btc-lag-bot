import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { parseCliFlags } from "../src/cli/flags.js";
import type { CalibrationFile } from "../src/edge/calibration.js";

const CAL: CalibrationFile = { fittedAt: "test", trainWindows: "test", volScale: 1, wFairMid: [0, 1, 0], wFairMidJev: null, minEdge: 0.02, minSecondsToEnter: 20, maxSecondsToEnter: 280, dataSuspectVeto: 0.7, note: "test" };
const base = { forceDry: true, calibration: CAL, overrides: { feed: { start() {}, stop() {} } as never, pen: { async record() {} } } };

test("Jev is off by default, so no TypeSafe key is needed", () => {
  assert.equal(loadConfig({}, base).judge, null);
});

test("--jev or USE_JEV=1 turns Jev on and then requires a key", () => {
  assert.throws(() => loadConfig({}, { ...base, jev: true }), /TYPESAFE_API_KEY/);
  assert.throws(() => loadConfig({ USE_JEV: "1" }, base), /TYPESAFE_API_KEY/);
  assert.notEqual(loadConfig({ USE_JEV: "1", TYPESAFE_API_KEY: "test" }, base).judge, null);
});

test("--no-jev wins over USE_JEV=1", () => {
  assert.equal(loadConfig({ USE_JEV: "1" }, { ...base, noJev: true }).judge, null);
});

test("CLI accepts --jev", () => {
  assert.deepEqual(parseCliFlags(["--jev", "--dry-run"]), { dryRun: true, jev: true, noJev: false, headless: false });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { settleProbUp, sigmaPerSec } from "../src/edge/settle.js";
import { computeFair, type FairSnapshot } from "../src/lag/fair.js";
import { BASIS, MID, T, mkStore } from "./lag-helpers.js";

const nowSec = Math.floor(T / 1000);
const endMs = (nowSec + 30) * 1000;
const wiggle = (sec: number) => (Math.floor(sec / 10) % 2 ? 10 : 0);
const OUTLIER_SEC = nowSec - 5;
const clValue = (sec: number) => MID + wiggle(sec) + BASIS + (sec === OUTLIER_SEC ? 1_000 : 0);
const BEAT = 100_072;

test("fair: basis is the median shift, S = Binance mid + basis, settleProbUp gets the observed Chainlink final window", () => {
  const store = mkStore({ clValue });
  const f = computeFair(store, T, { endMs, beat: BEAT }, 1.2);
  assert.ok(!("missing" in f));
  const snap = f as FairSnapshot;
  assert.equal(snap.basis, BASIS, "median ignores the one outlier print");
  assert.equal(snap.binanceMid, MID + wiggle(nowSec));
  assert.equal(snap.S, MID + wiggle(nowSec) + BASIS);

  const series: number[] = [];
  for (let s = nowSec - 600; s < nowSec; s++) series.push(MID + wiggle(s));
  const sigma = sigmaPerSec(series)!;
  assert.equal(snap.sigma, sigma);

  let sum = 0, count = 0;
  for (let s = endMs / 1000 - 60; s < nowSec; s++) { sum += clValue(s); count++; }
  assert.equal(snap.finalCount, count);
  assert.equal(snap.finalSum, sum);
  assert.equal(snap.secondsLeft, 29.5);
  const expected = settleProbUp({ beat: BEAT, spotNow: snap.S, secondsLeft: 29.5, finalWindowSum: sum, finalWindowCount: count, sigmaPerSec: sigma, volScale: 1.2 }).pUp;
  assert.equal(snap.fair, expected);
  assert.ok(snap.fair > 0.01 && snap.fair < 0.99, `test should sit off the clamp, got ${snap.fair}`);
});

test("fair at T ignores everything received after T, including late prints stamped before T", () => {
  const store = mkStore({ clValue });
  const before = computeFair(store, T, { endMs, beat: BEAT }, 1.2);
  for (let rx = T + 1; rx <= T + 5_000; rx += 50) store.addMid(rx, 150_000);
  for (let ts = T - 20_000; ts <= T; ts += 1000) store.addChainlink({ tsMs: ts, rxMs: T + 1, value: 1 });
  store.addChainlink({ tsMs: T + 1_000, rxMs: T + 1_200, value: 1 });
  const after = computeFair(store, T, { endMs, beat: BEAT }, 1.2);
  assert.deepEqual(after, before);
  const later = computeFair(store, T + 5_000, { endMs, beat: BEAT }, 1.2) as FairSnapshot;
  assert.notEqual(later.S, (before as FairSnapshot).S, "the injected data is visible once it has arrived");
});

test("fair reports what is missing instead of guessing", () => {
  const store = mkStore();
  assert.deepEqual(computeFair(store, T - 10 * 60_000, { endMs, beat: BEAT }, 1.2), { missing: "BINANCE" });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LagStore, settleDue, type Position, type Resolver } from "../src/lag/store.js";
import { DEFAULT_CONFIG, decide } from "../src/lag/signal.js";
import { MID, T, mkBook, mkStore } from "./lag-helpers.js";

const START = Math.floor(T / 1000 / 300) * 300;
const SLUG = `btc-updown-5m-${START}`;
const END = (START + 300) * 1000;
const pos: Position = {
  id: `${SLUG}#1`, slug: SLUG, side: "UP", tokenId: "up", shares: 150, avgPrice: 0.6, costUsd: 99.5, feeUsd: 2.5, openedAtMs: T, signalId: "s1",
};
const resolveUp: Resolver = async (slug) => ({ slug, winner: "UP", priceToBeat: 1, finalPrice: 2 });
const lines = (dir: string, f: string) => {
  try { return readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

test("restart: an entered window stays capped, so the strategy never re-enters it", () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-"));
  new LagStore(dir).enter(SLUG);
  const reopened = new LagStore(dir);
  const d = decide({
    nowMs: T, window: { slug: SLUG, endMs: T + 120_000 }, beat: MID + 10, store: mkStore(),
    up: mkBook(T, 0.49, 0.51), down: mkBook(T, 0.49, 0.51), entered: reopened.entered(SLUG),
  }, DEFAULT_CONFIG);
  assert.equal(d.kind === "skip" && d.reason, "WINDOW_CAP");
});

test("restart: a reloaded open position settles once at Gamma's winner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-"));
  const s1 = new LagStore(dir);
  s1.enter(SLUG);
  s1.addPosition(pos);

  const s2 = new LagStore(dir);
  assert.deepEqual(s2.open(), [pos]);
  assert.deepEqual(await settleDue(s2, END + 1_000, resolveUp), [], "not before the grace period after window end");
  const rows = await settleDue(s2, END + 6_000, resolveUp);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.payoutUsd, 150);
  assert.ok(Math.abs(rows[0]!.pnlUsd - 50.5) < 1e-9);
  assert.equal(new LagStore(dir).open().length, 0);
  assert.deepEqual(new LagStore(dir).awaiting(), []);
  assert.equal(await settleDue(new LagStore(dir), END + 60_000, resolveUp).then((r) => r.length), 0);
  assert.equal(lines(dir, "ledger.jsonl").length, 1);
  assert.equal(lines(dir, "outcomes.jsonl").length, 1);
});

test("restart: a crash after the ledger append but before positions.json never settles twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-"));
  const s1 = new LagStore(dir);
  s1.enter(SLUG);
  s1.addPosition(pos);
  const before = readFileSync(join(dir, "positions.json"), "utf8");
  await settleDue(s1, END + 6_000, resolveUp);
  writeFileSync(join(dir, "positions.json"), before);

  const s2 = new LagStore(dir);
  assert.equal(s2.open().length, 1);
  assert.deepEqual(await settleDue(s2, END + 20_000, resolveUp), []);
  assert.equal(s2.open().length, 0);
  assert.equal(lines(dir, "ledger.jsonl").length, 1);
});

test("an unresolved window keeps waiting and settles on a later poll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lag-"));
  const s = new LagStore(dir);
  s.enter(SLUG);
  s.addPosition({ ...pos, side: "DOWN" });
  assert.deepEqual(await settleDue(s, END + 6_000, async () => null), []);
  assert.deepEqual(await settleDue(s, END + 7_000, async () => { throw new Error("net"); }), []);
  const rows = await settleDue(s, END + 30_000, resolveUp);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.pnlUsd, -99.5);
});

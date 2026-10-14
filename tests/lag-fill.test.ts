import { test } from "node:test";
import assert from "node:assert/strict";
import { BookTape, type BookState } from "../src/lag/book.js";
import { limitPrice, paperFill, walkAsks } from "../src/lag/fill.js";

const fee = (p: number) => 0.07 * p * (1 - p);
const st = (rxMs: number, asks: [number, number][], bids: [number, number][] = [[0.3, 100]]): BookState => ({
  rxMs, exMs: null, asks: asks.map(([price, size]) => ({ price, size })), bids: bids.map(([price, size]) => ({ price, size })),
});

test("fill prices against the book in effect at arrival, not the decision book", () => {
  const tape = new BookTape();
  tape.push(st(1_000, [[0.5, 1000]])); // decision book
  tape.push(st(1_200, [[0.6, 1000]])); // moved before arrival
  tape.push(st(1_400, [[0.4, 1000]])); // after arrival
  const { fill, book } = paperFill(tape.at(1_250), 0.62, 100, 0.07);
  assert.equal(book.rxMs, 1_200);
  assert.equal(fill.status, "FILLED");
  if (fill.status !== "FILLED") return;
  assert.equal(fill.avgPrice, 0.6);
  assert.equal(fill.shares, Math.floor((100 / (0.6 + fee(0.6))) * 100) / 100);
  assert.ok(fill.costUsd <= 100 + 1e-9 && fill.costUsd > 99.4, `stake spent incl. fee, got ${fill.costUsd}`);
  assert.equal(fill.partial, false);
});

test("a version received exactly at arrival counts", () => {
  const tape = new BookTape();
  tape.push(st(1_000, [[0.5, 1000]]));
  tape.push(st(1_250, [[0.55, 1000]]));
  const { fill } = paperFill(tape.at(1_250), 0.56, 10, 0.07);
  assert.equal(fill.status === "FILLED" && fill.avgPrice, 0.55);
});

test("walk stops at the limit and reports a partial fill", () => {
  const f = walkAsks([{ price: 0.5, size: 20 }, { price: 0.52, size: 30 }, { price: 0.53, size: 1000 }], 0.52, 100, 0.07);
  assert.equal(f.status, "FILLED");
  if (f.status !== "FILLED") return;
  assert.equal(f.shares, 50);
  assert.deepEqual(f.levels, [{ price: 0.5, size: 20 }, { price: 0.52, size: 30 }]);
  const cost = 20 * (0.5 + fee(0.5)) + 30 * (0.52 + fee(0.52));
  assert.ok(Math.abs(f.costUsd - cost) < 1e-9);
  assert.ok(Math.abs(f.feeUsd - (20 * fee(0.5) + 30 * fee(0.52))) < 1e-9);
  assert.equal(f.partial, true);
});

test("nothing at or below the limit is MISSED; an empty book is MISSED with NO_BOOK", () => {
  const tape = new BookTape();
  tape.push(st(1_000, [[0.5, 1000]]));
  tape.push(st(1_100, [[0.58, 1000]]));
  assert.deepEqual(paperFill(tape.at(1_250), 0.52, 100, 0.07).fill, { status: "MISSED", reason: "NO_ASK_AT_LIMIT" });
  tape.push(st(1_200, []));
  const r = paperFill(tape.at(1_250), 0.52, 100, 0.07);
  assert.deepEqual(r.fill, { status: "MISSED", reason: "NO_BOOK" });
  assert.equal(r.book.rxMs, 1_200);
  assert.deepEqual(paperFill(new BookTape().at(5), 0.5, 100, 0.07).fill, { status: "MISSED", reason: "NO_BOOK" });
});

test("limit is decision ask + slippage on the tick grid, capped below 1", () => {
  assert.equal(limitPrice(0.55, 0.02, 0.01), 0.57);
  assert.equal(limitPrice(0.985, 0.02, 0.001), 0.999);
  assert.equal(limitPrice(0.98, 0.02, 0.01), 0.99);
  assert.equal(limitPrice(0.123, 0.0205, 0.001), 0.143);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { midOf, topOf } from "../src/lag/book.js";
import { Books, parseClob } from "../src/lag/clob.js";

const UP = "111", DOWN = "222";

// Wire shapes as observed on the live market channel: bids worst-first, string prices, a snapshot array on subscribe.
const snapshot = [
  {
    event_type: "book", asset_id: UP, market: "0xm", timestamp: "1791998326464", hash: "h",
    bids: [{ price: "0.40", size: "10" }, { price: ".45", size: "20" }, { price: "0.47", size: "5" }],
    asks: [{ price: "0.55", size: "30" }, { price: "0.50", size: "8" }, { price: "0.52", size: "12" }],
  },
];

test("book snapshot sorts levels best first whatever the wire order", () => {
  const books = new Books();
  books.apply(parseClob(snapshot), 1_000);
  const s = books.latest(UP)!;
  assert.deepEqual(s.bids.map((l) => l.price), [0.47, 0.45, 0.4]);
  assert.deepEqual(s.asks.map((l) => [l.price, l.size]), [[0.5, 8], [0.52, 12], [0.55, 30]]);
  assert.equal(midOf(s), 0.485);
  assert.equal(s.exMs, 1791998326464);
});

test("price_change deltas set, add and remove levels (size 0 removes)", () => {
  const books = new Books();
  books.apply(parseClob(snapshot), 1_000);
  const frame = {
    event_type: "price_change", market: "0xm", timestamp: "1791998326500",
    price_changes: [
      { asset_id: UP, price: "0.50", size: "0", side: "SELL", best_bid: "0.47", best_ask: "0.52" },
      { asset_id: UP, price: "0.48", size: "7", side: "BUY", best_bid: "0.48", best_ask: "0.52" },
      { asset_id: UP, price: "0.52", size: "3", side: "SELL", best_bid: "0.48", best_ask: "0.52" },
      { asset_id: DOWN, price: "0.49", size: "9", side: "SELL", best_bid: "", best_ask: "0.49" },
    ],
  };
  const touched = books.apply(parseClob(frame), 1_100);
  assert.deepEqual([...touched.keys()].sort(), [UP, DOWN].sort());
  const s = books.latest(UP)!;
  assert.deepEqual(topOf(s), { bid: 0.48, bidSize: 7, ask: 0.52, askSize: 3 });
  assert.deepEqual(s.asks.map((l) => [l.price, l.size]), [[0.52, 3], [0.55, 30]], "removed 0.50 level must not be walkable");
  assert.deepEqual(topOf(books.latest(DOWN)), { bid: null, bidSize: null, ask: 0.49, askSize: 9 });
  assert.equal(midOf(books.latest(DOWN)), null, "one-sided book has no mid");
});

test("a new snapshot replaces the old book entirely", () => {
  const books = new Books();
  books.apply(parseClob(snapshot), 1_000);
  books.apply(parseClob({ event_type: "book", asset_id: UP, timestamp: "1791998327000", bids: [{ price: "0.3", size: "1" }], asks: [] }), 2_000);
  const s = books.latest(UP)!;
  assert.deepEqual(s.bids, [{ price: 0.3, size: 1 }]);
  assert.deepEqual(s.asks, []);
});

test("tape keeps every version so the book at an earlier instant stays readable", () => {
  const books = new Books();
  books.apply(parseClob(snapshot), 1_000);
  books.apply(parseClob({ event_type: "price_change", timestamp: "1791998326600", price_changes: [{ asset_id: UP, price: "0.50", size: "0", side: "SELL" }] }), 1_200);
  assert.equal(topOf(books.at(UP, 1_199)).ask, 0.5);
  assert.equal(topOf(books.at(UP, 1_200)).ask, 0.52);
  assert.equal(books.at(UP, 999), null);
  books.clearAll(1_300);
  assert.equal(midOf(books.at(UP, 1_300)), null, "disconnect empties the book from then on");
  assert.equal(topOf(books.at(UP, 1_250)).ask, 0.52);
});

test("tick_size_change updates the token tick", () => {
  const books = new Books();
  books.apply(parseClob(snapshot), 1_000);
  books.apply(parseClob({ event_type: "tick_size_change", asset_id: UP, old_tick_size: "0.01", new_tick_size: "0.001" }), 1_100);
  assert.equal(books.tick(UP), 0.001);
  assert.equal(books.tick(DOWN), 0.01);
});

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { ClobFeed } from "../src/lag/clob.js";
import { BinanceFeed } from "../src/lag/binance.js";

/** Minimal stand-in for the global WebSocket: records sockets and what they were sent. */
class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private readonly handlers: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void) { (this.handlers[type] ??= []).push(fn); }
  send(s: string) { this.sent.push(s); }
  close() { if (this.closed) return; this.closed = true; this.readyState = 3; this.emit("close", {}); }
  emit(type: string, ev: { data?: unknown }) { for (const fn of this.handlers[type] ?? []) fn(ev); }
  open() { this.readyState = 1; this.emit("open", {}); }
}

function withFakes(run: (clock: { now: () => number; tick: (ms: number) => void }) => void) {
  const real = globalThis.WebSocket;
  FakeSocket.all = [];
  (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let t = 1_000_000;
  try {
    run({ now: () => t, tick: (ms) => { for (let i = 0; i < ms; i += 100) { t += 100; mock.timers.tick(100); } } });
  } finally {
    mock.timers.reset();
    (globalThis as { WebSocket: unknown }).WebSocket = real;
  }
}

test("clob watchdog: 15s of silence reconnects, clears books and resubscribes every asset", () => {
  withFakes(({ now, tick }) => {
    const disconnects: number[] = [];
    const feed = new ClobFeed({ onEvents: () => {}, onDisconnect: (rx) => disconnects.push(rx), onStatus: () => {} }, now);
    feed.start();
    feed.subscribe(["a", "b"]);
    const first = FakeSocket.all[0]!;
    first.open();
    assert.deepEqual(JSON.parse(first.sent[0]!).assets_ids, ["a", "b"]);
    first.emit("message", { data: "PONG" });
    tick(14_000);
    assert.equal(FakeSocket.all.length, 1, "no reconnect while within the silence budget");
    tick(2_000);
    assert.equal(FakeSocket.all.length, 2, "silent socket replaced");
    assert.ok(first.closed);
    assert.equal(disconnects.length, 1, "books cleared on the reconnect");
    const second = FakeSocket.all[1]!;
    second.open();
    assert.deepEqual(JSON.parse(second.sent[0]!).assets_ids, ["a", "b"]);
    feed.stop();
  });
});

test("clob: a server-side close reconnects after a short backoff", () => {
  withFakes(({ now, tick }) => {
    const feed = new ClobFeed({ onEvents: () => {}, onDisconnect: () => {}, onStatus: () => {} }, now);
    feed.start();
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.close();
    tick(2_500);
    assert.equal(FakeSocket.all.length, 2);
    feed.stop();
  });
});

test("binance watchdog: silence switches to the fallback host", () => {
  withFakes(({ now, tick }) => {
    const feed = new BinanceFeed({ onMsg: () => {}, onStatus: () => {} }, now);
    feed.start();
    assert.match(FakeSocket.all[0]!.url, /stream\.binance\.com/);
    FakeSocket.all[0]!.open();
    tick(11_000);
    assert.equal(FakeSocket.all.length, 2);
    assert.match(FakeSocket.all[1]!.url, /data-stream\.binance\.vision/);
    feed.stop();
  });
});

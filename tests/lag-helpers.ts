import type { BookState } from "../src/lag/book.js";
import { FairStore } from "../src/lag/fair.js";

export const T = 1_800_000_000_500;
export const MID = 100_000;
export const BASIS = 50;

/** Binance mid alternating 0/+10 every 10s for 600s (seeded), every 100ms over the last minute, Chainlink = mid + BASIS. */
export function mkStore(o: { clAgeMs?: number; bnAgeMs?: number; clValue?: (sec: number) => number } = {}): FairStore {
  const store = new FairStore();
  const nowSec = Math.floor(T / 1000);
  const wiggle = (sec: number) => (Math.floor(sec / 10) % 2 ? 10 : 0);
  const closes = new Map<number, number>();
  for (let s = nowSec - 700; s < nowSec - 60; s++) closes.set(s, MID + wiggle(s));
  store.seed(closes);
  const bnLast = T - (o.bnAgeMs ?? 0);
  for (let rx = T - 60_000; rx <= bnLast; rx += 100) store.addMid(rx, MID + wiggle(Math.floor(rx / 1000)));
  const clLast = T - (o.clAgeMs ?? 0);
  for (let ts = T - 120_000; ts <= clLast; ts += 1000) {
    const sec = Math.floor(ts / 1000);
    store.addChainlink({ tsMs: ts, rxMs: Math.min(ts + 300, T), value: o.clValue?.(sec) ?? MID + wiggle(sec) + BASIS });
  }
  return store;
}

export function mkBook(rxMs: number, bid: number, ask: number): BookState {
  return { rxMs, exMs: null, bids: [{ price: bid, size: 500 }], asks: [{ price: ask, size: 500 }] };
}

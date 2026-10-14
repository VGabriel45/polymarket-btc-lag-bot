import type { TapeData } from "../src/sim/tape.js";

export const T0 = 1_790_000_100; // multiple of 300

/**
 * Synthetic window: spot drifts up from ptb-20 by 0.5/s from 600s before start, so UP is favoured late in the
 * window; taker prints every 2s on both outcomes around an UP price that lags the drift.
 */
export function synthTape(start: number, o: { ptb?: number; drift?: number } = {}): TapeData {
  const ptb = o.ptb ?? 85_000;
  const drift = o.drift ?? 0.5;
  const spot = Array.from({ length: 900 }, (_, i) => {
    const sec = start - 599 + i;
    return { ms: sec * 1000, value: ptb - 20 + drift * (sec - start) + ((i % 3) - 1) * 0.8 };
  });
  const prints: TapeData["prints"][number][] = [];
  for (let sec = start - 60; sec < start + 300; sec += 2) {
    const t = Math.max(0, sec - start);
    const up = Math.min(0.9, 0.45 + t / 1200);
    const r = (x: number) => Math.round(x * 100) / 100;
    prints.push({ sec, outcome: "UP", takerSide: "BUY", price: r(up + 0.01), size: 400 });
    prints.push({ sec, outcome: "UP", takerSide: "SELL", price: r(up - 0.01), size: 300 });
    prints.push({ sec: sec + 1, outcome: "DOWN", takerSide: "BUY", price: r(1 - up + 0.01), size: 350 });
    prints.push({ sec: sec + 1, outcome: "DOWN", takerSide: "SELL", price: r(1 - up - 0.01), size: 250 });
  }
  return { start, spot, prints, ptb, resolution: { winner: drift >= 0 ? "UP" : "DOWN", final: ptb + drift * 270 } };
}

/**
 * The tape with every event that becomes known after `asOfMs` changed: spot, trade prints (known at the end of
 * their second), the price to beat (known at start) and the resolution (known `resolveDelaySec` after the end).
 */
export function mutateAfter(d: TapeData, asOfMs: number, resolveDelaySec = 60): TapeData {
  const flip = (s: "UP" | "DOWN") => (s === "UP" ? "DOWN" : "UP");
  return {
    start: d.start,
    spot: d.spot.map((s) => (s.ms > asOfMs ? { ...s, value: s.value + 5000 } : s)),
    prints: d.prints.map((p) =>
      (p.sec + 1) * 1000 > asOfMs ? { ...p, outcome: flip(p.outcome), price: Math.round((1 - p.price) * 100) / 100, size: p.size * 7 } : p,
    ),
    ptb: d.start * 1000 > asOfMs ? d.ptb + 900 : d.ptb,
    resolution: (d.start + 300 + resolveDelaySec) * 1000 > asOfMs
      ? { winner: flip(d.resolution.winner), final: d.resolution.final - 900 }
      : d.resolution,
  };
}

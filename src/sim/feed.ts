/**
 * SettlementFeed over a tape. There is no 1s Chainlink history, so spot is Binance shifted by the basis that makes
 * its 60s mean at window start equal the official TWAP60 at start (the price to beat). Both are known at the start
 * second, and the feed only serves the window containing the clock, whose start has passed, so the basis is never
 * taken from the future.
 */
import type { SettlementFeed } from "../domain.js";
import { TWAP_SEC } from "../edge/settle.js";
import type { TapeClock, TapeShelf, TapeView } from "./tape.js";

function servedSpot(view: TapeView): Map<number, number> {
  if (view.ptb == null) throw new Error(`${view.slug}: no price to beat at its own start`);
  const atStart = view.spot.filter((s) => s.ms > (view.start - TWAP_SEC) * 1000 && s.ms <= view.start * 1000);
  const basis = view.ptb - atStart.reduce((a, s) => a + s.value, 0) / atStart.length;
  return new Map(view.spot.map((s) => [s.ms / 1000, s.value + basis]));
}

export function tapeSettlementFeed(shelf: TapeShelf, clock: TapeClock): SettlementFeed {
  let cache: { ms: number; spot: Map<number, number> } | null = null;
  const spotNow = (): Map<number, number> => {
    const ms = clock.now();
    if (cache?.ms === ms) return cache.spot;
    const tape = shelf.at(ms);
    cache = { ms, spot: tape ? servedSpot(tape.view(ms)) : new Map() };
    return cache.spot;
  };
  const lastSecs = (n: number) => [...spotNow().keys()].slice(-n);
  return {
    start() {},
    stop() {},
    latestSpot() {
      const [sec] = lastSecs(1);
      return sec == null ? null : { value: spotNow().get(sec)!, tsMs: sec * 1000 };
    },
    latestTwap() {
      const secs = lastSecs(TWAP_SEC);
      if (!secs.length) return null;
      return { value: secs.reduce((a, s) => a + spotNow().get(s)!, 0) / secs.length, tsMs: secs[secs.length - 1]! * 1000 };
    },
    twapAtSecond(sec) {
      const tape = shelf.at(sec * 1000);
      return tape && tape.start === sec ? tape.view(clock.now()).ptb : null;
    },
    spotSeries(fromSec, toSec) {
      const spot = spotNow();
      return Array.from({ length: Math.max(0, toSec - fromSec) }, (_, i) => spot.get(fromSec + i) ?? NaN);
    },
  };
}

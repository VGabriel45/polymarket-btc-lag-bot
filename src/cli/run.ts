import type { TickSnapshot } from "../domain.js";
import type { WindowSession } from "../session.js";

/** Sequential tick loop (a slow tick delays the next one; ticks never overlap). */
export function runLoop(session: WindowSession, tickMs: number, emit: (s: TickSnapshot) => void): { stop: () => void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const loop = async () => {
    if (stopped) return;
    const t0 = Date.now();
    try {
      emit(await session.tick());
    } catch (e) {
      console.error(`[tick] ${e instanceof Error ? e.message : e}`);
    }
    if (!stopped) timer = setTimeout(loop, Math.max(0, tickMs - (Date.now() - t0)));
  };
  void loop();
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}

export function headlessLine(s: TickSnapshot): string {
  const a = s.action;
  return JSON.stringify({
    at: s.at, slug: s.market?.slug ?? null, left: s.secondsRemaining, kind: a.kind,
    why: a.kind === "ABSTAIN" ? a.reason.code : a.why, fair: s.fairPUp, pFinal: s.pFinalUp, mid: s.market?.upMid ?? null,
    upAsk: s.market?.upAsk ?? null, downAsk: s.market?.downAsk ?? null, beat: s.btc?.priceToBeat ?? null, beatSrc: s.btc?.beatSource ?? null,
    spot: s.btc?.spot ?? null, pos: s.position.kind === "open" ? `${s.position.side}x${s.position.size}@${s.position.entryPrice}` : "flat",
    pending: s.pending.length, pnl: Number(s.cumulativePnLUsd.toFixed(2)), halt: s.riskHalt,
  });
}

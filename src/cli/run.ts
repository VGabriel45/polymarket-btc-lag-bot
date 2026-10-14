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
  const usd = (v: number) => Number(v.toFixed(2));
  return JSON.stringify({
    at: s.at, slug: s.market?.slug ?? null, left: s.secondsRemaining, reason: s.plan.reason.code,
    fills: s.fills.map((f) => `${f.kind === "OPEN" ? "+" : "-"}${f.lotId.split(":").pop()} ${f.side}x${f.fill.shares}@${f.fill.price.toFixed(3)}`),
    fair: s.fairPUp, pFinal: s.pFinalUp, mid: s.market?.upMid ?? null, upAsk: s.market?.upAsk ?? null, downAsk: s.market?.downAsk ?? null,
    beat: s.btc?.priceToBeat ?? null, beatSrc: s.btc?.beatSource ?? null, spot: s.btc?.spot ?? null,
    lots: s.lots.open.map((l) => `${l.side}x${l.shares}@${l.entryPrice.toFixed(3)}`), closed: s.lots.closed.length, pending: s.lots.pending.length,
    winPnl: usd(s.windowRealizedUsd), pnl: usd(s.cumulativePnLUsd), cash: usd(s.cashUsd), equity: usd(s.equityUsd), halt: s.riskHalt,
  });
}

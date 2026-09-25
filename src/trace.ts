import type { IsoTime, Side, TradeAction } from "./domain.js";
import { nowIso } from "./domain.js";

export type ActivityChannel =
  | "gamma"
  | "binance"
  | "jev"
  | "clob"
  | "policy"
  | "pnl"
  | "sys";

export type ActivityEntry = {
  at: IsoTime;
  channel: ActivityChannel;
  op: string;
  detail: string;
  ms?: number;
  ok: boolean;
};

export type DecisionEntry = {
  at: IsoTime;
  tickId: number;
  kind: string;
  summary: string;
  conf?: number;
  side?: Side;
};

const MAX_ACT = 48;
const MAX_DEC = 24;

export class TraceRing {
  readonly activity: ActivityEntry[] = [];
  readonly decisions: DecisionEntry[] = [];

  pushActivity(entry: Omit<ActivityEntry, "at"> & { at?: IsoTime }): void {
    this.activity.push({ at: entry.at ?? nowIso(), ...entry });
    while (this.activity.length > MAX_ACT) this.activity.shift();
  }

  pushDecision(entry: Omit<DecisionEntry, "at"> & { at?: IsoTime }): void {
    this.decisions.push({ at: entry.at ?? nowIso(), ...entry });
    while (this.decisions.length > MAX_DEC) this.decisions.shift();
  }

  async timed<T>(
    channel: ActivityChannel,
    op: string,
    fn: () => Promise<T>,
    detailOk?: (v: T) => string,
  ): Promise<T> {
    const t0 = Date.now();
    try {
      const v = await fn();
      this.pushActivity({
        channel,
        op,
        detail: detailOk ? detailOk(v) : "ok",
        ms: Date.now() - t0,
        ok: true,
      });
      return v;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.pushActivity({
        channel,
        op,
        detail: detail.slice(0, 80),
        ms: Date.now() - t0,
        ok: false,
      });
      throw err;
    }
  }
}

export function voiceLine(action: TradeAction): string {
  if (action.kind !== "ABSTAIN") return `// ${action.why}`;
  const r = action.reason;
  switch (r.code) {
    case "NO_EDGE":
      return `// NO EDGE ${r.side}: p=${r.pFinal.toFixed(3)} need >${r.need.toFixed(3)} (ask ${r.ask.toFixed(3)} + fee + margin).`;
    case "MARKET_UNAVAILABLE":
      return `// MARKET: ${r.message.slice(0, 60)}`;
    default:
      return `// ${r.code}: ${r.detail.slice(0, 60)}`;
  }
}

export function summarizeAction(action: TradeAction): { kind: string; summary: string; conf?: number; side?: Side } {
  switch (action.kind) {
    case "ENTER":
      return { kind: "ENTER", summary: action.why.slice(0, 72), conf: action.pFinal, side: action.side };
    case "HOLD":
      return { kind: "HOLD", summary: action.why.slice(0, 72), side: action.side };
    case "ABSTAIN": {
      const r = action.reason;
      if (r.code === "NO_EDGE") return { kind: "ABSTAIN", summary: `no_edge ${r.side} p=${r.pFinal.toFixed(2)} ask=${r.ask.toFixed(2)}`, conf: r.pFinal, side: r.side };
      return { kind: "ABSTAIN", summary: r.code.toLowerCase() };
    }
  }
}

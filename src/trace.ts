import type { IsoTime, Plan, Side, TickSnapshot } from "./domain.js";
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

type TickFill = TickSnapshot["fills"][number];

export function voiceLine(plan: Plan, fills: ReadonlyArray<TickFill>): string {
  if (fills.length)
    return `// ${fills.map((f) => `${f.kind === "OPEN" ? "BOUGHT" : "SOLD"} ${f.side} ${f.fill.shares}@${f.fill.price.toFixed(3)}`).join(", ")}`;
  return `// ${plan.reason.code}: ${plan.reason.detail.slice(0, 60)}`;
}

/**
 * Decision-log rows for a tick: one ENTER/EXIT row per fill, otherwise a WAIT row only when the reason
 * changed, so one-per-second waits do not push ENTER/EXIT rows out of the short log.
 */
export function summarizeTick(
  plan: Plan,
  fills: ReadonlyArray<TickFill>,
  last: DecisionEntry | undefined,
): Array<{ kind: string; summary: string; side?: Side }> {
  if (fills.length)
    return fills.map((f) => ({
      kind: f.kind === "OPEN" ? "ENTER" : "EXIT",
      summary: `${f.side} ${f.fill.shares}@${f.fill.price.toFixed(3)} #${f.lotId.split(":").pop()}`,
      side: f.side,
    }));
  const summary = plan.reason.code.toLowerCase();
  if (last?.kind === "WAIT" && last.summary === summary) return [];
  return [{ kind: "WAIT", summary }];
}


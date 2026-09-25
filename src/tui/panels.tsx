import React from "react";
import { Box, Text } from "ink";
import type { TickSnapshot, TradeAction } from "../domain.js";
import {
  bigText,
  chartGrid,
  countdownBar,
  depthBook,
  formatConfHero,
  formatMmSs,
  formatUsdCompact,
  gateBar,
  polymarketBanner,
} from "./art.js";

const G = "green" as const;
const GB = "greenBright" as const;
const Y = "yellow" as const;
const R = "red" as const;
const RB = "redBright" as const;
const WINDOW_SEC = 300;

function hhmmss(iso: string): string {
  try {
    return new Date(iso).toISOString().slice(11, 19);
  } catch {
    return iso.slice(11, 19);
  }
}

function utcNow(): string {
  return new Date().toISOString().slice(11, 19) + " UTC";
}

function actionTitle(action: TradeAction): { color: string; hero: string; sub: string } {
  switch (action.kind) {
    case "ENTER":
      return { color: GB, hero: `BUY ${action.side}`, sub: "ENTER (hold to resolution)" };
    case "HOLD":
      return { color: GB, hero: `HOLD ${action.side}`, sub: "AWAITING RESOLUTION" };
    case "ABSTAIN":
      return { color: Y, hero: "WAIT", sub: action.reason.code };
  }
}

function actionWhy(action: TradeAction): string {
  if (action.kind !== "ABSTAIN") return action.why;
  const r = action.reason;
  if (r.code === "NO_EDGE") return `NO EDGE ${r.side}: p_final=${r.pFinal.toFixed(3)} vs need ${r.need.toFixed(3)} (ask+fee+margin)`;
  if (r.code === "MARKET_UNAVAILABLE") return r.message;
  return r.detail;
}

function healthLabel(h: { ok: boolean }): {
  label: string;
  color: string;
} {
  if (h.ok) return { label: "Connected", color: GB };
  return { label: "Down", color: R };
}

function Big({
  text,
  color,
}: {
  text: string;
  color: string;
}): React.ReactElement {
  return (
    <Box flexDirection="column">
      {bigText(text).map((line, i) => (
        <Text key={i} color={color} bold>
          {line}
        </Text>
      ))}
    </Box>
  );
}

function Cell({
  label,
  children,
  width,
  borderColor = G,
}: {
  label: string;
  children: React.ReactNode;
  width: number;
  borderColor?: string;
}): React.ReactElement {
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={borderColor}
      paddingX={1}
      width={width}
    >
      <Text color={G} bold>
        {label}
      </Text>
      {children}
    </Box>
  );
}

/** Top chrome. */
export function TopBar({
  liveTrading,
  connected,
}: {
  liveTrading: boolean;
  connected: boolean;
}): React.ReactElement {
  return (
    <Box justifyContent="space-between" width={100}>
      <Text>
        <Text color={GB} bold>
          {" ◆ "}JEV-NODE
        </Text>
        <Text color={G}> Prediction Market Trading Bot</Text>
        <Text color={G}> - </Text>
        <Text color={GB} bold>
          POLYMARKET · BTC UP/DOWN 5M · {liveTrading ? "LIVE TRADING" : "DRY-RUN"}
        </Text>
      </Text>
      <Text>
        <Text color={connected ? GB : R} bold>
          {connected ? "● CONNECTED" : "○ OFFLINE"}
        </Text>
        <Text color={G}>  {utcNow()}</Text>
      </Text>
    </Box>
  );
}

export function NavBar(): React.ReactElement {
  return (
    <Box justifyContent="space-between" width={100} marginBottom={0}>
      <Text>
        <Text backgroundColor="green" color="black" bold>
          {" 1 Dashboard "}
        </Text>
        <Text color={G}>  2 Positions   3 History   4 Settings</Text>
      </Text>
      <Text color={G} dimColor>
        q quit   ? help
      </Text>
    </Box>
  );
}

export function MarketHeader({ snap }: { snap: TickSnapshot }): React.ReactElement {
  const m = snap.market;
  const rem = formatMmSs(snap.secondsRemaining);
  const vol = m ? formatUsdCompact(m.volume24hUsd) : "—";
  const b = snap.btc;
  const ends =
    m?.question?.match(/\d{1,2}:\d{2}/)?.[0] ??
    (snap.secondsRemaining != null ? `${rem} left` : "—");
  const banner = polymarketBanner();

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={G}
      paddingX={1}
      width={100}
    >
      {banner.map((line, i) => (
        <Text key={i} color={GB} bold>
          {line}
        </Text>
      ))}
      <Box justifyContent="space-between">
        <Text>
          <Text color={Y} bold>
            ₿{" "}
          </Text>
          <Text color={GB} bold>
            BTC UP OR DOWN (5 MIN)
          </Text>
          <Text color={G}>
            {"  "}Ends {ends} · {rem} left
          </Text>
        </Text>
        <Text color={G}>
          24H Vol {vol}
          {b?.spot != null ? `  ·  CL ${b.spot.toFixed(0)}` : ""}
          {b?.twap60 != null ? `  ·  TWAP60 ${b.twap60.toFixed(0)}` : ""}
          {b?.priceToBeat != null ? `  ·  beat ${b.priceToBeat.toFixed(0)}` : "  ·  beat ?"}
        </Text>
      </Box>
      {snap.fairPUp != null ? (
        <Text color={Y} dimColor>
          fair P(UP)={snap.fairPUp.toFixed(3)} · p_final={snap.pFinalUp?.toFixed(3) ?? "?"} · mid={m?.upMid.toFixed(3) ?? "?"}
          {snap.jev ? ` · Jev up_wins=${snap.jev.upWins.toFixed(2)} suspect=${snap.jev.dataSuspect.toFixed(2)}` : " · Jev —"}
          {b?.beatSource ? ` · beat src=${b.beatSource}` : ""}
        </Text>
      ) : null}
      {m ? (
        <Text color={G} dimColor>
          {m.slug} · {m.active && !m.closed ? "ACTIVE" : m.closed ? "CLOSED" : "INACTIVE"} · src=
          {m.source}
        </Text>
      ) : (
        <Text color={R}>no market feed</Text>
      )}
    </Box>
  );
}

export function ChartAndDepth({
  snap,
  upTrail,
}: {
  snap: TickSnapshot;
  upTrail: readonly number[];
}): React.ReactElement {
  const m = snap.market;
  const mid = m?.upMid ?? 0.5;
  const chart = chartGrid(upTrail.length ? upTrail : [mid], 56, 8);
  const depth = depthBook({
    bid: m?.upBid ?? null,
    ask: m?.upAsk ?? null,
    mid,
    barWidth: 10,
  });
  const yHi = chart.max.toFixed(2);
  const yLo = chart.min.toFixed(2);
  const last = chart.last != null ? chart.last.toFixed(3) : mid.toFixed(3);

  return (
    <Box width={100}>
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={G}
        paddingX={1}
        width={72}
      >
        <Box justifyContent="space-between">
          <Text color={G} bold>
            LIVE PRICE (POLYMARKET UP)
          </Text>
          <Text color={G} dimColor>
            [5M]
          </Text>
        </Box>
        <Box>
          <Box flexDirection="column" marginRight={1}>
            <Text color={G} dimColor>
              {yHi}
            </Text>
            <Text color={G} dimColor>
              {" "}
            </Text>
            <Text color={G} dimColor>
              {" "}
            </Text>
            <Text color={G} dimColor>
              {yLo}
            </Text>
          </Box>
          <Box flexDirection="column">
            {chart.rows.map((row, i) => (
              <Text key={i} color={GB}>
                {row}
              </Text>
            ))}
          </Box>
          <Box flexDirection="column" marginLeft={1}>
            <Text color={GB} bold>
              ${last}
            </Text>
            <Text color={G} dimColor>
              NOW
            </Text>
          </Box>
        </Box>
        <Text color={G} dimColor>
          window path · samples {upTrail.length}
        </Text>
      </Box>

      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={G}
        paddingX={1}
        width={28}
      >
        <Text color={G} bold>
          MARKET DEPTH
        </Text>
        <Text color={RB} dimColor>
          Price    Size
        </Text>
        {depth.map((line, i) => (
          <Text
            key={i}
            color={line.startsWith("ASK") ? RB : line.startsWith("MID") ? Y : GB}
            bold={line.startsWith("MID")}
          >
            {line}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

export function StatsRow({ snap }: { snap: TickSnapshot }): React.ReactElement {
  const m = snap.market;
  const up = m?.upMid ?? 0;
  const down = m?.downMid ?? 0;
  const spr = m?.upSpread ?? (m?.upAsk != null && m?.upBid != null ? m.upAsk - m.upBid : null);
  const sprPct =
    spr != null && up > 0 ? `${((spr / up) * 100).toFixed(1)}%` : "—";
  const rem = formatMmSs(snap.secondsRemaining);
  const cd = countdownBar(snap.secondsRemaining, WINDOW_SEC, 14);
  return (
    <Box width={100} gap={0}>
      <Cell label="UP PRICE" width={20}>
        <Text color={GB} bold>
          {up.toFixed(3)} ({Math.round(up * 100)}%)
        </Text>
      </Cell>
      <Cell label="DOWN PRICE" width={20} borderColor={R}>
        <Text color={RB} bold>
          {down.toFixed(3)} ({Math.round(down * 100)}%)
        </Text>
      </Cell>
      <Cell label="SPREAD" width={18}>
        <Text color={G} bold>
          {spr != null ? spr.toFixed(3) : "—"} ({sprPct})
        </Text>
      </Cell>
      <Cell label="24H VOLUME" width={20}>
        <Text color={G} bold>
          {m ? formatUsdCompact(m.volume24hUsd) : "—"}
        </Text>
      </Cell>
      <Cell label="TIME LEFT" width={22}>
        <Text color={GB} bold>
          {rem}
        </Text>
        <Text color={G}>[{cd}]</Text>
      </Cell>
    </Box>
  );
}

export function DecisionPanel({ snap, minEdge }: { snap: TickSnapshot; minEdge: number }): React.ReactElement {
  const title = actionTitle(snap.action);
  const why = actionWhy(snap.action);
  const p = snap.pFinalUp;
  return (
    <Box flexDirection="column" borderStyle="double" borderColor={title.color} paddingX={1} width={58}>
      <Text color={G} bold>
        TRADING DECISION{" "}
        <Text color={G} dimColor>
          TICK #{snap.tickId} · {hhmmss(snap.at)}
        </Text>
      </Text>
      <Big text={title.hero} color={title.color} />
      <Text color={title.color} bold>
        {title.sub}
      </Text>
      {p != null ? (
        <>
          <Text color={GB} bold>
            p_final(UP) {formatConfHero(p)} <Text color={G}>(fair {snap.fairPUp?.toFixed(3)} · mid {snap.market?.upMid.toFixed(3)})</Text>
          </Text>
          <Text color={GB}>[{gateBar(p, snap.market?.upMid ?? 0.5, 40)}]</Text>
          <Text color={G} dimColor>
            gate: p_final - ask - fee &gt; {minEdge.toFixed(3)}
          </Text>
        </>
      ) : (
        <Text color={G}>no probability this tick</Text>
      )}
      <Box borderStyle="single" borderColor={Y} paddingX={1} marginTop={1} flexDirection="column">
        <Text color={Y}>{why.slice(0, 72)}</Text>
      </Box>
    </Box>
  );
}

export function PositionPanel({ snap }: { snap: TickSnapshot }): React.ReactElement {
  const p = snap.position;
  const open = p.kind === "open";
  return (
    <Box flexDirection="column" borderStyle="double" borderColor={open ? GB : G} paddingX={1} width={42}>
      <Text color={G} bold>
        CURRENT POSITION
      </Text>
      {open ? (
        <>
          <Big text={p.side} color={GB} />
          <Text color={GB} bold>
            {p.side} x{p.size} @ {p.entryPrice.toFixed(3)} (fee ${p.feeUsd.toFixed(3)})
          </Text>
          <Text color={GB} bold>
            Mark{" "}
            {snap.unrealizedPnLUsd != null ? `${snap.unrealizedPnLUsd >= 0 ? "+" : ""}$${snap.unrealizedPnLUsd.toFixed(2)}` : "—"}
          </Text>
        </>
      ) : (
        <>
          <Big text="FLAT" color={G} />
          <Text color={G} dimColor>
            No position this window
          </Text>
        </>
      )}
      <Text color={G}>Awaiting resolution: {snap.pending.length}</Text>
      <Text color={snap.cumulativePnLUsd >= 0 ? GB : RB} bold>
        Settled PnL (after fees): {snap.cumulativePnLUsd >= 0 ? "+" : ""}${snap.cumulativePnLUsd.toFixed(2)}
      </Text>
      {snap.riskHalt ? <Text color={R} bold>KILL SWITCH: {snap.riskHalt}</Text> : null}
    </Box>
  );
}

export function StatusPanel({
  snap,
  liveTrading,
  nextSec,
}: {
  snap: TickSnapshot;
  liveTrading: boolean;
  nextSec: number;
}): React.ReactElement {
  const m = healthLabel(snap.health.market);
  const s = healthLabel(snap.health.feed);
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={G}
      paddingX={1}
      width={42}
    >
      <Text color={G} bold>
        TRADING STATUS
      </Text>
      <Text color={G}>
        API{"          "}
        <Text color={GB}>Ready</Text>
        <Text color={G} dimColor>
          {" "}
          next {Math.max(0, nextSec)}s
        </Text>
      </Text>
      <Text color={G}>
        Polymarket{"   "}
        <Text color={m.color}>{m.label}</Text>
      </Text>
      <Text color={G}>
        Chainlink{"    "}
        <Text color={s.color}>{s.label}</Text>
      </Text>
      <Text color={G}>
        Jev Model{"    "}
        <Text color={snap.jev ? GB : Y}>
          {snap.jev ? "Answered" : "Idle/fallback"}
        </Text>
      </Text>
      <Text color={G}>
        Order Engine{" "}
        <Text color={liveTrading ? RB : G}>
          {liveTrading ? "LIVE" : "Dry-run"}
        </Text>
        <Text color={G} dimColor>
          {" "}
          {snap.phase}
        </Text>
      </Text>
    </Box>
  );
}

export function DecisionsTable({
  snap,
}: {
  snap: TickSnapshot;
}): React.ReactElement {
  const rows = snap.decisionLog.slice(-6);
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={G}
      paddingX={1}
      width={58}
    >
      <Text color={G} bold>
        RECENT DECISIONS
      </Text>
      <Text color={G} dimColor>
        {"TIME     TICK  DECISION  CONF   ACTION"}
      </Text>
      {rows.length === 0 ? (
        <Text color={G} dimColor>
          empty
        </Text>
      ) : (
        rows.map((d, i) => (
          <Text key={`${d.tickId}-${i}`} color={G} dimColor>
            {hhmmss(d.at)}  #{String(d.tickId).padStart(3, "0")}  {d.kind.padEnd(8)}{" "}
            {d.conf != null ? d.conf.toFixed(3) : "  —  "}  {d.summary.slice(0, 28)}
          </Text>
        ))
      )}
    </Box>
  );
}

export function EventLog({ snap }: { snap: TickSnapshot }): React.ReactElement {
  const rows = snap.activityLog.slice(-7);
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={G}
      paddingX={1}
      width={42}
    >
      <Box justifyContent="space-between">
        <Text color={G} bold>
          EVENT LOG
        </Text>
        <Text color={GB} bold>
          ● LIVE
        </Text>
      </Box>
      {rows.length === 0 ? (
        <Text color={G} dimColor>
          empty
        </Text>
      ) : (
        rows.map((a, i) => (
          <Text
            key={`${a.at}-${a.op}-${i}`}
            color={!a.ok ? R : G}
            dimColor={a.ok}
          >
            {hhmmss(a.at)} [{a.channel}] {a.op}
            {a.ms != null ? ` ${a.ms}ms` : ""}
          </Text>
        ))
      )}
    </Box>
  );
}

export function Footer(): React.ReactElement {
  return (
    <Box width={100}>
      <Text color={GB} bold>
        JEV v0.1.0
      </Text>
    </Box>
  );
}


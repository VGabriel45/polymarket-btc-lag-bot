import React, { useEffect, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import type { FeedName, LagSnapshot, PositionView } from "../lag/snapshot.js";
import { countdownBar, formatMmSs, sparkline } from "./art.js";
import {
  BEAT_SOURCE_TEXT, FEED_LABEL, REASON_TEXT, activityText, ageText, durationText, gapMeter, hhmm, hhmmss, pct, signed, signedUsd, usd,
  windowLabel, type Tone,
} from "./lagText.js";

const G = "green" as const;
const GB = "greenBright" as const;
const Y = "yellow" as const;
const R = "red" as const;
const RB = "redBright" as const;
const MAX_WIDTH = 80;
const SPLIT_MIN_WIDTH = 70;
const MIN_WIDTH = 40;
const LOG_ROWS = 24;
/** Height of the results / lag check row: the lag check's 8 content lines plus borders. */
const RESULT_ROW_LINES = 10;
const TONE: Record<Tone, string> = { good: GB, bad: RB, info: Y, quiet: G };
const FEEDS: FeedName[] = ["binance", "chainlink", "book"];

export type LagFrame = { snap: LagSnapshot; log: readonly string[] };

export type LagAppProps = {
  /** Returns the unsubscribe function. */
  subscribe: (emit: (f: LagFrame) => void) => () => void;
};

const money = (v: number) => (v >= 0 ? GB : RB);
const L = ({ color = G, bold, dim, children }: { color?: string; bold?: boolean; dim?: boolean; children: React.ReactNode }) => (
  <Text color={color} bold={bold} dimColor={dim} wrap="truncate-end">
    {children}
  </Text>
);

function Panel({ title, right, width, children, borderColor = G }: {
  title: string; right?: React.ReactNode; width: number; children: React.ReactNode; borderColor?: string;
}): React.ReactElement {
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={borderColor} paddingX={1} width={width}>
      <Box justifyContent="space-between">
        <L bold>{title}</L>
        {right ?? null}
      </Box>
      {children}
    </Box>
  );
}

function Header({ snap, width }: { snap: LagSnapshot; width: number }): React.ReactElement {
  const bad = FEEDS.filter((f) => snap.feeds[f].state !== "ok");
  return (
    <Box flexDirection="column" width={width}>
      <Box justifyContent="space-between" flexWrap="wrap">
        <Text wrap="truncate-end">
          <Text color={GB} bold>◆ LAG BOT </Text>
          <Text backgroundColor="yellow" color="black" bold> PAPER MODE </Text>
          <Text color={G}> up {durationText(snap.atMs - snap.startedAtMs)}</Text>
        </Text>
        <Text wrap="truncate-end">
          {FEEDS.map((f) => {
            const s = snap.feeds[f];
            const c = s.state === "ok" ? GB : s.state === "stale" ? Y : R;
            return (
              <Text key={f}>
                <Text color={c}>{s.state === "down" ? " ○ " : " ● "}</Text>
                <Text color={G}>{f === "book" ? "Book" : FEED_LABEL[f]} {ageText(s.ageMs)}</Text>
              </Text>
            );
          })}
        </Text>
      </Box>
      {bad.length ? (
        <Text backgroundColor="red" color="whiteBright" bold wrap="truncate-end">
          {` ! ${bad.map((f) => `${FEED_LABEL[f]} ${snap.feeds[f].state === "down" ? "disconnected" : "stale"} (${ageText(snap.feeds[f].ageMs)})`).join(", ")}: numbers may be out of date `}
        </Text>
      ) : null}
    </Box>
  );
}

function WindowPanel({ snap, width }: { snap: LagSnapshot; width: number }): React.ReactElement {
  const w = snap.window;
  if (!w) return <Panel title="THIS WINDOW" width={width}><L dim>waiting for the first window…</L></Panel>;
  const theta = snap.cfg.theta;
  const beat = w.beat?.value ?? null;
  const vsBeat = (x: number | null) => (x == null || beat == null ? "" : ` ${x >= beat ? "▲" : "▼"} ${x >= beat ? "+" : "-"}$${Math.abs(x - beat).toFixed(0)}`);
  // Binance trades at a small offset to Chainlink (which settles the market); show it on Chainlink's scale.
  const binance = w.fair?.S ?? w.binanceMid;
  const big = w.gap != null && Math.abs(w.gap) > theta;
  const reasonColor = w.reason === "SIGNAL" ? GB : w.reason === "BELOW_THETA" || w.reason === "WINDOW_CAP" ? Y : RB;
  const inner = width - 4;
  return (
    <Panel
      title={`THIS WINDOW ${hhmm(w.startSec * 1000)}–${hhmm((w.startSec + 300) * 1000)} UTC`}
      right={<Text color={GB} bold>{formatMmSs(w.secondsLeft)} left <Text color={G}>[{countdownBar(w.secondsLeft, 300, Math.max(6, Math.min(20, inner - 46)))}]</Text></Text>}
      width={width}
    >
      <L>
        Price to beat   <Text color={GB} bold>{beat == null ? "not known yet" : usd(beat)}</Text>
        <Text dimColor>{w.beat ? `  (${BEAT_SOURCE_TEXT[w.beat.source]})` : ""}</Text>
        <Text dimColor>{w.fair ? `  Binance ${signedUsd(w.fair.basis)} adj.` : ""}</Text>
      </L>
      <L>
        Bitcoin now     Binance <Text color={GB}>{binance == null ? "—" : usd(binance, 0)}</Text>
        <Text color={binance != null && beat != null && binance >= beat ? GB : RB}>{vsBeat(binance)}</Text>
        {"   "}Chainlink <Text color={GB}>{w.chainlink == null ? "—" : usd(w.chainlink, 0)}</Text>
        <Text color={w.chainlink != null && beat != null && w.chainlink >= beat ? GB : RB}>{vsBeat(w.chainlink)}</Text>
      </L>
      <L>
        Bot's UP chance <Text color={GB} bold>{w.fair ? pct(w.fair.fair) : "—"}</Text>
        {"   "}Polymarket UP price <Text color={GB} bold>{w.upMid == null ? "—" : `${w.upMid.toFixed(2)} (${pct(w.upMid)})`}</Text>
        {"   "}gap <Text color={big ? GB : Y} bold>{w.gap == null ? "—" : signed(w.gap, 2)}</Text>
      </L>
      <L>
        <Text color={RB}>DOWN </Text>
        <Text color={big ? GB : Y}>{gapMeter(w.gap, theta, inner - 10)}</Text>
        <Text color={GB}> UP</Text>
      </L>
      <L dim>{`bets DOWN left of ┃ (gap < -${theta.toFixed(2)}), UP right of ┃ (gap > +${theta.toFixed(2)})`}</L>
      <L color={reasonColor} bold>▶ {REASON_TEXT[w.reason]}</L>
    </Panel>
  );
}

function BetRow({ p }: { p: PositionView }): React.ReactElement {
  const cells = [
    windowLabel(p.slug).padEnd(6),
    p.side.padEnd(5),
    `${p.shares.toFixed(1)}@${p.avgPrice.toFixed(3)}`.padEnd(12),
    usd(p.costUsd).padStart(8),
    (p.valueUsd == null ? "—" : usd(p.valueUsd)).padStart(9),
  ].join("");
  return (
    <Box flexDirection="column">
      <L>
        {cells}
        <Text color={p.unrealizedUsd == null ? G : money(p.unrealizedUsd)}>{(p.unrealizedUsd == null ? "—" : signedUsd(p.unrealizedUsd)).padStart(10)}</Text>
        <Text color={GB}>{signedUsd(p.paysIfWinUsd).padStart(10)}</Text>
        {(p.winChance == null ? "—" : pct(p.winChance)).padStart(6)}
      </L>
      {p.status === "awaiting" ? (
        <L color={Y}>{`  └ window over, waiting for result · market gives this bet ${p.winChance == null ? "—" : pct(p.winChance)}`}</L>
      ) : null}
    </Box>
  );
}

function BetsPanel({ snap, width, maxRows }: { snap: LagSnapshot; width: number; maxRows: number }): React.ReactElement {
  const ps = snap.positions;
  const shown = ps.slice(-maxRows);
  const unreal = ps.reduce((s, p) => s + (p.unrealizedUsd ?? 0), 0);
  return (
    <Panel
      title={`OPEN BETS ${ps.length}`}
      right={ps.length ? <Text color={money(unreal)}>if sold now {signedUsd(unreal)}</Text> : undefined}
      width={width}
      borderColor={ps.length ? GB : G}
    >
      {ps.length ? (
        <>
          <L dim>{"WINDOW SIDE SHARES@AVG     STAKED NOW WORTH  P&L NOW PAYS IF WIN CHANCE"}</L>
          {ps.length > shown.length ? <L dim>… {ps.length - shown.length} older bets not shown</L> : null}
          {shown.map((p) => <BetRow key={p.id} p={p} />)}
        </>
      ) : (
        <L dim>No open bets. The bot bets when the gap crosses a ┃ line.</L>
      )}
    </Panel>
  );
}

function ResultsPanel({ snap, width }: { snap: LagSnapshot; width: number }): React.ReactElement {
  const r = snap.results;
  const staked = snap.positions.reduce((s, p) => s + p.costUsd, 0);
  return (
    <Panel title="RESULTS (settled bets)" width={width} borderColor={r.trades ? money(r.pnlUsd) : G}>
      {r.trades ? (
        <>
          <L>
            Bets {r.trades}  <Text color={GB}>won {r.wins}</Text>  <Text color={RB}>lost {r.losses}</Text>  ({pct(r.winRate!)})
          </L>
          <L>
            Total P&L <Text color={money(r.pnlUsd)} bold>{signedUsd(r.pnlUsd)}</Text>
            <Text dimColor>  avg {signedUsd(r.avgPnlUsd!)}/bet</Text>
          </L>
          <L>
            Best <Text color={GB}>{signedUsd(r.bestUsd!)}</Text>  Worst <Text color={RB}>{signedUsd(r.worstUsd!)}</Text>
          </L>
          <L>
            Staked {usd(r.stakedUsd)}  return <Text color={money(r.pnlUsd)} bold>{r.returnOnStaked == null ? "—" : `${signed(r.returnOnStaked * 100, 1)}%`}</Text>
          </L>
          <L>Balance <Text bold>{usd(r.balanceUsd)}</Text></L>
          <L color={money(r.pnlUsd)}>{sparkline([0, ...r.equity], width - 4).trimStart()}</L>
        </>
      ) : (
        <L dim>No settled bets yet.</L>
      )}
      <L dim>{snap.positions.length ? `Plus ${usd(staked)} in ${snap.positions.length} open bet(s)` : "Nothing at stake right now"}</L>
    </Panel>
  );
}

function LagCheckPanel({ snap, width }: { snap: LagSnapshot; width: number }): React.ReactElement {
  const c = snap.lagCheck;
  return (
    <Panel title="LAG CHECK (is the edge real?)" width={width}>
      {c.signals ? (
        <>
          <L>Polymarket moved our way by:</L>
          <L>
            {c.moves.map((m) => (
              <Text key={m.sec}>
                {` +${m.sec}s `}
                <Text color={m.mean == null ? G : m.mean > 0 ? GB : RB} bold>{m.mean == null ? "—" : signed(m.mean, 3)}</Text>
              </Text>
            ))}
          </L>
          <L>Filled, and price paid over signal:</L>
          {c.fills.map((f) => (
            <L key={f.label}>
              {` ${f.label.padEnd(6)} filled ${f.filled}/${f.priced}`.padEnd(22)}
              <Text color={f.avgOverAsk == null ? G : f.avgOverAsk > 0 ? Y : GB}>{f.avgOverAsk == null ? "" : signed(f.avgOverAsk, 3)}</Text>
            </L>
          ))}
        </>
      ) : (
        <L dim>No signals yet.</L>
      )}
      <L dim>Good: + moves, late fills pricier</L>
    </Panel>
  );
}

function ActivityPanel({ snap, width, rows }: { snap: LagSnapshot; width: number; rows: number }): React.ReactElement {
  const xs = snap.activity.filter((a) => a.kind !== "FEED" || rows > 6).slice(-rows);
  return (
    <Panel title="ACTIVITY" right={<Text color={G} dimColor>{snap.counts.signals} signals · {snap.counts.filled} filled · {snap.counts.missed} missed this run</Text>} width={width}>
      {xs.length ? (
        xs.map((a, i) => {
          const t = activityText(a);
          return (
            <L key={`${a.atMs}-${i}`} color={TONE[t.tone]} dim={t.tone === "quiet"}>
              {hhmmss(a.atMs)} <Text bold>{t.tag.padEnd(6)}</Text> {t.text}
            </L>
          );
        })
      ) : (
        <L dim>Nothing yet. Signals, fills, misses and results show here.</L>
      )}
    </Panel>
  );
}

function LogPanel({ log, width }: { log: readonly string[]; width: number }): React.ReactElement {
  return (
    <Panel title="RAW LOG (same as --headless)" width={width}>
      {(log.length ? log.slice(-LOG_ROWS) : ["(empty)"]).map((l, i) => <L key={i} dim={!/SIGNAL|FILL|MISSED|SETTLE/.test(l)}>{l}</L>)}
    </Panel>
  );
}

export function LagDashboard({ frame, width, height, showLog }: { frame: LagFrame; width: number; height: number; showLog: boolean }): React.ReactElement {
  const { snap } = frame;
  const split = width >= SPLIT_MIN_WIDTH;
  const half = Math.floor(width / 2);
  const awaiting = snap.positions.filter((p) => p.status === "awaiting").length;
  const warn = FEEDS.some((f) => snap.feeds[f].state !== "ok") ? 1 : 0;
  // Rows left for the activity feed after the fixed panels, so the frame fits the terminal height.
  const betRows = Math.min(3, snap.positions.length);
  const fixed = 1 + warn + 9 + (betRows ? 4 + betRows + Math.min(awaiting, betRows) : 3) + (split ? RESULT_ROW_LINES : 2 * RESULT_ROW_LINES - 1) + 3 + 1;
  const activityRows = Math.max(3, Math.min(10, height - fixed));
  return (
    <Box flexDirection="column" width={width}>
      <Header snap={snap} width={width} />
      <WindowPanel snap={snap} width={width} />
      {showLog ? (
        <LogPanel log={frame.log} width={width} />
      ) : (
        <>
          <BetsPanel snap={snap} width={width} maxRows={3} />
          <Box flexDirection={split ? "row" : "column"}>
            <ResultsPanel snap={snap} width={split ? half : width} />
            <LagCheckPanel snap={snap} width={split ? width - half : width} />
          </Box>
          <ActivityPanel snap={snap} width={width} rows={activityRows} />
        </>
      )}
      <Text wrap="truncate-end">
        <Text color={GB} bold>q</Text><Text color={G}> quit  </Text>
        <Text color={GB} bold>h</Text><Text color={G}> {showLog ? "dashboard" : "raw log"}  </Text>
        <Text color={G} dimColor>data {snap.outDir}</Text>
      </Text>
    </Box>
  );
}

export function LagApp({ subscribe }: LagAppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [frame, setFrame] = useState<LagFrame | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [size, setSize] = useState({ cols: stdout.columns || MAX_WIDTH, rows: stdout.rows || 40 });

  useInput((input, key) => {
    if (input === "q" || key.escape) exit();
    if (input === "h") setShowLog((x) => !x);
  });
  useEffect(() => subscribe(setFrame), [subscribe]);
  useEffect(() => {
    const onResize = () => setSize({ cols: stdout.columns || MAX_WIDTH, rows: stdout.rows || 40 });
    stdout.on("resize", onResize);
    return () => void stdout.off("resize", onResize);
  }, [stdout]);

  if (!frame) return <Text color={G}>◆ LAG BOT · PAPER MODE · connecting to Binance, Chainlink and Polymarket…</Text>;
  return <LagDashboard frame={frame} width={Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, size.cols))} height={size.rows} showLog={showLog} />;
}

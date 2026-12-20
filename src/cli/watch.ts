import React from "react";
import { render } from "ink";
import { loadConfig } from "../config.js";
import { loadDotEnv } from "../loadEnv.js";
import { WindowSession } from "../session.js";
import { App } from "../tui/App.js";
import { parseCliFlags } from "./flags.js";
import { headlessLine, runLoop } from "./run.js";

async function main(): Promise<void> {
  loadDotEnv();
  const flags = parseCliFlags(process.argv.slice(2));
  const cfg = loadConfig(process.env, { forceDry: flags.dryRun, jev: flags.jev, noJev: flags.noJev });
  console.error(`[jev-node] mode=${cfg.liveTrading ? "LIVE" : "dry-run"} jev=${cfg.judge ? "on" : "off"} bankroll=$${cfg.startingBalanceUsd} minEdge=${cfg.rules.minEdge} exitEdge=${cfg.rules.exitEdge} entry=${cfg.rules.minSecondsToEnter}-${cfg.rules.maxSecondsToEnter}s`);
  const session = new WindowSession(cfg);
  await session.init();
  const shutdown = (loop: { stop: () => void }) => { loop.stop(); session.stop(); };

  if (flags.headless) {
    const loop = runLoop(session, cfg.tickMs, (s) => console.log(headlessLine(s)));
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { shutdown(loop); process.exit(0); });
    return;
  }
  let loop: { stop: () => void } | null = null;
  const { waitUntilExit } = render(
    React.createElement(App, {
      subscribe: (emit) => (loop = runLoop(session, cfg.tickMs, emit)),
      liveTrading: cfg.liveTrading,
      minEdge: cfg.rules.minEdge,
      tickMs: cfg.tickMs,
    }),
  );
  await waitUntilExit();
  if (loop) shutdown(loop);
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

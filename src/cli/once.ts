import { loadConfig } from "../config.js";
import { loadDotEnv } from "../loadEnv.js";
import { WindowSession } from "../session.js";
import { parseCliFlags } from "./flags.js";

/** One tick after a short warm-up of the Chainlink feed; always paper unless LIVE_TRADING=1 and no --dry-run. */
async function main(): Promise<void> {
  loadDotEnv();
  const flags = parseCliFlags(process.argv.slice(2));
  const cfg = loadConfig(process.env, { forceDry: flags.dryRun, jev: flags.jev, noJev: flags.noJev });
  const session = new WindowSession(cfg);
  await session.init();
  await new Promise((r) => setTimeout(r, 5_000));
  const snap = await session.tick();
  console.log(JSON.stringify({ ...snap, decisionLog: undefined, activityLog: snap.activityLog.slice(-5) }, null, 2));
  session.stop();
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

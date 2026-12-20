export type CliFlags = {
  /** Force paper trading even if LIVE_TRADING=1. */
  dryRun: boolean;
  /** Ask Jev (TypeSafe) as well; off by default. */
  jev: boolean;
  /** Never ask Jev, even if USE_JEV=1. */
  noJev: boolean;
  /** One JSON line per tick instead of the TUI (for logs / nohup). */
  headless: boolean;
};

export function parseCliFlags(argv: string[]): CliFlags {
  const known = new Set(["--dry-run", "--jev", "--no-jev", "--headless"]);
  for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw new Error(`unknown flag ${a}`);
  return { dryRun: argv.includes("--dry-run"), jev: argv.includes("--jev"), noJev: argv.includes("--no-jev"), headless: argv.includes("--headless") };
}

export type CliFlags = {
  /** Force paper trading even if LIVE_TRADING=1. */
  dryRun: boolean;
  /** Skip Jev; use the fair+mid calibrator only. */
  noJev: boolean;
  /** One JSON line per tick instead of the TUI (for logs / nohup). */
  headless: boolean;
};

export function parseCliFlags(argv: string[]): CliFlags {
  const known = new Set(["--dry-run", "--no-jev", "--headless"]);
  for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw new Error(`unknown flag ${a}`);
  return { dryRun: argv.includes("--dry-run"), noJev: argv.includes("--no-jev"), headless: argv.includes("--headless") };
}

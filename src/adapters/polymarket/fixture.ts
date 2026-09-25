import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { nowIso, type DomainMarket, type MarketSource, type Sample } from "../../domain.js";
import { domainMarketFromDomainJson } from "./wire.js";

/** Static fixture market for demos/tests. Never used implicitly: only with POLYMARKET_SOURCE=fixture in dry-run. */
export function fixtureMarketSource(path: string): MarketSource {
  const load = (): Sample<DomainMarket> => ({
    value: domainMarketFromDomainJson(JSON.parse(readFileSync(resolve(path), "utf8"))),
    freshness: { pulledAt: nowIso(), ageMs: 0 },
    source: "fixture",
  });
  return { async pullActiveBtcUpDown() { return load(); }, async pullBySlug() { return load(); } };
}

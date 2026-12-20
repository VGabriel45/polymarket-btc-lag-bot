/**
 * Session Keys (docs.polymarket.com/trading/session-keys): a separate EOA that trades for the deposit wallet. Does
 * Polymarket answer its orders faster than the owner's? Both still carry signature type 3.
 *
 *   npx tsx scripts/lag/session-key.ts --authorize   authorize WALLET_PVK_EOA's address for the CLOB (needs the
 *                                                     Builder API key: POLYMARKET_BUILDER_API_KEY/_SECRET/_PASSPHRASE)
 *   npx tsx scripts/lag/session-key.ts --list        session keys the deposit wallet has authorized
 *   npx tsx scripts/lag/session-key.ts [--n 5]       time orders signed by the session key vs the owner, alternating
 *
 * Timed orders are $1 FAK buys capped at one tick on the current window's favourite, so nothing can match.
 */
import { OrderSide, OrderType, SessionKeyKnownScope, createSecureClient } from "@polymarket/client";
import { builderApiKey } from "@polymarket/client/node";
import { privateKey } from "@polymarket/client/viem";
import { privateKeyToAccount } from "viem/accounts";
import { fetchWindow, windowStartSec } from "../../src/lag/gamma.js";
import { loadDotEnv } from "../../src/loadEnv.js";

loadDotEnv();
const argv = process.argv.slice(2);
const N = argv.includes("--n") ? Number(argv[argv.indexOf("--n") + 1]) : 5;
const need = (k: string) => { const v = process.env[k]?.trim(); if (!v) throw new Error(`${k} missing from .env`); return v; };
const hex = (k: string) => (k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`;

const ownerKey = hex(need("WALLET_PVK")), sessionKey = hex(need("WALLET_PVK_EOA")), wallet = need("POLYMARKET_FUNDER");
const sessionAddress = privateKeyToAccount(sessionKey).address;
const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300);

async function authorize() {
  const owner = await createSecureClient({
    signer: privateKey(ownerKey), wallet,
    apiKey: builderApiKey({ key: need("POLYMARKET_BUILDER_API_KEY"), secret: need("POLYMARKET_BUILDER_SECRET"), passphrase: need("POLYMARKET_BUILDER_PASSPHRASE") }),
  });
  console.log(`authorizing ${sessionAddress} for the CLOB on deposit wallet ${wallet}…`);
  const r = await owner.authorizeSessionKey({ address: sessionAddress, scopes: [SessionKeyKnownScope.CLOB] });
  console.log("authorized:", JSON.stringify(r.sessionKey), "valid until", new Date(r.sessionKey.validUntil * 1000).toISOString());
  console.log("transaction:", JSON.stringify(r.transaction).slice(0, 300));
}

async function list() {
  const owner = await createSecureClient({ signer: privateKey(ownerKey), wallet });
  const keys = await owner.fetchSessionKeys();
  console.log(keys.length ? keys.map((k) => `${k.address} scopes ${k.scopes.join(",")} until ${new Date(k.validUntil * 1000).toISOString()}`).join("\n") : "no session keys");
}

const q = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? `p50 ${s[s.length >> 1]!.toFixed(0)} max ${s[s.length - 1]!.toFixed(0)}` : "-"; };

async function time() {
  const session = await createSecureClient({ signer: privateKey(sessionKey), wallet });
  const owner = await createSecureClient({ signer: privateKey(ownerKey), wallet });
  console.log(`session signer ${sessionAddress}, owner ${privateKeyToAccount(ownerKey).address}, deposit wallet ${wallet}`);
  const info = await fetchWindow(windowStartSec(Date.now()));
  const books = await Promise.all([info.up, info.down].map((t) => owner.fetchOrderBook({ tokenId: t })));
  const bestBid = (b: { bids?: { price: string | number }[] }) => Math.max(0, ...(b.bids ?? []).map((l) => Number(l.price)));
  const fav = bestBid(books[0]!) >= bestBid(books[1]!) ? info.up : info.down;
  if (Math.max(bestBid(books[0]!), bestBid(books[1]!)) < 0.3) throw new Error("no clear favourite in this window; try again in a minute");
  console.log(`window ${info.slug}, token ${fav.slice(0, 10)}…, BUY $1 capped at 0.01 (cannot match)\n`);
  const ms: Record<string, number[]> = { session: [], owner: [] };
  for (let i = 0; i < N; i++) {
    for (const [name, c] of [["session", session], ["owner", owner]] as const) {
      const t0 = performance.now();
      let outcome: string;
      try {
        const r = await c.placeMarketOrder({ assetId: fav, side: OrderSide.BUY, amount: 1, maxPrice: 0.01, orderType: OrderType.FAK });
        outcome = `accepted: ${JSON.stringify(r).slice(0, 120)}`;
      } catch (e) { outcome = `rejected: ${errText(e)}`; }
      const dt = performance.now() - t0;
      ms[name]!.push(dt);
      console.log(`${name.padEnd(7)} #${i + 1}: ${dt.toFixed(0)} ms, ${outcome}`);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  console.log(`\nsign + Polymarket answer (ms): session key ${q(ms.session!)} | owner ${q(ms.owner!)}`);
}

(argv.includes("--authorize") ? authorize() : argv.includes("--list") ? list() : time()).catch((e) => { console.error(errText(e)); process.exit(1); });

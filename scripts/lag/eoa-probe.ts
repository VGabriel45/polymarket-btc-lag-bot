/**
 * Does Polymarket answer an EOA's orders (signature type 0) faster than the deposit wallet's (type 3)? The deposit
 * wallet's signature is checked against contract code, which may be an on-chain call per order.
 *
 *   npx tsx scripts/lag/eoa-probe.ts --new-key   make an EOA key, append WALLET_PVK_EOA to ./.env, print its address
 *   npx tsx scripts/lag/eoa-probe.ts [--n 5]     time orders from both wallets, alternating
 *
 * Orders are BUYs of $1 at the lowest possible price (one tick) on the current window's favourite, so nothing can
 * match: the deposit wallet's are accepted and killed, an unfunded EOA's are rejected. Either way the timing covers
 * Polymarket's validation. Rejections are printed verbatim.
 */
import { appendFileSync } from "node:fs";
import { createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { ApiError, AssetType, Chain, ClobClient, OrderType, Side, SignatureTypeV2, type TickSize } from "@polymarket/clob-client-v2";
import { fetchWindow, windowStartSec } from "../../src/lag/gamma.js";
import { loadDotEnv } from "../../src/loadEnv.js";

loadDotEnv();
const argv = process.argv.slice(2);
const N = argv.includes("--n") ? Number(argv[argv.indexOf("--n") + 1]) : 5;
const HOST = "https://clob.polymarket.com";

if (argv.includes("--new-key")) {
  if (process.env.WALLET_PVK_EOA) { console.log("WALLET_PVK_EOA is already set; address", privateKeyToAccount(process.env.WALLET_PVK_EOA as `0x${string}`).address); process.exit(0); }
  const key = generatePrivateKey();
  appendFileSync(".env", `WALLET_PVK_EOA=${key}\n`, { mode: 0o600 });
  console.log("EOA address:", privateKeyToAccount(key).address);
  process.exit(0);
}

const hex = (k: string) => (k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`;
type Wallet = { name: string; client: ClobClient; address: string };

async function wallet(name: string, pk: string, sig: SignatureTypeV2, funder?: string): Promise<Wallet> {
  const account = privateKeyToAccount(hex(pk));
  const signer = createWalletClient({ account, chain: polygon, transport: http(process.env.POLYGON_RPC_URL || "https://polygon-bor-rpc.publicnode.com") });
  const creds = await new ClobClient({ host: HOST, chain: Chain.POLYGON, signer }).createOrDeriveApiKey();
  const client = new ClobClient({ host: HOST, chain: Chain.POLYGON, signer, creds, signatureType: sig, funderAddress: funder ?? account.address, throwOnError: true });
  try {
    await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    const b = await client.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    console.log(`${name}: ${account.address} funder ${funder ?? account.address} collateral $${(Number(b.balance ?? 0) / 1e6).toFixed(2)}`);
  } catch (e) { console.log(`${name}: balance read failed: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`); }
  return { name, client, address: account.address };
}

const q = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? `p50 ${s[s.length >> 1]!.toFixed(0)} max ${s[s.length - 1]!.toFixed(0)}` : "-"; };

async function main() {
  const pk = process.env.WALLET_PVK?.trim(), eoa = process.env.WALLET_PVK_EOA?.trim();
  if (!pk || !eoa) throw new Error("need WALLET_PVK and WALLET_PVK_EOA in .env (run with --new-key first)");
  const deposit = await wallet("deposit", pk, SignatureTypeV2.POLY_1271, process.env.POLYMARKET_FUNDER?.trim());
  const ext = await wallet("eoa", eoa, SignatureTypeV2.EOA);

  const info = await fetchWindow(windowStartSec(Date.now()));
  const books = await Promise.all([info.up, info.down].map((t) => deposit.client.getOrderBook(t)));
  const bestBid = (b: { bids?: { price: string }[] }) => Math.max(0, ...(b.bids ?? []).map((l) => Number(l.price)));
  const fav = bestBid(books[0]!) >= bestBid(books[1]!) ? info.up : info.down;
  if (Math.max(bestBid(books[0]!), bestBid(books[1]!)) < 0.3) throw new Error("no clear favourite in this window; try again in a minute");
  const tickSize = await deposit.client.getTickSize(fav);
  const price = Number(tickSize);
  for (const w of [deposit, ext]) { await w.client.getFeeExponent(fav); await w.client.getNegRisk(fav); }
  const negRisk = await deposit.client.getNegRisk(fav);
  console.log(`window ${info.slug}, token ${fav.slice(0, 10)}…, BUY $1 at ${price} (cannot match)\n`);

  const sign: Record<string, number[]> = { deposit: [], eoa: [] }, post: Record<string, number[]> = { deposit: [], eoa: [] };
  for (let i = 0; i < N; i++) {
    for (const w of [ext, deposit]) {
      const t0 = performance.now();
      let signed;
      try { signed = await w.client.createMarketOrder({ tokenID: fav, side: Side.BUY, amount: 1, price }, { tickSize: tickSize as TickSize, negRisk }); }
      catch (e) { console.log(`${w.name} #${i + 1}: signing failed: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`); continue; }
      const t1 = performance.now();
      let outcome: string;
      try {
        const r = await w.client.postOrder(signed, OrderType.FAK);
        outcome = `accepted: status=${r.status} ${r.errorMsg || ""}`.trim();
      } catch (e) {
        outcome = e instanceof ApiError ? `rejected HTTP ${e.status}: ${e.message.slice(0, 140)}` : `error: ${String(e instanceof Error ? e.message : e).slice(0, 140)}`;
      }
      const t2 = performance.now();
      sign[w.name]!.push(t1 - t0); post[w.name]!.push(t2 - t1);
      console.log(`${w.name.padEnd(7)} #${i + 1}: sign ${(t1 - t0).toFixed(0)} ms, Polymarket ${(t2 - t1).toFixed(0)} ms, ${outcome}`);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  console.log(`\nPolymarket answer time (ms): deposit wallet ${q(post.deposit!)} | EOA ${q(post.eoa!)}`);
  console.log(`signing (ms):                deposit wallet ${q(sign.deposit!)} | EOA ${q(sign.eoa!)}`);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

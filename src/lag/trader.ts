/**
 * The live account's connection to Polymarket: fill-and-kill buys on the CLOB (whatever the book holds up to the limit,
 * the rest cancelled, as the paper fill takes it; fill-or-kill lost every bet the book could only part-fill), wallet cash, token balances and
 * gasless redemption of winning shares. `dry` signs every order but never posts it, to prove keys and order shape.
 */
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { ApiError, AssetType, Chain, ClobClient, OrderType, Side, SignatureTypeV2, type TickSize } from "@polymarket/clob-client-v2";
import { createSecureClient } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import { builderApiKey } from "@polymarket/client/node";
import { orderFilled } from "../broker/live.js";
import { within } from "./deadline.js";

export type BuyOrder = { tokenId: string; stakeUsd: number; limit: number; tick: number };

/** Where an order's time went: building and signing it here, and the request to Polymarket. */
export type OrderTiming = { signMs: number; postMs: number };

export type BuyResult =
  /** usd is what the order spent before the fee; the fee is paid on top. */
  | ({ status: "FILLED"; shares: number; usd: number; orderId: string } & OrderTiming)
  /** Polymarket answered and nothing was bought (nothing at or under the limit, or the order was refused). */
  | ({ status: "NO_FILL"; reason: string } & OrderTiming)
  /** Signed, not posted. */
  | { status: "DRY"; signMs: number };

/** Anything that throws from `buy` is an unknown result: the order may or may not have filled. */
export interface Trader {
  start(): Promise<void>;
  /** Fetch what the first order on these tokens would otherwise wait for (tick, fee info, exchange). */
  warm(tokenIds: string[]): Promise<void>;
  buy(o: BuyOrder): Promise<BuyResult>;
  /** A cheap request on the order connection, so the next order does not wait for a new connection and handshake. */
  ping(): Promise<void>;
  cashUsd(): Promise<number>;
  sharesOf(tokenId: string): Promise<number>;
  redeem(conditionId: string): Promise<void>;
}

/** The same trader with a deadline on every call. A buy that times out is an unknown result (the desk settles it from
 * the token balance); a check that times out is retried on the next tick. */
export function withDeadlines(t: Trader): Trader {
  return {
    start: () => within(t.start(), 60_000, "trader start"),
    warm: (ids) => within(t.warm(ids), 20_000, "warm"),
    buy: (o) => within(t.buy(o), 15_000, "order"),
    ping: () => within(t.ping(), 5_000, "ping"),
    cashUsd: () => within(t.cashUsd(), 15_000, "balance read"),
    sharesOf: (id) => within(t.sharesOf(id), 15_000, "token balance read"),
    redeem: (c) => within(t.redeem(c), 120_000, "redeem"),
  };
}

export type ClobTraderOpts = {
  privateKey: string; funder?: string; signatureType: number; rpcUrl?: string; dry: boolean;
  /** Builder API key: Polymarket's gasless relayer (redeeming wins) refuses requests without one. */
  builder?: { key: string; secret: string; passphrase: string };
};

/** Polymarket answered with an error, so the order was refused and nothing was bought. A 5xx is the exchange failing
 * mid-request and stays unknown; any other answer ("trading is disabled", "not enough balance", ...) is a refusal. */
const refused = (e: unknown): e is ApiError => e instanceof ApiError && !(e.status != null && e.status >= 500);

const CLOB = "https://clob.polymarket.com";
const floor2 = (x: number) => Math.floor(x * 100 + 1e-9) / 100;

export class ClobTrader implements Trader {
  private client: ClobClient | null = null;
  private secure: Awaited<ReturnType<typeof createSecureClient>> | null = null;
  private readonly negRisk = new Map<string, boolean>();

  constructor(private readonly opts: ClobTraderOpts) {}

  async start(): Promise<void> {
    const raw = this.opts.privateKey.trim();
    const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as `0x${string}`;
    const signer = createWalletClient({
      account: privateKeyToAccount(key), chain: polygon, transport: http(this.opts.rpcUrl ?? "https://polygon-bor-rpc.publicnode.com"),
    });
    this.secure = await createSecureClient({
      signer: privateKey(key), ...(this.opts.funder ? { wallet: this.opts.funder } : {}),
      ...(this.opts.builder ? { apiKey: builderApiKey(this.opts.builder) } : {}),
    });
    const funder = this.opts.funder ?? this.secure.account.wallet;
    const sig = [SignatureTypeV2.EOA, SignatureTypeV2.POLY_PROXY, SignatureTypeV2.POLY_GNOSIS_SAFE][this.opts.signatureType] ?? SignatureTypeV2.POLY_1271;
    const creds = await new ClobClient({ host: CLOB, chain: Chain.POLYGON, signer }).createOrDeriveApiKey();
    this.client = new ClobClient({ host: CLOB, chain: Chain.POLYGON, signer, creds, signatureType: sig, funderAddress: funder, throwOnError: true });
    await this.client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
  }

  private c(): ClobClient {
    if (!this.client) throw new Error("trader not started");
    return this.client;
  }

  async warm(tokenIds: string[]): Promise<void> {
    // getFeeExponent loads the market's fee info, tick size and exchange (one market lookup). Without the fee info
    // every order looked the market up first, two requests and ~100 ms before it was even signed.
    for (const t of tokenIds) {
      await this.c().getFeeExponent(t);
      this.negRisk.set(t, await this.c().getNegRisk(t));
    }
  }

  async buy(o: BuyOrder): Promise<BuyResult> {
    const order = { tokenID: o.tokenId, side: Side.BUY, amount: floor2(o.stakeUsd), price: o.limit };
    const options = { tickSize: String(o.tick) as TickSize, negRisk: this.negRisk.get(o.tokenId) ?? (await this.c().getNegRisk(o.tokenId)) };
    const t0 = performance.now();
    const signed = await this.c().createMarketOrder(order, options);
    const t1 = performance.now();
    if (this.opts.dry) return { status: "DRY", signMs: Math.round(t1 - t0) };
    const timing = () => ({ signMs: Math.round(t1 - t0), postMs: Math.round(performance.now() - t1) });
    let resp;
    try {
      resp = await this.c().postOrder(signed, OrderType.FAK);
    } catch (e) {
      if (refused(e)) {
        // An exchange upgrade refuses orders signed for the old version: the library's own call re-reads it and
        // signs again (refused, so this is not a second order).
        if (!/version/i.test(e.message)) return { status: "NO_FILL", reason: e.message.slice(0, 200), ...timing() };
        try {
          resp = await this.c().createAndPostMarketOrder(order, options, OrderType.FAK);
        } catch (e2) {
          if (refused(e2)) return { status: "NO_FILL", reason: e2.message.slice(0, 200), ...timing() };
          throw e2;
        }
      } else throw e;
    }
    if (!orderFilled(resp)) return { status: "NO_FILL", reason: `${resp.status ?? ""} ${resp.errorMsg ?? ""}`.trim(), ...timing() };
    return { status: "FILLED", shares: Number(resp.takingAmount), usd: Number(resp.makingAmount), orderId: resp.orderID, ...timing() };
  }

  async ping(): Promise<void> {
    await this.c().getServerTime();
  }

  async cashUsd(): Promise<number> {
    const r = await this.c().getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    return Number(r.balance) / 1e6;
  }

  async sharesOf(tokenId: string): Promise<number> {
    const r = await this.c().getBalanceAllowance({ asset_type: AssetType.CONDITIONAL, token_id: tokenId });
    return Number(r.balance) / 1e6;
  }

  async redeem(conditionId: string): Promise<void> {
    if (!this.secure) throw new Error("trader not started");
    const handle = await this.secure.redeemPositions({ conditionId: conditionId as `0x${string}` });
    await handle.wait();
  }
}

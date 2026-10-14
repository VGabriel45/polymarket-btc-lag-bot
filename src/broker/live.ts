import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import {
  AssetType,
  Chain,
  ClobClient,
  OrderType,
  Side as ClobSide,
  SignatureTypeV2,
  type OrderResponse,
} from "@polymarket/clob-client-v2";
import { createSecureClient } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import type { DomainMarket, Fill, IntendedOrder, OrderExecutor, TokenId } from "../domain.js";
import { takerFeePerShare } from "../edge/settle.js";

export type LiveBrokerOpts = {
  privateKey: string;
  /** Deposit wallet funder. If omitted, resolved via SecureClient. */
  funderAddress?: string;
  rpcUrl?: string;
  signatureType?: number;
};

/** True when the CLOB response shows an immediate match / fill. */
export function orderFilled(resp: OrderResponse): boolean {
  if (!resp.success) return false;
  const status = String(resp.status ?? "").toLowerCase();
  if (status === "matched" || status === "filled") return true;
  if (resp.tradeIDs != null && resp.tradeIDs.length > 0) return true;
  const taking = Number(resp.takingAmount);
  const making = Number(resp.makingAmount);
  return (
    (Number.isFinite(taking) && taking > 0) ||
    (Number.isFinite(making) && making > 0)
  );
}

/** Rewrite size/price from fill amounts when the API returns them. */
export function withFillAmounts(
  order: IntendedOrder,
  resp: OrderResponse,
): IntendedOrder {
  if (order.side === "BUY") {
    const shares = Number(resp.takingAmount);
    const usd = Number(resp.makingAmount);
    if (shares > 0 && usd > 0) {
      return { ...order, size: shares, price: usd / shares };
    }
  } else {
    const shares = Number(resp.makingAmount);
    const usd = Number(resp.takingAmount);
    if (shares > 0 && usd > 0) {
      return { ...order, size: shares, price: usd / shares };
    }
  }
  return order;
}

/** The planner's limit (worst book level it walked) on the market's tick grid, never rounded past it. */
export function limitPrice(order: IntendedOrder, tickSize: number): number {
  const ticks = order.price / tickSize;
  const onGrid = (order.side === "BUY" ? Math.floor(ticks + 1e-9) : Math.ceil(ticks - 1e-9)) * tickSize;
  return Math.min(1 - tickSize, Math.max(tickSize, Number(onGrid.toFixed(6))));
}

/** FOK market amount: USD to spend for a BUY (at most size * limit), shares for a SELL. */
function marketAmount(order: IntendedOrder): number {
  if (order.side === "BUY") {
    return Math.floor(order.size * order.price * 100) / 100;
  }
  return order.size;
}

/**
 * Posts FOK market orders via CLOB v2 for buys and sells. Lots change only on a fill.
 * Resting GTC leftovers are cancelled once when the client is built.
 */
export class LiveBroker {
  private clientPromise: Promise<ClobClient> | null = null;
  private readonly opts: LiveBrokerOpts;

  constructor(opts: LiveBrokerOpts) {
    this.opts = opts;
  }

  private async client(): Promise<ClobClient> {
    if (!this.clientPromise) this.clientPromise = this.buildClient();
    return this.clientPromise;
  }

  private async buildClient(): Promise<ClobClient> {
    const pkRaw = this.opts.privateKey.trim();
    const key = (pkRaw.startsWith("0x") ? pkRaw : `0x${pkRaw}`) as `0x${string}`;
    const account = privateKeyToAccount(key);
    const rpc =
      this.opts.rpcUrl ??
      process.env.POLYGON_RPC_URL ??
      "https://polygon-bor-rpc.publicnode.com";
    const walletClient = createWalletClient({
      account,
      chain: polygon,
      transport: http(rpc),
    });

    let funder = this.opts.funderAddress?.trim();
    if (!funder) {
      const secure = await createSecureClient({ signer: privateKey(key) });
      funder = secure.account.wallet;
    }

    const sig =
      this.opts.signatureType === 0
        ? SignatureTypeV2.EOA
        : this.opts.signatureType === 1
          ? SignatureTypeV2.POLY_PROXY
          : this.opts.signatureType === 2
            ? SignatureTypeV2.POLY_GNOSIS_SAFE
            : SignatureTypeV2.POLY_1271;

    const auth = new ClobClient({
      host: "https://clob.polymarket.com",
      chain: Chain.POLYGON,
      signer: walletClient,
    });
    const creds = await auth.createOrDeriveApiKey();
    const client = new ClobClient({
      host: "https://clob.polymarket.com",
      chain: Chain.POLYGON,
      signer: walletClient,
      creds,
      signatureType: sig,
      funderAddress: funder,
      throwOnError: true,
    });
    await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    try {
      await client.cancelAll();
      console.error("[live] cancelled resting open orders (clear GTC leftovers)");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[live] cancelAll skipped: ${msg}`);
    }
    return client;
  }

  private async postFok(
    client: ClobClient,
    order: IntendedOrder,
  ): Promise<OrderResponse> {
    const tokenID = order.tokenId;
    const tickSize = await client.getTickSize(tokenID);
    const negRisk = await client.getNegRisk(tokenID);
    const side = order.side === "BUY" ? ClobSide.BUY : ClobSide.SELL;
    const amount = marketAmount(order);
    const price = limitPrice(order, Number(tickSize));
    return client.createAndPostMarketOrder(
      {
        tokenID,
        side,
        amount,
        price,
      },
      { tickSize, negRisk },
      OrderType.FOK,
    );
  }

  /** Conditional-token balance (shares) held for a token, used for startup/after-error reconciliation. */
  async balanceOf(tokenId: TokenId): Promise<number | null> {
    const client = await this.client();
    const r = await client.getBalanceAllowance({ asset_type: AssetType.CONDITIONAL, token_id: tokenId });
    const raw = Number((r as { balance?: string }).balance);
    return Number.isFinite(raw) ? raw / 1e6 : null;
  }

  /**
   * FOK BUY or SELL at the order's limit. Returns null when not filled. Throws on transport/unknown errors so
   * the session keeps the lot id in doubt (never re-sent) and reconciles via balanceOf.
   */
  async fill(order: IntendedOrder, market: DomainMarket): Promise<Fill | null> {
    const client = await this.client();
    const resp = await this.postFok(client, order);
    if (!orderFilled(resp)) {
      console.error(`[live] FOK NO FILL ${order.side} ${order.outcome} @${order.price} x${order.size} status=${resp.status} err=${resp.errorMsg || ""}`);
      return null;
    }
    const adj = withFillAmounts(order, resp);
    console.error(`[live] FOK FILL ${order.side} ${adj.outcome} @${adj.price.toFixed(4)} x${adj.size} orderID=${resp.orderID}`);
    // The response carries no fee; charge the schedule's taker fee at the fill VWAP.
    return { price: adj.price, shares: adj.size, feeUsd: adj.size * takerFeePerShare(adj.price, market.feeRate ?? 0) };
  }
}

export function liveExecutor(broker: LiveBroker): OrderExecutor {
  return {
    buy: (o, m) => broker.fill(o, m),
    sell: (o, m) => broker.fill(o, m),
    balanceOf: (t) => broker.balanceOf(t),
  };
}

export function assertLiveConfigured(liveTrading: boolean, hasKey: boolean): void {
  if (liveTrading && !hasKey) {
    throw new Error("LIVE_TRADING=1 requires WALLET_PVK");
  }
}

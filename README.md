# polymarket-btc-lag-bot

Trading bots for Polymarket's **BTC Up or Down** 5-minute (and 15-minute) markets, written in TypeScript. Paper
trading by default.

Two bots live here:

- **Lag bot** (`src/lag/`): the main one. It bets when Binance BTC moves before Polymarket's order book catches up,
  runs several paper strategies side by side, and can mirror one of them with real orders.
- **Fair-value bot** (`src/session.ts`, `npm run watch`): the original. It prices each window from Chainlink and
  trades when the book disagrees.

The fair-value bot can also ask Jev, TypeSafe's judgment model, for a second opinion. Jev is optional and off by
default, and nothing here needs a TypeSafe key.

```bash
cp .env.example .env && npm install
npm run lag:paper        # lag bot, paper trading
npm run watch:dry        # fair-value bot, paper trading
npm test && npm run typecheck
```

## How these markets settle (read this first)

Since Aug 2026 the 5m markets use config `btc-5m-twap-60`: **UP wins iff the Chainlink BTC/USD 60-second TWAP at
window end >= the 60s TWAP at window start**. Gamma publishes both values as `event.eventMetadata.priceToBeat` /
`finalPrice` after the window, and `outcomePrices` is the ground truth. The `polymarket.com/api/crypto/crypto-price`
`openPrice` is a *spot snapshot*, not the strike (median ~$11 off; wrong winner in a few % of windows). This bot uses
Gamma `priceToBeat`, else the previous window's `finalPrice`, else the RTDS TWAP print whose payload timestamp equals
the start second, and otherwise does not trade.

## Lag bot

The lag bot (`src/lag/`, `scripts/lag/run.ts`) bets when Binance BTC moves before Polymarket's book catches up.
It runs paper strategies side by side, serves a web dashboard, and can mirror one strategy with real orders.

![Lag bot dashboard: balance](docs/screenshots/balance.png)

![Lag bot dashboard: stats](docs/screenshots/stats.png)

![Lag bot dashboard: settled bets and lag check](docs/screenshots/bets.png)

*The web dashboard, showing a few days of paper trading on the Gap 20 strategy (paper money, October 2026).*

```bash
npm run lag:paper                          # paper trading, TUI dashboard
LAG_WEB_PORT=8080 npm run lag:paper        # plus a web view on :8080 (this machine only unless LAG_WEB_PASSWORD is set)
npm run lag:report                         # summary of recorded bets
```

Every setting is an environment variable, documented at the top of `scripts/lag/run.ts`. Real orders need
`LAG_LIVE=dry` (sign, never send) or `LAG_LIVE=on`, plus `WALLET_PVK` and `POLYMARKET_FUNDER`. Kill switches and a
`HALT` file stop live trading; see `src/lag/guard.ts`. Output goes to `data/` (git-ignored).

## Fair-value bot

### How it decides

1. **Fair value in code** (`src/edge/settle.ts`): with tau seconds left and Chainlink spot S,
   - tau > 60: `P(UP) = Phi((S - K) / (sigma * sqrt(tau - 40)))`
   - tau <= 60: part of the final average is already locked; mean = (observed + tau*S)/60,
     sd = sigma * tau^1.5 / (60 * sqrt(3)).
   sigma is the realised per-second vol of the last 10 min (10s diffs) times a `volScale` fitted on history (fat tails).
2. **Jev judges, it does not compute** (optional, off by default; turn it on with `--jev` or `USE_JEV=1` and
   `TYPESAFE_API_KEY`) (`src/edge/state.ts`, `src/adapters/jev/questions.ts`): Jev gets a compact,
   bucketed state (time bucket, locked fraction, fair p, lead in sigmas, vol regime, momentum buckets, book, feed
   freshness) and answers narrow questions: `up_wins` (Noul), `regime` (Choice), `momentum_agrees`, `lead_can_flip`,
   `data_suspect` (Noul). 4s timeout, no retries; on failure the bot falls back to the fair+mid calibrator.
3. **Calibrator** (`src/edge/calibration.ts`, weights in `src/edge/calibration.json`): logistic regression on
   logit(fair), logit(mid) and (optionally) Jev's answers, fitted on train windows only. The shipped weights
   (`wFairMidJev: null`) give Jev's answers no weight, so with Jev on, its `data_suspect` veto is the only effect.
4. **Planner** (`src/policy.ts`, pure): a window holds several **lots**. With fee = `rate * x * (1-x)` per share
   (`rate` from the market's Gamma `feeSchedule`; no fee schedule, no trade):
   - close a lot while `bid - fee(bid) - p_final > EXIT_EDGE` (selling beats holding), walking the bids level by
     level; a close can be partial;
   - then open at most one lot on the side with `p_final - ask - fee(ask) > MIN_EDGE`, if the code fair value alone
     also gives `fair - ask - fee(ask) > 0` (`FAIR_DISAGREES` otherwise), the entry cap, cooldown, window spend,
     exposure, time range, kill switches and Jev's `data_suspect` allow it and no lot is open on the other side.
     Fractional Kelly sets the target cost of all lots on that outcome in the window; an open buys what the open
     lots leave of it, at most `MAX_TRADE_USD` (`KELLY_FILLED` below `MIN_TRADE_USD`), and the buy walks the asks
     only while the marginal edge holds (`THIN_BOOK` below `MIN_TRADE_USD`).
   - mid comes only from the live book: each side's best bid/ask is its own, else the complement token's
     (`1 - opposite ask/bid`). Without a two-sided book there is no mid and the tick does not trade
     (`NO_TWO_SIDED_BOOK`).
   Lots still open at window end are held to resolution.
5. **Safety** (`src/session.ts`, `src/book.ts`, `src/risk.ts`): each lot id is allocated and its order written to
   `positions.json` as "in doubt" *before* it is sent, so no lot id is ever sent twice across errors or restarts and an
   in-doubt order blocks new opens in its window; lots wait for Gamma's resolution; kill switches on daily loss,
   consecutive losing records, open exposure and order errors block opens (closes stay allowed); stale Chainlink (>5s
   by payload timestamp) or book blocks trading; Jev runs in the background and never delays a tick; live mode refuses
   fixtures, injected judges/executors and a missing `STARTING_BALANCE_USD`, and adopts exchange balances after an
   order error.
6. **Bankroll**: cash is derived, `STARTING_BALANCE_USD + ledger PnL - cost of open lots`; equity adds open lots at
   the bid. The ledger (`pnl-v2.jsonl`) has one fee-inclusive record per closed lot slice (`close` or `settle`);
   `npm run windows` summarizes entries, exits, settled lots and PnL per window.

### Run

```bash
npm run watch:dry            # TUI, paper trading
npm run headless:dry         # one JSON line per tick
npm run once                 # one paper tick
npm run watch:dry -- --jev   # also ask Jev (needs TYPESAFE_API_KEY)
npm test && npm run typecheck
```

Live trading needs `LIVE_TRADING=1`, `WALLET_PVK`, and no `--dry-run`. **Not recommended**: in our research this
strategy did not show a reliable edge after fees.

### Research / reproduce

```bash
# public data (Gamma metadata + outcome, Chainlink proxy, taker prints) for a date range
npx tsx scripts/research/fetch-history.ts --from 2026-09-16T00:00Z --to 2026-09-25T13:30Z --concurrency 3
npx tsx scripts/research/fetch-trades.ts --from 2026-09-16T00:00Z --to 2026-09-25T13:30Z --concurrency 3
# held-out backtest with real (cached, budget-capped) Jev calls; --write-calibration freezes src/edge/calibration.json
npm run backtest -- --split 2026-09-21T00:00:00Z
```

Reports land in `data/research/report.md` (git-ignored).

## Security

- Keys live only in `.env`, which is git-ignored. Never commit it, paste it, or copy it to a server you don't control.
- Use a dedicated wallet holding only what you are willing to lose.
- Check that Polymarket allows trading from your location (`src/lag/` asks its geoblock endpoint) and follow its terms.

## Contributing

Issues and pull requests are welcome. Run `npm test && npm run typecheck` before opening a PR.

`vendor/polymarket-agent-skills/` is third-party reference documentation about Polymarket's APIs, included as is.

## Disclaimer

Experimental software, provided as is under the MIT license (see `LICENSE`). Not financial advice. You can lose
money. Not affiliated with Polymarket, Binance, Chainlink or TypeSafe. You are responsible for complying with the
laws and platform terms that apply to you.

# polymarket-btc5m-jev-trading

A terminal bot for Polymarket's **BTC Up or Down 5-minute** markets. Dry-run by default.

## How these markets settle (read this first)

Since Aug 2026 the 5m markets use config `btc-5m-twap-60`: **UP wins iff the Chainlink BTC/USD 60-second TWAP at
window end >= the 60s TWAP at window start**. Gamma publishes both values as `event.eventMetadata.priceToBeat` /
`finalPrice` after the window, and `outcomePrices` is the ground truth. The `polymarket.com/api/crypto/crypto-price`
`openPrice` is a *spot snapshot*, not the strike (median ~$11 off; wrong winner in a few % of windows). This bot uses
Gamma `priceToBeat`, else the previous window's `finalPrice`, else the RTDS TWAP print whose payload timestamp equals
the start second, and otherwise does not trade.

## How it decides

1. **Fair value in code** (`src/edge/settle.ts`): with tau seconds left and Chainlink spot S,
   - tau > 60: `P(UP) = Phi((S - K) / (sigma * sqrt(tau - 40)))`
   - tau <= 60: part of the final average is already locked; mean = (observed + tau*S)/60,
     sd = sigma * tau^1.5 / (60 * sqrt(3)).
   sigma is the realised per-second vol of the last 10 min (10s diffs) times a `volScale` fitted on history (fat tails).
2. **Jev judges, it does not compute** (`src/edge/state.ts`, `src/adapters/jev/questions.ts`): Jev gets a compact,
   bucketed state (time bucket, locked fraction, fair p, lead in sigmas, vol regime, momentum buckets, book, feed
   freshness) and answers narrow questions: `up_wins` (Noul), `regime` (Choice), `momentum_agrees`, `lead_can_flip`,
   `data_suspect` (Noul). 4s timeout, no retries; on failure the bot falls back to the fair+mid calibrator.
3. **Calibrator** (`src/edge/calibration.ts`, weights in `src/edge/calibration.json`): logistic regression on
   logit(fair), logit(mid) and (optionally) Jev's answers, fitted on train windows only.
4. **Gate** (`src/policy.ts`): buy the side with `p_final - ask - fee > MIN_EDGE`, fee = `shares * rate * p * (1-p)`
   with `rate` from the market's Gamma `feeSchedule` (no fee schedule, no trade). At most one entry per window,
   **held to resolution** (no scalping: a round trip pays two fees plus the spread).
5. **Safety** (`src/session.ts`, `src/risk.ts`): the window is marked "attempted" on disk *before* an order is sent
   (no double-buys across errors or restarts); positions stay open until Gamma resolves them; kill switches on daily
   loss, consecutive losses, open exposure and order errors; stale Chainlink (>5s by payload timestamp) or book blocks
   entries; live mode refuses fixtures or injected judges/executors and reconciles exchange balances after an order error.

## Run

```bash
cp .env.example .env && npm install
npm run watch:dry            # TUI, paper trading
npm run headless:dry         # one JSON line per tick
npm run once                 # one paper tick
npm test && npm run typecheck
```

Live trading needs `LIVE_TRADING=1`, `WALLET_PVK`, and no `--dry-run`. **Not recommended**: see the research
results in `docs/RESEARCH.md`.

## Research / reproduce

```bash
# public data (Gamma metadata + outcome, Chainlink proxy, taker prints) for a date range
npx tsx scripts/research/fetch-history.ts --from 2026-09-16T00:00Z --to 2026-09-25T13:30Z --concurrency 3
npx tsx scripts/research/fetch-trades.ts --from 2026-09-16T00:00Z --to 2026-09-25T13:30Z --concurrency 3
# held-out backtest with real (cached, budget-capped) Jev calls; --write-calibration freezes src/edge/calibration.json
npm run backtest -- --split 2026-09-21T00:00:00Z
```

Reports land in `data/research/report.md` (git-ignored).

## Disclaimer

Experimental software. Not financial advice. You can lose money. Not affiliated with Polymarket or TypeSafe.

# trench-lab

An automated Solana memecoin trading lab. Each wallet runs one strategy at $1–2 per trade, and everything is measured after costs, so you find out which strategies actually make money. Paper first, always.

**Phase 0 (this PR):** recorder + safety filters + paper engine, with strategy 1 (curve momentum) and strategy 2 (graduation play).

## How it runs

```
PumpPortal WS ──► recorder (gzip JSONL / hour)
      │
      └──► parse (zod) ──► token book (curve reserves, holders, dev, bundles)
                                │
                     per wallet slot: strategy.entry ──► safety filters ──► limits + kill switch
                                │                          │ (rejections logged with reason)
                                ▼                          ▼
                       audit row (idempotency key, pending) ──► paper fill (400ms+ delay, curve math,
                                                                 all fees, failed-tx rate) ──► position
                                │
                     strategy.exit every trade + every second ──► audit row ──► paper sell ──► PnL after costs
                                │
                     callout queue (copy-ready text; optional Discord/Telegram post)
```

## Hard rules, and where they're enforced

| Rule | Where |
|---|---|
| `LIVE_TRADING=false`, `DRY_RUN=true` by default; paper first | `worker/src/env.ts`. Phase 0 has **no live execution code at all**: nothing signs or sends a transaction. |
| Keys only in the worker env / keystore, never logged | No keys are read in Phase 0. `worker/src/log.ts` redacts key-shaped strings, key-length byte arrays and secret-named fields. `config/wallets.json` holds public addresses only. |
| Idempotency key + audit row before every swap; reconcile on boot | `Engine.buy`/`sell` insert a `pending` order with a unique key before the fill, and a duplicate key is a no-op. `Engine.reconcile` abandons stale pending orders and restores open positions plus today's PnL. |
| Max $2/trade, max 3 open, $10 daily loss cap, kill switch | `HARD_LIMITS` in `worker/src/config.ts`; configs can only tighten them. The kill switch (`kill_switch` table, slot 0 = all) is polled every 5s, blocks buys and closes open positions. |
| zod-parse env at boot, no `any` | `loadEnv()` plus zod schemas for every config file and stream message. Strict TypeScript, no `any`. |

## Safety filters (`worker/src/filters.ts`)

Every strategy runs these before any buy, and the first failure is logged to `rejections` (once per wallet / coin / filter):

1. Token age, min and max.
2. Mayhem-mode launch (optional).
3. Mint and freeze authority revoked (from the RPC).
4. Curve progress / liquidity floor.
5. Top-10 holder share.
6. Dev holding share.
7. Share of their buy the dev has already sold.
8. Bundled launch: wallets buying in the first 1.5s, their supply share, same-size buys.
9. Honeypot / sell check (`worker/src/onchain.ts`):
   - No freeze authority.
   - No Token-2022 non-transferable, transfer hook, permanent delegate or frozen-by-default extension.
   - Transfer fee no higher than 1%.
   - Migrated coins also need a live Jupiter sell route.

## Strategies

Each strategy variant has its own file in `config/strategies/`. `config/wallets.json` maps wallet slots to variants, so you can tune thresholds without code changes.

| Slot | File | Idea |
|---|---|---|
| 1 | `s1-curve-momentum.json` | Young coins whose curve is filling fast while distinct buyers rise and net SOL is positive. Exits: 2x take-profit, 25% trailing stop after 1.4x, −30% stop-loss, curve stall, 20-minute time stop. |
| 2 | `s2-graduation.json` | Coins at 80–95% of the curve that are still climbing. Sells 20s after migration (the pop), or on a 15-minute time stop if the coin never graduates, a curve drop, or the exit ladder. |
| 7 | `s1-curve-momentum-b.json` | Earlier, more aggressive S1: under 5 minutes old, 30s window, 3x target. |
| 8 | `s2-graduation-b.json` | Later S2: 90–98% of the curve, tighter stops. |
| 3–6 | — | Reserved for strategies 3–6 (Phase 1). |

## Costs

At $1 a trade, a round trip on the curve costs **about 6.2% before the price moves at all**:
- 1.25% pump.fun fee plus 0.5% PumpPortal fee, each way.
- About 0.0002 SOL per transaction in priority fee, Jito tip and network fee.
- An 8% failed-transaction rate, with fees still paid on failures.

The worker logs this break-even figure per wallet at boot, and every fill records its fees, fixed costs and slippage separately.

## Paper fills (`worker/src/paper.ts`)

- **Delay:** each fill lands 400–800ms after the signal, against the coin's state at that moment.
- **Curve fills:** exact curve math with full fees, plus 0.5% extra slippage.
- **After migration:** a constant-product pool sized from the last traded price.
- **Failures:** a seeded RNG fails transactions at `failedTxRate`; fees are still charged and nothing fills.

## Recorder

Every raw stream message goes to `RECORD_DIR/YYYY-MM-DD/HH.jsonl.gz`, one `{"t": receivedMs, "m": message}` per line. `readRecording()` replays a file, and the Phase 2 backtester will replay these. On Railway, mount a volume at `/data`.

## PumpPortal data costs

New tokens and migrations are free. **Trade data needs an API key funded with at least 0.02 SOL** (verified), and costs 0.01 SOL per 10,000 events. The worker manages this:
- Every new coin gets a 90s probe.
- After that, a coin keeps its trade stream only while a strategy is watching it or a wallet holds it.
- Concurrent streams are capped (400 by default), with a daily event budget (400k ≈ 0.4 SOL a day).
- Held coins never lose their stream.

The status log reports events and estimated SOL spend every minute.

## Run

```bash
npm install
cp .env.example .env     # fill in PUMPPORTAL_API_KEY, HELIUS_RPC_URL, SUPABASE_*
npm test                 # 30 tests
npm run typecheck
npm start                # paper mode
```

Supabase: run `supabase/migrations/20261207000000_trench_lab_phase0.sql`. The `strategy_scores` view gives trades, win rate, expectancy, average win and loss, PnL, and best/worst per strategy after costs.

Railway: deploy with the `Dockerfile` and `railway.json`, set the env vars, and mount a volume at `/data` for recordings.

## Next phases

1. Strategies 3–6: smart-wallet copy, narrative velocity, runner dip-buy, volume breakout.
2. Backtester over the recordings, plus the Next.js dashboard (ranking, rejections, round-trip costs, kill switch on every page).
3. Live execution behind the flags at $1, one strategy at a time, only for strategies with positive expectancy over 100+ paper trades.

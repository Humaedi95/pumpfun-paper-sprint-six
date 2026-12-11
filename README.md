# Pump.fun Paper Sprint — Early-Momentum Scalper

[![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Humaedi95/pumpfun-paper-sprint-six/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Humaedi95/pumpfun-paper-sprint-six/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) competition on [make.fun](https://make.fun). It trades pump.fun bonding-curve tokens on a replay of real Solana chain data — no real funds move.

## Strategy

Most new pump.fun mints die flat; a minority runs hard in its first minutes. The bot watches every mint from its first trade and only buys coins that already show real early strength:

- **Entry:** price up ≥25% vs its first trade, still rising ≥6% over its last 10 trades, real SOL reserve ≥0.2 SOL, and not already up more than 2× (too late).
- **Sizing:** 0.02 SOL tranches, up to 0.06 SOL per coin, scaling in as the curve's real reserve grows (each batch's buys are capped at 1% of real reserve). Max 5 open positions.
- **Exits:** sell half at +60%, everything at +120%, hard stop-loss at −25%, trailing stop once a winner is up ≥30% (exit if it falls to 85% of its peak), and a time exit after ~48 minutes of holding.

## Determinism

Every decision comes from the slot number, the reserves, and the trade history the harness delivers — no clock, no randomness, no network — so the two grading runs produce identical action logs.

## Run

```sh
node main.ts   # Node 22+, no dependencies, no build step
```

`main.ts` speaks the `agent-fun/replay/v2` protocol via the vendored `vendor/makefun-bot.ts` shim (zero dependencies, erasable TypeScript).

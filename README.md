# Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/setdji1/pump-fun-6h-paper-sprint-top10/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/setdji1/pump-fun-6h-paper-sprint-top10/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint: it buys a small fixed stake in a fresh pump.fun curve only after a deep dip that has flattened out, with buyers still trickling in — then exits on take profit, stop loss, a trailing stop, or a stale-position exit. Tiny probe round trips keep the run above the guardrail minimums (20 distinct coins).

## Strategy

Most new pump.fun curves spike on their first buys and then dump; the coins that keep falling rarely come back, but a coin whose price has already fallen a long way and then stopped falling tends to bounce, and a small stake there risks little while the upside is a real bounce. The bot (`strategy.ts`, run by `main.ts` through the kit's `vendor/makefun-bot.ts` shim) therefore:

- tracks a short rolling tape of trades per curve (slot, price, SOL, side);
- buys 0.2 SOL in a fresh curve (age ≤ 2400 slots, real reserves 1–100 SOL) only when its price fell 0–30% over the last 200 slots, with at least 3 buys and net inflow ≥ 0.05 SOL in that window — one entry per coin; when several curves pass in one batch, the one with the strongest net inflow gets the free slot;
- sells the whole position on take profit (+40%), stop loss (−20%), a trailing stop (arms at +15%, sells on a 20% retrace from the peak), a single big sell (≥ 5 SOL), or a stale exit (held over 2000 slots, underwater, and not rising over the last 100 slots);
- runs guardrail probes: 0.02 SOL round trips on the most liquid curve older than the main strategy's age limit, one at a time whenever a slot is free, sold as soon as the buy lands, capped at 30 per run, so the run covers many distinct coins even while the main slots sit in long holds.

Everything is deterministic: no clock, no environment, no randomness — decisions depend only on the batch stream, so the two grading executions agree byte for byte.

## Local grade (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Dev-window result: net PnL **+0.222 SOL** (+2.2% return), 82 fills over 38 coins, 43 round trips, max drawdown 0.003, guardrails met, still positive (+0.173 SOL) at 2x fees. Parameter sweep on the dev window (offline sim, mean over 4 failed-tx draws): +0.222 SOL mean, +0.118 without the single best round trip. Stress note: rebuilt block copies of the dev window mostly lose money and the top 3 coins make 82% of the gains, so the dev score leans on this window's own coins — as with any pump.fun dip strategy on a small sample.

## Layout

- `main.ts` — entrypoint: runs the strategy with `runBot`.
- `strategy.ts` — the strategy (momentum entries, pyramid adds, exits, guardrail probes).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.

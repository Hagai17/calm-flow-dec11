# Calm-Flow Scalper — Pump.fun 6h Paper Sprint

[![badge](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Hagai17/calm-flow-dec11/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Hagai17/calm-flow-dec11/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`, Node 22, entrypoint `main.ts`, SDK vendored unchanged
in `vendor/makefun-bot.ts`).

## Strategy

Most fresh pump.fun coins bleed after their first burst, and chasing a
parabolic two-minute move loses to fees plus the dump that follows. This bot
trades the boring pocket instead, in two sleeves:

- **Main sleeve** — coins 2–60 minutes old with 2.5–25 SOL of real reserve,
  where buy flow over the last two minutes is steady (≥65% buy share,
  ≥0.8 SOL buy volume, ≥4 distinct buyers) and price drift is mildly
  positive (0–20%, never parabolic). Bought small (0.06 SOL target, under
  the 1%-of-reserve order cap), pyramided only into winners.
- **Filler sleeve** — tiny 0.015 SOL positions in younger coins, opened only
  while the round-trip pace is behind what the 20-coin guardrail needs over
  a 6-hour window, so the bar is met without churning fees.

## Risk controls

Stop-loss −12%, take-profit +25%, trailing stop (armed at +15%, 12% give-back),
stale-flow exit after 2 quiet minutes, a flow-reversal exit when sellers
take over while a position is underwater, entries only on a buy print,
hard 7.5-minute max hold, a cash floor
that is never spent, at most 5 open positions, and a drawdown brake that
halves size after a 3% equity dip and pauses new main entries after 6%.
No clock, no randomness, no network: two executions produce identical orders.

## Local result

On the published dev window (grade-local, process driver): net PnL
−0.023 SOL over 65 round trips, 30.8% win rate, 0.7% max drawdown,
guardrails met. House pilot baselines on the same window: sniper −0.468 SOL,
reversion −3.998 SOL, momentum −9.883 SOL, equal-weight −0.019 SOL
(guardrails not met). Parameters were chosen for robustness across the four
6-hour slices of the dev day, not for the best full-window number.

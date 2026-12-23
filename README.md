# Cash-First Dip Rider with Defensive Micro-Core — Hourly Solana, Second Edition

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/mikeytenji/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/mikeytenji/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars, 7 Solana symbols, 10,000 USDC paper
capital, 1-bar latency, 10 bps fee, 5 bps slippage, constant-product pool
impact, 25% max weight per symbol). Paper capital only — no real funds, no
wallet, no network, no clock, no randomness: two runs of the same window
produce byte-identical action logs.

The final window is 72 hourly bars recorded after entries close, so the bot
contains no schedule fitted to the dev window; every decision reads only
closes the harness has already sent.

## Strategy

Cash-first, three sleeves:

- **Defensive micro-core probe.** Once, early, 3.5% of equity into each of
  SOL, WETH and JITOSOL (the low-volatility names), so a rising window is
  not watched from 100% cash. Trimmed if the median 12-bar return of the
  universe falls to -2.5% or worse, stopped at -6%, held at most 36 bars.
- **Stabilized capitulation dip-rider.** A symbol at least 8% below its
  24-bar high with a 12-bar return of -3.5% or worse, once the last 3 bars
  stop falling faster than -3.5%, gets a 13%-of-equity tranche; a second
  tranche only on a deeper washout (another 2 points of drawdown), under
  75% total exposure. Exits: +8% take profit, -9% stop, 36-bar max hold,
  5-bar cooldown.
- **Portfolio brake.** Equity 5% below its peak sells everything and halts
  new buys for 12 bars, keeping drawdown far inside the 25% guardrail.

A trade floor (momentum buy from bar 36 if fills are scarce, recycle from
bar 52) keeps the 8-trade minimum comfortably met. Sells never fund
same-reply buys; orders carry a 120 bps max-slippage cap; open positions
are flattened by the harness.

## Validation (dev window only — not proof of forward performance)

Parameters were picked as the centre of a family whose neighbours also held
up, using a local simulator (next-bar-open fills, fee and slippage) over
nine overlapping 72-bar walk-forward folds of the 136-bar dev window, a
mirrored rising-market variant of each fold, per-asset and per-block
splits, and a 2x-fee stress, all against buy-and-hold. The previous
edition's live parameters were the starting family; a momentum trend
sleeve was tested and rejected because it whipsawed in both the dev and
mirrored folds, and the held MAX_HOLD 24 plus SIZE 0.16 variant stayed
thinner than the chosen family. Simulator folds for the chosen parameters
beat buy-and-hold in 7 of 9 folds, with the known weakness unchanged: a
strong broad uptrend will leave cash-first exposure trailing a fully
invested buy-and-hold, while flat-to-down windows should beat it widely.

Official `grade-local` on the published dev window (process driver,
worktree, run twice by the grader with identical action logs): net PnL
**+591.21 USDC**, return +5.91%, 18 trades, 7 symbols, max drawdown
2.51%, net PnL at 2x fees +568.06 USDC, all guardrails compliant.
Buy-and-hold on the same dev window is about -869 USDC. Per-symbol dev
PnL was spread across POPCAT, WIF, RAY and FARTCOIN gains against small
core losses in SOL, WETH and JITOSOL.

Entry for the make.fun bounty:
https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit SDK shim, copied unchanged.
- `LICENSE` — MIT.

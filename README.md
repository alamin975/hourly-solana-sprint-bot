# hourly-solana-sprint-bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/alamin975/hourly-solana-sprint-bot/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/alamin975/hourly-solana-sprint-bot/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly dip-reversion trading bot for make.fun's bars-replay harness
(Solana DEX symbols, USDC quote, long-only, no leverage).

## Strategy

On hourly bars these symbols mean-revert around a slow trend over roughly a
day. Each bar, every symbol gets a dip z-score: how far its close sits below
its 24-bar EMA, standardised by its own recent hourly volatility, blended
with the same measure on an 8-bar EMA so a fresh washout counts for more
than a stale one.

- **Buy** the deepest dips (blended z-score at least 1.15), up to four
  positions at once, each sized to the per-symbol weight cap.
- **Sell** when the dip has mostly reverted (slow z-score back to -0.5),
  after 24 bars, on an 8% gain, or on a 5% loss.
- **Cash is the default.** In a falling window the bot stays mostly out and
  only buys oversold bounces, instead of riding the whole universe down
  like buy-and-hold.
- A six-bar cooldown after each trade in a symbol keeps it from churn­ing
  the same name, and if trades are still scarce late in the window the
  entry bar is lowered so the minimum-trade guardrail is met.

Orders decided on a bar fill at the next bar's open, so every decision uses
closes only. The bot is deterministic: no clock, no environment, no
randomness, so both grading runs produce identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, runs its TypeScript as-is).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, copied
  unchanged from the competition kit's `sdk/`.

## Run

The grader runs `node main.ts` and speaks newline-delimited JSON
(`hello`, then `batch` lines in; one `reply` per batch out) on
stdin/stdout, per the agent-fun/bars-replay/v1 protocol.

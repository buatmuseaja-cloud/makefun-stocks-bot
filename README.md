# Stocks Racer — make.fun stocks-race-24h-20261201-0400

[![make.fun · stocks-race-24h-20261201-0400](https://make.fun/badge/stocks-race-24h-20261201-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261201-0400/buatmuseaja-cloud/makefun-stocks-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261201-0400/buatmuseaja-cloud/makefun-stocks-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)

A trading bot for the make.fun tokenized-stocks race: it trades NVDAx against
USDC on 1-minute bars, starting with $1,000 of paper money.

## Strategy — NVDA-focused adaptive pullback grid with bounce confirmation

The race trades four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC, but the
stocks harness charges 10 bps fee + 5 bps slippage per side — 2.5x the BTC
race — so a $110 round trip costs ~32 bps. On the frozen 24h dev window all
four assets rose, yet only NVDAX is volatile enough for a pullback grid to
clear that cost: QQQX/SPYX are nearly flat (65–73% flat bars) and TSLAX's
choppy first half traps the grid. A naive multi-asset grid loses money on
dev; an NVDAX-only grid makes money. So this bot trades NVDAX only:

- **Buy $110 lots on a pullback** from the trailing 30-bar high. The pullback
  size adapts to realised volatility — `G = clamp(1.2 × SD of 10-minute
  returns over the last 30 bars, 8..30 bps)` — so it waits for a real dip in
  quiet markets and demands a deeper one when the market is wild.
- **Only buy once the dip is bouncing**: the close must also sit at least 3 bps
  above the trailing 10-bar low, so it does not catch a falling knife.
- **Hold at most 4 lots at once** ($440). The harness caps a position at 50%
  of equity ($500 of the $1,000 start), so 4 lots is the most that always
  fits; the buy also checks `state.weightRoom()` before ordering.
- **Sell a lot at +35 bps from its actual fill price**, or after 120 bars if it
  is back above entry + 5 bps, or after 240 bars whatever the price (frees
  the slot).
- **Sells whole lots only.** The stocks minimum notional is $1, so a single
  lot always clears it — no top-up logic is needed.

Everything is a pure function of the bars and the fills: no clock, no
environment, no randomness. Lots are tracked from the harness's own fill
reports, matched by client_id, so a rejected order never creates a phantom
position.

## Local verification

Graded with the kit CLI on the frozen 24h dev window (1,440 bars per symbol):

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <repo-dir> --driver process --worktree
```

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim.
- `LICENSE` — MIT.

## License

MIT.

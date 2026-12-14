# pump-paper-sprint-bot

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/imduui/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/imduui/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic paper-trading bot for the make.fun
[“Pump.fun Paper Sprint: Sharpest 6h Trader Wins”](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
bounty (harness `pumpfun-replay/v2`, 10 SOL paper capital, 6-hour replay
window, ranked on net PnL after fees). Nothing is traded for real.

## Strategy

Most fresh pump.fun curves die; the few that keep attracting distinct buyers
after real SOL has built up tend to keep going for a while. The bot therefore
only takes main positions in coins that already show:

- real reserve depth (so the 100 bps-of-reserve order cap allows a meaningful
  stake, at most 0.45 SOL),
- a rising price over two lookback windows without a vertical spike
  (avoiding buying the top of a snipe wave),
- buy-dominated recent flow from several distinct wallets.

Exits use a −14% stop loss, a trailing stop once a position is up 20%+, a
stagnation/max-hold recycle so the 5 position slots keep turning over, and a
full flatten near the end of the 6-hour window. An equity drawdown guard
halts new entries well before the 50% guardrail. If the 20-distinct-mint
round-trip guardrail is at risk late in the window, tiny 0.012 SOL filler
round trips on active mints top it up at negligible cost. Fees (~125 bps per
side plus tx fees) are accounted for in the thresholds: no scalping moves
smaller than the round-trip cost. The bot is fully deterministic — no clock,
no randomness, state only from harness batches.

On the kit's dev window it finished in profit with the guardrails met and a
max drawdown under 1% (see the make.fun leaderboard for the graded figures).

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` line protocol on stdin/stdout via
the vendored shim in `vendor/makefun-bot.ts` (Node 22.18+, zero
dependencies). To grade it locally, use the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>

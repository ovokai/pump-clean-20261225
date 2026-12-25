# Crowd-Gated Step Ladder — Clean Pump.fun 6H Paper Trading

[![make.fun competition](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/ovokai/pump-clean-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/ovokai/pump-clean-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the `pumpfun-replay` benchmark
(agent-fun/replay/v2 protocol, 10 SOL paper capital, scored by net PnL).

## Strategy

Most fresh pump.fun coins die within minutes; the few that run do so on broad,
persistent net buying. The bot therefore:

- **Scouts small, only after crowd confirmation** — a coin must already hold at
  least 8 SOL of real reserve, trade at 2.2x+ its creation price, and have been
  bought by at least 18 distinct wallets with buy-dominant decayed flow and no
  creator sell. First buy is a 0.03 SOL probe.
- **Pyramids in steps** — adds (up to 0.5 SOL each, within the 1%-of-reserve
  per-batch cap) only while the position is at least 1.3x its average entry and
  price has stepped at least 6% above the last add, up to 35% of equity per coin.
- **Banks and trails** — sells 30% at 2.6x and 40% at 4.5x, rides the rest on a
  trailing stop (exit at 60% of peak multiple once 1.5x was reached), cuts at
  0.78x, and time-stops stale positions so the five slots keep rotating.

Zero dependencies, no clock/random/environment reads: the two graded executions
produce byte-identical action logs. Run as `node main.ts`; it speaks the replay
protocol on stdin/stdout.

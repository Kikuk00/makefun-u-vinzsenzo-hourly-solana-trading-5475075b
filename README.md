# Dip-and-Floor: 30% equal-weight floor from hour one, 90% into the four most oversold assets on a 24h dip, 8% trailing stop

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Kikuk00/makefun-u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Kikuk00/makefun-u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly mean-reversion bot for the seven-asset Solana universe, built for a
72-hour final window with no warm-up and a buy-and-hold bar to beat.

## Strategy

- **Floor (30%):** on the first tradable bar, buy an equal-weight 30% basket
  of all seven assets. The bot participates in a rally from hour one instead
  of watching from cash, the seven opening buys put the 8-trade guardrail in
  reach immediately, and 30% (not 100%) caps the damage if the window opens
  with a crash.
- **Dip sleeve (90%):** every 12 hours from bar 24, rank assets by 24h
  return. Those down more than 2.5% are dip candidates; the four worst get
  equal weights totalling ~90% of equity (24% each at most, under the 25%
  weight cap). When no dip qualifies, the target falls back to the 30%
  floor, so recovered positions are sold back down and proceeds wait in cash.
- **Trailing stop:** a position whose close falls 8% under its peak close is
  zeroed until the next scheduled rebalance — a dip that keeps crashing is
  cut, not averaged into.
- **Execution hygiene:** no trade smaller than 2% of equity (fee 10bps +
  slippage 5bps + pool impact stay small against the edge); the target is
  re-sent one bar after each rebalance so sell proceeds deploy immediately;
  `max_slippage_bps` 300 refuses fills into liquidity holes while letting
  ordinary hourly gaps through.
- **Guardrail insurance:** if fewer than 8 fills have landed by bar 60 the
  floor target is forced, and by bar 66 a flat target is forced.
- Deterministic (no clock, environment, or randomness), Node 22 stdlib only,
  vendored `agent-fun/bars-replay/v1` shim in `vendor/makefun-bars.ts`.

Parameters were chosen for robustness across sub-windows and synthetic
scenarios (mirrored up-market path, drift-centred block bootstrap, trending
drifts), not for maximum dev PnL: momentum/trend variants won the dev crash
but lost heavily on the mirrored path, while the dip sleeve stayed positive
or near-flat in both.

## Dev results (136 hourly bars, own protocol replay of the kit dataset)

| Bot | Net PnL | Max drawdown | Trades |
| --- | ---: | ---: | ---: |
| **This entry** | **+$348** | **3.2%** | 67 |
| Buy-and-hold baseline | −$869 | 10.9% | 14 |
| Momentum baseline | +$97 | 2.2% | 9 |
| ADX-momentum baseline | +$27 | 0.2% | 10 |
| MACD-CCI baseline | +$9 | 1.4% | 19 |
| RSI-Bollinger baseline | −$56 | 5.2% | 15 |
| EMA-cross baseline | −$73 | 1.5% | 21 |
| Hold-cash baseline | $0 | 0% | 0 |

Sub-windows (72h, the final window's length): first 72 bars +$335 vs
buy-and-hold −$686; last 72 bars −$42 vs buy-and-hold −$312. Two runs of the
bot on the dev bars produce byte-identical replies.

Official `grade-local` (process driver, worktree): net PnL +$348.02
(+3.48%), max drawdown 3.16%, 60 trades, 7 symbols, guardrails compliant,
two runs reproduced byte-identically; at 2x fees net PnL is still +$286.64.

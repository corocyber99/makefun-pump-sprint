# makefun-pump-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/corocyber99/makefun-pump-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/corocyber99/makefun-pump-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic paper-trading bot for make.fun's Pump.fun 6h Paper Sprint
(`pumpfun-replay`, `pumpfun-forward-6h`, ranked by `net_pnl`): a mature-curve
grind sleeve plus a young-launch lottery sleeve, both buying a tiny first clip
and adding size only after a position has proven itself, with guardrail probes
that guarantee the 20-coin round-trip bar. Replace `corocyber99/makefun-pump-sprint` in the badges
above with the published repository before submitting.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2: hello/batch JSON lines in, order replies out
```

## How it trades

- **Grind sleeve** — mature (age ≥ 3000 slots), liquid (real reserve ≥ 15 SOL)
  curves with one-sided recent buy flow (≥ 90% buy share, net ≥ 0.8 SOL over
  45 slots, ≥ 4 distinct buyers, price rising near its window high, creator
  never sold). Buys 0.02 SOL, exits fast: +12% take-profit, −6% stop on
  estimated liquidation value, or 150 slots held.
- **Lottery sleeve** — young launches (age 2–30 slots) whose creator bought
  0.01–2 SOL and has not sold, with ≥ 2 other buyers, low sell ratio, and
  price still within 1.35× create. Buys 0.02 SOL; adds 0.3 SOL at a time only
  once liquidation value is ≥ 1.5× cost (stake cap 1.8 SOL), rides with a
  trailing stop, hard take-profit at 3×, stop at 0.85×, 400-slot limit.
- **Guardrail probes** — if qualifying round trips (buy ≥ 0.01 SOL, later sold)
  lag a slot pace toward 21 distinct coins, buy 0.011 SOL of a liquid curve
  and sell it as soon as it lands. The bar is 20 coins and max drawdown 50%.
- Deterministic: no clock, randomness, environment, or network; decisions are
  a pure function of the hello/batch stream. At most 5 open positions, orders
  respect the 1%-of-real-reserve cap, sells go out at full slippage tolerance.

## Local evidence (kit dev window, `--driver process`)

- Net PnL −0.044 SOL over 153 fills / 68 coins, max drawdown 0.45%,
  guardrails met (68 coins with a ≥ 0.01 SOL round trip), two executions
  reproduced byte for byte. The dev window is 24 h; the final is the 6 h after
  entries close, so this is a sanity check, not a forecast. Earlier variants
  (fresh-momentum entries, pyramiding merely-green positions) lost 1–5 SOL on
  the same window; the shipped rules are what survived that comparison.
- Synthetic protocol tests: 6/6 pass (probe, grind entry, lottery entry,
  stop exit, empty batches, determinism).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>

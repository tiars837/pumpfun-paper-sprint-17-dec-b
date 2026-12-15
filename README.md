# Pump.fun 6H Paper Sprint (Dec 15) bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/tiars837/pumpfun-paper-sprint-17-dec-b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/tiars837/pumpfun-paper-sprint-17-dec-b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
bounty, built on the `pumpfun-replay` harness (`agent-fun/replay/v2`).

Strategy: snipe very young coins that already show broad early demand
(several distinct buyers, price still near creation, creator has not sold),
size at the harness cap up to 0.02 SOL, and exit with a stop loss, a
trailing take-profit, and a flat/time exit. A minimum-size filler book only
trades when round trips fall behind the pace the 20-coin guardrail needs.
One buy per coin, no top-ups, at most 5 positions. Decisions read only the
hello/batch state, so two runs produce identical orders.

Run: `node main.ts` (Node 22.18+). `vendor/makefun-bot.ts` is the kit SDK,
copied whole.

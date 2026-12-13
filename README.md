# Fee-Frugal Momentum Sniper

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
on [make.fun](https://make.fun).

A selective paper-trading bot for the pump.fun replay harness. Fees kill
volume strategies, so this bot trades few coins: a hard cap of 36 entries,
one buy and one full sell per coin, ~0.06 SOL tickets. It only enters when
the opening tape proves demand — several distinct buyers, buys dominating
sells, creator still holding, price up 20–250% from create and still rising,
enough real SOL in the curve for a meaningful ticket under the order cap.
Exits: take-profit +35%, stop-loss −18%, trailing stop after +20%,
creator-sell, staleness, or max-hold. Filters relax one notch late in the
run only if the 20-coin guardrail is at risk.

Run by the grader as `node main.ts` (Node 22.18+); the SDK shim is vendored
in `vendor/makefun-bot.ts`. Deterministic: no clock, no randomness, no I/O.

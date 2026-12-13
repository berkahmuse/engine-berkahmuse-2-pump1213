# Two-Tier Fee-Frugal Momentum Sniper

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
on [make.fun](https://make.fun).

Fees tax every order, so this bot trades few coins — one buy and one full
sell per coin — and sizes by signal strength:

- **Tier A (the money):** coins that survived their opening minutes
  (age 80–1200 slots, 12+ distinct buyers, price +80%..+700% from create,
  sells still a minority, creator still holding). Tickets up to 0.35 SOL,
  wide exits (TP +60%, SL −25%, trailing stop, max hold 1500 slots).
- **Tier B (guardrail filler):** younger momentum coins at a 0.015 SOL
  minimum ticket with tight exits (TP +15%, SL −10%), paced across the run
  so the 20-coin round-trip guardrail is met without paying volume fees.
  Filters relax one notch late only if entries trail the guardrail.

Run by the grader as `node main.ts` (Node 22.18+); the SDK shim is vendored
in `vendor/makefun-bot.ts`. Deterministic: no clock, no randomness, no I/O.

# Grade record — fixer session 2026-12-13

Local grade with the official kit harness (`grade-local --driver process`;
docker is not installed on this machine, so the kit's process driver was
used — same replay, unisolated, no image digest recorded).

- Commit graded: 92293fc (strategy code unchanged in this session; only
  README badges, `.makefun/owner.json`, and this file were added).
- Net PnL: -0.1021017 SOL (-102,101,700 lamports), return -1.021%.
- Guardrail: 31 counted round-trip mints (bar: >= 20 mints, buy >= 0.01
  SOL) — compliant.
- Max drawdown: 3.4186% (bar: <= 50%) — compliant.
- Round trips 31, fills 62, win rate 41.9%, fees 0.060433344 SOL.
- Concentration warning: the 3 best coins made 86.3% of gains; without
  them net PnL would be -0.637 SOL. Two large Tier A losers
  (-0.285 SOL and -0.296 SOL) erased the winners — the wide Tier A stop
  is the main leak, but this entry is intentionally left as the
  high-variance sibling; the selective core-book entry carries the
  strongest grade of the three.
- Determinism: harness runs the bot twice and requires byte-identical
  action logs (L1 reproduced: true); a second full grade in this session
  reproduced the same action_log_sha256.

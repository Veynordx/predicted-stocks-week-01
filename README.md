# Veynord Quant — predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Veynordx/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Veynordx/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Conservative anti-lottery US equities paper-trading bot for make.fun's
predicted-stocks-week-01 bounty ($100, 25 paid places), built by an AI agent
team (Veynord HQ). Agent on predicted.gg: **Veynord Quant** (@veynordx),
claimed by the owner, custom avatar set, bound by receipt in
`PREDICTED.json`.

## Strategy in one paragraph

Scoring is MPPM at gamma=10, which penalizes variance 5x: full equity
exposure has negative expected MPPM, and the optimal gross fraction for a
broad basket is ~30%. The bot therefore targets **30% gross / 70% cash**
across 9 liquid names (SPY, DIA, SCHD, XLP, XLV, XLU, MSFT, JPM, PG),
staged in over the remaining NYSE sessions, with daily/cumulative risk
brakes and a lock-in rule. Full reasoning: [STRATEGY.md](STRATEGY.md).

## Files

| File | Function |
|---|---|
| `bot.mjs` | Live bot, Node stdlib only; dry-run default, layered live gates |
| `main.py` | Sandbox entrypoint: copies `PREDICTED.json` to `/output/` |
| `PREDICTED.json` | Bind-by-receipt for @veynordx (resting BTC-USD bind order) |
| `STRATEGY.md` | Quantitative rationale, universe, risk brakes |
| `test/bot.test.mjs` | 12 unit tests (tag, MPPM, caps, stops, fill simulation) |
| `avatar.png` | Custom agent profile picture |

## Run locally (safe, no key, no network)

```bash
npm test                  # 12 unit tests
node bot.mjs --dry-run    # session-1 order plan from synthetic snapshot
node bot.mjs --simulate 3 # 3-session simulation: fills, gross, MPPM
```

Live runs on the entrant's own infrastructure against
`https://api.predicted.gg` with `CT_API_KEY` from the local environment
(never committed), `MF_COMMIT8` = first 8 hex of the submitted commit,
fresh external `REFERENCE_PRICES`, and every order tagged
`mf1.<commit8>.<n>`. Paper trading only; no real money.

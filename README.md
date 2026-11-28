# Launch Radar v2: every term held-out tested twice, costed farm verdicts

[![Competition](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01)

Entry for [Build the best token launch radar](https://make.fun/bounty/token-radar-01) on make.fun — $1,325, top 10 only.

## What it does

`main.ts` (Node 22, standard library only) reads the sealed DefiLlama snapshot, fits a value model from the 128 protocols that record a token, and ranks 220 pre-token protocols by implied value: the 40 watchlist protocols plus the 180 highest-valued pre-token protocols below the $50M floor, in four named lanes (Giants, Contenders, Rising, Long shots).

## The model

- Target: log(market cap). Core features: log TVL, 7-day growth clipped to [-40, +30]%.
- Robust fitting: log-multiples winsorized at +/-2.5 standard deviations before fitting.
- Every candidate term — category effects with partial pooling (median log-multiple shrunk by n/(n+6)), age, log chain count, growth x logTVL interaction, growth squared — was kept only if it improved BOTH held-out tests: walk-forward (older half trains, newer half tests) AND leave-one-out. On this snapshot none of them passed both tests, so the shipped model is log TVL + growth; the dashboard methodology shows every term's two numbers and says so. Category medians spread 3.2 log points in-sample, but each category has only 3-15 fitted protocols against a residual sd of ~2.1, so the shrunk medians are too noisy to generalize — the tests caught that instead of the entry claiming a calibration the data does not support.
- Every row carries an 80% prediction interval (range honesty) and 12-month launch odds that fall with age, calibrated so the board mean equals the observed share of protocols that record a token. The held-out Brier score and the regime shift behind it are reported in the methodology.
- Every farm plan states dollar costs and times per step and ends with a verdict: total cost, total time, net $/hour assuming a $250 airdrop.

## Outputs

- `board.json` — 220 ranked rows with implied values, intervals, odds, lanes and farm plans.
- `dashboard/` — sortable, filterable board, detail view per protocol, methodology with the fitted formula and both held-out tests per term, and an integrity strip accounting for all 758 protocols.
- `screenshots/` — three real renders of the dashboard: board, detail view, filtered view.
- `dossier.json` — built with `buildDossier` from `vendor/makefun-board.ts`.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
```

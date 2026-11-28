# Launch Radar v3 — peer-priced token launch radar

[![token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01)

Entry for the [make.fun token-radar-01 bounty](https://make.fun/bounty/token-radar-01).

## What it is

A radar over the 758 protocols in the snapshot (DefiLlama, 14 Nov 2026) that ranks the **342 protocols that record no token at all** — no CoinGecko id and no ticker — by a peer-priced implied value. Of those, 115 are not ranked as launch candidates (centralized exchanges, bridges of tokens that already trade, wrapped/staked products, versioned copies — the snapshot's own watchlist rule). The board holds 220 rows from the remaining 227 launch candidates: the 40-protocol watchlist plus the top 180 by implied value, in four TVL lanes of 55 (Giants / Large / Mid / Small). The 416 protocols that already trade are listed separately and never ranked as launches.

## Value model

- OLS of log(market cap / TVL) on log(TVL) only, fitted from the 128 launched protocols with a market cap.
- Each pre-token protocol is corrected by the median residual of its 8 nearest launched peers (matched on category, then TVL, then age, then winsorized 7-day growth), blend weight 0.3, picked by leave-one-out MAE.
- The 80% range is the interquartile range of the 8 peers' multiples × TVL.
- 12-month launch odds come from a hazard that falls with age (mean ≈ 18% across the board), calibrated to the snapshot's age cohorts — not the 55% lifetime token share.
- Every protocol gets a farm plan for its own type (Lending, Dexs, Yield, Restaking, CDP, Risk Curators, or general), with costs, times and a dollars-per-hour verdict against a $250 airdrop.

## Held-out validation (log market-cap/TVL)

| Test | Model | Median-multiple baseline |
| --- | --- | --- |
| Leave-one-out MAE | 1.595 | 1.807 |
| Leave-one-out RMSE | 2.101 | 2.309 |
| Walk-forward MAE | 1.603 | 1.866 |
| 10-fold MAE | 1.574 | 1.785 |
| Spearman (leave-one-out) | 0.384 | 0.000 |

The model beats the baseline on every held-out test. Category was tried as a regression term and dropped: it scores worse than the baseline held out.

## Run it

```sh
node main.ts --input /path/to/snapshot.json --output out
```

Node 22+, standard library only. Reads the snapshot, writes `board.json`, `data.js`, copies `dashboard/` and `screenshots/`, and writes `dossier.json` with the vendored `vendor/makefun-board.ts`.

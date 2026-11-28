# Launch Radar

[![token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for the [token-radar-01 bounty on make.fun](https://make.fun/bounty/token-radar-01): it ranks 220 protocols that record no token by an implied launch value, shows what a reader should do to farm each one, and explains the model in the open.

## How it works

- **Value model:** an OLS log-log fit of log(market cap / TVL) on log(TVL), fitted live from the launched protocols in the snapshot, blended with the median residual of each protocol's 8 nearest launched peers. The blend weight is chosen by leave-one-out MAE.
- **Launch odds:** a hazard that falls with age, h(age) = 0.24 × exp(−0.22 × age), so a protocol that has run for years with no token is less likely to launch in the next 12 months than a young one.
- **Board:** all 40 watchlist protocols plus the 180 highest-valued other pre-token protocols that pass the board filter, in four TVL lanes of 55 (Giants, Large, Mid, Small).
- **Farm plans:** seven templates by category family (Lending, Dexs, Yield, Restaking, CDP, Risk Curators, General). Every step names a dollar cost and minutes, and ends in a verdict in dollars per hour against a $250 airdrop.
- **Validation:** leave-one-out, walk-forward (cutoff 2024-07-01) and 10-fold checks, each against a train-median baseline, are computed live by the program and shown in the dashboard's methodology section, together with five age cohorts and a snapshot integrity strip.

## Run it

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

The program reads the snapshot, writes `board.json`, `data.js`, `dashboard/`, `screenshots/` and `dossier.json` into the output directory. Node 22, standard library only, no network.

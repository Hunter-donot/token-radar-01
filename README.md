# LAUNCH RADAR — Token Launch Radar

![token-radar-01](https://make.fun/badge/token-radar-01.svg)
![rank](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/rank.svg)
![reward](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/reward.svg)

A token launch radar: it ranks the protocols that record no token yet by what
their token would be worth if their record stayed as it is, and shows how to
farm each one before it launches. Built for the
[make.fun token-radar-01 bounty](https://make.fun/bounty/token-radar-01).

## How it works

- **Value model.** An OLS regression (written from scratch: normal equations +
  Gaussian elimination, no libraries) of `log10(market cap)` on `log10(TVL)`,
  7-day TVL change, protocol age, chain count, and category effects — fitted on
  the 128 snapshot protocols with a positive recorded market cap.
- **Validation, not vibes.** Walk-forward split on the median listing date
  (full model vs a TVL-only baseline), 10-fold cross-validation with
  deterministic slug-hash folds, and backward-elimination ablation: repeatedly
  drop the feature whose removal most improves held-out RMSE, stopping when no
  removal helps. A feature stays only if removing it makes held-out RMSE
  worse. The kept/dropped table is on the dashboard.
- **Token odds.** The share of protocols in the same category and TVL band
  that already record a token, Laplace-smoothed (+2/+4), with fallbacks to the
  category alone, then to all protocols.
- **Implied value** = 10^(predicted log10 mcap) × token odds. The board holds
  200 rows: all 40 watchlist protocols plus the 160 largest pre-token
  protocols below the $50M floor. Those 160 pass the house watchlist rule
  (no wrapped/staked/bridged product of a token that already trades, no risky
  category, no exchange-named product); only 158 pass, so the last 2 slots go
  to the largest protocols failing it on a version marker alone — a versioned
  deployment is the same protocol, not another token's product. "Pre-token"
  means the protocol records no token at all (both `gecko_id` and `symbol`
  null) — never a claim it has none.
- **Farm plans.** Every row carries concrete steps (what to do, on which
  chain, what it costs in $, how long it takes) and a verdict: estimated cost,
  estimated hours, and net $/hour. The verdict assumes 7% of the implied value
  reaches farmers as an airdrop — a modelling assumption, stated on the page,
  not a promise.

## Run it

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input path/to/snapshot.json
```

Node 22+ (standard library only, no dependencies). Without `--input` it reads
`/input/snapshot.json` when present, else `./input/snapshot.json`. Output goes
to `$MAKEFUN_OUTPUT_DIR`, `--output`, or `/output`: `board.json`, `data.js`,
`dashboard/`, `screenshots/`, and `dossier.json` (via `buildDossier` from
`vendor/makefun-board.ts`). The program is deterministic — run it twice and
the output bytes are identical.

## Layout

- `main.ts` — the whole program: model, validation, board, farm plans, outputs.
- `dashboard/` — `index.html`, `app.css`, `app.js` (dark navy theme, sortable
  and filterable board, per-protocol detail, hash deep-links like
  `#/protocol/<slug>`).
- `screenshots/` — board, detail, and filtered views of the real dashboard.
- `vendor/makefun-board.ts` — the kit's dossier library, copied verbatim.

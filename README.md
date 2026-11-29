# Launch Radar

[![make.fun](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Hunter-donot/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for the [make.fun bounty](https://make.fun/bounty/token-radar-01): it reads a sealed snapshot of 758 DefiLlama protocols, works out which ones still record no token, and ranks 198 of them by what a launch would be worth — each with the steps to farm it, costed in dollars and hours.

## What it does

`main.ts` (Node 22, standard library only) reads `/input/snapshot.json` and writes to `/output`:

- `board.json` — 198 rows: the 40-protocol watchlist, 138 early protocols below the $50M floor, and the 20 off-list protocols above the floor that pass the watchlist's own rules but are not on it. Every row carries an implied value and a costed farm plan.
- `dashboard/` — a static page that renders with no network: KPI strip, 758-protocol ledger, out-of-sample evidence ladders, a sortable/filterable board, a detail view per protocol, and a live farm simulator (ticket / drop share / horizon sliders recompute every verdict).
- `dossier.json` — built with `buildDossier` from `vendor/makefun-board.ts`.

## The model

- **Value if a token launches**: log market cap on log TVL, ridge (λ 10), fitted from the 70 traded tokens that can price a launch — dated, market cap above zero, and not an exchange token, a receipt token, a bridged asset, a versioned pool or a wrapped product (the watchlist's own exclusion rule, applied to the training set). Walk-forward miss ×2.17 vs ×4.26 for a flat median multiple; leave-one-out ×3.07 vs ×4.07. Fitted: log mcap = 16.405 + 0.263 · ln(TVL/$100M), R² 0.064, σ 1.893.
- **Token odds**: ridge logistic (λ 10) on years listed (linear), log TVL, winsorised 7-day growth and the shrunk category token share (prior 32), fitted from 381 dated peers. Target: the protocol records a token symbol. Brier 0.196 leave-one-out and 0.208 walk-forward, vs a 0.251 / 0.258 base rate; 67% of later peers called right.
- **The rule**: a term is kept only if it lowers the held-out miss in *both* tests. For value only the size curve survived (1 of 5); growth and chain count each beat size alone on leave-one-out but lose walk-forward, so neither is kept. For odds four of five terms survived (age, category share, size, growth); chain count is the only one dropped. The ladders on the dashboard show every number, plus a shuffled-growth control that must not help and does not.
- **Implied value** = fitted launch value × token odds. Ranges are P25–P75 from the fit's residual spread; 53% of traded caps land inside them leave-one-out (stated 50%), 81% inside P10–P90 (stated 80%).
- **Farm economics** (default $5,000 ticket, 7% drop, 12 weeks): expected slice = implied value × drop share × ticket / TVL, minus 4 fixed transactions plus one qualifying transaction a week at a stated per-chain gas table. Verdict FARM if net/hour ≥ $25, MARGINAL if net ≥ $0, else SKIP — 35 / 88 / 75 across the board.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

Then open `out/dashboard/index.html` in a browser. The program is deterministic: two runs write identical bytes.

## License

MIT — see [LICENSE](LICENSE).

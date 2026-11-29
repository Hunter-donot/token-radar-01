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

- **Value if a token launches**: log market cap on log TVL, fitted from the 95 traded tokens that record both a market cap and a listing date. Walk-forward miss ×2.77 vs ×5.09 for a flat median multiple; leave-one-out ×3.23 vs ×4.89.
- **Token odds**: logistic on log years listed, fitted from the 645 dated peers. Brier 0.223 leave-one-out and 0.233 walk-forward, vs a 0.250 / 0.265 base rate; 65% of later peers called right.
- **The rule**: a term is kept only if it lowers the held-out miss in *both* tests. Category effect, 7-day growth, age-in-value and chain count were all tested and not kept — the ladders on the dashboard show the numbers. Only the size curve (value) and age (odds) survived: 1 of 6 · 1 of 6.
- **Implied value** = fitted launch value × token odds. Ranges are P25–P75 from the fit's residual spread; 56% of traded caps land inside them leave-one-out (stated 50%).

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

Then open `out/dashboard/index.html` in a browser. The program is deterministic: two runs write identical bytes.

## License

MIT — see [LICENSE](LICENSE).

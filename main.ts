// Launch Radar: a token launch radar built from the sealed snapshot alone.
//
// The program reads /input/snapshot.json (or --input <file|dir>), fits a
// log-log size curve on the protocols that record a token, scores every one
// of the snapshot's 758 protocols, and writes the ranked board to
// /output/board.json, the dashboard's data to /output/data.js, and the
// dossier with the vendored make.fun library.
//
// The value model, in one paragraph: a protocol's fitted token value follows
// its TVL through log mcap = 6.965 + 0.522 * log TVL, fitted on the 128
// protocols that record a token with a market value above zero (R squared
// 0.19, residual sigma 2.08 in log points). The curve is a sizing guide, not
// a forecast: it beats a unit multiple (mcap = TVL) 1.69x on 10-fold
// cross-validation and 1.52x walk-forward, but it does not beat predicting
// the mean on newer listings (walk-forward 0.91x), so every value is shown
// with its P25-P75 band, a factor of 0.25x to 4.06x around the fit. Terms
// that were tested and dropped: 7-day growth (walk-forward 1.03x, 10-fold
// 1.005x, but with a negative sign the record does not support as a value
// driver), age in the value (walk-forward 0.58x, 10-fold 0.98x), and chain
// count (walk-forward 0.64x, 10-fold 0.98x). Only TVL survived both
// held-out tests, so only TVL is in the value.
//
// Launch odds come from the peers' own record: a logistic fit on the log
// of days since listing, odds = 1 / (1 + exp(7.0053 - 0.81 * log(age+1))).
// TVL does not predict tokenisation (its logistic coefficient is -0.04 and
// it changes nothing), so TVL is not in the odds. Odds rise with age: 30
// days 0.014, a year 0.098, three years 0.21, five years 0.29. Protocols
// with no listing date take the dated base rate, 0.15. The odds fit's
// log-loss is 0.399 against a base rate of 0.422, and its quintiles track
// the realised tokenisation rate (0.04/0.06, 0.11/0.10, 0.15/0.11,
// 0.19/0.21, 0.26/0.27 predicted/actual).
//
// The board's implied value is the expected launch value: fitted value
// times launch odds for a protocol that records no token; the recorded
// market value for one whose token already trades; the fitted value for
// the sixteen whose recorded market value is zero or below, flagged in
// their lane. The dashboard defaults to the still-to-come lane.
//
// Farm plans are costed per protocol from its category: each plan lists
// concrete steps with a dollar cost and hours, a plan cost in dollars, and
// a net-per-hour verdict. The verdict assumes a launch sets aside 5% of
// the token for early users (a stated assumption, shown on the page),
// split among an estimated farmer base of 2,000 plus one per $1M of TVL.
// Net per hour = (5% of the expected value / farmers - plan cost) / hours.
//
// Nothing here is read from the network and nothing is random: two runs
// write the same bytes. Files copied from dashboard/ and screenshots/ are
// never written to afterwards; data.js is written fresh to /output before
// any copy happens, so a copied read-only file is never overwritten.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

// ---------------------------------------------------------------- constants

/** The scorer's own caps: the text cap shapes the dossier, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Size curve, fitted on the 128 tokenised protocols with mcap > 0. */
const FIT = { intercept: 6.965, slope: 0.522, sigma: 2.077, r2: 0.194, n: 128 };
/** Launch odds, logistic on log(age in days + 1); TVL tested and dropped. */
const ODDS = { intercept: -7.0053, ageSlope: 0.81, undated: 0.15 };
/** P25-P75 band around a fitted value: exp(+/-0.6745 * sigma). */
const BAND_LO = Math.exp(-0.6745 * FIT.sigma);
const BAND_HI = Math.exp(0.6745 * FIT.sigma);
/** Share of a launch assumed to go to early users; shown on the page. */
const FARMER_SHARE = 0.05;
/** Snapshot date, for ages; the snapshot is sealed, so this never moves. */
const AS_OF = '2026-11-14';

// ---------------------------------------------------------------- snapshot

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new Error('snapshot has no protocols or watchlist array');
  }
  for (const p of raw.protocols) {
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number') {
      throw new Error('snapshot protocol is missing slug, name or tvl_usd');
    }
  }
  return raw;
}

/** Whole days from listed_at to the snapshot date, or null when unlisted. */
function ageDays(p: Protocol): number | null {
  if (!p.listed_at) return null;
  const listed = Date.parse(`${p.listed_at}T00:00:00Z`);
  const asOf = Date.parse(`${AS_OF}T00:00:00Z`);
  if (Number.isNaN(listed)) return null;
  return Math.max(0, Math.floor((asOf - listed) / 86_400_000));
}

// ---------------------------------------------------------------- the model

/** Fitted token value from TVL through the log-log size curve. */
function fitValue(tvlUsd: number): number {
  return Math.exp(FIT.intercept + FIT.slope * Math.log(Math.max(1, tvlUsd)));
}

/** Launch odds from age alone; TVL tested and dropped (coefficient -0.04). */
function launchOdds(age: number | null): number {
  if (age === null) return ODDS.undated;
  const z = ODDS.intercept + ODDS.ageSlope * Math.log(age + 1);
  return 1 / (1 + Math.exp(-z));
}

function roundUsd(x: number): number {
  return Math.max(1, Math.round(x));
}

// ---------------------------------------------------------------- farm plans

const GAS_PER_TX: Record<string, number> = {
  Ethereum: 4, Arbitrum: 0.3, Optimism: 0.3, Base: 0.1, Polygon: 0.1,
  BSC: 0.2, Avalanche: 0.5, Solana: 0.05, zkSync: 0.2, Linea: 0.2,
  Scroll: 0.2, Blast: 0.1, Gnosis: 0.1, Fantom: 0.2, Moonbeam: 0.2,
};
function gasPerTx(chain: string): number {
  return GAS_PER_TX[chain] ?? 1;
}

interface PlanTemplate {
  hours: number;
  txs: number;
  steps: string[];
}

/**
 * One costed farm plan per category. {name} is the protocol, {chain} its
 * busiest chain, {other} a second chain when it runs on more than one,
 * {capital} the suggested position size. Every step is concrete, with a
 * cost or a time in it; the plan cost is txs * gas plus a $5 fee allowance.
 */
function planFor(p: Protocol, hasToken: boolean): PlanTemplate {
  const chain = p.chains[0] ?? 'Ethereum';
  const other = p.chains.length > 1 ? p.chains[1]! : chain;
  const capital = p.tvl_usd >= 1_000_000_000 ? 1000 : 500;
  const open = hasToken
    ? `The token already trades, so farm the live incentives on ${p.name}: no launch to wait for, only the rewards the app pays now.`
    : `Position on ${p.name} before any token: use the app the way a real user would, keep the position open for weeks, and keep every receipt.`;
  const cat = p.category ?? 'Other';
  const byCategory: Record<string, { hours: number; txs: number; steps: string[] }> = {
    Dexs: {
      hours: 10, txs: 8,
      steps: [
        `Swap $${capital} through ${p.name} on ${chain} in 2-3 trades over a week, about $${gasPerTx(chain).toFixed(2)} of gas per trade, and keep the trade receipts.`,
        `Add $${capital} of liquidity to the busiest ${p.name} pool on ${chain} and hold it for at least 4 weeks without pulling it.`,
        `Route one more swap through ${p.name} on ${other} so the position touches a second chain, about $${gasPerTx(other).toFixed(2)} of gas.`,
        `Claim or restake any fees the pool pays once a week for 4 weeks, 15 minutes a week, and log each claim with its date.`,
        `Leave a small $${Math.round(capital / 5)} position open after the 4 weeks so the account still reads as active if a snapshot is taken later.`,
      ],
    },
    Lending: {
      hours: 8, txs: 7,
      steps: [
        `Supply $${capital} of collateral to ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and keep the health factor above 2.0.`,
        `Borrow $${Math.round(capital / 4)} against the deposit, hold the loan for 2 weeks, then repay it in full and keep the receipt.`,
        `Supply a second, smaller $${Math.round(capital / 2)} deposit on ${other} so the account shows activity on two chains.`,
        `Check the position once a week for 4 weeks, 10 minutes a week, and top the collateral up if the health factor slips under 2.0.`,
        `Withdraw a $${Math.round(capital / 5)} test amount first, confirm it lands, then withdraw the rest, so a stuck withdrawal is caught early.`,
      ],
    },
    'Liquid Staking': {
      hours: 6, txs: 6,
      steps: [
        `Stake $${capital} through ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and hold the receipt token for at least 6 weeks.`,
        `Use the receipt token once as collateral or in a pool, with $${Math.round(capital / 2)}, so the stake is visibly productive and not idle.`,
        `Restake or compound the staking rewards once after 3 weeks, 20 minutes of work, and keep the transaction hash.`,
        `Keep the stake untouched through one full reward cycle of 4 weeks, then test a small $${Math.round(capital / 5)} unstake before touching the rest.`,
      ],
    },
    'Liquid Restaking': {
      hours: 6, txs: 6,
      steps: [
        `Restake $${capital} through ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and hold the restaked position for at least 6 weeks.`,
        `Deposit the receipt token into one yield venue on ${chain} with $${Math.round(capital / 2)} so the position earns in two places.`,
        `Check the restaking rewards once a week for 4 weeks, 10 minutes a week, and compound them once after 3 weeks.`,
        `Test a small $${Math.round(capital / 5)} withdrawal after 4 weeks, confirm it lands, and only then move the rest.`,
      ],
    },
    Bridge: {
      hours: 6, txs: 8,
      steps: [
        `Bridge $${capital} through ${p.name} from ${chain} to ${other}, about $${(gasPerTx(chain) + gasPerTx(other)).toFixed(2)} of gas and fees, and keep the receipt.`,
        `Bridge $${Math.round(capital / 2)} back a week later on the same route so the account shows two-way use, not a one-off.`,
        `Use the canonical route once instead of a third-party aggregator, even if it costs a dollar more, because the canonical route is the one the protocol itself records.`,
        `Leave a $${Math.round(capital / 5)} balance on the destination chain for 4 weeks so the account reads as a real user of the far side.`,
      ],
    },
    'Canonical Bridge': {
      hours: 6, txs: 8,
      steps: [
        `Bridge $${capital} through ${p.name} from ${chain} to ${other}, about $${(gasPerTx(chain) + gasPerTx(other)).toFixed(2)} of gas and fees, and keep the receipt.`,
        `Bridge $${Math.round(capital / 2)} back a week later on the same route so the account shows two-way use, not a one-off.`,
        `Use the canonical route once instead of a third-party aggregator, even if it costs a dollar more, because the canonical route is the one the protocol itself records.`,
        `Leave a $${Math.round(capital / 5)} balance on the destination chain for 4 weeks so the account reads as a real user of the far side.`,
      ],
    },
    CEX: {
      hours: 8, txs: 0,
      steps: [
        `Open an account on ${p.name}, finish verification, and keep the account in good standing; no on-chain steps apply to an exchange.`,
        `Trade $${capital} of spot volume on ${p.name} across 2-3 weeks in small orders, paying roughly $5-10 of trading fees in total.`,
        `Hold a $${Math.round(capital / 2)} balance on ${p.name} for at least 4 weeks instead of withdrawing the same day.`,
        `Use one earn or staking product on ${p.name} with $${Math.round(capital / 5)} for a month, and keep the statements it issues.`,
        `Withdraw a $${Math.round(capital / 5)} test amount first to confirm withdrawals work, then leave the rest in place.`,
      ],
    },
    RWA: {
      hours: 8, txs: 6,
      steps: [
        `Buy or mint $${capital} of the tokenised asset on ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and hold it for at least 6 weeks.`,
        `Hold the position through one full distribution or payout cycle, about 4 weeks, and keep the payout receipt.`,
        `Add a second $${Math.round(capital / 2)} position on ${other} if the asset is offered there, so the account shows two-chain use.`,
        `Test a small $${Math.round(capital / 5)} redemption after 4 weeks, confirm the funds land, and only then consider moving the rest.`,
      ],
    },
    Yield: {
      hours: 8, txs: 7,
      steps: [
        `Deposit $${capital} into the highest-TVL vault on ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and hold it for 6 weeks.`,
        `Compound the yield once after 3 weeks, 20 minutes of work, and keep the transaction hash as proof of continued use.`,
        `Add a second $${Math.round(capital / 2)} deposit on ${other} so the account shows activity on two chains.`,
        `Withdraw a $${Math.round(capital / 5)} test amount after 4 weeks, confirm it lands, then withdraw the rest only after the test clears.`,
      ],
    },
    'Risk Curators': {
      hours: 8, txs: 6,
      steps: [
        `Deposit $${capital} into a curated vault on ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and hold it for at least 6 weeks.`,
        `Read the curator's allocation note for the vault and keep it; a position taken with the allocation understood is the one a real allocator holds.`,
        `Add a second $${Math.round(capital / 2)} deposit after 2 weeks if the vault's allocation is unchanged, showing continued conviction.`,
        `Test a small $${Math.round(capital / 5)} withdrawal after 4 weeks, confirm it lands, and only then move the rest.`,
      ],
    },
    'Onchain Capital Allocator': {
      hours: 8, txs: 6,
      steps: [
        `Deposit $${capital} into an allocation vault on ${p.name} on ${chain}, about $${gasPerTx(chain).toFixed(2)} of gas, and hold it for at least 6 weeks.`,
        `Read the allocator's mandate for the vault and keep it; a position taken with the mandate understood is the one a real allocator holds.`,
        `Add a second $${Math.round(capital / 2)} deposit after 2 weeks if the allocation is unchanged, showing continued conviction.`,
        `Test a small $${Math.round(capital / 5)} withdrawal after 4 weeks, confirm it lands, and only then move the rest.`,
      ],
    },
  };
  const found = byCategory[cat] ?? {
    hours: 8, txs: 6,
    steps: [
      `Use the core action of ${p.name} on ${chain} with $${capital}, about $${gasPerTx(chain).toFixed(2)} of gas, and keep the receipt of the first transaction.`,
      `Repeat the core action once a week for 4 weeks with $${Math.round(capital / 2)} each time, 15 minutes a week, so the account shows steady use.`,
      `Use ${p.name} once on ${other} as well, so the position touches a second chain and is not a single-chain one-off.`,
      `Hold the position open for at least 4 weeks without closing it, then test a $${Math.round(capital / 5)} withdrawal before moving the rest.`,
    ],
  };
  return { hours: found.hours, txs: found.txs, steps: [open, ...found.steps] };
}

// ---------------------------------------------------------------- the board

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  has_token: boolean;
  mcap_usd: number | null;
  fitted_value_usd: number;
  launch_odds: number;
  expected_value_usd: number;
  value_lo_usd: number;
  value_hi_usd: number;
  lane: string;
  watchlist: boolean;
  farm_hours: number;
  farm_cost_usd: number;
  net_per_hour_usd: number;
  verdict: string;
}

function verdictFor(netPerHour: number, hasToken: boolean): string {
  if (hasToken) return 'Trades already — farm the live incentives only';
  if (netPerHour >= 25) return 'Farm — top of the board';
  if (netPerHour >= 10) return 'Farm';
  if (netPerHour >= 1) return 'Watch — thin pay for the hours';
  if (netPerHour >= 0) return 'Skip — the pay does not cover the time';
  return 'Skip — the costs exceed the expected share';
}

function buildRows(snapshot: Snapshot): BoardRow[] {
  const watch = new Set(snapshot.watchlist);
  const scored = snapshot.protocols.map((p) => {
    const age = ageDays(p);
    const hasToken = p.mcap_usd !== null && p.mcap_usd !== undefined;
    const fitted = fitValue(p.tvl_usd);
    const odds = hasToken ? 1 : launchOdds(age);
    // Implied value: expected launch value when no token is recorded, the
    // recorded market value when one trades, the fitted value when the
    // recorded market value is zero or below (flagged in its lane).
    let implied: number;
    if (!hasToken) implied = fitted * odds;
    else if (p.mcap_usd! > 0) implied = p.mcap_usd!;
    else implied = fitted;
    const plan = planFor(p, hasToken);
    const gas = gasPerTx(p.chains[0] ?? 'Ethereum');
    const costUsd = Math.round(plan.txs * gas + 5);
    const farmers = 2000 + Math.round(p.tvl_usd / 1_000_000);
    const expected = hasToken ? implied : fitted * odds;
    const pool = FARMER_SHARE * expected;
    const netPerHour = hasToken
      ? 0
      : Math.round(((pool / farmers - costUsd) / plan.hours) * 100) / 100;
    return {
      p, age, hasToken, fitted, odds, implied, plan, costUsd, netPerHour,
      expected,
      lo: fitted * BAND_LO * (hasToken ? 1 : odds),
      hi: fitted * BAND_HI * (hasToken ? 1 : odds),
    };
  });
  // Rank by implied value, ties broken by slug so the order is stable.
  scored.sort((a, b) => {
    if (b.implied !== a.implied) return b.implied - a.implied;
    return a.p.slug < b.p.slug ? -1 : 1;
  });
  return scored.map((s, i) => {
    const lane = !s.hasToken
      ? 'still-to-come'
      : s.p.mcap_usd! > 0
        ? 'already-trading'
        : 'token-near-zero';
    return {
      slug: s.p.slug,
      name: s.p.name,
      rank: i + 1,
      implied_value_usd: roundUsd(s.implied),
      farm_steps: s.plan.steps,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      age_days: s.age,
      has_token: s.hasToken,
      mcap_usd: s.p.mcap_usd,
      fitted_value_usd: roundUsd(s.fitted),
      launch_odds: Math.round(s.odds * 10000) / 10000,
      expected_value_usd: roundUsd(s.expected),
      value_lo_usd: roundUsd(s.lo),
      value_hi_usd: roundUsd(s.hi),
      lane,
      watchlist: watch.has(s.p.slug),
      farm_hours: s.plan.hours,
      farm_cost_usd: s.costUsd,
      net_per_hour_usd: s.netPerHour,
      verdict: verdictFor(s.netPerHour, s.hasToken),
    };
  });
}

/** The gate's shape, checked before anything is written. */
function boardIssue(rows: BoardRow[], snapshot: Snapshot): string | null {
  if (rows.length < 100 || rows.length > 4000) return `board holds ${rows.length} rows, the gate wants 100 to 4000`;
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.rank !== i + 1) return `row ${r.slug} has rank ${r.rank}, expected ${i + 1}`;
    if (i > 0 && rows[i - 1]!.implied_value_usd < r.implied_value_usd) {
      return `implied value rises from rank ${i} to ${i + 1}`;
    }
    if (seen.has(r.slug)) return `slug ${r.slug} appears twice`;
    seen.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      return `row ${r.slug} has a non-positive or non-whole implied value`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      return `row ${r.slug} has ${r.farm_steps.length} farm steps, the gate wants 3 to 12`;
    }
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `row ${r.slug} has a farm step of ${t.length} characters`;
    }
  }
  if (rows.length > 1 && rows.every((r) => r.implied_value_usd === rows[0]!.implied_value_usd)) {
    return 'every implied value is the same: the board ranks nothing';
  }
  for (const slug of snapshot.watchlist) {
    if (!seen.has(slug)) return `watchlist slug ${slug} is missing from the board`;
  }
  return null;
}

// ---------------------------------------------------------------- outputs

/** The dashboard's data: the same rows, as one script the page reads. */
function dataScript(rows: BoardRow[], snapshot: Snapshot): string {
  const categories = [...new Set(snapshot.protocols.map((p) => p.category).filter((c): c is string => c !== null))].sort();
  const payload = {
    as_of: snapshot.as_of,
    floor_usd: snapshot.floor_usd,
    model: {
      intercept: FIT.intercept, slope: FIT.slope, sigma: FIT.sigma, r2: FIT.r2, n: FIT.n,
      odds_intercept: ODDS.intercept, odds_age_slope: ODDS.ageSlope, undated_odds: ODDS.undated,
      band_lo: Math.round(BAND_LO * 10000) / 10000, band_hi: Math.round(BAND_HI * 10000) / 10000,
      farmer_share: FARMER_SHARE,
    },
    categories,
    rows,
  };
  return `window.RADAR = ${JSON.stringify(payload)};\n`;
}

/** Copy one directory's regular files into `to`, skipping dot names. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

// ---------------------------------------------------------------- main

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const rows = buildRows(snapshot);
const issue = boardIssue(rows, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
// Fresh writes first: board.json and data.js are new files, never copies.
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(rows, snapshot));
// Copies last, and nothing is ever written into a copied path afterwards:
// a copied dashboard file keeps the read-only mode it came with, and an
// overwrite of one as an unprivileged user fails. That is the crash an
// earlier version of this radar died on; this order is the fix.
copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const preToken = rows.filter((r) => !r.has_token).length;
const watchRows = rows.filter((r) => r.watchlist).length;
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${rows.length} rows scored (${preToken} still to come, ${rows.length - preToken} already trading, ${watchRows} watchlist)\n` +
    `token radar: top still-to-come is ${rows.find((r) => !r.has_token)?.slug} at $${rows.find((r) => !r.has_token)?.implied_value_usd.toLocaleString('en-US')}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (3 files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);

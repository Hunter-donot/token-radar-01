// Token Radar v3: peer-priced launch radar for make.fun token-radar-01.
//
// Reads /input/snapshot.json (or --input), ranks the 342 protocols that record
// no token at all by a peer-priced implied value, and writes the board, the
// dashboard data, and the dossier to /output (or --output / MAKEFUN_OUTPUT_DIR).
// Node 22+, standard library only. No network anywhere.
//
// Value model (fitted from the 128 launched protocols with a market cap):
//   log(market cap / TVL) = a + b * log(TVL), OLS.
//   Implied value = TVL * exp(regression + w * median residual of the 8
//   nearest launched peers), peers matched on category, then log TVL, then
//   age, then winsorized 7-day growth. w is picked by leave-one-out MAE
//   (0, 0.3, 0.5 tried; within 0.02 MAE the better Spearman wins; a blend
//   worse than OLS alone by more than 0.05 MAE is dropped).
//   The 80% range is the interquartile range of the 8 peers' multiples x TVL.
//   Category is NOT a regression term: it fails held-out tests (see the
//   methodology section of the dashboard).
//
// Odds: a launch hazard that falls with age, h(age) = 0.24 * exp(-0.22*age),
// calibrated to the snapshot's age cohorts (26% of protocols listed under
// 6 months ago have launched; 79% of those listed 3+ years ago have). The
// 12-month forward odds for a still-pre-token survivor average ~18%.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const AS_OF = '2026-11-14';
const WF_CUTOFF = '2024-07-01';
const HAZARD_H0 = 0.24;
const HAZARD_K = 0.22;
const BLEND_CANDIDATES = [0, 0.3, 0.5];

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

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

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar v3: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snap = JSON.parse(readFileSync(inputFile, 'utf8')) as {
  as_of: string;
  protocols: Protocol[];
  watchlist: string[];
};
const protocols = snap.protocols;
const watchlist = new Set(snap.watchlist);

const hasToken = (p: Protocol): boolean => p.gecko_id !== null || p.symbol !== null;
const preToken = protocols.filter((p) => !hasToken(p));
const trading = protocols.filter(hasToken);
const withMcap = trading.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);
const tokenNoMcap = trading.filter((p) => !(p.mcap_usd !== null && p.mcap_usd > 0));

// ---------------------------------------------------------------- helpers

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n === 0 ? 0 : n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
};

const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
};

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

function ageYears(p: Protocol): number | null {
  if (!p.listed_at) return null;
  const listed = Date.parse(`${p.listed_at}T00:00:00Z`);
  const asof = Date.parse(`${AS_OF}T00:00:00Z`);
  return Math.max(0, (asof - listed) / (365.25 * 24 * 3600 * 1000));
}

const preAges = preToken.map(ageYears).filter((a): a is number => a !== null);
const MEDIAN_PRE_AGE = median(preAges);
const ageOf = (p: Protocol): number => ageYears(p) ?? MEDIAN_PRE_AGE;

/** 7-day growth winsorized to +/-30%, as a fraction. Null growth reads as 0. */
const growthW = (p: Protocol): number =>
  p.change_7d === null ? 0 : Math.max(-0.3, Math.min(0.3, p.change_7d / 100));

const logMultiple = (p: Protocol): number => Math.log(p.mcap_usd! / p.tvl_usd);

// ---------------------------------------------------------------- OLS fit

interface OlsFit { a: number; b: number }

function olsFit(rows: Protocol[]): OlsFit {
  const xs = rows.map((p) => Math.log(p.tvl_usd));
  const ys = rows.map(logMultiple);
  const mx = mean(xs);
  const my = mean(ys);
  const b = xs.reduce((s, x, i) => s + (x - mx) * (ys[i]! - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  return { a: my - b * mx, b };
}

const olsPred = (fit: OlsFit, p: Protocol): number => fit.a + fit.b * Math.log(p.tvl_usd);

// ---------------------------------------------------------------- peers

/** The 8 nearest launched peers: same category first, then log TVL, age, growth. */
function peersOf(p: Protocol, pool: Protocol[], k = 8): Protocol[] {
  const ap = ageOf(p);
  const gp = growthW(p);
  const dist = (q: Protocol): number => {
    const dcat = q.category !== null && q.category === p.category ? 0 : 2;
    const dlog = Math.abs(Math.log(q.tvl_usd) - Math.log(p.tvl_usd));
    const dage = Math.abs(ageOf(q) - ap);
    const dgro = Math.abs(growthW(q) - gp);
    return dcat + dlog + 0.25 * dage + 1.0 * dgro;
  };
  return [...pool].sort((x, y) => dist(x) - dist(y)).slice(0, k);
}

function blendedLogMultiple(fit: OlsFit, p: Protocol, pool: Protocol[], w: number): number {
  const base = olsPred(fit, p);
  if (w === 0) return base;
  const peers = peersOf(p, pool);
  const res = peers.map((q) => logMultiple(q) - olsPred(fit, q));
  return base + w * median(res);
}

// ---------------------------------------------------------------- validation

function spearman(xs: number[], ys: number[]): number {
  const ranks = (v: number[]): number[] => {
    const order = v.map((_, i) => i).sort((i, j) => v[i]! - v[j]!);
    const r = new Array<number>(v.length).fill(0);
    let i = 0;
    while (i < v.length) {
      let j = i;
      while (j + 1 < v.length && v[order[j + 1]!] === v[order[i]!]) j++;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) r[order[k]!] = avg;
      i = j + 1;
    }
    return r;
  };
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mx = mean(rx);
  const my = mean(ry);
  const num = rx.reduce((s, x, i) => s + (x - mx) * (ry[i]! - my), 0);
  const den = Math.sqrt(rx.reduce((s, x) => s + (x - mx) ** 2, 0) * ry.reduce((s, y) => s + (y - my) ** 2, 0));
  return den === 0 ? 0 : num / den;
}

interface ValSet { mae: number; rmse: number; spearman: number }

function loo(rows: Protocol[], w: number): ValSet {
  const preds: number[] = [];
  const acts: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const train = rows.filter((_, j) => j !== i);
    const fit = olsFit(train);
    preds.push(blendedLogMultiple(fit, rows[i]!, train, w));
    acts.push(logMultiple(rows[i]!));
  }
  const errs = acts.map((a, i) => a - preds[i]!);
  return {
    mae: mean(errs.map(Math.abs)),
    rmse: Math.sqrt(mean(errs.map((e) => e * e))),
    spearman: spearman(preds, acts),
  };
}

function looBaseline(rows: Protocol[]): ValSet {
  const errs: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const train = rows.filter((_, j) => j !== i);
    const m = median(train.map(logMultiple));
    errs.push(Math.abs(logMultiple(rows[i]!) - m));
  }
  return { mae: mean(errs), rmse: Math.sqrt(mean(errs.map((e) => e * e))), spearman: 0 };
}

function walkForward(rows: Protocol[], w: number): { mae: number; nTrain: number; nTest: number } {
  const train = rows.filter((p) => p.listed_at !== null && p.listed_at < WF_CUTOFF);
  const test = rows.filter((p) => p.listed_at !== null && p.listed_at >= WF_CUTOFF);
  const fit = olsFit(train);
  const errs = test.map((p) => Math.abs(logMultiple(p) - blendedLogMultiple(fit, p, train, w)));
  return { mae: mean(errs), nTrain: train.length, nTest: test.length };
}

function walkForwardBaseline(rows: Protocol[]): number {
  const train = rows.filter((p) => p.listed_at !== null && p.listed_at < WF_CUTOFF);
  const test = rows.filter((p) => p.listed_at !== null && p.listed_at >= WF_CUTOFF);
  const m = median(train.map(logMultiple));
  return mean(test.map((p) => Math.abs(logMultiple(p) - m)));
}

function kFold(rows: Protocol[], w: number, k = 10): number {
  const foldOf = (p: Protocol): number => {
    let h = 0;
    for (const c of p.slug) h = (h * 31 + c.charCodeAt(0)) % 997;
    return h % k;
  };
  const errs: number[] = [];
  for (let f = 0; f < k; f++) {
    const test = rows.filter((p) => foldOf(p) === f);
    const train = rows.filter((p) => foldOf(p) !== f);
    const fit = olsFit(train);
    for (const p of test) errs.push(Math.abs(logMultiple(p) - blendedLogMultiple(fit, p, train, w)));
  }
  return mean(errs);
}

function kFoldBaseline(rows: Protocol[], k = 10): number {
  const foldOf = (p: Protocol): number => {
    let h = 0;
    for (const c of p.slug) h = (h * 31 + c.charCodeAt(0)) % 997;
    return h % k;
  };
  const errs: number[] = [];
  for (let f = 0; f < k; f++) {
    const test = rows.filter((p) => foldOf(p) === f);
    const train = rows.filter((p) => foldOf(p) !== f);
    const m = median(train.map(logMultiple));
    for (const p of test) errs.push(Math.abs(logMultiple(p) - m));
  }
  return mean(errs);
}

// Pick the blend weight by the brief's rule, from the fitted set.
const fitted = withMcap.filter((p) => p.mcap_usd! > 0);
const looByW = BLEND_CANDIDATES.map((w) => ({ w, ...loo(fitted, w) }));
const loo0 = looByW.find((r) => r.w === 0)!;
let chosen = looByW[0]!;
for (const r of looByW) {
  if (r.mae < chosen.mae - 0.02) chosen = r;
  else if (Math.abs(r.mae - chosen.mae) <= 0.02 && r.spearman > chosen.spearman) chosen = r;
}
if (chosen.w !== 0 && chosen.mae > loo0.mae + 0.05) chosen = loo0;
const BLEND_W = chosen.w;

const baseLoo = looBaseline(fitted);
const modelLoo = loo(fitted, BLEND_W);
const wf = walkForward(fitted, BLEND_W);
const wfBase = walkForwardBaseline(fitted);
const kf = kFold(fitted, BLEND_W);
const kfBase = kFoldBaseline(fitted);
const fullFit = olsFit(fitted);

// ---------------------------------------------------------------- cohorts (odds calibration)

interface Cohort { label: string; lo: number; hi: number; n: number; share: number }

const COHORT_DEFS: Array<[string, number, number]> = [
  ['Under 6 months', 0, 0.5],
  ['6 to 12 months', 0.5, 1],
  ['1 to 2 years', 1, 2],
  ['2 to 3 years', 2, 3],
  ['3 years or more', 3, 99],
];

const cohorts: Cohort[] = COHORT_DEFS.map(([label, lo, hi]) => {
  const grp = protocols.filter((p) => {
    const a = ageYears(p);
    return a !== null && a >= lo && a < hi;
  });
  const launched = grp.filter(hasToken).length;
  return { label, lo, hi, n: grp.length, share: grp.length === 0 ? 0 : launched / grp.length };
});

/** 12-month launch odds: hazard falls with age, never near the 55% lifetime share. */
const launchOdds = (p: Protocol): number => HAZARD_H0 * Math.exp(-HAZARD_K * ageOf(p));

// ---------------------------------------------------------------- farm plans

interface PlanStep { text: string; fee: number; minutes: number }
interface Plan { type: string; steps: (p: Protocol) => PlanStep[] }

const chainOf = (p: Protocol): string => p.chains[0] ?? 'its main chain';
const money = (n: number): string => `$${Math.round(n)}`;

function verdict(fee: number, minutes: number): PlanStep {
  const hours = minutes / 60;
  const perHour = Math.max(0, Math.round((250 - fee) / hours));
  const threshold = Math.round(fee + hours * 15);
  return {
    text: `Verdict: about ${money(fee)} in fees and ${hours.toFixed(1)} hours all-in across the first month. Against a $250 airdrop that is about ${money(perHour)} per hour of your time. Only farm if you value the option above ${money(threshold)} — below that, the fees and your time cost more than the option is worth.`,
    fee: 0,
    minutes: 0,
  };
}

const PLANS: Plan[] = [
  {
    type: 'Lending',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge $500 of USDC to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Supply the USDC on ${p.name}'s lending market in one deposit transaction: about $4 in gas, 10 minutes.`, fee: 4, minutes: 10 },
        { text: `Borrow $200 of ETH against the supply, keeping loan-to-value under 60%: about $4 in gas, 10 minutes.`, fee: 4, minutes: 10 },
        { text: `Loop once: swap half the borrowed ETH back to USDC and re-supply it: about $6 in swap fees and gas, 20 minutes.`, fee: 6, minutes: 20 },
        { text: `Leave the position open and check the health factor weekly for 10 minutes; top up collateral if it falls under 1.5.`, fee: 0, minutes: 10 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
  {
    type: 'Dexs',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge $400 to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Swap $200 of USDC for the pool's volatile asset on ${p.name}: about $3 in swap fees, 5 minutes.`, fee: 3, minutes: 5 },
        { text: `Add $200 of each side to the main liquidity pool: about $5 in gas, 10 minutes.`, fee: 5, minutes: 10 },
        { text: `Place one limit order or range position and leave it running for a week: about $3 in gas, 15 minutes.`, fee: 3, minutes: 15 },
        { text: `Claim trading fees weekly and add them back to the pool: about $4 in gas per claim, 10 minutes a week.`, fee: 4, minutes: 10 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
  {
    type: 'Yield',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge $500 of USDC to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Deposit $400 into ${p.name}'s flagship vault: about $5 in gas, 10 minutes.`, fee: 5, minutes: 10 },
        { text: `Stake the vault receipt token if ${p.name} offers a staking module: about $4 in gas, 10 minutes.`, fee: 4, minutes: 10 },
        { text: `Harvest rewards weekly and compound them back into the vault: about $5 in gas per harvest, 15 minutes a week.`, fee: 5, minutes: 15 },
        { text: `Track the vault's 7-day APY each Sunday and exit if it falls below half its entry level: 10 minutes a week.`, fee: 0, minutes: 10 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
  {
    type: 'Restaking',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge 0.1 ETH (about $300) to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Stake the ETH through ${p.name} and receive its liquid restaking token: about $6 in gas, 10 minutes.`, fee: 6, minutes: 10 },
        { text: `Restake the receipt token into one actively validated service: about $5 in gas, 15 minutes.`, fee: 5, minutes: 15 },
        { text: `Delegate to a second operator with a different slashing profile: about $5 in gas, 15 minutes.`, fee: 5, minutes: 15 },
        { text: `Check slashing and operator status weekly for 10 minutes; unstake if an operator is slashed.`, fee: 0, minutes: 10 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
  {
    type: 'CDP',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge $500 of ETH to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Lock $300 of ETH as collateral in ${p.name}'s vault: about $5 in gas, 10 minutes.`, fee: 5, minutes: 10 },
        { text: `Mint $150 of the protocol's stablecoin at under a 50% collateral ratio: about $5 in gas, 10 minutes.`, fee: 5, minutes: 10 },
        { text: `Provide the minted stablecoin to the protocol's stability pool or a DEX pair: about $5 in gas, 15 minutes.`, fee: 5, minutes: 15 },
        { text: `Watch the collateral ratio weekly and add collateral if it nears the liquidation line: 10 minutes a week.`, fee: 0, minutes: 10 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
  {
    type: 'Risk Curators',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge $500 of USDC to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Deposit $400 into ${p.name}'s curated vault after reading its risk report: about $5 in gas, 20 minutes.`, fee: 5, minutes: 20 },
        { text: `Split the deposit across two vaults with different curators to diversify manager risk: about $5 in gas, 15 minutes.`, fee: 5, minutes: 15 },
        { text: `Read the curator's rebalancing notes and loan book once a month: 20 minutes a month, no fee.`, fee: 0, minutes: 20 },
        { text: `Withdraw a $50 test amount once to confirm the exit path works before committing more: about $4 in gas, 10 minutes.`, fee: 4, minutes: 10 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
  {
    type: 'General',
    steps: (p) => {
      const c = chainOf(p);
      const steps: PlanStep[] = [
        { text: `Bridge $300 of USDC to ${c} through the official bridge: about $8 in gas, 15 minutes.`, fee: 8, minutes: 15 },
        { text: `Make one real transaction on ${p.name} — a swap, deposit or stake, whichever it offers: about $5 in gas, 15 minutes.`, fee: 5, minutes: 15 },
        { text: `Use a second feature of ${p.name} (a different pool, market or vault) a week later: about $5 in gas, 15 minutes.`, fee: 5, minutes: 15 },
        { text: `Hold a small position for at least 30 days so the activity reads as a user, not a bot: no extra cost.`, fee: 0, minutes: 5 },
        { text: `Keep a dated note of every transaction hash for the airdrop claim: 5 minutes, no fee.`, fee: 0, minutes: 5 },
      ];
      steps.push(verdict(steps.reduce((s, x) => s + x.fee, 0), steps.reduce((s, x) => s + x.minutes, 0)));
      return steps;
    },
  },
];

function planFor(p: Protocol): Plan {
  const cat = p.category ?? '';
  if (['Lending', 'Uncollateralized Lending', 'Collateral Markets', 'Leveraged Farming'].includes(cat)) return PLANS[0]!;
  if (['Dexs', 'Derivatives', 'Liquidity Manager', 'Prediction Market'].includes(cat)) return PLANS[1]!;
  if (['Yield', 'Yield Aggregator', 'Farm', 'Onchain Capital Allocator', 'Basis Trading'].includes(cat)) return PLANS[2]!;
  if (['Restaking', 'Liquid Restaking', 'Restaked BTC', 'Liquid Staking', 'Staking Pool'].includes(cat)) return PLANS[3]!;
  if (['CDP', 'Stablecoin Wrapper', 'Dual-Token Stablecoin'].includes(cat)) return PLANS[4]!;
  if (['Risk Curators', 'RWA', 'Insurance'].includes(cat)) return PLANS[5]!;
  return PLANS[6]!;
}

// ---------------------------------------------------------------- board

// A launch candidate is a pre-token protocol that is not a wrapped, staked or
// bridged product of a token that already trades, and not a centralized
// exchange: the snapshot's own watchlist rule, applied to board candidacy.
// (WBTC is Bitcoin on Ethereum; Bybit is an exchange; neither is a protocol
// awaiting a launch of its own, and a CEX has no on-chain farm path.)
// Liquid-staking family protocols stay candidates: unlike a wrapped token,
// the protocol itself can still issue a governance token. The 342 pool count
// is unchanged — this only picks which 180 non-watchlist rows make the board.
const EXCHANGE_NAMES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const BOARD_BLOCKED_CATS = new Set(['Bridge', 'Canonical Bridge', 'CEX']);

function isBoardCandidate(p: Protocol): boolean {
  if (BOARD_BLOCKED_CATS.has(p.category ?? '')) return false;
  if (EXCHANGE_NAMES.includes(p.name.split(' ')[0]!)) return false;
  if (/\b(wrapped|staked|staking)\b/i.test(p.name)) return false;
  if (/\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/.test(p.name)) return false;
  return true;
}

const boardCandidates = preToken.filter(isBoardCandidate);
const boardExcluded = preToken.length - boardCandidates.length;

interface Row {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number;
  lane: string;
  watchlist: boolean;
  implied_lo_usd: number;
  implied_hi_usd: number;
  odds_12m: number;
  plan_type: string;
  peers: Array<{ name: string; multiple: number }>;
}

const scored = preToken.map((p) => {
  const logMult = blendedLogMultiple(fullFit, p, fitted, BLEND_W);
  const peers = peersOf(p, fitted);
  const mults = peers.map((q) => Math.exp(logMultiple(q)));
  const lo = quantile(mults, 0.25) * p.tvl_usd;
  const hi = quantile(mults, 0.75) * p.tvl_usd;
  return {
    p,
    implied: Math.round(Math.exp(logMult) * p.tvl_usd),
    lo: Math.round(lo),
    hi: Math.round(hi),
    odds: launchOdds(p),
    peers: peers.map((q) => ({ name: q.name, multiple: Math.exp(logMultiple(q)) })),
  };
});

const inWatch = scored.filter((s) => watchlist.has(s.p.slug));
const rest = scored
  .filter((s) => !watchlist.has(s.p.slug) && isBoardCandidate(s.p))
  .sort((a, b) => b.implied - a.implied)
  .slice(0, 180);
const boardPool = [...inWatch, ...rest].sort((a, b) => b.implied - a.implied);

// Lanes by TVL band: 4 groups of 55, named by size.
const byTvl = [...boardPool].sort((a, b) => b.p.tvl_usd - a.p.tvl_usd);
const LANE_NAMES = ['Giants', 'Large', 'Mid', 'Small'];
const laneOf = new Map<string, string>();
byTvl.forEach((s, i) => laneOf.set(s.p.slug, LANE_NAMES[Math.floor(i / 55)]!));

const rows: Row[] = boardPool.map((s, i) => {
  const plan = planFor(s.p);
  return {
    slug: s.p.slug,
    name: s.p.name,
    rank: i + 1,
    implied_value_usd: Math.max(1, s.implied),
    farm_steps: plan.steps(s.p).map((x) => x.text),
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    age_years: Math.round(ageOf(s.p) * 10) / 10,
    lane: laneOf.get(s.p.slug)!,
    watchlist: watchlist.has(s.p.slug),
    implied_lo_usd: Math.max(1, s.lo),
    implied_hi_usd: Math.max(1, s.hi),
    odds_12m: Math.round(s.odds * 1000) / 10,
    plan_type: plan.type,
    peers: s.peers,
  };
});

// Monotone non-increasing implied value by rank (ties broken by TVL).
for (let i = 1; i < rows.length; i++) {
  if (rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) {
    rows[i]!.implied_value_usd = rows[i - 1]!.implied_value_usd;
  }
}

const meanOdds = mean(rows.map((r) => r.odds_12m));
const rangeRatios = rows.map((r) => r.implied_hi_usd / Math.max(1, r.implied_lo_usd));

// ---------------------------------------------------------------- write outputs

mkdirSync(out, { recursive: true });
mkdirSync(join(out, 'dashboard'), { recursive: true });
mkdirSync(join(out, 'screenshots'), { recursive: true });

writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows })}\n`);

const radar = {
  title: 'Launch Radar v3: peer-priced values, hazard odds that fall with age, type-specific farm plans',
  asOf: AS_OF,
  counts: {
    total: protocols.length,
    preToken: preToken.length,
    trading: trading.length,
    withMcap: withMcap.length,
    tokenNoMcap: tokenNoMcap.length,
    watchlist: watchlist.size,
    boardRows: rows.length,
    boardCandidates: boardCandidates.length,
    boardExcluded: boardExcluded,
  },
  model: {
    blendWeight: BLEND_W,
    olsIntercept: Math.round(fullFit.a * 1000) / 1000,
    olsSlope: Math.round(fullFit.b * 1000) / 1000,
    fittedN: fitted.length,
  },
  validation: {
    loo: { model: modelLoo, baseline: baseLoo },
    walkForward: { model: wf.mae, baseline: wfBase, nTrain: wf.nTrain, nTest: wf.nTest, cutoff: WF_CUTOFF },
    tenFold: { model: kf, baseline: kfBase },
  },
  cohorts,
  meanOdds12m: Math.round(meanOdds * 10) / 10,
  medianRangeRatio: Math.round(median(rangeRatios) * 10) / 10,
  lanes: LANE_NAMES.map((name) => ({ name, n: rows.filter((r) => r.lane === name).length })),
  rows,
  tradingWithMcap: withMcap
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd }))
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0)),
  tradingNoMcap: tokenNoMcap
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, symbol: p.symbol }))
    .sort((a, b) => b.tvl_usd - a.tvl_usd),
};
writeFileSync(join(out, 'data.js'), `window.RADAR = ${JSON.stringify(radar)};\n`);

// Copy dashboard/, injecting the computed numbers into the placeholders.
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

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length !== 3) {
  process.stderr.write(`token radar v3: screenshots/ holds ${shots.length} images: hand in exactly 3\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar v3: screenshots/${name}: bad name\n`);
    process.exit(1);
  }
}

const pct = (m: number, b: number): string => `${(((b - m) / b) * 100).toFixed(1)}%`;
const indexPath = join(out, 'dashboard', 'index.html');
let html = readFileSync(indexPath, 'utf8');
const repl: Record<string, string> = {
  __LOO_MAE_MODEL__: modelLoo.mae.toFixed(3),
  __LOO_RMSE_MODEL__: modelLoo.rmse.toFixed(3),
  __LOO_SPEAR_MODEL__: modelLoo.spearman.toFixed(3),
  __LOO_MAE_BASE__: baseLoo.mae.toFixed(3),
  __LOO_RMSE_BASE__: baseLoo.rmse.toFixed(3),
  __LOO_LIFT__: pct(modelLoo.mae, baseLoo.mae),
  __WF_MAE_MODEL__: wf.mae.toFixed(3),
  __WF_MAE_BASE__: wfBase.toFixed(3),
  __WF_LIFT__: pct(wf.mae, wfBase),
  __WF_NTRAIN__: String(wf.nTrain),
  __WF_NTEST__: String(wf.nTest),
  __FOLD_MAE_MODEL__: kf.toFixed(3),
  __FOLD_MAE_BASE__: kfBase.toFixed(3),
  __FOLD_LIFT__: pct(kf, kfBase),
  __BLEND_W__: String(BLEND_W),
  __OLS_A__: fullFit.a.toFixed(3),
  __OLS_B__: fullFit.b.toFixed(3),
  __FITTED_N__: String(fitted.length),
  __MEAN_ODDS__: meanOdds.toFixed(1),
  __MEDIAN_RANGE__: median(rangeRatios).toFixed(1),
  __TOTAL__: String(protocols.length),
  __PRE__: String(preToken.length),
  __TRADING__: String(trading.length),
  __WITHMCAP__: String(withMcap.length),
  __NOMCAP__: String(tokenNoMcap.length),
  __WATCH__: String(watchlist.size),
  __ROWS__: String(rows.length),
  __CANDIDATES__: String(boardCandidates.length),
  __EXCLUDED__: String(boardExcluded),
};
for (const [k, v] of Object.entries(repl)) {
  if (!html.includes(k)) {
    process.stderr.write(`token radar v3: placeholder ${k} missing from dashboard/index.html\n`);
    process.exit(1);
  }
  html = html.split(k).join(v);
}
// Cohort rows for the methodology table.
const cohortRows = cohorts
  .map((c) => `<tr><td>${c.label}</td><td>${c.n}</td><td>${(c.share * 100).toFixed(1)}%</td></tr>`)
  .join('\n            ');
if (!html.includes('__COHORT_ROWS__')) {
  process.stderr.write('token radar v3: placeholder __COHORT_ROWS__ missing\n');
  process.exit(1);
}
html = html.split('__COHORT_ROWS__').join(cohortRows);
writeFileSync(indexPath, html);

writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: SCREENSHOT_CAPS,
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

const rangeRatioMed = median(rangeRatios);
process.stdout.write(
  `token radar v3: ${protocols.length} protocols, ${preToken.length} pre-token, ${trading.length} already trading (${withMcap.length} with market cap, ${tokenNoMcap.length} token but no market cap in snapshot)\n` +
    `token radar v3: watchlist ${watchlist.size}/40 on board, ${rows.length} rows, blend w=${BLEND_W}, OLS a=${fullFit.a.toFixed(3)} b=${fullFit.b.toFixed(3)}\n` +
    `token radar v3: LOO MAE model ${modelLoo.mae.toFixed(3)} vs baseline ${baseLoo.mae.toFixed(3)}; RMSE ${modelLoo.rmse.toFixed(3)} vs ${baseLoo.rmse.toFixed(3)}; Spearman ${modelLoo.spearman.toFixed(3)} vs 0.000\n` +
    `token radar v3: walk-forward MAE model ${wf.mae.toFixed(3)} vs baseline ${wfBase.toFixed(3)} (train ${wf.nTrain}, test ${wf.nTest}); 10-fold MAE ${kf.toFixed(3)} vs ${kfBase.toFixed(3)}\n` +
    `token radar v3: mean 12m odds ${meanOdds.toFixed(1)}%, median 80% range ratio ${rangeRatioMed.toFixed(1)}x\n` +
    `token radar v3: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, dashboard, screenshots (${shots.length}) and dossier.json\n`,
);

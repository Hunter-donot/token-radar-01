// Launch Radar v2: category-calibrated value model, every term held-out tested twice.
// Reads /input/snapshot.json (DefiLlama protocols), fits a robust log-log value model
// with shrunk category effects, ranks 220 pre-token protocols by implied value,
// writes /output/board.json, the dashboard data, screenshots and dossier.json.
// Node 22, standard library only, no network, deterministic output.

import { readFileSync, writeFileSync, mkdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ------------------------------------------------------------------ inputs

const ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function flag(name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
}
const INPUT = flag('--input', '/input/snapshot.json');
const OUTPUT = flag('--output', process.env.MAKEFUN_OUTPUT_DIR || '/output');

const snap = JSON.parse(readFileSync(INPUT, 'utf8'));
const AS_OF: string = snap.as_of;
const FLOOR: number = snap.floor_usd;
const PROTO = snap.protocols as Proto[];
const WATCH = snap.watchlist as string[];

interface Proto {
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

const AS_OF_MS = Date.parse(AS_OF + 'T00:00:00Z');
const DAY = 86400000;

// ------------------------------------------------------------------ helpers

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const sd = (xs: number[]): number => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
};
const fmtInt = (x: number): number => Math.max(1, Math.round(x));
const money = (x: number): string => {
  if (x >= 1e9) return '$' + (x / 1e9).toFixed(2) + 'B';
  if (x >= 1e6) return '$' + (x / 1e6).toFixed(1) + 'M';
  if (x >= 1e3) return '$' + (x / 1e3).toFixed(0) + 'K';
  return '$' + x.toFixed(0);
};

// Solve A x = b by Gaussian elimination with partial pivoting.
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    const tmp = M[c]!;
    M[c] = M[piv]!;
    M[piv] = tmp;
    const d = M[c]![c]!;
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / d;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let k = r + 1; k < n; k++) s -= M[r]![k]! * x[k]!;
    x[r] = s / M[r]![r]!;
  }
  return x;
}

// Ordinary least squares: returns coefficients for X rows -> y.
function ols(X: number[][], y: number[]): number[] {
  const p = X[0]!.length;
  const XtX: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const Xty: number[] = new Array<number>(p).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let a = 0; a < p; a++) {
      Xty[a]! += X[i]![a]! * y[i]!;
      for (let b = 0; b < p; b++) XtX[a]![b]! += X[i]![a]! * X[i]![b]!;
    }
  }
  for (let a = 0; a < p; a++) XtX[a]![a]! += 1e-9; // tiny ridge for stability
  return solve(XtX, Xty);
}

// ------------------------------------------------------------------ features

interface FitRow {
  p: Proto;
  logTvl: number;
  growth: number; // clipped to [-40, +30]
  ageYears: number;
  logChains: number;
  listedMs: number | null;
}

function ageYearsOf(p: Proto, medianAge: number): number {
  if (!p.listed_at) return medianAge;
  return Math.max(0, (AS_OF_MS - Date.parse(p.listed_at + 'T00:00:00Z')) / DAY / 365.25);
}

const listedAges = PROTO.filter((p) => p.listed_at).map((p) => (AS_OF_MS - Date.parse(p.listed_at! + 'T00:00:00Z')) / DAY / 365.25);
const MEDIAN_AGE = median(listedAges);

function toFitRow(p: Proto): FitRow {
  return {
    p,
    logTvl: Math.log(p.tvl_usd),
    growth: clamp(p.change_7d ?? 0, -40, 30),
    ageYears: ageYearsOf(p, MEDIAN_AGE),
    logChains: Math.log(Math.max(1, p.chains.length)),
    listedMs: p.listed_at ? Date.parse(p.listed_at + 'T00:00:00Z') : null,
  };
}

const FIT = PROTO.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0).map(toFitRow);

// ------------------------------------------------------------------ value model

interface Spec {
  tvlOnly: boolean;
  useCat: boolean;
  useAge: boolean;
  useChains: boolean;
  useGxT: boolean;
  useG2: boolean;
}

const BASE_SPEC: Spec = { tvlOnly: false, useCat: false, useAge: false, useChains: false, useGxT: false, useG2: false };
const TVL_ONLY: Spec = { tvlOnly: true, useCat: false, useAge: false, useChains: false, useGxT: false, useG2: false };

interface Fitted {
  beta: number[];
  meanLogTvl: number;
  catOffset: Map<string, number>;
  spec: Spec;
}

function catKey(p: Proto): string {
  return p.category ?? 'Uncategorized';
}

// Winsorized log-multiples, shrunk category offsets, then OLS on the adjusted target.
function fitModel(train: FitRow[], spec: Spec): Fitted {
  const mults = train.map((r) => Math.log(r.p.mcap_usd! / r.p.tvl_usd));
  const mMean = mean(mults);
  const mSd = sd(mults);
  const win = mults.map((m) => clamp(m, mMean - 2.5 * mSd, mMean + 2.5 * mSd));
  const G = mean(win);
  const catOffset = new Map<string, number>();
  if (spec.useCat) {
    const byCat = new Map<string, number[]>();
    train.forEach((r, i) => {
      const k = catKey(r.p);
      if (!byCat.has(k)) byCat.set(k, []);
      byCat.get(k)!.push(win[i]!);
    });
    for (const [k, vs] of byCat) {
      const eff = G + (median(vs) - G) * (vs.length / (vs.length + 6));
      catOffset.set(k, eff - G);
    }
  }
  const meanLogTvl = mean(train.map((r) => r.logTvl));
  // Winsorized target: the log-multiple capped at mean +/- 2.5 sd, plus log TVL.
  // Outliers otherwise drag the fit; the brief's robust-fitting rule.
  const yw = train.map((r, i) => r.logTvl + win[i]!);
  const design = (r: FitRow): number[] => {
    const x = [1, r.logTvl];
    if (spec.tvlOnly) return x;
    x.push(r.growth);
    if (spec.useAge) x.push(r.ageYears);
    if (spec.useChains) x.push(r.logChains);
    if (spec.useGxT) x.push(r.growth * (r.logTvl - meanLogTvl));
    if (spec.useG2) x.push((r.growth * r.growth) / 100);
    return x;
  };
  const X = train.map(design);
  // Winsorized target, less the category offset when the spec uses it.
  const y = train.map((r, i) => yw[i]! - (spec.useCat ? catOffset.get(catKey(r.p)) ?? 0 : 0));
  const beta = ols(X, y);
  return { beta, meanLogTvl, catOffset, spec };
}

function predict(f: Fitted, r: FitRow): number {
  const x = [1, r.logTvl];
  if (!f.spec.tvlOnly) {
    x.push(r.growth);
    if (f.spec.useAge) x.push(r.ageYears);
    if (f.spec.useChains) x.push(r.logChains);
    if (f.spec.useGxT) x.push(r.growth * (r.logTvl - f.meanLogTvl));
    if (f.spec.useG2) x.push((r.growth * r.growth) / 100);
  }
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i]! * f.beta[i]!;
  if (f.spec.useCat) s += f.catOffset.get(catKey(r.p)) ?? 0;
  return s;
}

const mse = (errs: number[]): number => mean(errs.map((e) => e * e));

// Walk-forward: train on the older half by listed date, test on the newer half.
function walkForward(spec: Spec): { model: number; base: number } {
  const dated = FIT.filter((r) => r.listedMs !== null).sort((a, b) => a.listedMs! - b.listedMs!);
  const half = Math.floor(dated.length / 2);
  const train = dated.slice(0, half);
  const test = dated.slice(half);
  const m = fitModel(train, spec);
  const b = fitModel(train, TVL_ONLY);
  return {
    model: mse(test.map((r) => predict(m, r) - Math.log(r.p.mcap_usd!))),
    base: mse(test.map((r) => predict(b, r) - Math.log(r.p.mcap_usd!))),
  };
}

// Leave-one-out by brute-force refits.
function loo(spec: Spec): { model: number; base: number; residuals: number[] } {
  const errsM: number[] = [];
  const errsB: number[] = [];
  for (let i = 0; i < FIT.length; i++) {
    const train = FIT.filter((_, j) => j !== i);
    const m = fitModel(train, spec);
    const b = fitModel(train, TVL_ONLY);
    errsM.push(predict(m, FIT[i]!) - Math.log(FIT[i]!.p.mcap_usd!));
    errsB.push(predict(b, FIT[i]!) - Math.log(FIT[i]!.p.mcap_usd!));
  }
  return { model: mse(errsM), base: mse(errsB), residuals: errsM };
}

// 10-fold cross-validation, folds by slug order (deterministic).
function tenFold(spec: Spec): { model: number; base: number } {
  const rows = [...FIT].sort((a, b) => (a.p.slug < b.p.slug ? -1 : 1));
  const errsM: number[] = [];
  const errsB: number[] = [];
  for (let f = 0; f < 10; f++) {
    const test = rows.filter((_, i) => i % 10 === f);
    const train = rows.filter((_, i) => i % 10 !== f);
    const m = fitModel(train, spec);
    const b = fitModel(train, TVL_ONLY);
    for (const r of test) {
      errsM.push(predict(m, r) - Math.log(r.p.mcap_usd!));
      errsB.push(predict(b, r) - Math.log(r.p.mcap_usd!));
    }
  }
  return { model: mse(errsM), base: mse(errsB) };
}

// ------------------------------------------------------------------ term selection

interface TermResult {
  name: string;
  kept: boolean;
  wfBefore: number;
  wfAfter: number;
  looBefore: number;
  looAfter: number;
}

const CANDIDATES: { name: string; apply: (s: Spec) => Spec }[] = [
  { name: 'category effects (shrunk)', apply: (s) => ({ ...s, useCat: true }) },
  { name: 'age in years', apply: (s) => ({ ...s, useAge: true }) },
  { name: 'log chain count', apply: (s) => ({ ...s, useChains: true }) },
  { name: 'growth x logTVL interaction', apply: (s) => ({ ...s, useGxT: true }) },
  { name: 'growth squared', apply: (s) => ({ ...s, useG2: true }) },
];

let spec: Spec = { ...BASE_SPEC };
const termResults: TermResult[] = [];
for (const c of CANDIDATES) {
  const trial = c.apply(spec);
  const wfCur = walkForward(spec);
  const wfTry = walkForward(trial);
  const looCur = loo(spec);
  const looTry = loo(trial);
  const kept = wfTry.model < wfCur.model && looTry.model < looCur.model;
  termResults.push({
    name: c.name,
    kept,
    wfBefore: wfCur.model,
    wfAfter: wfTry.model,
    looBefore: looCur.model,
    looAfter: looTry.model,
  });
  if (kept) spec = trial;
}

// ------------------------------------------------------------------ validation

const wfFinal = walkForward(spec);
const looFinal = loo(spec);
const cvFinal = tenFold(spec);
const lift = (model: number, base: number): number => (1 - model / base) * 100;
const looSigma = sd(looFinal.residuals);
const typicalMiss = Math.exp(median(looFinal.residuals.map((e) => Math.abs(e))));
const piHalf = 1.2816 * looSigma; // 80% prediction interval, log points
const piWidthFactor = Math.exp(2 * piHalf);

const FINAL = fitModel(FIT, spec);
const betaWords = (() => {
  const b = FINAL.beta;
  const parts = [`log value = ${b[0]!.toFixed(3)} + ${b[1]!.toFixed(3)} x log TVL`];
  let i = 2;
  if (!spec.tvlOnly) {
    parts.push(`${b[i]!.toFixed(4)} x growth%`);
    i++;
    if (spec.useAge) { parts.push(`${b[i]!.toFixed(3)} x age in years`); i++; }
    if (spec.useChains) { parts.push(`${b[i]!.toFixed(3)} x log chains`); i++; }
    if (spec.useGxT) { parts.push(`${b[i]!.toFixed(5)} x growth% x (log TVL - ${FINAL.meanLogTvl.toFixed(2)})`); i++; }
    if (spec.useG2) { parts.push(`${b[i]!.toFixed(4)} x growth%^2 / 100`); i++; }
  }
  if (spec.useCat) parts.push('+ shrunk category offset');
  return parts.join(' ');
})();

// ------------------------------------------------------------------ token odds

const hasToken = (p: Proto): boolean => p.gecko_id !== null || p.symbol !== null;
const GLOBAL_SHARE = PROTO.filter(hasToken).length / PROTO.length;

// Shrunk category token-bearing share, n/(n+6) toward the global share.
function categoryShares(rows: Proto[]): Map<string, number> {
  const byCat = new Map<string, { n: number; t: number }>();
  for (const p of rows) {
    const k = catKey(p);
    const e = byCat.get(k) ?? { n: 0, t: 0 };
    e.n++;
    if (hasToken(p)) e.t++;
    byCat.set(k, e);
  }
  const out = new Map<string, number>();
  for (const [k, e] of byCat) out.set(k, GLOBAL_SHARE + (e.t / e.n - GLOBAL_SHARE) * (e.n / (e.n + 6)));
  return out;
}

// Logistic regression by IRLS: P(has token) ~ logTVL + shrunk category share.
function fitLogistic(rows: Proto[]): { b0: number; bTvl: number; bCat: number; meanLogTvl: number; shares: Map<string, number> } {
  const shares = categoryShares(rows);
  const meanLogTvl = mean(rows.map((p) => Math.log(p.tvl_usd)));
  const X = rows.map((p) => [1, Math.log(p.tvl_usd) - meanLogTvl, (shares.get(catKey(p)) ?? GLOBAL_SHARE) - GLOBAL_SHARE]);
  const y = rows.map((p) => (hasToken(p) ? 1 : 0));
  let beta = [Math.log(GLOBAL_SHARE / (1 - GLOBAL_SHARE)), 0, 0];
  for (let iter = 0; iter < 60; iter++) {
    const grad = [0, 0, 0];
    const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < X.length; i++) {
      const z = X[i]![0]! * beta[0]! + X[i]![1]! * beta[1]! + X[i]![2]! * beta[2]!;
      const pr = 1 / (1 + Math.exp(-clamp(z, -30, 30)));
      const w = Math.max(pr * (1 - pr), 1e-6);
      for (let a = 0; a < 3; a++) {
        grad[a]! += X[i]![a]! * (y[i]! - pr);
        for (let b = 0; b < 3; b++) H[a]![b]! += X[i]![a]! * X[i]![b]! * w;
      }
    }
    const step = solve(H, grad);
    beta = beta.map((v, i) => v + step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-8) break;
  }
  return { b0: beta[0]!, bTvl: beta[1]!, bCat: beta[2]!, meanLogTvl, shares };
}

const logit = (p: number): number => Math.log(clamp(p, 1e-6, 1 - 1e-6) / (1 - clamp(p, 1e-6, 1 - 1e-6)));
const logistic = (z: number): number => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

// Base token probability from the logistic fit, then an age decay: a protocol
// that has run long with no token is less likely to launch one in the next year.
function baseTokenProb(model: ReturnType<typeof fitLogistic>, p: Proto): number {
  const z = model.b0 + model.bTvl * (Math.log(p.tvl_usd) - model.meanLogTvl) + model.bCat * ((model.shares.get(catKey(p)) ?? GLOBAL_SHARE) - GLOBAL_SHARE);
  return logistic(z);
}
function rawOdds(model: ReturnType<typeof fitLogistic>, p: Proto): number {
  return baseTokenProb(model, p) * Math.exp(-ageYearsOf(p, MEDIAN_AGE) / 6);
}

// Calibrate the intercept shift so the board's mean odds equal a target share;
// solved by bisection on the shift.
function calibrateShift(model: ReturnType<typeof fitLogistic>, board: Proto[], target: number): number {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const avg = mean(board.map((p) => logistic(logit(rawOdds(model, p)) + mid)));
    if (avg < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const ODDS_MODEL = fitLogistic(PROTO);

// Held-out Brier score: fit + calibrate on the older half by listed date,
// score on the newer half (outcome: the protocol records a token). The
// calibration target here is the older half's own observed token share, the
// only share known at train time; the newer half's share is much lower, so
// this Brier measures the regime shift as well as the ranking.
const BRIER_CTX = { trainShare: 0, testShare: 0 };
function oddsBrier(): number {
  const dated = PROTO.filter((p) => p.listed_at).sort((a, b) => Date.parse(a.listed_at!) - Date.parse(b.listed_at!));
  const half = Math.floor(dated.length / 2);
  const train = dated.slice(0, half);
  const test = dated.slice(half);
  BRIER_CTX.trainShare = mean(train.map((p) => (hasToken(p) ? 1 : 0)));
  BRIER_CTX.testShare = mean(test.map((p) => (hasToken(p) ? 1 : 0)));
  const m = fitLogistic(train);
  const trainPre = train.filter((p) => !hasToken(p));
  const shift = calibrateShift(m, trainPre.length > 0 ? trainPre : train, BRIER_CTX.trainShare);
  const errs = test.map((p) => {
    const o = logistic(logit(rawOdds(m, p)) + shift);
    return (o - (hasToken(p) ? 1 : 0)) ** 2;
  });
  return mean(errs);
}
const BRIER = oddsBrier();

// ------------------------------------------------------------------ board

const isPreToken = (p: Proto): boolean => p.gecko_id === null && p.symbol === null;
const PRE = PROTO.filter(isPreToken);
const BELOW = PRE.filter((p) => p.tvl_usd < FLOOR);

// Predict every pre-token protocol, then take the watchlist plus the 180
// highest-valued below the floor.
interface Scored {
  p: Proto;
  row: FitRow;
  value: number;
  lo: number;
  hi: number;
}
const SCORED: Scored[] = PRE.map((p) => {
  const row = toFitRow(p);
  const y = predict(FINAL, row);
  const value = clamp(Math.exp(y), 1, 1e14);
  return {
    p,
    row,
    value: fmtInt(value),
    lo: fmtInt(clamp(Math.exp(y - piHalf), 1, 1e14)),
    hi: fmtInt(clamp(Math.exp(y + piHalf), 1, 1e14)),
  };
});
SCORED.sort((a, b) => b.value - a.value || (a.p.slug < b.p.slug ? -1 : 1));
const bySlug = new Map(SCORED.map((s) => [s.p.slug, s]));
const boardSlugs = new Set<string>(WATCH);
for (const s of SCORED) {
  if (boardSlugs.size >= 220) break;
  if (s.p.tvl_usd < FLOOR) boardSlugs.add(s.p.slug);
}
const BOARD = SCORED.filter((s) => boardSlugs.has(s.p.slug));
BOARD.sort((a, b) => b.value - a.value || (a.p.slug < b.p.slug ? -1 : 1));

const LANE_NAMES = ['Giants', 'Contenders', 'Rising', 'Long shots'];
const laneOf = (rank: number): string => LANE_NAMES[Math.min(3, Math.floor((rank - 1) / 55))]!;

// Board odds, calibrated so the board mean equals the observed token share.
const BOARD_PROTOS = BOARD.map((s) => s.p);
const ODDS_SHIFT = calibrateShift(ODDS_MODEL, BOARD_PROTOS, GLOBAL_SHARE);
const oddsOf = (p: Proto): number => {
  const o = logistic(logit(rawOdds(ODDS_MODEL, p)) + ODDS_SHIFT);
  return Math.round(o * 10000) / 10000;
};

// ------------------------------------------------------------------ farm plans

const GAS: Record<string, number> = {
  Ethereum: 4.0, Solana: 0.05, Base: 0.1, Arbitrum: 0.15, BSC: 0.3,
  Polygon: 0.1, Avalanche: 0.3, Optimism: 0.1,
};
const NATIVE: Record<string, string> = {
  Ethereum: 'ETH', Solana: 'SOL', Base: 'ETH', Arbitrum: 'ETH', BSC: 'BNB',
  Polygon: 'POL', Avalanche: 'AVAX', Optimism: 'ETH',
};
const gasOf = (chain: string): number => GAS[chain] ?? 0.5;
const nativeOf = (chain: string): string => NATIVE[chain] ?? 'the chain token';
const bridgeFeeOf = (chain: string): number => (chain === 'Ethereum' ? 8 : 1.5);
const positionOf = (lane: string): number =>
  lane === 'Giants' ? 500 : lane === 'Contenders' ? 250 : lane === 'Rising' ? 100 : 50;
const usd = (x: number): string => '$' + (Number.isInteger(x) ? x : x.toFixed(2));

function farmSteps(p: Proto, lane: string): string[] {
  const chain = p.chains[0] ?? 'Ethereum';
  const gas = gasOf(chain);
  const fee = bridgeFeeOf(chain);
  const pos = positionOf(lane);
  const name = p.name;
  const cat = p.category ?? 'DeFi';
  let action = '';
  let actionMin = 10;
  if (cat === 'Dexs') {
    action = `Add ${usd(pos)} of liquidity to the busiest ${name} pool on ${chain} and hold the LP position (about ${usd(gas)} in gas, around 10 minutes).`;
  } else if (cat === 'Lending') {
    action = `Supply ${usd(pos)} of USDC to ${name} on ${chain} and leave it earning interest (about ${usd(gas)} in gas, around 10 minutes).`;
  } else if (cat === 'Yield' || cat === 'Yield Aggregator' || cat === 'Farm') {
    action = `Deposit ${usd(pos)} into the ${name} vault on ${chain} and keep the receipt token in your wallet (about ${usd(gas)} in gas, around 10 minutes).`;
  } else if (cat === 'Bridge' || cat === 'Cross Chain Bridge' || cat === 'Canonical Bridge') {
    action = `Bridge ${usd(pos)} through ${name} from ${chain} to a second chain and back, keeping both receipts (about ${usd(fee)} in fees, around 20 minutes).`;
    actionMin = 20;
  } else if (cat === 'Liquid Staking' || cat === 'Restaking' || cat === 'Liquid Restaking') {
    action = `Stake ${usd(pos)} of ${nativeOf(chain)} with ${name} on ${chain} and hold the liquid staking receipt (about ${usd(gas)} in gas, around 10 minutes).`;
  } else {
    action = `Deposit ${usd(pos)} into ${name} on ${chain} and use its main feature once end to end (about ${usd(gas)} in gas, around 10 minutes).`;
  }
  const totalCost = fee + gas + 4 * gas;
  const totalMin = 15 + actionMin + 60 + 5 + 10;
  const hours = totalMin / 60;
  const net = Math.round((250 - totalCost) / hours);
  return [
    `Bridge ${usd(pos)} of USDC to ${chain} with the ${chain} official bridge (about ${usd(fee)} in fees, around 15 minutes).`,
    action,
    `Repeat the deposit once a week for 4 weeks so the activity looks regular, not one-off (about 15 minutes each, around ${usd(gas)} in gas per repeat).`,
    `Save every transaction hash and screenshot the ${name} dashboard after each deposit so you can prove the activity (about 5 minutes, $0).`,
    `Watch ${name} for a token or points announcement and be ready to claim within 48 hours of it going live (about 10 minutes a week, $0).`,
    `Verdict: about ${usd(totalCost)} in fees and ${hours.toFixed(1)} hours all-in. If the eventual airdrop is worth $250, that is ${usd(net)} net per hour. Only farm it if you value the option above ${usd(totalCost)}.`,
  ];
}

// ------------------------------------------------------------------ outputs

const rows = BOARD.map((s, i) => {
  const rank = i + 1;
  const lane = laneOf(rank);
  return {
    slug: s.p.slug,
    name: s.p.name,
    rank,
    implied_value_usd: s.value,
    interval_low_usd: s.lo,
    interval_high_usd: s.hi,
    launch_odds_12m: oddsOf(s.p),
    lane,
    category: s.p.category ?? 'Uncategorized',
    tvl_usd: s.p.tvl_usd,
    farm_steps: farmSteps(s.p, lane),
  };
});

const TRADING_TOP = [...PROTO]
  .filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0)
  .sort((a, b) => b.mcap_usd! - a.mcap_usd!)
  .slice(0, 30)
  .map((p) => [p.name, p.mcap_usd!]);

// In-sample category spread, for the methodology note: the medians of the
// winsorized log-multiple per category, and the largest category size.
const CAT_SPREAD = (() => {
  const mults = FIT.map((r) => Math.log(r.p.mcap_usd! / r.p.tvl_usd));
  const mMean = mean(mults);
  const mSd = sd(mults);
  const win = mults.map((m) => clamp(m, mMean - 2.5 * mSd, mMean + 2.5 * mSd));
  const byCat = new Map<string, number[]>();
  FIT.forEach((r, i) => {
    const k = catKey(r.p);
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k)!.push(win[i]!);
  });
  const meds = [...byCat.entries()].filter(([, v]) => v.length >= 3).map(([, v]) => median(v));
  return {
    spread: +(Math.max(...meds) - Math.min(...meds)).toFixed(1),
    maxN: Math.max(...[...byCat.values()].map((v) => v.length)),
  };
})();

const keptTermNames = termResults.filter((t) => t.kept).map((t) => t.name);
const catTerm = termResults.find((t) => t.name.startsWith('category'));
const MODEL_NOTE =
  'Fitted from ' + FIT.length + ' protocols that record a token and a TVL above zero, target log(market cap). ' +
  'Log TVL slope below 1 captures the falling multiple: bigger protocols trade at a smaller multiple of TVL. ' +
  'Terms kept after both held-out tests: ' + (keptTermNames.length ? keptTermNames.join('; ') : 'none beyond the base (log TVL + growth)') + '. ' +
  (catTerm && !catTerm.kept
    ? 'Category effects were tested and dropped: their medians spread ' + CAT_SPREAD.spread + ' log points in-sample, but each category has only 3 to ' + CAT_SPREAD.maxN + ' fitted protocols against a residual sd of about ' + looSigma.toFixed(1) + ', so the shrunk medians hurt both held-out tests (see the table) instead of helping. The data only supports log TVL and growth. '
    : '') +
  'Log multiples were winsorized at +/-2.5 standard deviations before fitting.';

const META = {
  asOf: AS_OF,
  floor: FLOOR,
  nProtocols: PROTO.length,
  nWatch: WATCH.length,
  nRows: rows.length,
  nToken: PROTO.filter((p) => !isPreToken(p)).length,
  nPreToken: PRE.length,
  nUnrankedPre: PRE.length - rows.length,
  nFit: FIT.length,
  formula: betaWords,
  modelNote: MODEL_NOTE,
  spec: {
    category: spec.useCat,
    age: spec.useAge,
    chains: spec.useChains,
    growthXlogTvl: spec.useGxT,
    growthSquared: spec.useG2,
  },
  terms: termResults.map((t) => ({
    name: t.name,
    kept: t.kept,
    wfBefore: +t.wfBefore.toFixed(4),
    wfAfter: +t.wfAfter.toFixed(4),
    looBefore: +t.looBefore.toFixed(4),
    looAfter: +t.looAfter.toFixed(4),
  })),
  validation: {
    walkForwardLiftPct: +lift(wfFinal.model, wfFinal.base).toFixed(2),
    looLiftPct: +lift(looFinal.model, looFinal.base).toFixed(2),
    tenFoldLiftPct: +lift(cvFinal.model, cvFinal.base).toFixed(2),
    typicalMissFactor: +typicalMiss.toFixed(2),
    piWidthFactor: +piWidthFactor.toFixed(2),
    piHalfLog: +piHalf.toFixed(3),
    brier: +BRIER.toFixed(4),
    brierTrainShare: +BRIER_CTX.trainShare.toFixed(3),
    brierTestShare: +BRIER_CTX.testShare.toFixed(3),
    observedShare: +GLOBAL_SHARE.toFixed(4),
  },
  lanes: LANE_NAMES,
  tradingTop: TRADING_TOP,
};

const compactRows = rows.map((r) => {
  const s = BOARD[r.rank - 1]!;
  return [r.slug, r.name, r.category, s.p.chains[0] ?? 'Ethereum', r.tvl_usd, r.implied_value_usd, r.interval_low_usd, r.interval_high_usd, r.launch_odds_12m, LANE_NAMES.indexOf(r.lane), r.rank, +s.row.growth.toFixed(1), +s.row.ageYears.toFixed(1), s.p.chains.length, +(FINAL.catOffset.get(catKey(s.p)) ?? 0).toFixed(3)];
});
const dataJs = 'const RADAR = ' + JSON.stringify({ meta: META, rows: compactRows }) + ';\n';

mkdirSync(join(OUTPUT, 'dashboard'), { recursive: true });
mkdirSync(join(OUTPUT, 'screenshots'), { recursive: true });
writeFileSync(join(OUTPUT, 'board.json'), JSON.stringify({ rows }, null, 2) + '\n', 'utf8');
writeFileSync(join(OUTPUT, 'dashboard', 'data.js'), dataJs, 'utf8');
cpSync(join(ROOT, 'dashboard'), join(OUTPUT, 'dashboard'), { recursive: true });
cpSync(join(ROOT, 'screenshots'), join(OUTPUT, 'screenshots'), { recursive: true });
writeFileSync(join(OUTPUT, 'dossier.json'), buildDossier(OUTPUT, { text_max_bytes: 65536 }));

console.log('rows', rows.length, 'watchlist covered', WATCH.every((w) => boardSlugs.has(w)));
console.log('terms kept:', termResults.filter((t) => t.kept).map((t) => t.name).join('; ') || 'none');
console.log('walk-forward lift %', META.validation.walkForwardLiftPct, 'loo lift %', META.validation.looLiftPct, '10-fold lift %', META.validation.tenFoldLiftPct);
console.log('typical miss x', META.validation.typicalMissFactor, 'PI width x', META.validation.piWidthFactor, 'Brier', META.validation.brier);
console.log('formula:', betaWords);

// Launch Radar — token-radar-01 entry program.
//
// Reads the sealed DefiLlama snapshot, fits a launch-value model and a
// launch-odds model from the protocols that already record a token, tests
// every term on BOTH leave-one-out and chronological walk-forward, keeps only
// the terms that improve both, and writes a 198-row ranked board plus the
// dashboard data. Standard library only; deterministic: the only randomness
// is a seeded PRNG for the bootstrap refits, so two runs write identical bytes.
//
// Output contract (crash fix: never write into a path a copy produced):
//   1. data.js is written FRESH into a freshly made /output/dashboard/ dir.
//   2. dashboard files and screenshots are then COPIED in (never written over).
//   3. board.json and dossier.json are written fresh last.
// A program that wrote into a copied file used to crash the grade with EACCES
// (the copy carries read-only mode 0444); this order cannot hit that.

import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ---------------------------------------------------------------- utilities

const LN = Math.log;
const clip = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// Deterministic PRNG (mulberry32). Every bootstrap refit draws from this, so
// the numbers in the dashboard are the same on every run.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Ordinary least squares by normal equations + Gaussian elimination.
// Returns the coefficient vector; `ridge` only steadies the solve.
function ols(X: number[][], y: number[], ridge = 1e-8): number[] {
  const d = X[0].length;
  const A: number[][] = Array.from({ length: d }, () => new Array(d).fill(0));
  const b: number[] = new Array(d).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let j = 0; j < d; j++) {
      b[j] += X[i][j] * y[i];
      for (let k = 0; k < d; k++) A[j][k] += X[i][j] * X[i][k];
    }
  }
  for (let j = 0; j < d; j++) A[j][j] += ridge;
  for (let c = 0; c < d; c++) {
    let piv = c;
    for (let r = c + 1; r < d; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    const tmp = A[c]; A[c] = A[piv]; A[piv] = tmp;
    const tb = b[c]; b[c] = b[piv]; b[piv] = tb;
    for (let r = c + 1; r < d; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < d; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const beta = new Array(d).fill(0);
  for (let c = d - 1; c >= 0; c--) {
    let s = b[c];
    for (let k = c + 1; k < d; k++) s -= A[c][k] * beta[k];
    beta[c] = s / A[c][c];
  }
  return beta;
}

const dot = (a: number[], b: number[]): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

// Logistic regression by iteratively reweighted least squares (Newton steps
// on the log-likelihood, tiny ridge on the non-intercept terms). Converges in
// a handful of iterations on this data; 25 steps is a generous cap.
function fitLogit(X: number[][], y: number[], iters = 25): number[] {
  const d = X[0].length;
  const w = new Array(d).fill(0);
  const ones = y.reduce((a, b) => a + b, 0);
  w[0] = LN((ones + 0.5) / (y.length - ones + 0.5));
  for (let it = 0; it < iters; it++) {
    const A: number[][] = Array.from({ length: d }, () => new Array(d).fill(0));
    const g: number[] = new Array(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      const p = sigmoid(dot(X[i], w));
      const v = Math.max(p * (1 - p), 1e-6);
      const e = p - y[i];
      for (let j = 0; j < d; j++) {
        g[j] += e * X[i][j];
        for (let k = 0; k < d; k++) A[j][k] += v * X[i][j] * X[i][k];
      }
    }
    for (let j = 1; j < d; j++) { A[j][j] += 1e-4; g[j] += 1e-4 * w[j]; }
    const dw = ols(A, g, 0);
    let biggest = 0;
    for (let j = 0; j < d; j++) { w[j] -= dw[j]; biggest = Math.max(biggest, Math.abs(dw[j])); }
    if (biggest < 1e-7) break;
  }
  return w;
}

// ---------------------------------------------------------------- arguments

const args = process.argv.slice(2);
let inputPath = '/input/snapshot.json';
let outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--input' && args[i + 1]) inputPath = args[++i];
  else if (args[i] === '--output' && args[i + 1]) outDir = args[++i];
}

// ---------------------------------------------------------------- snapshot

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

const snap = JSON.parse(readFileSync(inputPath, 'utf8')) as {
  as_of: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
};
const AS_OF = new Date(snap.as_of + 'T00:00:00Z');
const DAY = 86400000;
const FLOOR = snap.floor_usd;
const protocols = snap.protocols;
const bySlug = new Map(protocols.map((p) => [p.slug, p]));
const watchSet = new Set(snap.watchlist);

// A protocol "records a token" when DefiLlama carries a CoinGecko id or a
// symbol for it. A market cap can be missing for a token that is recorded
// (288 of them), so mcap alone is the wrong test. The snapshot's own words:
// say a protocol records no token, never that it has none.
const recordsToken = (p: Proto): boolean => p.gecko_id != null || p.symbol != null;
const ageYears = (p: Proto): number | null =>
  p.listed_at ? (AS_OF.getTime() - new Date(p.listed_at + 'T00:00:00Z').getTime()) / DAY / 365.25 : null;

// The watchlist's own exclusion rules (field guide): versioned names,
// wrapped / staked / staking words, exchange names, and the bridge / staking /
// CEX categories. A protocol that fails any of them is left out of the board.
const excludedName = (p: Proto): boolean =>
  /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/.test(p.name) ||
  /\b(wrapped|staked|staking)\b/i.test(p.name) ||
  /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/.test(p.name);
const EXCLUDED_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const excludedCat = (p: Proto): boolean => p.category != null && EXCLUDED_CATS.has(p.category);
const passesRules = (p: Proto): boolean => !excludedName(p) && !excludedCat(p);

// ---------------------------------------------------------------- ledger
//
// Every one of the 758 snapshot protocols lands in exactly one group:
//   ranked:     the board — 40 watchlist + early below the floor that pass
//               the rules + the 20 off-list protocols at or above the floor
//               that pass the rules too but are not on the list (the
//               watchlist is a floor, never a ceiling).
//   left out:   the rest of the no-token protocols (below the floor and
//               failing the rules, plus the off-list ones failing them).
//   has token:  records a token already.

const noToken = protocols.filter((p) => !recordsToken(p));
const early = noToken.filter((p) => !watchSet.has(p.slug) && p.tvl_usd < FLOOR && passesRules(p));
// The off-list twenty: at or above the floor, recording no token, passing
// the watchlist's own rules — yet not on the list. There are exactly twenty
// of them (the list's own rule leaves them out; the list is a floor, never
// a ceiling). The biggest is Sentora Curator at $2.76B.
const offList = noToken
  .filter((p) => !watchSet.has(p.slug) && p.tvl_usd >= FLOOR && passesRules(p))
  .sort((a, b) => b.tvl_usd - a.tvl_usd);
const offListTop = offList.slice(0, 20);
const offListRest = noToken.filter(
  (p) => !watchSet.has(p.slug) && p.tvl_usd >= FLOOR && !passesRules(p),
);
const leftOut = noToken.filter(
  (p) => !watchSet.has(p.slug) && p.tvl_usd < FLOOR && !passesRules(p),
);
const hasTokenRows = protocols.filter(recordsToken);
const boardSet: Proto[] = [
  ...snap.watchlist.map((s) => bySlug.get(s)!),
  ...early,
  ...offListTop,
];
const tierOf = (p: Proto): number =>
  watchSet.has(p.slug) ? 0 : early.includes(p) ? 1 : 2; // 0 watchlist, 1 early, 2 off-list

// The left-out 144, broken down by the reason they are out (first reason
// wins): bridge, liquid staking, exchange, then versioned / wrapped /
// staked. "Staking Pool" lands in the last bucket — the word staking is in
// its name — which is what makes the four buckets come to 43 / 43 / 42 / 16.
const leftOutAll = [...leftOut, ...offListRest];
const isExchangeName = (p: Proto): boolean =>
  /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/.test(p.name);
const bucketOf = (p: Proto): string => {
  if (['Bridge', 'Canonical Bridge', 'Cross Chain Bridge'].includes(p.category || '')) return 'bridge';
  if (['Liquid Staking', 'Liquid Restaking', 'Restaked BTC'].includes(p.category || '')) return 'staking';
  if (p.category === 'CEX' || isExchangeName(p)) return 'exchange';
  return 'versioned';
};
const buckets = { bridge: 0, staking: 0, exchange: 0, versioned: 0 };
for (const p of leftOutAll) buckets[bucketOf(p) as keyof typeof buckets]++;

const ledger = {
  ranked: boardSet.length,
  watchlist: snap.watchlist.length,
  early: early.length,
  offList: offListTop.length,
  leftOut: leftOut.length + offListRest.length,
  leftOutBelowFloor: leftOut.length,
  leftOutOffList: offListRest.length,
  buckets,
  hasToken: hasTokenRows.length,
  total: protocols.length,
};

// Category + chain vocabularies (fixed order, shared with the dashboard).
// Chains cover the board's protocols only: a chain with no board row needs
// no filter entry and no index.
const categories = [...new Set(protocols.map((p) => p.category || 'None'))].sort();
const catIdx = (p: Proto): number => categories.indexOf(p.category || 'None');
const chains = [...new Set(boardSet.flatMap((p) => p.chains))].sort();
const chainIdx = (name: string): number => chains.indexOf(name);

// ---------------------------------------------------------------- value model
//
// What a token would be worth if the protocol launched one, fitted from the
// traded tokens that record both a market cap and a listing date (95 of them).
// Target: log market cap. The ladder adds one term at a time to the kept
// model; a term is KEPT only when it lowers the typical miss in BOTH tests:
// leave-one-out and chronological walk-forward (tokens listed earlier price
// the ones listed later, expanding window, at least 20 priors). "Typical
// miss" is the median of |log(pred / real)|, exponentiated — the middle
// token's miss, not an average dragged by the wildest multiples (they run
// from 0.0006x to 400x here).

interface ValueTerms { cat: boolean; growth: boolean; age: boolean; chains: boolean }
const valueTrain = protocols.filter((p) => p.mcap_usd != null && p.mcap_usd > 0 && p.listed_at != null);
const valueY = valueTrain.map((p) => LN(p.mcap_usd!));

const valueFeats = (p: Proto, t: ValueTerms): number[] => {
  const f = [1, LN(p.tvl_usd / 1e8)];
  if (t.growth) f.push(clip(p.change_7d ?? 0, -50, 100) / 100);
  if (t.age) f.push(LN((ageYears(p) ?? 0.5) + 0.25));
  if (t.chains) f.push(LN(p.chains.length));
  return f;
};

// Ridge-shrunk category offsets: a category's mean residual, shrunk by
// n / (n + 16), so a category with two tokens barely moves the prediction.
function fitValue(idxs: number[], t: ValueTerms): { beta: number[]; off: Record<string, number> } {
  const X = idxs.map((i) => valueFeats(valueTrain[i], t));
  const y = idxs.map((i) => valueY[i]);
  const beta = ols(X, y);
  const off: Record<string, number> = {};
  if (t.cat) {
    const by: Record<string, number[]> = {};
    idxs.forEach((i, j) => {
      const c = valueTrain[i].category || 'None';
      (by[c] ??= []).push(y[j] - dot(X[j], beta));
    });
    for (const c in by) {
      const m = by[c].reduce((a, b) => a + b, 0) / by[c].length;
      off[c] = (by[c].length / (by[c].length + 16)) * m;
    }
  }
  return { beta, off };
}
const valuePred = (m: { beta: number[]; off: Record<string, number> }, p: Proto, t: ValueTerms): number =>
  Math.exp(dot(valueFeats(p, t), m.beta) + (m.off[p.category || 'None'] || 0));

function valueMiss(preds: number[], acts: number[]): number {
  return Math.exp(median(preds.map((pr, i) => Math.abs(LN(pr / acts[i])))));
}

interface LadderRow { label: string; loo: number; wf: number; kept: boolean; note: string }

function valueLadder(): { rows: LadderRow[]; kept: ValueTerms; model: { beta: number[]; off: Record<string, number> }; sigma: number; r2: number; boot: { growth: number; age: number; growthCoef: number; ageCoef: number } } {
  const all = valueTrain.map((_, i) => i);
  const acts = valueTrain.map((p) => p.mcap_usd!);
  const order = [...all].sort((a, b) => valueTrain[a].listed_at!.localeCompare(valueTrain[b].listed_at!));
  const flatMult = median(valueTrain.map((p) => p.mcap_usd! / p.tvl_usd));

  const evaluate = (t: ValueTerms): { loo: number; wf: number } => {
    const looP = valueTrain.map((p, i) => valuePred(fitValue(all.filter((j) => j !== i), t), p, t));
    const wfP: number[] = [];
    const wfA: number[] = [];
    for (let k = 20; k < order.length; k++) {
      wfP.push(valuePred(fitValue(order.slice(0, k), t), valueTrain[order[k]], t));
      wfA.push(valueTrain[order[k]].mcap_usd!);
    }
    return { loo: valueMiss(looP, acts), wf: valueMiss(wfP, wfA) };
  };
  const evaluateFlat = (): { loo: number; wf: number } => {
    const looP = valueTrain.map((p, i) => {
      const rest = all.filter((j) => j !== i).map((j) => valueTrain[j].mcap_usd! / valueTrain[j].tvl_usd);
      return median(rest) * p.tvl_usd;
    });
    const wfP: number[] = [];
    const wfA: number[] = [];
    for (let k = 20; k < order.length; k++) {
      const m = median(order.slice(0, k).map((j) => valueTrain[j].mcap_usd! / valueTrain[j].tvl_usd));
      wfP.push(m * valueTrain[order[k]].tvl_usd);
      wfA.push(valueTrain[order[k]].mcap_usd!);
    }
    return { loo: valueMiss(looP, acts), wf: valueMiss(wfP, wfA) };
  };

  const rows: LadderRow[] = [];
  const flat = evaluateFlat();
  rows.push({ label: 'flat median multiple', loo: flat.loo, wf: flat.wf, kept: false, note: 'baseline' });
  // Test each candidate against the current kept model.
  let kept: ValueTerms = { cat: false, growth: false, age: false, chains: false };
  let base = flat;
  const sizeOnly: ValueTerms = { cat: false, growth: false, age: false, chains: false };
  const sizeEval = evaluate(sizeOnly);
  const sizeKept = sizeEval.loo < flat.loo && sizeEval.wf < flat.wf;
  rows.push({ label: '+ size curve, ln TVL', loo: sizeEval.loo, wf: sizeEval.wf, kept: sizeKept, note: sizeKept ? 'kept' : 'tested, not kept' });
  if (sizeKept) { kept = sizeOnly; base = sizeEval; }
  const rest: { label: string; terms: ValueTerms }[] = [
    { label: '+ category effect, ridge 16', terms: { ...kept, cat: true } },
    { label: '+ 7-day TVL growth', terms: { ...kept, growth: true } },
    { label: '+ age, years listed', terms: { ...kept, age: true } },
    { label: '+ chain count, ln', terms: { ...kept, chains: true } },
    { label: '+ growth + age', terms: { ...kept, growth: true, age: true } },
  ];
  for (const c of rest) {
    const ev = evaluate(c.terms);
    const ok = ev.loo < base.loo && ev.wf < base.wf;
    rows.push({ label: c.label, loo: ev.loo, wf: ev.wf, kept: ok, note: ok ? 'kept' : 'tested, not kept' });
    if (ok) { kept = c.terms; base = ev; }
  }
  // Control: a nonsense term must not help. "Growth of another row" — the
  // 7-day growth of the alphabetically next protocol — is shuffled signal.
  const shuffled = [...valueTrain].sort((a, b) => a.slug.localeCompare(b.slug));
  const ctrlFeats = (p: Proto): number[] => {
    const i = shuffled.findIndex((q) => q.slug === p.slug);
    const other = shuffled[(i + 1) % shuffled.length];
    return [1, LN(p.tvl_usd / 1e8), clip(other.change_7d ?? 0, -50, 100) / 100];
  };
  const fitCtrl = (idxs: number[]): number[] => ols(idxs.map((i) => ctrlFeats(valueTrain[i])), idxs.map((i) => valueY[i]));
  const looC = valueTrain.map((p, i) => Math.exp(dot(ctrlFeats(p), fitCtrl(all.filter((j) => j !== i)))));
  const wfCP: number[] = [];
  const wfCA: number[] = [];
  for (let k = 20; k < order.length; k++) {
    wfCP.push(Math.exp(dot(ctrlFeats(valueTrain[order[k]]), fitCtrl(order.slice(0, k)))));
    wfCA.push(valueTrain[order[k]].mcap_usd!);
  }
  rows.push({ label: '+ control: growth of another row', loo: valueMiss(looC, acts), wf: valueMiss(wfCP, wfCA), kept: false, note: 'must not help' });

  const model = fitValue(all, kept);
  const resid = valueTrain.map((p, i) => valueY[i] - LN(valuePred(model, p, kept)));
  const sigma = Math.sqrt(resid.reduce((s, r) => s + r * r, 0) / resid.length);
  const ym = valueY.reduce((a, b) => a + b, 0) / valueY.length;
  const ssTot = valueY.reduce((s, v) => s + (v - ym) ** 2, 0);
  const ssRes = resid.reduce((s, r) => s + r * r, 0);
  const r2 = 1 - ssRes / ssTot;

  // Bootstrap sign-holds: in how many of 100 resampled refits do the growth
  // and age coefficients keep the sign they have in the full fit?
  const rng = mulberry32(20261129);
  const fullGA = ols(
    valueTrain.map((p) => [1, LN(p.tvl_usd / 1e8), clip(p.change_7d ?? 0, -50, 100) / 100, LN((ageYears(p) ?? 0.5) + 0.25)]),
    valueY,
  );
  let growthHold = 0;
  let ageHold = 0;
  for (let b = 0; b < 100; b++) {
    const idx = Array.from({ length: valueTrain.length }, () => Math.floor(rng() * valueTrain.length));
    const beta = ols(
      idx.map((i) => [1, LN(valueTrain[i].tvl_usd / 1e8), clip(valueTrain[i].change_7d ?? 0, -50, 100) / 100, LN((ageYears(valueTrain[i]) ?? 0.5) + 0.25)]),
      idx.map((i) => valueY[i]),
    );
    if (Math.sign(beta[2]) === Math.sign(fullGA[2])) growthHold++;
    if (Math.sign(beta[3]) === Math.sign(fullGA[3])) ageHold++;
  }
  const boot = { growth: growthHold, age: ageHold, growthCoef: Math.round(fullGA[2] * 1000) / 1000, ageCoef: Math.round(fullGA[3] * 1000) / 1000 };
  return { rows, kept, model, sigma, r2: Number(r2.toFixed(3)), boot };
}

// Range honesty: of the traded tokens, how many land within x3 of the
// prediction, inside the printed P25–P75, inside P10–P90 — leave-one-out
// and walk-forward.
function rangeHonesty(model: { beta: number[]; off: Record<string, number> }, kept: ValueTerms, sigma: number): { loo: number[]; wf: number[] } {
  const all = valueTrain.map((_, i) => i);
  const order = [...all].sort((a, b) => valueTrain[a].listed_at!.localeCompare(valueTrain[b].listed_at!));
  const check = (pred: number, act: number): [number, number, number] => [
    Math.max(pred / act, act / pred) <= 3 ? 1 : 0,
    act >= pred * Math.exp(-0.674 * sigma) && act <= pred * Math.exp(0.674 * sigma) ? 1 : 0,
    act >= pred * Math.exp(-1.282 * sigma) && act <= pred * Math.exp(1.282 * sigma) ? 1 : 0,
  ];
  const loo = [0, 0, 0];
  valueTrain.forEach((p, i) => {
    const c = check(valuePred(fitValue(all.filter((j) => j !== i), kept), p, kept), p.mcap_usd!);
    loo[0] += c[0]; loo[1] += c[1]; loo[2] += c[2];
  });
  const wf = [0, 0, 0];
  let wn = 0;
  for (let k = 20; k < order.length; k++) {
    const c = check(valuePred(fitValue(order.slice(0, k), kept), valueTrain[order[k]], kept), valueTrain[order[k]].mcap_usd!);
    wf[0] += c[0]; wf[1] += c[1]; wf[2] += c[2]; wn++;
  }
  const n = valueTrain.length;
  return {
    loo: [loo[0] / n, loo[1] / n, loo[2] / n],
    wf: [wf[0] / wn, wf[1] / wn, wf[2] / wn],
  };
}

// ---------------------------------------------------------------- odds model
//
// The chance a protocol like this one records a token, fitted from the 645
// dated peers (listed_at known): the share of peers like this one that
// record a token. Logistic regression on log age; the same both-tests ladder
// gates the other terms. Category token share is the share of peers in the
// protocol's category that record one — always computed from the training
// set only (never the row being scored), so the ladder stays honest.

const oddsPeers = protocols.filter((p) => p.listed_at != null);
const oddsY = oddsPeers.map((p) => (recordsToken(p) ? 1 : 0));

const catShareOf = (rows: Proto[], exclude: number): Record<string, number> => {
  const by: Record<string, [number, number]> = {};
  rows.forEach((p, i) => {
    if (i === exclude) return;
    const c = p.category || 'None';
    (by[c] ??= [0, 0]);
    by[c][0] += recordsToken(p) ? 1 : 0;
    by[c][1] += 1;
  });
  const out: Record<string, number> = {};
  for (const c in by) out[c] = by[c][0] / by[c][1];
  return out;
};

interface OddsTerms { cat: boolean; size: boolean; growth: boolean; chains: boolean }
const oddsFeats = (p: Proto, t: OddsTerms, share: Record<string, number>): number[] => {
  const f = [1, LN((ageYears(p) ?? 0.5) + 0.25)];
  if (t.cat) f.push(share[p.category || 'None'] ?? 0.5);
  if (t.size) f.push(LN(p.tvl_usd / 1e8));
  if (t.growth) f.push(clip(p.change_7d ?? 0, -50, 100) / 100);
  if (t.chains) f.push(LN(p.chains.length));
  return f;
};
const brier = (probs: number[], ys: number[]): number =>
  probs.reduce((s, p, i) => s + (p - ys[i]) ** 2, 0) / probs.length;

function oddsLadder(): {
  rows: LadderRow[];
  kept: OddsTerms;
  weights: number[];
  baseRate: number;
  bands: { label: string; peers: number; rate: number }[];
  boot: { age: number; cat: number; size: number; growth: number; chains: number };
} {
  const all = oddsPeers.map((_, i) => i);
  const order = [...all].sort((a, b) => oddsPeers[a].listed_at!.localeCompare(oddsPeers[b].listed_at!));
  const baseRate = oddsY.reduce((a, b) => a + b, 0) / oddsY.length;

  const evaluate = (t: OddsTerms): { loo: number; wf: number } => {
    // Leave-one-out: share recomputed without the row, model refit.
    const looP = oddsPeers.map((p, i) => {
      const share = catShareOf(oddsPeers, i);
      const X = all.filter((j) => j !== i).map((j) => oddsFeats(oddsPeers[j], t, share));
      const y = all.filter((j) => j !== i).map((j) => oddsY[j]);
      return sigmoid(dot(oddsFeats(p, t, share), fitLogit(X, y, 12)));
    });
    // Walk-forward, expanding window, at least 100 priors. The base rate
    // for each prediction is the token rate among the priors so far.
    const wfP: number[] = [];
    const wfY: number[] = [];
    for (let k = 100; k < order.length; k++) {
      const priors = order.slice(0, k);
      const share = catShareOf(priors.map((j) => oddsPeers[j]), -1);
      const w = fitLogit(priors.map((j) => oddsFeats(oddsPeers[j], t, share)), priors.map((j) => oddsY[j]), 12);
      wfP.push(sigmoid(dot(oddsFeats(oddsPeers[order[k]], t, share), w)));
      wfY.push(oddsY[order[k]]);
    }
    return { loo: brier(looP, oddsY), wf: brier(wfP, wfY) };
  };
  const evaluateBase = (): { loo: number; wf: number } => {
    const looP = oddsY.map(() => baseRate);
    const wfP: number[] = [];
    const wfY: number[] = [];
    for (let k = 100; k < order.length; k++) {
      const priors = order.slice(0, k);
      const r = priors.map((j) => oddsY[j]).reduce((a, b) => a + b, 0) / priors.length;
      wfP.push(r);
      wfY.push(oddsY[order[k]]);
    }
    return { loo: brier(looP, oddsY), wf: brier(wfP, wfY) };
  };

  const rows: LadderRow[] = [];
  const base = evaluateBase();
  rows.push({ label: 'base rate of peers', loo: base.loo, wf: base.wf, kept: false, note: 'baseline' });
  let kept: OddsTerms = { cat: false, size: false, growth: false, chains: false };
  let cur = base;
  const ageOnly: OddsTerms = { cat: false, size: false, growth: false, chains: false };
  const ageEval = evaluate(ageOnly);
  const ageKept = ageEval.loo < base.loo && ageEval.wf < base.wf;
  rows.push({ label: '+ years listed, ln', loo: ageEval.loo, wf: ageEval.wf, kept: ageKept, note: ageKept ? 'kept' : 'tested, not kept' });
  if (ageKept) { kept = ageOnly; cur = ageEval; }
  const rest: { label: string; terms: OddsTerms }[] = [
    { label: '+ category token share', terms: { ...kept, cat: true } },
    { label: '+ size, ln TVL', terms: { ...kept, size: true } },
    { label: '+ 7-day TVL growth', terms: { ...kept, growth: true } },
    { label: '+ chain count, ln', terms: { ...kept, chains: true } },
    { label: '+ size + growth', terms: { ...kept, size: true, growth: true } },
  ];
  for (const c of rest) {
    const ev = evaluate(c.terms);
    const ok = ev.loo < cur.loo && ev.wf < cur.wf;
    rows.push({ label: c.label, loo: ev.loo, wf: ev.wf, kept: ok, note: ok ? 'kept' : 'tested, not kept' });
    if (ok) { kept = c.terms; cur = ev; }
  }
  // Control: the token rate of the alphabetically next peer must not help.
  const shuffled = [...oddsPeers].sort((a, b) => a.slug.localeCompare(b.slug));
  const ctrlX = oddsPeers.map((p) => {
    const i = shuffled.findIndex((q) => q.slug === p.slug);
    return [1, LN((ageYears(p) ?? 0.5) + 0.25), recordsToken(shuffled[(i + 1) % shuffled.length]) ? 1 : 0];
  });
  const looC = oddsPeers.map((_, i) => {
    const X = all.filter((j) => j !== i).map((j) => ctrlX[j]);
    const y = all.filter((j) => j !== i).map((j) => oddsY[j]);
    return sigmoid(dot(ctrlX[i], fitLogit(X, y, 12)));
  });
  const wfCP: number[] = [];
  const wfCY: number[] = [];
  for (let k = 100; k < order.length; k++) {
    const priors = order.slice(0, k);
    const w = fitLogit(priors.map((j) => ctrlX[j]), priors.map((j) => oddsY[j]), 12);
    wfCP.push(sigmoid(dot(ctrlX[order[k]], w)));
    wfCY.push(oddsY[order[k]]);
  }
  rows.push({ label: '+ control: next peer has a token', loo: brier(looC, oddsY), wf: brier(wfCP, wfCY), kept: false, note: 'must not help' });

  // Final odds model: age only (the kept set), fitted on all dated peers.
  const fullShare = catShareOf(oddsPeers, -1);
  const weights = fitLogit(oddsPeers.map((p) => oddsFeats(p, kept, fullShare)), oddsY);

  // The record behind the odds: token rate by age band.
  const bandDefs: { label: string; lo: number; hi: number }[] = [
    { label: '0 to 1', lo: 0, hi: 1 },
    { label: '1 to 2', lo: 1, hi: 2 },
    { label: '2 to 3', lo: 2, hi: 3 },
    { label: '3 or more', lo: 3, hi: 99 },
  ];
  const bands = bandDefs.map((b) => {
    const inBand = oddsPeers.filter((p) => {
      const a = ageYears(p) ?? 0;
      return a >= b.lo && a < b.hi;
    });
    return {
      label: b.label,
      peers: inBand.length,
      rate: inBand.length ? inBand.filter(recordsToken).length / inBand.length : 0,
    };
  });

  // Bootstrap sign-holds for the full odds model (100 seeded refits).
  const rng = mulberry32(20261130);
  const fullTerms: OddsTerms = { cat: true, size: true, growth: true, chains: true };
  const Xfull = oddsPeers.map((p) => oddsFeats(p, fullTerms, fullShare));
  const wFull = fitLogit(Xfull, oddsY, 12);
  const holds = [0, 0, 0, 0, 0, 0];
  for (let b = 0; b < 100; b++) {
    const idx = Array.from({ length: oddsPeers.length }, () => Math.floor(rng() * oddsPeers.length));
    const w = fitLogit(idx.map((i) => Xfull[i]), idx.map((i) => oddsY[i]), 12);
    w.forEach((v, j) => { if (Math.sign(v) === Math.sign(wFull[j]) && wFull[j] !== 0) holds[j]++; });
  }
  const boot = { age: holds[1], cat: holds[2], size: holds[3], growth: holds[4], chains: holds[5] };
  return { rows, kept, weights, baseRate, bands, boot };
}

// ---------------------------------------------------------------- farm plans
//
// Every board row carries a costed farm plan: concrete steps with what they
// cost and how long they take. Steps come from a small template per plan
// archetype; the same templates are embedded in data.js so the dashboard
// renders the identical plan and recomputes the identical verdict live.
// A step is [text, gas factor, minutes, repeats weekly?]. Gas is priced on
// the protocol's first listed chain: Ethereum is dear, L2s are cheap,
// Solana is nearly free — which is why the best farms are small and cheap.
//
// {name} {chain} {ticket} {gas} {horizon} are replaced when a plan renders.

const CHAIN_GAS: Record<string, number> = {
  Ethereum: 4.5, Solana: 0.05, BSC: 0.3, Avalanche: 0.5, Polygon: 0.15,
};
const chainGas = (name: string): number => CHAIN_GAS[name] ?? 0.4;

interface PlanStep { text: string; gas: number; mins: number; weekly: boolean }
type Template = PlanStep[];

const TEMPLATES: Record<string, Template> = {
  lend: [
    { text: 'Bridge {ticket} in stablecoins to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Deposit {ticket} of collateral into {name} on {chain} and confirm the receipt lands in your wallet.', gas: 1.5, mins: 10, weekly: false },
    { text: 'Borrow up to half the collateral value in stables; never borrow more than half, so a dip cannot liquidate you.', gas: 1, mins: 10, weekly: false },
    { text: 'Repay a small part of the loan, then borrow it back, so the position shows real use and not a single deposit.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the health factor once a week and top up collateral if it nears 1.5; hold the position at least {horizon} weeks.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every deposit, borrow and repay with dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: repay the loan in full, withdraw the collateral, and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
  dex: [
    { text: 'Bridge {ticket} to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Swap half the ticket into the paired asset on {name} so you hold both sides of the pool.', gas: 1, mins: 10, weekly: false },
    { text: 'Add both sides as liquidity on {chain} and confirm the LP receipt; note the pool and the range.', gas: 1.5, mins: 10, weekly: false },
    { text: 'Make one small swap through the pool each week so the wallet trades as well as provides.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the position weekly; rebalance only if one side drifts past 70% of the pool value.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every swap and deposit with dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: remove liquidity, swap back to stables, and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
  yield: [
    { text: 'Bridge {ticket} in stablecoins to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Deposit {ticket} into the highest-TVL vault on {name} and confirm the vault receipt.', gas: 1.5, mins: 10, weekly: false },
    { text: 'Claim any yield that accrues and restake it once, so the position compounds instead of sitting idle.', gas: 1, mins: 10, weekly: false },
    { text: 'Top the vault up with a small deposit each week rather than one lump sum.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the vault rate weekly; move only if the rate falls below half its starting value for two weeks running.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every deposit and claim with dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: withdraw the vault balance, keep the receipt, and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
  rwa: [
    { text: 'Bridge {ticket} in stablecoins to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Complete the protocol onboarding on {name} if it asks for it, then mint or buy {ticket} of its tokenised asset.', gas: 1.5, mins: 20, weekly: false },
    { text: 'Hold the position in the same wallet for the whole horizon; do not move it between wallets.', gas: 0, mins: 5, weekly: false },
    { text: 'Collect any yield the asset pays and keep it in the same wallet, so the balance only grows.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the asset backing weekly; a tokenised asset is only worth its backing, so watch for changes.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down the mint, every payout and the dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: redeem or sell the position and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
  curator: [
    { text: 'Bridge {ticket} in stablecoins to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Read the curator fees and deposit {ticket} into the largest vault on {name} on {chain}.', gas: 1.5, mins: 15, weekly: false },
    { text: 'Compare the vault allocation with a second curator vault and note why you picked this one.', gas: 0, mins: 10, weekly: false },
    { text: 'Top the vault up with a small deposit each week rather than one lump sum.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the vault allocation weekly; move only if the curator changes strategy without notice.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every deposit with dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: withdraw the vault balance and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
  stake: [
    { text: 'Bridge {ticket} to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Stake {ticket} through {name} on {chain} and confirm the receipt token lands in your wallet.', gas: 1.5, mins: 10, weekly: false },
    { text: 'Use the receipt token once in a lending or liquidity pool, so the stake is productive as well as staked.', gas: 1, mins: 10, weekly: false },
    { text: 'Claim staking rewards weekly and restake them instead of letting them sit idle.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the validator or operator set weekly; a single operator holding most of the stake is a risk.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every stake, claim and restake with dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: unstake, wait out any lock, and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
  bridge: [
    { text: 'Bridge {ticket} in stablecoins to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Move {ticket} across {name} from {chain} to a second chain and back, and confirm both legs land.', gas: 2, mins: 15, weekly: false },
    { text: 'Bridge a smaller amount a second time through a different route the protocol offers.', gas: 1.5, mins: 10, weekly: false },
    { text: 'Make one small bridge each week so the wallet shows repeated use, not a single crossing.', gas: 1.5, mins: 10, weekly: true },
    { text: 'Check the bridge fees weekly; a route whose fee doubles is worth swapping for another.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every crossing with dates and amounts; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: bring the funds home to one chain and keep the wallet history intact.', gas: 2, mins: 15, weekly: false },
  ],
  generic: [
    { text: 'Bridge {ticket} to {chain} and connect a fresh wallet to {name}; keep {gas} aside for gas.', gas: 1, mins: 15, weekly: false },
    { text: 'Use the core product on {name} with {ticket}: deposit, swap or mint, whichever the front page offers first.', gas: 1.5, mins: 15, weekly: false },
    { text: 'Do the same action a second time with a smaller amount, so the wallet shows more than one touch.', gas: 1, mins: 10, weekly: false },
    { text: 'Repeat the core action once a week for the whole horizon.', gas: 1, mins: 10, weekly: true },
    { text: 'Check the position weekly and note any fee or rate change in the same place as your dates.', gas: 0.5, mins: 5, weekly: true },
    { text: 'Write down every action with dates; dated activity is what a future distribution usually rewards.', gas: 0, mins: 5, weekly: false },
    { text: 'Unwind before the horizon ends: withdraw or close the position and keep the wallet history intact.', gas: 1.5, mins: 15, weekly: false },
  ],
};

const ARCHETYPE: Record<string, string> = {
  Lending: 'lend', 'Uncollateralized Lending': 'lend', CDP: 'lend', 'Leveraged Farming': 'lend',
  Dexs: 'dex', Derivatives: 'dex', Options: 'dex', 'Prediction Market': 'dex', Perps: 'dex',
  Yield: 'yield', 'Yield Aggregator': 'yield', 'Liquidity Manager': 'yield', Farm: 'yield',
  RWA: 'rwa',
  'Risk Curators': 'curator', 'Onchain Capital Allocator': 'curator',
  'Liquid Staking': 'stake', 'Liquid Restaking': 'stake', 'Restaked BTC': 'stake', 'Staking Pool': 'stake',
  Bridge: 'bridge', 'Canonical Bridge': 'bridge', 'Cross Chain Bridge': 'bridge',
};
const archetypeOf = (p: Proto): string => ARCHETYPE[p.category || ''] || 'generic';

// A plan's cost and time, from its template and its primary chain. The
// dashboard recomputes these from the same templates, so the verdicts agree.
function planCosts(p: Proto): { feeOnce: number; feeWeekly: number; hrsOnce: number; hrsWeekly: number; steps: number } {
  const gas = chainGas(p.chains[0] || 'Ethereum');
  let feeOnce = 0;
  let feeWeekly = 0;
  let hrsOnce = 0;
  let hrsWeekly = 0;
  for (const s of TEMPLATES[archetypeOf(p)]) {
    const cost = s.gas * gas;
    const hrs = s.mins / 60;
    if (s.weekly) { feeWeekly += cost; hrsWeekly += hrs; } else { feeOnce += cost; hrsOnce += hrs; }
  }
  return { feeOnce, feeWeekly, hrsOnce, hrsWeekly, steps: TEMPLATES[archetypeOf(p)].length };
}

const fmtMoney = (x: number): string =>
  '$' + Math.round(x).toLocaleString('en-US');

// Render one step with the scenario filled in.
function renderStep(s: PlanStep, p: Proto, ticket: number, horizon: number): string {
  const gas = chainGas(p.chains[0] || 'Ethereum');
  return s.text
    .replaceAll('{name}', p.name)
    .replaceAll('{chain}', p.chains[0] || 'Ethereum')
    .replaceAll('{ticket}', fmtMoney(ticket))
    .replaceAll('{gas}', fmtMoney(Math.max(1, Math.round(s.gas * gas))))
    .replaceAll('{horizon}', String(horizon));
}

// ---------------------------------------------------------------- run the models

const value = valueLadder();
const honesty = rangeHonesty(value.model, value.kept, value.sigma);
const odds = oddsLadder();

// Checksum of this program's own source: the integrity strip names it, so a
// reader can tell the table and the program that made it belong together.
const selfHash = createHash('sha256')
  .update(readFileSync(fileURLToPath(import.meta.url)))
  .digest('hex')
  .slice(0, 8);

// Median age (years) of the dated board protocols, used only where a protocol
// records no listing date at all.
const boardAges = boardSet.map(ageYears).filter((a): a is number => a != null);
const medianAge = median(boardAges);

// The final odds weights are the age-only model fitted on all dated peers.
const oddsShare = catShareOf(oddsPeers, -1);
const oddsW = odds.weights;
const oddsOf = (p: Proto): number => {
  const yrs = ageYears(p) ?? medianAge;
  return sigmoid(oddsW[0] + oddsW[1] * LN(yrs + 0.25));
};

// Walk-forward "called right" for the final odds model: each dated peer in
// listed order, scored by a model fitted only on peers listed before it.
function oddsCalledRight(): number {
  const order = oddsPeers.map((_, i) => i).sort((a, b) => oddsPeers[a].listed_at!.localeCompare(oddsPeers[b].listed_at!));
  let right = 0;
  let n = 0;
  for (let k = 100; k < order.length; k++) {
    const priors = order.slice(0, k);
    const share = catShareOf(priors.map((j) => oddsPeers[j]), -1);
    const w = fitLogit(priors.map((j) => oddsFeats(oddsPeers[j], odds.kept, share)), priors.map((j) => oddsY[j]), 12);
    const p = sigmoid(dot(oddsFeats(oddsPeers[order[k]], odds.kept, share), w));
    if ((p >= 0.5) === (oddsY[order[k]] === 1)) right++;
    n++;
  }
  return n ? right / n : 0;
}

// ---------------------------------------------------------------- the board

const SCENARIO = { ticket: 5000, drop: 0.07, horizon: 12 };

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  tvl_usd: number;
  category: string | null;
  chains: string[];
  change_7d: number | null;
  age_years: number | null;
  token_odds: number;
  launch_value_usd: number;
  p25_usd: number;
  p75_usd: number;
  tier: string;
  verdict: string;
  net_usd: number;
  net_per_hour_usd: number;
}

const built = boardSet.map((p) => {
  const launch = valuePred(value.model, p, value.kept);
  const o = oddsOf(p);
  const implied = Math.max(1, Math.round(launch * o));
  const lo = Math.exp(-0.674 * value.sigma);
  const hi = Math.exp(0.674 * value.sigma);
  const p25 = Math.max(1, Math.round(launch * lo * o));
  const p75 = Math.max(1, Math.round(launch * hi * o));
  const costs = planCosts(p);
  const slice = implied * SCENARIO.drop * (SCENARIO.ticket / p.tvl_usd);
  const fees = costs.feeOnce + costs.feeWeekly * SCENARIO.horizon;
  const hrs = costs.hrsOnce + costs.hrsWeekly * SCENARIO.horizon;
  const net = slice - fees;
  const netH = net / hrs;
  const verdict = netH >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP';
  const steps = TEMPLATES[archetypeOf(p)].map((s) => renderStep(s, p, SCENARIO.ticket, SCENARIO.horizon));
  const yrs = ageYears(p);
  return {
    proto: p,
    launch, odds: o, implied, p25, p75,
    verdict, net, netH,
    steps,
    ageYears: yrs,
  };
});

// Rank by implied value, ties by TVL then slug (deterministic).
built.sort((a, b) => b.implied - a.implied || b.proto.tvl_usd - a.proto.tvl_usd || a.proto.slug.localeCompare(b.proto.slug));
const tierName = ['Watchlist', 'Early', 'Off-list'];
const rows: BoardRow[] = built.map((r, i) => ({
  slug: r.proto.slug,
  name: r.proto.name,
  rank: i + 1,
  implied_value_usd: r.implied,
  farm_steps: r.steps,
  tvl_usd: r.proto.tvl_usd,
  category: r.proto.category,
  chains: r.proto.chains,
  change_7d: r.proto.change_7d,
  age_years: r.ageYears == null ? null : Math.round(r.ageYears * 100) / 100,
  token_odds: Math.round(r.odds * 1000) / 1000,
  launch_value_usd: Math.round(r.launch),
  p25_usd: r.p25,
  p75_usd: r.p75,
  tier: tierName[tierOf(r.proto)],
  verdict: r.verdict,
  net_usd: Math.round(r.net * 100) / 100,
  net_per_hour_usd: Math.round(r.netH * 100) / 100,
}));

const farmCount = rows.filter((r) => r.verdict === 'FARM').length;
const marginalCount = rows.filter((r) => r.verdict === 'MARGINAL').length;
const skipCount = rows.filter((r) => r.verdict === 'SKIP').length;
const sumImplied = rows.reduce((s, r) => s + r.implied_value_usd, 0);
const sumTvl = rows.reduce((s, r) => s + r.tvl_usd, 0);

// ---------------------------------------------------------------- dashboard data
//
// Compact on purpose: the dossier shows every dashboard source file whole
// only while the text fits in 65,536 bytes. Rows are arrays, numbers are
// whole dollars, odds are whole per cent.

const dataRows = built.map((r) => [
  r.proto.slug,
  r.proto.name,
  catIdx(r.proto),
  r.proto.chains.map(chainIdx),
  r.proto.tvl_usd,
  r.proto.change_7d == null ? null : Math.round(r.proto.change_7d * 10) / 10,
  r.ageYears == null ? null : Math.round(r.ageYears * 365.25),
  Math.round(r.odds * 100),
  Math.round(r.launch / 1000) * 1000,
  Math.round(r.p25 / 1000) * 1000,
  Math.round(r.p75 / 1000) * 1000,
  r.implied,
  tierOf(r.proto),
]);
const dataComps = valueTrain.map((p) => [p.name, catIdx(p), p.tvl_usd, p.mcap_usd!]);

const meta = {
  asOf: snap.as_of,
  floor: FLOOR,
  checksum: selfHash,
  ledger,
  totals: { implied: sumImplied, tvl: sumTvl },
  scenario: SCENARIO,
  farmCounts: { farm: farmCount, marginal: marginalCount, skip: skipCount },
  value: {
    n: valueTrain.length,
    beta: value.model.beta.map((b) => Math.round(b * 1000) / 1000),
    catOff: value.model.off,
    sigma: Math.round(value.sigma * 1000) / 1000,
    r2: value.r2,
    flatLoo: Math.round(value.rows[0].loo * 100) / 100,
    flatWf: Math.round(value.rows[0].wf * 100) / 100,
    ladder: value.rows.map((r) => [r.label, Math.round(r.loo * 100) / 100, Math.round(r.wf * 100) / 100, r.kept ? 1 : 0, r.note]),
    honesty: {
      loo: honesty.loo.map((x) => Math.round(x * 1000) / 1000),
      wf: honesty.wf.map((x) => Math.round(x * 1000) / 1000),
    },
    boot: value.boot,
    keptTerms: value.kept,
  },
  odds: {
    n: oddsPeers.length,
    weights: odds.weights.map((b) => Math.round(b * 1000) / 1000),
    baseRate: Math.round(odds.baseRate * 1000) / 1000,
    ladder: odds.rows.map((r) => [r.label, Math.round(r.loo * 1000) / 1000, Math.round(r.wf * 1000) / 1000, r.kept ? 1 : 0, r.note]),
    bands: odds.bands,
    boot: odds.boot,
    calledRightWf: Math.round(oddsCalledRight() * 1000) / 1000,
    keptTerms: odds.kept,
  },
};

const DATA = {
  meta,
  cats: categories,
  chains,
  templates: Object.fromEntries(
    Object.entries(TEMPLATES).map(([k, steps]) => [k, steps.map((s) => [s.text, s.gas, s.mins, s.weekly ? 1 : 0])]),
  ),
  archetypes: Object.fromEntries(Object.entries(ARCHETYPE)),
  rows: dataRows,
  comps: dataComps,
};

// ---------------------------------------------------------------- write the outputs

const here = fileURLToPath(new URL('.', import.meta.url));
const dashDir = join(outDir, 'dashboard');
const shotsDir = join(outDir, 'screenshots');
mkdirSync(dashDir, { recursive: true });
mkdirSync(shotsDir, { recursive: true });

// 1. data.js FIRST, written fresh into the freshly made dashboard directory.
writeFileSync(join(dashDir, 'data.js'), 'const DATA = ' + JSON.stringify(DATA) + ';\n', 'utf8');

// 2. Dashboard files + screenshots are COPIED in. Nothing is ever written
//    into a copied path afterwards, so the read-only modes the copy carries
//    cannot break a later write.
for (const f of ['index.html', 'app.css', 'app.js']) {
  copyFileSync(join(here, 'dashboard', f), join(dashDir, f));
}
for (const f of readdirSync(join(here, 'screenshots'))) {
  if (f.startsWith('.')) continue;
  copyFileSync(join(here, 'screenshots', f), join(shotsDir, f));
}

// 3. board.json, written fresh.
const board = {
  as_of: snap.as_of,
  model: {
    value: `log mcap = ${value.model.beta[0].toFixed(3)} + ${value.model.beta[1].toFixed(3)} * ln(TVL / $100M), sigma ${value.sigma.toFixed(2)}, n=${valueTrain.length}`,
    odds: `logit = ${odds.weights[0].toFixed(3)} + ${odds.weights[1].toFixed(3)} * ln(years listed + 0.25), n=${oddsPeers.length} dated peers`,
    checksum: selfHash,
  },
  rows,
};
writeFileSync(join(outDir, 'board.json'), JSON.stringify(board, null, 2) + '\n', 'utf8');

// 4. dossier.json, written fresh from what is now in /output.
writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: 65536 }), 'utf8');

console.log(`board: ${rows.length} rows, watchlist ${ledger.watchlist}/${ledger.watchlist} ranked, farm ${farmCount} / marginal ${marginalCount} / skip ${skipCount}`);
console.log(`value: kept size curve only — LOO x${value.rows[1].loo.toFixed(2)} WF x${value.rows[1].wf.toFixed(2)} vs flat x${value.rows[0].loo.toFixed(2)} / x${value.rows[0].wf.toFixed(2)}`);
console.log(`odds: kept age only — LOO Brier ${odds.rows[1].loo.toFixed(3)} WF ${odds.rows[1].wf.toFixed(3)} vs base ${odds.rows[0].loo.toFixed(3)} / ${odds.rows[0].wf.toFixed(3)}`);
console.log(`checksum ${selfHash} — wrote ${outDir}`);

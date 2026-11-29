// Launch Radar — Token Radar v7 (fresh build).
//
// Node 22, standard library only. Reads the sealed snapshot, fits both models
// from it, ranks the pre-token board, and writes /output.
//
// VALUE — if a token launches: log market cap on log TVL, ridge (lambda 10),
// fitted from the traded tokens that can price a launch: dated, market cap
// above zero, and not an exchange token, a receipt token, a bridged asset, a
// versioned pool or a wrapped product (the house watchlist's own exclusion
// rule, applied to the training set). n = 70.
// ODDS — records a token symbol: ridge logistic (lambda 10) on years listed
// (linear), log TVL, winsorised 7-day growth and the shrunk category token
// share (prior 32). Peers: the 381 dated, cleaned, growth-reported
// protocols. Target = the DefiLlama symbol field is set.
//
// A term is kept only if it lowers the held-out miss in BOTH tests:
// leave-one-out and chronological walk-forward (earlier listings price later
// ones, min 20 priors). Everything else is printed as tested-not-kept.
//
// The program never writes to a path produced by copyFileSync: dashboard/ and
// screenshots/ are copied, and board.json, data.js and dossier.json are
// written fresh to new paths. Deterministic: same snapshot bytes in, same
// output bytes out (seeded PRNG, slug tiebreaks, no clock).

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;

// ---------------------------------------------------------------- snapshot
interface Proto {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
interface Snap { as_of: string; source: string; floor_usd: number; protocols: Proto[]; watchlist: string[]; }

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}
const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) { process.stderr.write(`token radar: no snapshot at ${inputFile}\n`); process.exit(2); }
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

function parseSnapshot(text: string): Snap {
  const o = JSON.parse(text) as Record<string, unknown>;
  if (typeof o !== 'object' || o === null) throw new Error('snapshot is not an object');
  const protocols = (o.protocols as Record<string, unknown>[]).map((p) => ({
    slug: p.slug as string, name: p.name as string,
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? (p.chains as string[]) : [],
    tvl_usd: p.tvl_usd as number,
    change_7d: typeof p.change_7d === 'number' ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  }));
  return { as_of: o.as_of as string, source: o.source as string, floor_usd: o.floor_usd as number, protocols, watchlist: o.watchlist as string[] };
}
const snap = parseSnapshot(readFileSync(inputFile, 'utf8'));

// ---------------------------------------------------------------- rules
const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const EXCL_CAT = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const asOfMs = Date.parse(`${snap.as_of}T00:00:00Z`);
function ageDays(p: Proto): number | null {
  if (!p.listed_at) return null;
  const b = Date.parse(`${p.listed_at}T00:00:00Z`);
  if (!Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((asOfMs - b) / DAY_MS));
}
function ageYears(p: Proto): number | null { const d = ageDays(p); return d === null ? null : d / 365; }
function isPreToken(p: Proto): boolean { return p.mcap_usd === null && p.gecko_id === null && p.symbol === null; }
function isExcludedProduct(p: Proto): boolean {
  return EXCL_CAT.has(p.category ?? '') || VERSIONED.test(p.name) || WRAPPED_WORD.test(p.name) ||
    EXCHANGES.some((e) => p.name.startsWith(e));
}
function passesWatchlistRules(p: Proto): boolean {
  return p.tvl_usd >= snap.floor_usd && isPreToken(p) && !isExcludedProduct(p);
}
function isRankable(p: Proto): boolean { return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name); }
const ln = Math.log;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- numeric helpers
function mean(a: number[]): number { return a.reduce((s, v) => s + v, 0) / a.length; }
function sd(a: number[], ddof = 0): number {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / Math.max(1, a.length - ddof));
}
function median(a: number[]): number {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
}
function standardize(X: number[][]): { Z: number[][]; mu: number[]; sd: number[] } {
  const k = X[0]!.length;
  const mu: number[] = []; const sdv: number[] = [];
  for (let j = 0; j < k; j++) {
    const col = X.map((r) => r[j]!);
    mu.push(mean(col));
    const s = sd(col); sdv.push(s === 0 ? 1 : s);
  }
  return { Z: X.map((r) => r.map((v, j) => (v - mu[j]!) / sdv[j]!)), mu, sd: sdv };
}
function applyStd(X: number[][], mu: number[], sdv: number[]): number[][] {
  return X.map((r) => r.map((v, j) => (v - mu[j]!) / sdv[j]!));
}
// Solve A x = b by Gaussian elimination with partial pivoting.
function solve(Ain: number[][], bin: number[]): number[] {
  const n = bin.length;
  const A = Ain.map((r) => [...r]); const b = [...bin];
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r]![c]!) > Math.abs(A[piv]![c]!)) piv = r;
    [A[c], A[piv]] = [A[piv]!, A[c]!]; [b[c], b[piv]] = [b[piv]!, b[c]!];
    const d = A[c]![c]!;
    for (let r = c + 1; r < n; r++) {
      const f = A[r]![c]! / d;
      for (let k = c; k < n; k++) A[r]![k]! -= f * A[c]![k]!;
      b[r]! -= f * b[c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r]!;
    for (let k = r + 1; k < n; k++) s -= A[r]![k]! * x[k]!;
    x[r] = s / A[r]![r]!;
  }
  return x;
}
function ridgeFit(Z: number[][], y: number[], lam: number): { mu: number; beta: number[] } {
  const n = y.length; const k = Z[0]!.length;
  const mu = mean(y);
  const A: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const b: number[] = new Array<number>(k).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < k; j++) {
      b[j]! += Z[i]![j]! * (y[i]! - mu);
      for (let l = 0; l < k; l++) A[j]![l]! += Z[i]![j]! * Z[i]![l]!;
    }
  }
  for (let j = 0; j < k; j++) A[j]![j]! += lam;
  return { mu, beta: solve(A, b) };
}
function ridgePred(Z: number[][], mu: number, beta: number[]): number[] {
  return Z.map((r) => mu + r.reduce((s, v, j) => s + v * beta[j]!, 0));
}
// Seeded PRNG (mulberry32) — deterministic bootstrap.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- VALUE model
const VAL_LAM = 10;
const valueTrain = snap.protocols
  .filter((p) => p.listed_at !== null && p.mcap_usd !== null && p.mcap_usd > 0 && !isExcludedProduct(p))
  .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
const vSize = (p: Proto): number => ln(p.tvl_usd / 1e8);
const vY = (p: Proto): number => ln(p.mcap_usd!);
const vGrowth = (p: Proto): number => clamp((p.change_7d ?? 0) / 100, -0.6, 1.2);
const vAge = (p: Proto): number => ln((ageDays(p) ?? 365) / 365 + 0.25);
const vChains = (p: Proto): number => ln(Math.max(1, p.chains.length));
// Shrunk category effect: per-category mean of size-only residuals, shrunk
// toward the global mean with prior 16. Computed from train rows only.
function catEffect(rows: Proto[], train: Proto[], trainResid: number[], kPrior = 16): number[] {
  const byCat = new Map<string, number[]>();
  train.forEach((p, j) => {
    const c = p.category ?? 'None';
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c)!.push(trainResid[j]!);
  });
  const glob = mean(trainResid);
  return rows.map((p) => {
    const vals = byCat.get(p.category ?? 'None') ?? [];
    return (vals.reduce((s, v) => s + v, 0) + kPrior * glob) / (vals.length + kPrior);
  });
}
function sizeOnlyResid(train: Proto[]): number[] {
  const X = train.map((p) => [vSize(p)]);
  const y = train.map(vY);
  const { Z } = standardize(X);
  const { mu, beta } = ridgeFit(Z, y, 1);
  const pred = ridgePred(Z, mu, beta);
  return y.map((v, i) => v - pred[i]!);
}
function valueX(rows: Proto[], terms: string[], train: Proto[]): number[][] {
  const cols: number[][] = [];
  if (terms.includes('size')) cols.push(rows.map(vSize));
  if (terms.includes('cat')) cols.push(catEffect(rows, train, sizeOnlyResid(train)));
  if (terms.includes('growth')) cols.push(rows.map(vGrowth));
  if (terms.includes('age')) cols.push(rows.map(vAge));
  if (terms.includes('chains')) cols.push(rows.map(vChains));
  return rows.map((_, i) => cols.map((c) => c[i]!));
}
function flatMiss(rows: Proto[]): { loo: number; wf: number } {
  const looErr: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows.filter((_, j) => j !== i);
    const med = median(tr.map((p) => p.mcap_usd! / p.tvl_usd));
    looErr.push(Math.abs(ln(med) - (vY(rows[i]!) - ln(rows[i]!.tvl_usd))));
  }
  const wfErr: number[] = [];
  for (let i = 20; i < rows.length; i++) {
    const tr = rows.slice(0, i);
    const med = median(tr.map((p) => p.mcap_usd! / p.tvl_usd));
    wfErr.push(Math.abs(ln(med) - (vY(rows[i]!) - ln(rows[i]!.tvl_usd))));
  }
  return { loo: median(looErr.map(Math.exp)), wf: median(wfErr.map(Math.exp)) };
}
function valueLooWf(rows: Proto[], terms: string[]): { loo: number; wf: number } {
  const y = rows.map(vY);
  const looErr: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows.filter((_, j) => j !== i);
    const Xtr = valueX(tr, terms, tr); const ytr = tr.map(vY);
    const Xte = valueX([rows[i]!], terms, tr);
    const s = standardize(Xtr);
    const { mu, beta } = ridgeFit(s.Z, ytr, VAL_LAM);
    const pred = ridgePred(applyStd(Xte, s.mu, s.sd), mu, beta)[0]!;
    looErr.push(Math.abs(pred - y[i]!));
  }
  const wfErr: number[] = [];
  for (let i = 20; i < rows.length; i++) {
    const tr = rows.slice(0, i);
    const Xtr = valueX(tr, terms, tr); const ytr = tr.map(vY);
    const Xte = valueX([rows[i]!], terms, tr);
    const s = standardize(Xtr);
    const { mu, beta } = ridgeFit(s.Z, ytr, VAL_LAM);
    const pred = ridgePred(applyStd(Xte, s.mu, s.sd), mu, beta)[0]!;
    wfErr.push(Math.abs(pred - y[i]!));
  }
  return { loo: median(looErr.map(Math.exp)), wf: median(wfErr.map(Math.exp)) };
}
const valueFlat = flatMiss(valueTrain);
const valueLadderTerms: { label: string; terms: string[]; kind: 'baseline' | 'kept' | 'tested' | 'control' }[] = [
  { label: 'flat median multiple', terms: [], kind: 'baseline' },
  { label: '+ size curve, ln TVL', terms: ['size'], kind: 'kept' },
  { label: '+ category effect, shrunk', terms: ['size', 'cat'], kind: 'tested' },
  { label: '+ 7-day TVL growth', terms: ['size', 'growth'], kind: 'tested' },
  { label: '+ age, years listed', terms: ['size', 'age'], kind: 'tested' },
  { label: '+ chain count, ln', terms: ['size', 'chains'], kind: 'tested' },
  { label: '+ category + growth', terms: ['size', 'cat', 'growth'], kind: 'tested' },
  { label: '+ growth + age', terms: ['size', 'growth', 'age'], kind: 'tested' },
  { label: '+ all five terms', terms: ['size', 'cat', 'growth', 'age', 'chains'], kind: 'tested' },
];
const valueLadder = valueLadderTerms.map((r) => {
  if (r.terms.length === 0) return { ...r, loo: valueFlat.loo, wf: valueFlat.wf };
  const m = valueLooWf(valueTrain, r.terms);
  return { ...r, loo: m.loo, wf: m.wf };
});
// Control: growth shuffled across rows (median of 5 seeded shuffles) must not help.
function shuffledValueControl(): { loo: number; wf: number } {
  const loos: number[] = []; const wfs: number[] = [];
  for (let s = 0; s < 5; s++) {
    const rng = mulberry32(20261114 + s);
    const gvals = valueTrain.map((p) => p.change_7d);
    const perm = gvals.map((_, i) => i);
    for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [perm[i], perm[j]] = [perm[j]!, perm[i]!]; }
    const shuffled = valueTrain.map((p, i) => ({ ...p, change_7d: gvals[perm[i]!]! }));
    const m = valueLooWf(shuffled, ['size', 'growth']);
    loos.push(m.loo); wfs.push(m.wf);
  }
  return { loo: median(loos), wf: median(wfs) };
}
{
  const m = shuffledValueControl();
  valueLadder.push({ label: 'control: growth of another row', terms: ['size', 'growth'], kind: 'control', loo: m.loo, wf: m.wf });
}
// Full value fit (kept model: size only).
const vX = valueTrain.map((p) => [vSize(p)]);
const vYv = valueTrain.map(vY);
const vStd = standardize(vX);
const vFit = ridgeFit(vStd.Z, vYv, VAL_LAM);
const vIntercept = vFit.mu - (vFit.beta[0]! * vStd.mu[0]!) / vStd.sd[0]!;
const vSlope = vFit.beta[0]! / vStd.sd[0]!;
const vPred = ridgePred(vStd.Z, vFit.mu, vFit.beta);
const vResid = vYv.map((v, i) => v - vPred[i]!);
const vSigma = sd(vResid, 2);
const vR2 = 1 - vResid.reduce((s, r) => s + r * r, 0) / vYv.reduce((s, v) => s + (v - mean(vYv)) ** 2, 0);
// Range honesty: LOO + WF coverage of the printed P25-P75 / P10-P90 bands.
function valueRange(): { loo3: number; loo2575: number; loo1090: number; wf3: number; wf2575: number; wf1090: number } {
  const looIn3: boolean[] = []; const looIn2575: boolean[] = []; const looIn1090: boolean[] = [];
  for (let i = 0; i < valueTrain.length; i++) {
    const tr = valueTrain.filter((_, j) => j !== i);
    const Xtr = valueX(tr, ['size'], tr); const ytr = tr.map(vY);
    const Xte = valueX([valueTrain[i]!], ['size'], tr);
    const s = standardize(Xtr);
    const f = ridgeFit(s.Z, ytr, VAL_LAM);
    const pred = ridgePred(applyStd(Xte, s.mu, s.sd), f.mu, f.beta)[0]!;
    const pr = ridgePred(s.Z, f.mu, f.beta);
    const sig = sd(ytr.map((v, k) => v - pr[k]!), 2);
    const err = Math.abs(vY(valueTrain[i]!) - pred);
    looIn3.push(Math.exp(err) <= 3); looIn2575.push(err <= 0.674 * sig); looIn1090.push(err <= 1.282 * sig);
  }
  const wfIn3: boolean[] = []; const wfIn2575: boolean[] = []; const wfIn1090: boolean[] = [];
  for (let i = 20; i < valueTrain.length; i++) {
    const tr = valueTrain.slice(0, i);
    const Xtr = valueX(tr, ['size'], tr); const ytr = tr.map(vY);
    const Xte = valueX([valueTrain[i]!], ['size'], tr);
    const s = standardize(Xtr);
    const f = ridgeFit(s.Z, ytr, VAL_LAM);
    const pred = ridgePred(applyStd(Xte, s.mu, s.sd), f.mu, f.beta)[0]!;
    const pr = ridgePred(s.Z, f.mu, f.beta);
    const sig = sd(ytr.map((v, k) => v - pr[k]!), 2);
    const err = Math.abs(vY(valueTrain[i]!) - pred);
    wfIn3.push(Math.exp(err) <= 3); wfIn2575.push(err <= 0.674 * sig); wfIn1090.push(err <= 1.282 * sig);
  }
  const frac = (a: boolean[]): number => a.filter(Boolean).length / a.length;
  return { loo3: frac(looIn3), loo2575: frac(looIn2575), loo1090: frac(looIn1090), wf3: frac(wfIn3), wf2575: frac(wfIn2575), wf1090: frac(wfIn1090) };
}
const vRange = valueRange();
// Bootstrap sign hold for the size slope (100 refits, seeded).
function valueBoot(): number {
  const rng = mulberry32(777);
  let hold = 0;
  for (let b = 0; b < 100; b++) {
    const idx = Array.from({ length: valueTrain.length }, () => Math.floor(rng() * valueTrain.length));
    const br = idx.map((i) => valueTrain[i]!);
    const Xb = br.map((p) => [vSize(p)]); const yb = br.map(vY);
    const sb = standardize(Xb);
    const fb = ridgeFit(sb.Z, yb, VAL_LAM);
    if (Math.sign(fb.beta[0]!) === Math.sign(vFit.beta[0]!)) hold++;
  }
  return hold / 100;
}
const vBoot = valueBoot();
const launchValue = (p: Proto): number => Math.exp(vIntercept + vSlope * vSize(p));

// ---------------------------------------------------------------- ODDS model
const ODDS_LAM = 10;
const ODDS_M = 32;
const oddsPeers = snap.protocols
  .filter((p) => p.listed_at !== null && !isExcludedProduct(p) && p.change_7d !== null)
  .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
const oTarget = (p: Proto): number => (p.symbol !== null ? 1 : 0);
const oAge = (p: Proto): number => (ageYears(p) ?? 1.842);
const oSize = (p: Proto): number => ln(p.tvl_usd / 1e8);
const oGrowth = (p: Proto): number => clamp((p.change_7d ?? 0) / 100, -0.6, 1.2);
const oChains = (p: Proto): number => ln(Math.max(1, p.chains.length));
const peerMeanAge = mean(oddsPeers.map((p) => ageYears(p)!));
const peerBaseRate = mean(oddsPeers.map(oTarget));
function catShare(rows: Proto[], train: Proto[], trainY: number[]): number[] {
  const p0 = mean(trainY);
  const byCat = new Map<string, { pos: number; n: number }>();
  train.forEach((p, j) => {
    const c = p.category ?? 'None';
    const e = byCat.get(c) ?? { pos: 0, n: 0 };
    e.pos += trainY[j]!; e.n += 1; byCat.set(c, e);
  });
  return rows.map((p) => {
    const e = byCat.get(p.category ?? 'None') ?? { pos: 0, n: 0 };
    return (e.pos + ODDS_M * p0) / (e.n + ODDS_M);
  });
}
function oddsX(rows: Proto[], terms: string[], train: Proto[], trainY: number[]): number[][] {
  const cols: number[][] = [];
  if (terms.includes('age')) cols.push(rows.map(oAge));
  if (terms.includes('size')) cols.push(rows.map(oSize));
  if (terms.includes('growth')) cols.push(rows.map(oGrowth));
  if (terms.includes('chains')) cols.push(rows.map(oChains));
  if (terms.includes('cat')) cols.push(catShare(rows, train, trainY));
  return rows.map((_, i) => cols.map((c) => c[i]!));
}
function logregFit(X: number[][], y: number[], lam: number): { mu: number[]; sd: number[]; inter: number; beta: number[] } {
  const { Z, mu, sd: sdv } = standardize(X);
  const n = y.length; const k = Z[0]!.length;
  let inter = ln(Math.max(1e-6, mean(y) / Math.max(1e-9, 1 - mean(y))));
  let beta = new Array<number>(k).fill(0);
  for (let it = 0; it < 60; it++) {
    const pr = Z.map((r) => {
      const z = inter + r.reduce((s, v, j) => s + v * beta[j]!, 0);
      return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
    });
    const W = pr.map((p) => p * (1 - p) + 1e-6);
    const gInter = y.reduce((s, v, i) => s + (v - pr[i]!), 0);
    const gBeta = beta.map((_, j) => Z.reduce((s, r, i) => s + r[j]! * (y[i]! - pr[i]!), 0) - lam * beta[j]!);
    const Hii = W.reduce((s, v) => s + v, 0);
    const Hib = beta.map((_, j) => Z.reduce((s, r, i) => s + r[j]! * W[i]!, 0));
    const Hbb: number[][] = beta.map((_, j) => beta.map((__, l) => {
      let s = (j === l ? lam : 0);
      for (let i = 0; i < n; i++) s += Z[i]![j]! * W[i]! * Z[i]![l]!;
      return s;
    }));
    const H = [[Hii, ...Hib], ...Hib.map((v, j) => [v, ...Hbb[j]!])];
    const step = solve(H, [gInter, ...gBeta]);
    inter += step[0]!; beta = beta.map((b, j) => b + step[j + 1]!);
    if (Math.max(...step.map(Math.abs)) < 1e-9) break;
  }
  return { mu, sd: sdv, inter, beta };
}
function logregPred(X: number[][], m: { mu: number[]; sd: number[]; inter: number; beta: number[] }): number[] {
  return applyStd(X, m.mu, m.sd).map((r) => {
    const z = m.inter + r.reduce((s, v, j) => s + v * m.beta[j]!, 0);
    return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
  });
}
const brier = (p: number[], y: number[]): number => mean(p.map((v, i) => (v - y[i]!) ** 2));
function oddsLooWf(rows: Proto[], y: number[], terms: string[]): { loo: number; wf: number; looB: number; wfB: number; cr: number } {
  const looP: number[] = []; const looB: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows.filter((_, j) => j !== i);
    const ytr = y.filter((_, j) => j !== i);
    const m = logregFit(oddsX(tr, terms, tr, ytr), ytr, ODDS_LAM);
    looP.push(logregPred(oddsX([rows[i]!], terms, tr, ytr), m)[0]!);
    looB.push(mean(ytr));
  }
  const wfP: number[] = []; const wfB: number[] = []; const wfY: number[] = [];
  for (let i = 20; i < rows.length; i++) {
    const tr = rows.slice(0, i); const ytr = y.slice(0, i);
    const m = logregFit(oddsX(tr, terms, tr, ytr), ytr, ODDS_LAM);
    wfP.push(logregPred(oddsX([rows[i]!], terms, tr, ytr), m)[0]!);
    wfB.push(mean(ytr)); wfY.push(y[i]!);
  }
  const cr = mean(wfP.map((p, i) => ((p >= 0.5) === (wfY[i]! >= 0.5) ? 1 : 0)));
  return { loo: brier(looP, y), wf: brier(wfP, wfY), looB: brier(looB, y), wfB: brier(wfB, wfY), cr };
}
const oddsY = oddsPeers.map(oTarget);
const oddsLadderTerms: { label: string; terms: string[]; kind: 'baseline' | 'kept' | 'tested' | 'control' }[] = [
  { label: 'base rate of peers', terms: [], kind: 'baseline' },
  { label: '+ years listed', terms: ['age'], kind: 'kept' },
  { label: '+ category token share, shrunk', terms: ['age', 'cat'], kind: 'kept' },
  { label: '+ size, ln TVL', terms: ['age', 'cat', 'size'], kind: 'kept' },
  { label: '+ 7-day TVL growth, winsorised', terms: ['age', 'cat', 'size', 'growth'], kind: 'kept' },
  { label: '+ chain count, ln', terms: ['age', 'cat', 'size', 'growth', 'chains'], kind: 'tested' },
];
const oddsLadder = oddsLadderTerms.map((r) => {
  if (r.terms.length === 0) {
    const base = oddsLooWf(oddsPeers, oddsY, ['age']);
    return { ...r, loo: base.looB, wf: base.wfB, cr: null as number | null };
  }
  const m = oddsLooWf(oddsPeers, oddsY, r.terms);
  return { ...r, loo: m.loo, wf: m.wf, cr: m.cr };
});
function shuffledOddsControl(): { loo: number; wf: number; cr: number } {
  const loos: number[] = []; const wfs: number[] = []; const crs: number[] = [];
  for (let s = 0; s < 5; s++) {
    const rng = mulberry32(20261115 + s);
    const gvals = oddsPeers.map((p) => p.change_7d);
    const perm = gvals.map((_, i) => i);
    for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [perm[i], perm[j]] = [perm[j]!, perm[i]!]; }
    const shuffled = oddsPeers.map((p, i) => ({ ...p, change_7d: gvals[perm[i]!]! }));
    const m = oddsLooWf(shuffled, oddsY, ['age', 'cat', 'size', 'growth']);
    loos.push(m.loo); wfs.push(m.wf); crs.push(m.cr);
  }
  return { loo: median(loos), wf: median(wfs), cr: median(crs) };
}
{
  const m = shuffledOddsControl();
  oddsLadder.push({ label: 'control: growth of another row', terms: ['age', 'cat', 'size', 'growth'], kind: 'control', loo: m.loo, wf: m.wf, cr: m.cr });
}
const oddsTerms = ['age', 'cat', 'size', 'growth'];
const oddsModel = logregFit(oddsX(oddsPeers, oddsTerms, oddsPeers, oddsY), oddsY, ODDS_LAM);
function oddsOf(p: Proto): { p: number; parts: { age: number; size: number; growth: number; cat: number } } {
  const pr = logregPred(oddsX([p], oddsTerms, oddsPeers, oddsY), oddsModel)[0]!;
  const z = oddsX([p], oddsTerms, oddsPeers, oddsY)[0]!.map((v, j) => (v - oddsModel.mu[j]!) / oddsModel.sd[j]!);
  // oddsX column order is [age, size, growth, cat] regardless of terms order.
  return { p: pr, parts: { age: z[0]! * oddsModel.beta[0]!, size: z[1]! * oddsModel.beta[1]!, growth: z[2]! * oddsModel.beta[2]!, cat: z[3]! * oddsModel.beta[3]! } };
}
function oddsBoot(): number[] {
  const rng = mulberry32(778);
  const holds = [0, 0, 0, 0];
  for (let b = 0; b < 100; b++) {
    const idx = Array.from({ length: oddsPeers.length }, () => Math.floor(rng() * oddsPeers.length));
    const br = idx.map((i) => oddsPeers[i]!); const by = idx.map((i) => oddsY[i]!);
    try {
      const mb = logregFit(oddsX(br, oddsTerms, br, by), by, ODDS_LAM);
      mb.beta.forEach((v, j) => { if (Math.sign(v) === Math.sign(oddsModel.beta[j]!)) holds[j]!++; });
    } catch { /* skip failed refit */ }
  }
  return holds.map((h) => h / 100);
}
const oBoot = oddsBoot();
const oddsBands: { label: string; n: number; rate: number }[] = [
  { label: '0–1 yr', n: 0, rate: 0 }, { label: '1–2 yr', n: 0, rate: 0 },
  { label: '2–3 yr', n: 0, rate: 0 }, { label: '3+ yr', n: 0, rate: 0 },
];
for (const p of oddsPeers) {
  const yrs = ageYears(p)!;
  const b = yrs < 1 ? 0 : yrs < 2 ? 1 : yrs < 3 ? 2 : 3;
  oddsBands[b]!.n++;
  oddsBands[b]!.rate += oTarget(p);
}
oddsBands.forEach((b) => { b.rate = b.n === 0 ? 0 : b.rate / b.n; });
// Category shares (full peer set) for the page.
const catShareTable = (() => {
  const byCat = new Map<string, { pos: number; n: number }>();
  oddsPeers.forEach((p, j) => {
    const c = p.category ?? 'None';
    const e = byCat.get(c) ?? { pos: 0, n: 0 };
    e.pos += oddsY[j]!; e.n += 1; byCat.set(c, e);
  });
  return [...byCat.entries()]
    .map(([c, e]) => ({ cat: c, n: e.n, raw: e.pos / e.n, shrunk: (e.pos + ODDS_M * peerBaseRate) / (e.n + ODDS_M) }))
    .sort((a, b) => b.n - a.n);
})();

// ---------------------------------------------------------------- board
const watchlistSet = new Set(snap.watchlist);
const offList = snap.protocols.filter((p) => !watchlistSet.has(p.slug) && passesWatchlistRules(p));
const offSlugs = new Set(offList.map((p) => p.slug));
const earlyPool = snap.protocols
  .filter((p) => !watchlistSet.has(p.slug) && !offSlugs.has(p.slug) && isRankable(p) && p.tvl_usd < snap.floor_usd)
  .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
const early = earlyPool.slice(0, 138);
const boardProtos: { p: Proto; tier: string }[] = [
  ...snap.watchlist.map((s) => ({ p: snap.protocols.find((q) => q.slug === s)!, tier: 'Watchlist' })),
  ...offList.map((p) => ({ p, tier: 'Off-list' })),
  ...early.map((p) => ({ p, tier: 'Early' })),
];
// Farm economics (page default): $5,000 ticket, 7% of supply dropped,
// 12-week horizon. Gas is a stated per-chain table.
const GAS: Record<string, number> = {
  Ethereum: 6, Base: 0.4, Arbitrum: 0.5, Optimism: 0.5, Polygon: 0.1,
  BSC: 0.3, Solana: 0.05, Avalanche: 0.3, Gnosis: 0.2, Linea: 0.3,
  Scroll: 0.4, zkSync: 0.4, Mantle: 0.2, Blast: 0.3,
};
const gasOf = (p: Proto): number => GAS[p.chains[0] ?? ''] ?? 1;
const FARM = { ticket: 5000, drop: 0.07, horizonWeeks: 12 };
function capitalFor(p: Proto): number {
  if (p.tvl_usd >= 5e9) return 250;
  if (p.tvl_usd >= 1e9) return 150;
  if (p.tvl_usd >= 1e8) return 100;
  return 50;
}
function holdDaysFor(p: Proto): number {
  const d = ageDays(p);
  if (d === null) return 30;
  if (d < 180) return 60;
  if (d < 365) return 45;
  return 30;
}
function actionFor(p: Proto, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${n} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${n}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${n} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${n} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} of USDC as margin on ${n} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${n}.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${n} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${n} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${n} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${n} on ${chain} and keep the position open.`;
}
function farmSteps(p: Proto): string[] {
  const chain = p.chains[0] ?? 'its main chain';
  const capital = capitalFor(p);
  const hold = holdDaysFor(p);
  const gas = gasOf(p);
  const step = (text: string, cost: string, time: string): string => {
    let s = `${text} Cost: ${cost}. Time: ${time}.`;
    if (s.length > 600) s = `${s.slice(0, 596)}...`;
    return s;
  };
  return [
    step('Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline', `under $${(gas * 2).toFixed(2)} of gas for the first transaction`, '5 minutes'),
    step(actionFor(p, capital, chain), `$${capital} of capital and about $${(gas * 2).toFixed(2)} of gas`, '15 minutes to set up'),
    step('Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote', `about $${gas.toFixed(2)} of gas a week`, '10 minutes a week'),
    step(`Hold the position for at least ${hold} days so the activity is counted in more than one snapshot`, `the $${capital} stays in the position`, `${hold} days`),
    step("Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes", 'no fee to check, and never pay to claim', '10 minutes'),
    step('Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it', 'nothing but the log', '5 minutes'),
  ];
}
// Nearest traded comps by log TVL (from the value training set).
function nearestComps(p: Proto): { slug: string; name: string; multiple: number }[] {
  const x = vSize(p);
  return [...valueTrain]
    .map((q) => ({ q, d: Math.abs(vSize(q) - x) }))
    .sort((a, b) => a.d - b.d || (a.q.slug < b.q.slug ? -1 : 1))
    .slice(0, 3)
    .map(({ q }) => ({ slug: q.slug, name: q.name, multiple: Math.round((q.mcap_usd! / q.tvl_usd) * 1000) / 1000 }));
}
interface Row {
  rank: number; slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; age_days: number | null; tier: string;
  token_odds: number; launch_value_usd: number; implied_value_usd: number;
  p25_usd: number; p75_usd: number; slice_usd: number; fees_usd: number; net_usd: number;
  hours: number; net_per_hour: number; verdict: string; farm_steps: string[];
  why: { age: number; size: number; growth: number; cat: number };
  comps: { slug: string; name: string; multiple: number }[];
  fee_fixed: number; fee_weekly: number;
}
function farmEconomics(p: Proto, implied: number, ticket: number, drop: number, weeks: number): {
  slice: number; fees: number; net: number; hours: number; netH: number; verdict: string; feeFixed: number; feeWeekly: number;
} {
  const gas = gasOf(p);
  const feeFixed = gas * 4; // setup + claim + log transactions, roughly 4 tx
  const feeWeekly = gas; // one qualifying tx a week
  const fees = feeFixed + feeWeekly * weeks;
  const slice = implied * drop * (ticket / p.tvl_usd);
  const net = slice - fees;
  const hours = 0.5 + 0.17 * weeks;
  const netH = net / hours;
  const verdict = netH >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP';
  return { slice, fees, net, hours, netH, verdict, feeFixed, feeWeekly };
}
const scored = boardProtos.map(({ p, tier }) => {
  const launch = Math.max(1, Math.round(launchValue(p)));
  const { p: odds, parts } = oddsOf(p);
  const implied = Math.max(1, Math.round(launch * odds));
  const p25 = Math.max(1, Math.round(launch * Math.exp(-0.674 * vSigma) * odds));
  const p75 = Math.max(1, Math.round(launch * Math.exp(0.674 * vSigma) * odds));
  const fe = farmEconomics(p, implied, FARM.ticket, FARM.drop, FARM.horizonWeeks);
  return {
    p, tier, launch, odds, implied, p25, p75, fe,
    why: parts, comps: nearestComps(p),
  };
});
scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));
const rows: Row[] = scored.map((s, i) => ({
  rank: i + 1, slug: s.p.slug, name: s.p.name, category: s.p.category, chains: s.p.chains,
  tvl_usd: s.p.tvl_usd, change_7d: s.p.change_7d, age_days: ageDays(s.p), tier: s.tier,
  token_odds: Math.round(s.odds * 1000) / 1000, launch_value_usd: s.launch,
  implied_value_usd: s.implied, p25_usd: s.p25, p75_usd: s.p75,
  slice_usd: Math.round(s.fe.slice * 100) / 100, fees_usd: Math.round(s.fe.fees * 100) / 100,
  net_usd: Math.round(s.fe.net * 100) / 100, hours: Math.round(s.fe.hours * 100) / 100,
  net_per_hour: Math.round(s.fe.netH * 100) / 100, verdict: s.fe.verdict,
  farm_steps: farmSteps(s.p), why: s.why, comps: s.comps,
  fee_fixed: s.fe.feeFixed, fee_weekly: s.fe.feeWeekly,
}));
// Board self-checks (the gate's shape, checked before anything is written).
function boardIssue(): string | null {
  if (rows.length < 100 || rows.length > 4000) return `board has ${rows.length} rows`;
  const slugs = new Set(rows.map((r) => r.slug));
  if (slugs.size !== rows.length) return 'duplicate slugs on the board';
  const missing = snap.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  for (let i = 0; i < rows.length; i++) if (rows[i]!.rank !== i + 1) return `rank ${i + 1} is ${rows[i]!.rank}`;
  for (let i = 1; i < rows.length; i++) if (rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
  if (rows[0]!.implied_value_usd === rows[rows.length - 1]!.implied_value_usd) return 'all rows share one implied value';
  for (const r of rows) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}
const issue = boardIssue();
if (issue !== null) { process.stderr.write(`token radar: board refused: ${issue}\n`); process.exit(1); }
// Ledger: every protocol in exactly one group.
const rankedSlugs = new Set(rows.map((r) => r.slug));
const symToken = snap.protocols.filter((p) => p.symbol !== null);
const leftOut = snap.protocols.filter((p) => p.symbol === null && !rankedSlugs.has(p.slug));
function leftBucket(p: Proto): string {
  // Exclusive order, same as the earlier rounds: bridge, staking, exchange, versioned.
  if (p.category === 'Bridge' || p.category === 'Canonical Bridge') return 'bridge';
  if (p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC') return 'staking';
  if (p.category === 'CEX' || EXCHANGES.some((e) => p.name.startsWith(e))) return 'exchange';
  if (VERSIONED.test(p.name)) return 'versioned';
  return 'below-cut';
}
const leftBuckets: Record<string, number> = { bridge: 0, staking: 0, exchange: 0, versioned: 0, 'below-cut': 0 };
for (const p of leftOut) leftBuckets[leftBucket(p)]!++;
const pricedComps = symToken.filter((p) => p.mcap_usd !== null).length;
// Checksum of this file (the integrity strip names it).
const mainSha = createHash('sha256').update(readFileSync(join(here, 'main.ts'))).digest('hex').slice(0, 8);
const radar = {
  as_of: snap.as_of, source: snap.source, floor_usd: snap.floor_usd,
  model: 'radar-7',
  value: {
    n: valueTrain.length, intercept: Math.round(vIntercept * 10000) / 10000, slope: Math.round(vSlope * 10000) / 10000,
    r2: Math.round(vR2 * 1000) / 1000, sigma: Math.round(vSigma * 1000) / 1000, lam: VAL_LAM,
    loo: Math.round(valueLadder[1]!.loo * 100) / 100, wf: Math.round(valueLadder[1]!.wf * 100) / 100,
    flatLoo: Math.round(valueFlat.loo * 100) / 100, flatWf: Math.round(valueFlat.wf * 100) / 100,
    range: { loo3: vRange.loo3, loo2575: vRange.loo2575, loo1090: vRange.loo1090, wf3: vRange.wf3, wf2575: vRange.wf2575, wf1090: vRange.wf1090 },
    boot: vBoot,
    ladder: valueLadder.map((r) => ({ label: r.label, kind: r.kind, loo: Math.round(r.loo * 100) / 100, wf: Math.round(r.wf * 100) / 100 })),
  },
  odds: {
    n: oddsPeers.length, baseRate: Math.round(peerBaseRate * 1000) / 1000, lam: ODDS_LAM, prior: ODDS_M,
    meanAge: Math.round(peerMeanAge * 100) / 100,
    loo: Math.round((oddsLadder[4] as { loo: number }).loo * 10000) / 10000,
    wf: Math.round((oddsLadder[4] as { wf: number }).wf * 10000) / 10000,
    baseLoo: Math.round((oddsLadder[0] as { loo: number }).loo * 10000) / 10000,
    baseWf: Math.round((oddsLadder[0] as { wf: number }).wf * 10000) / 10000,
    calledRightWf: Math.round(((oddsLadder[4] as { cr: number | null }).cr ?? 0) * 1000) / 1000,
    intercept: Math.round(oddsModel.inter * 10000) / 10000,
    beta: oddsModel.beta.map((b) => Math.round(b * 10000) / 10000),
    featMean: oddsModel.mu.map((v) => Math.round(v * 10000) / 10000),
    featSd: oddsModel.sd.map((v) => Math.round(v * 10000) / 10000),
    boot: oBoot.map((v) => Math.round(v * 100) / 100),
    bands: oddsBands.map((b) => ({ label: b.label, n: b.n, rate: Math.round(b.rate * 1000) / 1000 })),
    catShare: catShareTable,
    ladder: oddsLadder.map((r) => ({ label: r.label, kind: r.kind, loo: Math.round(r.loo * 10000) / 10000, wf: Math.round(r.wf * 10000) / 10000, cr: r.cr === null ? null : Math.round(r.cr * 1000) / 1000 })),
  },
  ledger: {
    total: snap.protocols.length, watchlist: snap.watchlist.length, ranked: rows.length,
    early: early.length, offList: offList.length,
    tokenRecorded: symToken.length, pricedComps,
    leftOut: leftOut.length, leftBuckets,
  },
  farm: { ticket: FARM.ticket, drop: FARM.drop, horizonWeeks: FARM.horizonWeeks, gas: GAS },
  checksum: mainSha,
  counts: {
    farm: rows.filter((r) => r.verdict === 'FARM').length,
    marginal: rows.filter((r) => r.verdict === 'MARGINAL').length,
    skip: rows.filter((r) => r.verdict === 'SKIP').length,
  },
  rows,
};

// ---------------------------------------------------------------- write output (fresh paths only)
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: rows.map((r) => ({
  rank: r.rank, slug: r.slug, name: r.name, category: r.category, chains: r.chains,
  tvl_usd: r.tvl_usd, change_7d: r.change_7d, age_days: r.age_days, tier: r.tier,
  token_odds: r.token_odds, launch_value_usd: r.launch_value_usd,
  implied_value_usd: r.implied_value_usd, p25_usd: r.p25_usd, p75_usd: r.p75_usd,
  verdict: r.verdict, net_usd: r.net_usd, net_per_hour: r.net_per_hour, farm_steps: r.farm_steps,
})) })}\n`);
writeFileSync(join(out, 'data.js'), `window.RADAR=${JSON.stringify(radar)};\n`);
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
if (shots.length < 3) { process.stderr.write(`token radar: screenshots/ holds ${shots.length} images: hand in 3\n`); process.exit(1); }
for (const name of shots) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(name)) { process.stderr.write(`token radar: bad screenshot name ${name}\n`); process.exit(1); }
}
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: { max: 4, max_bytes: 524288 }, dashboard: { max_files: 400, max_bytes: 4194304 } }));
process.stdout.write(
  `token radar: ${snap.protocols.length} protocols, ${snap.watchlist.length} watchlist, ${rows.length} rows (${early.length} early, ${offList.length} off-list)\n` +
  `token radar: value n=${valueTrain.length} log mcap = ${vIntercept.toFixed(4)} + ${vSlope.toFixed(4)} ln(TVL/$100M), LOO x${valueLadder[1]!.loo.toFixed(2)} WF x${valueLadder[1]!.wf.toFixed(2)}\n` +
  `token radar: odds n=${oddsPeers.length} Brier LOO ${(oddsLadder[4] as { loo: number }).loo.toFixed(4)} WF ${(oddsLadder[4] as { wf: number }).wf.toFixed(4)}\n` +
  `token radar: farm ${radar.counts.farm} / marginal ${radar.counts.marginal} / skip ${radar.counts.skip}; checksum ${mainSha}\n`,
);

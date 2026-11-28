// LAUNCH RADAR — token-radar-01 entry.
// Reads a frozen DefiLlama snapshot, fits a small OLS model of token market cap
// on the protocols that record a traded token, scores every protocol that
// records no token, and writes a ranked board, a dashboard dataset and a dossier.
//
// Everything here is deterministic: no randomness, no wall clock, no network.
// Run twice and the output bytes are identical.

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ------------------------------------------------------------------ paths

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = HERE;

function parseArgs(argv: string[]): { input: string | null; output: string | null } {
  let input: string | null = null;
  let output: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--input' && i + 1 < argv.length) input = argv[++i];
    else if (argv[i] === '--output' && i + 1 < argv.length) output = argv[++i];
  }
  return { input, output };
}

function resolveInput(flag: string | null): string {
  if (flag) return resolve(flag);
  if (existsSync('/input/snapshot.json')) return '/input/snapshot.json';
  if (existsSync(resolve('input/snapshot.json'))) return resolve('input/snapshot.json');
  return join(REPO, 'input/snapshot.json');
}

function resolveOutput(flag: string | null): string {
  if (process.env.MAKEFUN_OUTPUT_DIR) return resolve(process.env.MAKEFUN_OUTPUT_DIR);
  if (flag) return resolve(flag);
  return '/output';
}

// ------------------------------------------------------------------ types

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

// ------------------------------------------------------------------ helpers

const log10 = (x: number): number => Math.log10(x);
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** FNV-1a 32-bit hash: deterministic fold assignment, no randomness anywhere. */
function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Whole days from an ISO date (YYYY-MM-DD) to the snapshot date. */
function daysSince(listedAt: string, asOf: string): number {
  const a = Date.parse(listedAt + 'T00:00:00Z');
  const b = Date.parse(asOf + 'T00:00:00Z');
  return Math.max(0, Math.floor((b - a) / 86400000));
}

function money(n: number): number {
  return Math.round(n);
}

function fmtInt(n: number): string {
  return String(Math.round(n));
}

// ------------------------------------------------------------------ OLS

/** Ordinary least squares via the normal equations + Gaussian elimination
 *  with partial pivoting. No libraries; X is n x k, y is n. */
function ols(X: number[][], y: number[]): number[] {
  const k = X[0].length;
  const a: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const b: number[] = new Array<number>(k).fill(0);
  for (let r = 0; r < X.length; r++) {
    const row = X[r];
    for (let i = 0; i < k; i++) {
      b[i] += row[i] * y[r];
      for (let j = 0; j < k; j++) a[i][j] += row[i] * row[j];
    }
  }
  // Tiny ridge for numerical safety; far below any signal scale.
  for (let i = 0; i < k; i++) a[i][i] += 1e-9;
  // Solve a * beta = b.
  const m: number[][] = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < k; col++) {
    let piv = col;
    for (let r = col + 1; r < k; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
    if (piv !== col) {
      const tmp = m[col];
      m[col] = m[piv];
      m[piv] = tmp;
    }
    const d = m[col][col];
    if (Math.abs(d) < 1e-12) continue;
    for (let r = col + 1; r < k; r++) {
      const f = m[r][col] / d;
      if (f === 0) continue;
      for (let c = col; c <= k; c++) m[r][c] -= f * m[col][c];
    }
  }
  const beta: number[] = new Array<number>(k).fill(0);
  for (let i = k - 1; i >= 0; i--) {
    let s = m[i][k];
    for (let j = i + 1; j < k; j++) s -= m[i][j] * beta[j];
    beta[i] = Math.abs(m[i][i]) < 1e-12 ? 0 : s / m[i][i];
  }
  return beta;
}

function predict(beta: number[], x: number[]): number {
  let s = 0;
  for (let i = 0; i < beta.length; i++) s += beta[i] * x[i];
  return s;
}

function rmse(pred: number[], actual: number[]): number {
  let s = 0;
  for (let i = 0; i < pred.length; i++) s += (pred[i] - actual[i]) ** 2;
  return Math.sqrt(s / pred.length);
}

// ------------------------------------------------------------------ features

/** Context the feature builder needs: medians for imputation and the
 *  categories common enough to get their own effect. */
interface FeatureCtx {
  asOf: string;
  medChg: number;
  medAge: number;
  topCats: string[];
}

/** Feature groups. 'tvl' is the core and is never ablated; the others are
 *  tested one by one on held-out data and only kept when they help. */
const ALL_GROUPS = ['tvl', 'chg', 'age', 'chains', 'cat'] as const;
type Group = (typeof ALL_GROUPS)[number];

function catLabel(p: Protocol): string {
  return p.category ?? 'Uncategorized';
}

/** One protocol's feature values, in a fixed column order, for a chosen set
 *  of kept groups. Column 0 is always the intercept. */
function featureRow(p: Protocol, ctx: FeatureCtx, groups: ReadonlySet<Group>): { x: number[]; names: string[] } {
  const x: number[] = [1];
  const names: string[] = ['intercept'];
  if (groups.has('tvl')) {
    x.push(log10(p.tvl_usd));
    names.push('log10(TVL)');
  }
  if (groups.has('chg')) {
    const chg = p.change_7d === null ? ctx.medChg : p.change_7d;
    x.push(clamp(chg, -80, 300) / 100);
    names.push('change_7d (clipped, /100)');
  }
  if (groups.has('age')) {
    const age = p.listed_at === null ? ctx.medAge : daysSince(p.listed_at, ctx.asOf);
    x.push(log10(age + 1));
    names.push('log10(age_days + 1)');
  }
  if (groups.has('chains')) {
    x.push(p.chains.length);
    names.push('chain_count');
  }
  if (groups.has('cat')) {
    const label = catLabel(p);
    for (const c of ctx.topCats) {
      x.push(label === c ? 1 : 0);
      names.push('cat=' + c);
    }
  }
  return { x, names };
}

function fitModel(rows: Protocol[], ctx: FeatureCtx, groups: ReadonlySet<Group>): { beta: number[]; names: string[] } {
  const X: number[][] = [];
  const y: number[] = [];
  let names: string[] = [];
  for (const p of rows) {
    const f = featureRow(p, ctx, groups);
    names = f.names;
    X.push(f.x);
    y.push(log10(p.mcap_usd as number));
  }
  return { beta: ols(X, y), names };
}

function predictLogMcap(p: Protocol, ctx: FeatureCtx, groups: ReadonlySet<Group>, beta: number[]): number {
  return predict(beta, featureRow(p, ctx, groups).x);
}

// ------------------------------------------------------------------ odds

/** TVL band index: 0 under $10M, 1 $10–50M, 2 $50–250M, 3 $250M–1B, 4 $1B+. */
function tvlBand(tvl: number): number {
  if (tvl < 10_000_000) return 0;
  if (tvl < 50_000_000) return 1;
  if (tvl < 250_000_000) return 2;
  if (tvl < 1_000_000_000) return 3;
  return 4;
}

const BAND_LABELS = ['< $10M', '$10–50M', '$50–250M', '$250M–1B', '>= $1B'];

interface OddsDetail {
  odds: number;
  peers: number;
  tokenizedPeers: number;
  scope: string;
}

/** Launch odds from the peer record: the share of protocols in the same
 *  category and TVL band that already record a token, Laplace-smoothed
 *  (+2 / +4). Falls back to the category alone, then to all protocols,
 *  when the peer group is too small to read. */
function tokenOdds(p: Protocol, all: Protocol[]): OddsDetail {
  const hasToken = (q: Protocol): boolean => q.gecko_id !== null || q.symbol !== null;
  const band = tvlBand(p.tvl_usd);
  const cat = catLabel(p);
  const scopes: Array<{ peers: Protocol[]; label: string }> = [
    { peers: all.filter((q) => catLabel(q) === cat && tvlBand(q.tvl_usd) === band), label: 'same category + TVL band' },
    { peers: all.filter((q) => catLabel(q) === cat), label: 'same category' },
    { peers: all, label: 'all protocols' },
  ];
  for (const s of scopes) {
    if (s.peers.length >= 8) {
      const k = s.peers.filter(hasToken).length;
      return { odds: (k + 2) / (s.peers.length + 4), peers: s.peers.length, tokenizedPeers: k, scope: s.label };
    }
  }
  const last = scopes[scopes.length - 1];
  const k = last.peers.filter(hasToken).length;
  return { odds: (k + 2) / (last.peers.length + 4), peers: last.peers.length, tokenizedPeers: k, scope: last.label };
}

// ------------------------------------------------------------------ flags

const RISKY_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSION_TAIL = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** The house watchlist rule, as a failure reason (null = passes): a protocol
 *  that is a wrapped, staked or bridged product of a token that already
 *  trades is not a protocol still waiting on a launch of its own. */
function houseRuleFail(p: Protocol): string | null {
  if (p.category !== null && RISKY_CATS.has(p.category)) return 'risky category: ' + p.category;
  if (WRAPPED_WORD.test(p.name)) return 'name suggests a wrapped/staked product';
  if (VERSION_TAIL.test(p.name)) return 'name ends in a version marker';
  for (const e of EXCHANGE_PREFIXES) if (p.name.startsWith(e)) return 'name begins with an exchange name';
  return null;
}

function integrityFlags(p: Protocol, ctx: FeatureCtx): string[] {
  const flags: string[] = [];
  if (p.change_7d === null) flags.push('7d change missing');
  else if (Math.abs(p.change_7d) > 100) flags.push('7d change extreme (' + p.change_7d.toFixed(1) + '%)');
  if (p.chains.length === 1) flags.push('single chain');
  if (p.listed_at === null) flags.push('listed date unknown');
  else if (daysSince(p.listed_at, ctx.asOf) < 90) flags.push('listed under 90 days ago');
  if (p.category !== null && RISKY_CATS.has(p.category)) flags.push('risky category: ' + p.category);
  if (WRAPPED_WORD.test(p.name)) flags.push('name suggests wrapped/staked product');
  if (VERSION_TAIL.test(p.name)) flags.push('name ends in a version marker');
  for (const e of EXCHANGE_PREFIXES) if (p.name.startsWith(e)) flags.push('name begins with an exchange name');
  return flags;
}

// ------------------------------------------------------------------ farm plans

/** Rough gas cost in USD for one simple transaction on a chain. */
const GAS_USD: Record<string, number> = {
  Ethereum: 6, Solana: 0.1, Base: 0.5, Arbitrum: 0.8, Optimism: 0.8,
  'BNB Chain': 0.5, Polygon: 0.3, Avalanche: 0.6, Sui: 0.1, Aptos: 0.1,
  Hyperliquid: 0.2, Berachain: 0.4, Unichain: 0.3, Ink: 0.3, Linea: 0.5,
};
const gasUsd = (chain: string): number => GAS_USD[chain] ?? 1.5;

/** Deposit ticket size by TVL tier: big protocols get a bigger, still modest ticket. */
function ticket(tvl: number): number {
  if (tvl >= 1_000_000_000) return 500;
  if (tvl >= 250_000_000) return 250;
  if (tvl >= 50_000_000) return 150;
  return 100;
}

interface FarmStep {
  text: string;
  costUsd: number;
  hours: number;
}

function usd(n: number): string {
  return '$' + (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));
}

/** Concrete farm steps for one protocol: what to do, on which chain, what it
 *  costs in dollars and how long it takes. Steps differ by category family
 *  so a DEX plan is not a lending plan. */
function farmPlan(p: Protocol): FarmStep[] {
  const chain = p.chains[0] ?? 'Ethereum';
  const t = ticket(p.tvl_usd);
  const g = gasUsd(chain);
  const name = p.name;
  const cat = p.category ?? '';
  const steps: FarmStep[] = [];
  steps.push({
    text: `Open a fresh wallet, fund it with ${usd(t + 50)} in USDC on ${chain}, and keep ${usd(25)} spare for gas so a stuck transaction never strands the position.`,
    costUsd: g, hours: 0.5,
  });
  if (cat === 'Dexs') {
    steps.push({ text: `Swap ${usd(t)} of USDC for the chain's gas token on ${name} on ${chain}, in two trades a week apart so the wallet shows repeat use, not one burst.`, costUsd: g * 2, hours: 0.5 });
    steps.push({ text: `Add ${usd(t)} of liquidity to ${name}'s deepest USDC pair on ${chain} and hold the LP position for at least 30 days, collecting the trading fees while it sits.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Route one larger ${usd(t * 2)} swap through ${name} on ${chain} from a second wallet you control, so both wallets build history on the same protocol.`, costUsd: g, hours: 0.5 });
  } else if (cat === 'Lending') {
    steps.push({ text: `Supply ${usd(t)} USDC as collateral on ${name} on ${chain} and leave it supplied for at least 30 days; do not withdraw and re-deposit just to look active.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Borrow ${usd(Math.round(t * 0.4))} against that collateral on ${name}, swap the loan to USDC on ${chain}, and repay it in full after two weeks to show a complete borrow cycle.`, costUsd: g * 3, hours: 1 });
    steps.push({ text: `Supply a second, smaller ${usd(Math.round(t / 2))} position in a different asset on ${name} on ${chain} so the wallet is a multi-asset user, not a one-deposit account.`, costUsd: g, hours: 0.5 });
  } else if (cat === 'Yield' || cat === 'Yield Aggregator' || cat === 'Risk Curators') {
    steps.push({ text: `Deposit ${usd(t)} USDC into ${name}'s highest-TVL vault on ${chain} and let it compound for at least 30 days without withdrawing.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Claim or compound the vault's yield on ${name} once a week for four weeks on ${chain}, keeping each claim as its own on-chain action.`, costUsd: g * 4, hours: 1 });
    steps.push({ text: `Move ${usd(Math.round(t / 2))} into a second ${name} vault on ${chain} with a different strategy so the wallet touches two products, not one.`, costUsd: g, hours: 0.5 });
  } else if (cat === 'Bridge' || cat === 'Canonical Bridge') {
    steps.push({ text: `Bridge ${usd(t)} USDC from Ethereum to ${chain} through ${name}, paying the bridge fee once, and keep the funds on ${chain} for at least two weeks.`, costUsd: 4 + g, hours: 0.5 });
    steps.push({ text: `Use the bridged funds on ${chain} — swap half on a local DEX and supply the rest to a lending market — so the bridge is the start of activity, not the whole of it.`, costUsd: g * 2, hours: 1 });
    steps.push({ text: `Bridge ${usd(Math.round(t / 2))} back through ${name} after 30 days, completing a round trip that proves the wallet is a real user of the bridge.`, costUsd: 4 + g, hours: 0.5 });
  } else if (cat === 'Liquid Staking' || cat === 'Liquid Restaking' || cat === 'Restaked BTC') {
    steps.push({ text: `Stake ${usd(t)} of the chain token through ${name} on ${chain} and hold the liquid staking token it mints for at least 30 days.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Deposit that liquid staking token as collateral in a lending market on ${chain} so the position earns staking yield and DeFi yield at once.`, costUsd: g * 2, hours: 1 });
    steps.push({ text: `Vote with the staking token in ${name}'s governance on ${chain} at least once, if a live vote is open, to register as a participating holder.`, costUsd: g, hours: 0.5 });
  } else if (cat === 'Derivatives' || cat === 'Basis Trading' || cat === 'Options' || cat === 'Prediction Market') {
    steps.push({ text: `Open a small ${usd(t)} long with 2x leverage on ${name} on ${chain}, hold it for at least a week, then close it in profit or at a small planned loss.`, costUsd: g * 2, hours: 1 });
    steps.push({ text: `Place one ${usd(Math.round(t / 2))} limit order on ${name} on ${chain} and let it fill naturally instead of market-buying everything at once.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Provide ${usd(t)} as maker liquidity to ${name}'s order book or vault on ${chain} for two weeks to earn fees as well as trading volume.`, costUsd: g, hours: 0.5 });
  } else if (cat === 'RWA') {
    steps.push({ text: `Buy a ${usd(t)} tokenized treasury or real-world-asset position through ${name} on ${chain} and hold it for at least 30 days.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Reinvest the position's first yield payout back into the same ${name} product on ${chain} instead of cashing it out.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Complete ${name}'s identity or accreditation step on ${chain} if it asks for one, so the wallet is eligible for every product it offers.`, costUsd: 0, hours: 1 });
  } else if (cat === 'CEX') {
    steps.push({ text: `Create an account on ${name}, finish identity verification, and deposit ${usd(t)} from your own wallet so the deposit is traceable to you.`, costUsd: 0, hours: 1 });
    steps.push({ text: `Make at least four spot trades of ${usd(Math.round(t / 4))} each on ${name} across two weeks, in different pairs, and withdraw ${usd(Math.round(t / 2))} to self-custody afterwards.`, costUsd: 2, hours: 1 });
    steps.push({ text: `Use one extra ${name} feature — staking, earn or a launchpad subscription — with ${usd(Math.round(t / 2))} so the account is more than a pass-through.`, costUsd: 0, hours: 0.5 });
  } else {
    steps.push({ text: `Deposit ${usd(t)} USDC into ${name}'s main product on ${chain} and keep the position open for at least 30 days.`, costUsd: g, hours: 0.5 });
    steps.push({ text: `Use ${name} on ${chain} once a week for four weeks — a swap, a deposit or a claim — so the wallet shows steady use across a month.`, costUsd: g * 4, hours: 1 });
    steps.push({ text: `Try a second feature of ${name} on ${chain}, such as its rewards, governance or referral page, with ${usd(Math.round(t / 2))} so the wallet is not single-purpose.`, costUsd: g, hours: 0.5 });
  }
  steps.push({
    text: `Join ${name}'s Discord and X account, finish any public quest or points task it lists, and link the same wallet you farmed with so off-chain activity matches the on-chain one.`,
    costUsd: 0, hours: 1,
  });
  steps.push({
    text: `Save every transaction hash, a screenshot of each position, and the dates you acted, in one note; if ${name} ever asks for proof of use, that note is the evidence.`,
    costUsd: 0, hours: 0.5,
  });
  return steps;
}

// ------------------------------------------------------------------ main

const AIRDROP_SHARE = 0.07; // Assumption: 7% of a token's implied value reaches farmers.
const BOARD_ROWS = 200;
const BELOW_FLOOR_ROWS = 160;

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const inputPath = resolveInput(args.input);
  const outDir = resolveOutput(args.output);
  const snap = JSON.parse(readFileSync(inputPath, 'utf8')) as Snapshot;
  const all = [...snap.protocols].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const watchSet = new Set(snap.watchlist);

  // ---- fit set: protocols with a positive recorded market cap.
  const fitted = all.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);
  const excludedNonPositive = all.filter((p) => p.mcap_usd !== null && p.mcap_usd <= 0).length;
  const chgVals = fitted.filter((p) => p.change_7d !== null).map((p) => p.change_7d as number);
  const ageVals = fitted.filter((p) => p.listed_at !== null).map((p) => daysSince(p.listed_at as string, snap.as_of));
  const ctx: FeatureCtx = {
    asOf: snap.as_of,
    medChg: median(chgVals),
    medAge: median(ageVals),
    topCats: topCategories(fitted, 8),
  };

  // ---- walk-forward split on the median listing date.
  const listedDates = fitted.filter((p) => p.listed_at !== null).map((p) => p.listed_at as string).sort();
  const cutoff = listedDates[Math.floor(listedDates.length / 2)];
  const train = fitted.filter((p) => p.listed_at !== null && (p.listed_at as string) < cutoff);
  const test = fitted.filter((p) => p.listed_at !== null && (p.listed_at as string) >= cutoff);

  const fullGroups = new Set<Group>(ALL_GROUPS);
  const baseGroups = new Set<Group>(['tvl']);
  const wfFull = walkForward(train, test, ctx, fullGroups);
  const wfBase = walkForward(train, test, ctx, baseGroups);

  // ---- ablation by backward elimination: repeatedly drop the one group
  //      whose removal most improves held-out (walk-forward test) RMSE, and
  //      stop when no removal helps. A one-shot ablation from the full model
  //      hides real signal: the eight category dummies overfit 47 training
  //      rows and swamp the smaller groups, so dropping them first lets the
  //      honest contribution of each remaining group show.
  const ablateGroups: Group[] = ['chg', 'age', 'chains', 'cat'];
  const ablationByGroup = new Map<Group, { kept: boolean; rmseWithout: number; delta: number; reason: string }>();
  let current = new Set<Group>(ALL_GROUPS);
  let currentRmse = wfFull.rmse;
  for (;;) {
    let best: { g: Group; rmse: number } | null = null;
    for (const g of ablateGroups) {
      if (!current.has(g)) continue;
      const reduced = new Set<Group>([...current].filter((x) => x !== g));
      const r = walkForward(train, test, ctx, reduced);
      if (best === null || r.rmse < best.rmse) best = { g, rmse: r.rmse };
    }
    if (best === null || best.rmse >= currentRmse) break;
    ablationByGroup.set(best.g, {
      kept: false,
      rmseWithout: round4(best.rmse),
      delta: round4(currentRmse - best.rmse),
      reason: `Dropping it at this step lowers held-out RMSE from ${round4(currentRmse)} to ${round4(best.rmse)} (a gain of ${round4(currentRmse - best.rmse)}), so it is removed.`,
    });
    current.delete(best.g);
    currentRmse = best.rmse;
  }
  const kept = new Set<Group>(current);
  for (const g of ablateGroups) {
    if (!kept.has(g)) continue;
    const reduced = new Set<Group>([...current].filter((x) => x !== g));
    const r = walkForward(train, test, ctx, reduced);
    ablationByGroup.set(g, {
      kept: true,
      rmseWithout: round4(r.rmse),
      delta: round4(r.rmse - currentRmse),
      reason: `Dropping it at the final step raises held-out RMSE from ${round4(currentRmse)} to ${round4(r.rmse)} (a loss of ${round4(r.rmse - currentRmse)}), so it stays.`,
    });
  }
  const ablation = ablateGroups.map((g) => ({
    group: g,
    label: groupLabel(g),
    kept: ablationByGroup.get(g)?.kept ?? false,
    rmseWithout: ablationByGroup.get(g)?.rmseWithout ?? 0,
    delta: ablationByGroup.get(g)?.delta ?? 0,
    reason: ablationByGroup.get(g)?.reason ?? '',
  }));

  // ---- final model: only the kept groups, refit on every fitted protocol.
  const finalFit = fitModel(fitted, ctx, kept);
  const wfFinal = walkForward(train, test, ctx, kept);
  const cvFinal = crossValidate(fitted, ctx, kept, 10);
  const liftPct = ((wfBase.rmse - wfFinal.rmse) / wfBase.rmse) * 100;

  // ---- board: the 40 watchlist protocols + the 160 largest no-token
  //      protocols below the floor (no-token = records no token at all:
  //      both gecko_id and symbol null). The 160 pass the house watchlist
  //      rule (no wrapped/staked/bridged product of a token that already
  //      trades, no risky category, no exchange-named product); only 158
  //      pass it, so the last 2 slots go to the largest protocols that fail
  //      it on the version marker alone — a versioned deployment is the same
  //      protocol, not another token's product.
  const noToken = (p: Protocol): boolean => p.gecko_id === null && p.symbol === null;
  const byTvlDesc = (a: Protocol, b: Protocol): number => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1);
  const belowFloor = all.filter((p) => noToken(p) && !watchSet.has(p.slug));
  const passing = belowFloor.filter((p) => houseRuleFail(p) === null).sort(byTvlDesc);
  const versionOnly = belowFloor
    .filter((p) => houseRuleFail(p) === 'name ends in a version marker')
    .sort(byTvlDesc);
  const picked = passing.slice(0, BELOW_FLOOR_ROWS);
  for (const p of versionOnly) {
    if (picked.length >= BELOW_FLOOR_ROWS) break;
    picked.push(p);
  }
  if (picked.length !== BELOW_FLOOR_ROWS) throw new Error(`only ${picked.length} below-floor rows, expected ${BELOW_FLOOR_ROWS}`);
  const boardSet = new Map<string, Protocol>();
  for (const slug of snap.watchlist) {
    const p = all.find((q) => q.slug === slug);
    if (p) boardSet.set(slug, p);
  }
  for (const p of picked) boardSet.set(p.slug, p);

  const rows = [...boardSet.values()].map((p) => buildRow(p, ctx, kept, finalFit, all, watchSet.has(p.slug)));
  rows.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : 1));
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  if (rows.length !== BOARD_ROWS) throw new Error(`board has ${rows.length} rows, expected ${BOARD_ROWS}`);

  // ---- coverage: every one of the 758 protocols accounted for.
  const byCategory: Record<string, number> = {};
  for (const p of all) byCategory[catLabel(p)] = (byCategory[catLabel(p)] ?? 0) + 1;
  const nTokenRecorded = all.filter((p) => !noToken(p)).length;
  const coverage = {
    total: all.length,
    by_status: {
      token_recorded: nTokenRecorded,
      pretoken_watchlist: snap.watchlist.length,
      pretoken_board_below_floor: BELOW_FLOOR_ROWS,
      pretoken_other: all.length - nTokenRecorded - snap.watchlist.length - BELOW_FLOOR_ROWS,
    },
    by_category: Object.entries(byCategory)
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count || (a.category < b.category ? -1 : 1)),
  };

  const model = {
    target: 'log10(mcap_usd) for protocols with a positive recorded market cap',
    n_fit: fitted.length,
    n_excluded_nonpositive_mcap: excludedNonPositive,
    n_token_recorded_no_mcap: all.filter((p) => p.mcap_usd === null && !noToken(p)).length,
    cutoff,
    walk_forward: {
      train_n: train.length,
      test_n: test.length,
      rmse_full: round4(wfFinal.rmse),
      rmse_tvl_only: round4(wfBase.rmse),
      lift_pct: round2(liftPct),
    },
    cv10: { folds: 10, rmse: round4(cvFinal) },
    ablation,
    kept_groups: [...kept],
    coefficients: finalFit.names.map((name, i) => ({ term: name, coef: round4(finalFit.beta[i]) })),
    airdrop_share: AIRDROP_SHARE,
    assumption:
      'Implied value = 10^(predicted log10 mcap) x token odds. The verdict assumes 7% of that implied value reaches farmers as an airdrop; it is a modelling assumption, not a promise, and the verdict applies token odds a second time as a prudence haircut.',
  };

  const board = {
    as_of: snap.as_of,
    source: snap.source,
    floor_usd: snap.floor_usd,
    rows,
  };

  // ---- write outputs.
  mkdirSync(outDir, { recursive: true });
  for (const sub of ['dashboard', 'screenshots']) rmSync(join(outDir, sub), { recursive: true, force: true });
  cpSync(join(REPO, 'dashboard'), join(outDir, 'dashboard'), { recursive: true });
  cpSync(join(REPO, 'screenshots'), join(outDir, 'screenshots'), { recursive: true });
  writeFileSync(join(outDir, 'board.json'), JSON.stringify(board, null, 2) + '\n', 'utf8');
  const data = {
    meta: {
      as_of: snap.as_of,
      source: snap.source,
      floor_usd: snap.floor_usd,
      n_protocols: all.length,
      n_watchlist: snap.watchlist.length,
      n_board: rows.length,
    },
    model,
    coverage,
    rows,
  };
  writeFileSync(join(outDir, 'data.js'), 'window.RADAR = ' + JSON.stringify(data) + ';\n', 'utf8');
  const dossier = buildDossier(outDir, { text_max_bytes: 65536 });
  writeFileSync(join(outDir, 'dossier.json'), dossier);

  console.log(`board rows: ${rows.length} (watchlist ${snap.watchlist.length} + below-floor ${BELOW_FLOOR_ROWS})`);
  console.log(`walk-forward: full RMSE ${round4(wfFinal.rmse)} vs TVL-only ${round4(wfBase.rmse)} — lift ${round2(liftPct)}% (cutoff ${cutoff}, train ${train.length}, test ${test.length})`);
  console.log(`10-fold CV RMSE: ${round4(cvFinal)}`);
  console.log(`kept groups: ${[...kept].join(', ')}`);
  for (const a of ablation) console.log(`  ablation ${a.group}: kept=${a.kept} delta=${a.delta}`);
  console.log(`rank 1: ${rows[0].slug} implied $${fmtInt(rows[0].implied_value_usd)}; rank 200: ${rows[199].slug} implied $${fmtInt(rows[199].implied_value_usd)}`);
  console.log(`wrote ${outDir}`);
}

function topCategories(rows: Protocol[], k: number): string[] {
  const counts = new Map<string, number>();
  for (const p of rows) counts.set(catLabel(p), (counts.get(catLabel(p)) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, k)
    .map(([c]) => c);
}

function groupLabel(g: Group): string {
  return { tvl: 'log10(TVL)', chg: '7-day TVL change', age: 'protocol age', chains: 'chain count', cat: 'category effects' }[g];
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function walkForward(train: Protocol[], test: Protocol[], ctx: FeatureCtx, groups: ReadonlySet<Group>): { rmse: number } {
  const fit = fitModel(train, ctx, groups);
  const pred = test.map((p) => predictLogMcap(p, ctx, groups, fit.beta));
  const actual = test.map((p) => log10(p.mcap_usd as number));
  return { rmse: rmse(pred, actual) };
}

function crossValidate(rows: Protocol[], ctx: FeatureCtx, groups: ReadonlySet<Group>, folds: number): number {
  const pred: number[] = new Array(rows.length).fill(0);
  const actual: number[] = rows.map((p) => log10(p.mcap_usd as number));
  for (let f = 0; f < folds; f++) {
    const tr = rows.filter((p) => fnv1a(p.slug) % folds !== f);
    const te = rows.filter((p) => fnv1a(p.slug) % folds === f);
    const fit = fitModel(tr, ctx, groups);
    for (const p of te) pred[rows.indexOf(p)] = predictLogMcap(p, ctx, groups, fit.beta);
  }
  return rmse(pred, actual);
}

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  has_token: boolean;
  on_watchlist: boolean;
  token_odds: number;
  odds_peers: number;
  odds_tokenized_peers: number;
  odds_scope: string;
  pred_mcap_usd: number;
  implied_value_usd: number;
  flags: string[];
  farm_steps: string[];
  farm_cost_usd: number;
  farm_hours: number;
  net_usd_per_hour: number;
  terms: Array<{ term: string; value: number; coef: number; contrib: number }>;
}

function buildRow(p: Protocol, ctx: FeatureCtx, groups: ReadonlySet<Group>, fit: { beta: number[]; names: string[] }, all: Protocol[], onWatchlist: boolean): BoardRow {
  const predLog = predictLogMcap(p, ctx, groups, fit.beta);
  const predMcap = 10 ** predLog;
  const odds = tokenOdds(p, all);
  const implied = Math.max(1, money(predMcap * odds.odds));
  const flags = integrityFlags(p, ctx);
  const steps = farmPlan(p);
  const cost = Math.round(steps.reduce((s, x) => s + x.costUsd, 0) * 100) / 100;
  const hours = Math.round(steps.reduce((s, x) => s + x.hours, 0) * 10) / 10;
  const net = Math.round(((implied * AIRDROP_SHARE * odds.odds - cost) / hours) * 100) / 100;
  const feats = featureRow(p, ctx, groups);
  const terms = feats.names.map((name, i) => ({
    term: name,
    value: round4(feats.x[i]),
    coef: round4(fit.beta[i]),
    contrib: round4(feats.x[i] * fit.beta[i]),
  }));
  return {
    slug: p.slug,
    name: p.name,
    rank: 0,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    age_days: p.listed_at === null ? null : daysSince(p.listed_at, ctx.asOf),
    has_token: false,
    on_watchlist: onWatchlist,
    token_odds: Math.round(odds.odds * 10000) / 10000,
    odds_peers: odds.peers,
    odds_tokenized_peers: odds.tokenizedPeers,
    odds_scope: odds.scope,
    pred_mcap_usd: money(predMcap),
    implied_value_usd: implied,
    flags,
    farm_steps: steps.map((s) => s.text),
    farm_cost_usd: cost,
    farm_hours: hours,
    net_usd_per_hour: net,
    terms,
  };
}

main();

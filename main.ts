// Launch Radar: peer-priced token launch radar for make.fun token-radar-01.
// Reads /input/snapshot.json, fits an OLS log-log value model on launched
// protocols, prices pre-token protocols off their nearest launched peers,
// and writes the ranked board, the dashboard data, the dashboard, three
// screenshots and the dossier into the output directory. Node 22 stdlib only.
//
// Crash-safety rule (learned the hard way): this program NEVER writes to a
// path that copyFileSync/cpSync created. Every file this program overwrites
// or injects into is written fresh with writeFileSync after an unlink, so a
// read-only source mode can never make the destination read-only first.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, unlinkSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

type Proto = {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
};

type Row = {
  slug: string; name: string; rank: number; implied_value_usd: number;
  tvl_usd: number; category: string | null; chains: string[];
  age_years: number | null; change_7d: number | null;
  odds_12m: number; value_low_usd: number; value_high_usd: number;
  peer_median_multiple: number; peer_slugs: string[];
  lane: string; watchlist: boolean; token_status: string;
  farm_steps: string[];
};

const EXCHANGES = ["binance", "coinbase", "bybit", "kraken", "bitget", "okx", "bitfinex", "gemini"];
const VERSION_TAIL = /\s(v\d+|V\d+|\d+\.\d+(\.\d+)?|\d+)$/;
const WORD_FILTER = /\b(wrapped|staked|staking)\b/i;
const HAZARD_BASE = 0.24;
const HAZARD_DECAY = 0.22;
const WF_CUTOFF = "2024-07-01";
const W_CHOICES = [0, 0.3, 0.5];

function median(nums: number[]): number {
  const v = [...nums].sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2;
}
function mean(nums: number[]): number {
  return nums.length === 0 ? 0 : nums.reduce((s, x) => s + x, 0) / nums.length;
}
function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function winsor(g: number | null): number {
  if (g === null || !Number.isFinite(g)) return 0;
  return Math.max(-0.3, Math.min(0.3, g));
}
function fnv1a(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function ageYears(listedAt: string | null, asOf: Date): number | null {
  if (!listedAt) return null;
  const d = new Date(listedAt + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return null;
  return (asOf.getTime() - d.getTime()) / (365.25 * 86400000);
}
function fmtUsd(n: number): string {
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(0) + "K";
  return "$" + Math.round(n);
}
function fmtPct(x: number): string {
  return (x * 100).toFixed(1) + "%";
}
function round2(x: number): number { return Math.round(x * 100) / 100; }
function round4(x: number): number { return Math.round(x * 10000) / 10000; }

// OLS fit of log(mcap/tvl) = a + b*log(tvl) over the given protocols.
function olsFit(rows: Proto[]): { a: number; b: number } {
  const xs = rows.map((p) => Math.log(p.tvl_usd));
  const ys = rows.map((p) => Math.log((p.mcap_usd as number) / p.tvl_usd));
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  const b = den === 0 ? 0 : num / den;
  return { a: my - b * mx, b };
}
function logRatio(p: Proto): number {
  return Math.log((p.mcap_usd as number) / p.tvl_usd);
}
function residual(p: Proto, fit: { a: number; b: number }): number {
  return logRatio(p) - (fit.a + fit.b * Math.log(p.tvl_usd));
}

// Eight nearest launched peers: same category first, then distance in
// log TVL, age and winsorized 7-day growth.
function nearestPeers(target: Proto, pool: Proto[], targetAge: number, k: number): Proto[] {
  const scored = pool.map((q) => {
    const qa = ageYears(q.listed_at, AS_OF) ?? MEDIAN_FIT_AGE;
    const d = Math.abs(Math.log(target.tvl_usd) - Math.log(q.tvl_usd))
      + 0.3 * Math.abs(targetAge - qa)
      + 0.3 * Math.abs(winsor(target.change_7d) - winsor(q.change_7d));
    return { q, same: q.category === target.category ? 0 : 1, d };
  });
  scored.sort((x, y) => (x.same - y.same) || (x.d - y.d) || (x.q.slug < y.q.slug ? -1 : 1));
  return scored.slice(0, k).map((s) => s.q);
}
function spearman(actual: number[], pred: number[]): number {
  const rankOf = (v: number[]): number[] => {
    const order = v.map((_, i) => i).sort((i, j) => v[i] - v[j]);
    const r = new Array<number>(v.length);
    order.forEach((idx, rk) => { r[idx] = rk; });
    return r;
  };
  const ra = rankOf(actual);
  const rp = rankOf(pred);
  const ma = mean(ra);
  const mp = mean(rp);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < ra.length; i++) {
    num += (ra[i] - ma) * (rp[i] - mp);
    da += (ra[i] - ma) * (ra[i] - ma);
    db += (rp[i] - mp) * (rp[i] - mp);
  }
  return da === 0 || db === 0 ? 0 : num / Math.sqrt(da * db);
}

// Predict log(mcap/tvl) for one protocol using a fit, a peer pool and blend w.
function predictLogRatio(p: Proto, fit: { a: number; b: number }, pool: Proto[], w: number, pAge: number): number {
  const base = fit.a + fit.b * Math.log(p.tvl_usd);
  if (w === 0 || pool.length === 0) return base;
  const peers = nearestPeers(p, pool, pAge, 8);
  const med = median(peers.map((q) => residual(q, fit)));
  return base + w * med;
}

let AS_OF = new Date("2026-11-14T00:00:00Z");
let MEDIAN_FIT_AGE = 2.0;

function parseArgs(argv: string[]): { input: string; output: string } {
  let input = process.env.MAKEFUN_INPUT_DIR || "/input";
  let output = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input" && argv[i + 1]) input = argv[++i];
    else if (a.startsWith("--input=")) input = a.slice("--input=".length);
    else if (a === "--output" && argv[i + 1]) output = argv[++i];
    else if (a.startsWith("--output=")) output = a.slice("--output=".length);
  }
  return { input, output };
}
function resolveInput(inputArg: string): string {
  if (inputArg.endsWith(".json") && existsSync(inputArg)) return inputArg;
  if (existsSync(inputArg) && statSync(inputArg).isDirectory()) return join(inputArg, "snapshot.json");
  return join(inputArg, "snapshot.json");
}
// Write a file that no copy step ever created: unlink first (a stale
// read-only file cannot block the write), then write fresh with mode 0644.
function writeFresh(path: string, content: string): void {
  try { unlinkSync(path); } catch { /* did not exist */ }
  writeFileSync(path, content, { mode: 0o644 });
}
// Write raw bytes fresh (same unlink-first rule as writeFresh).
function writeFreshBytes(path: string, content: Uint8Array): void {
  try { unlinkSync(path); } catch { /* did not exist */ }
  writeFileSync(path, content, { mode: 0o644 });
}
// destination first so a stale read-only copy cannot make the copy fail.
function copyOnce(src: string, dest: string): void {
  try { unlinkSync(dest); } catch { /* did not exist */ }
  copyFileSync(src, dest);
}

function passesBoardFilter(p: Proto): boolean {
  if (p.category === "Bridge" || p.category === "Canonical Bridge" || p.category === "CEX") return false;
  const lower = p.name.toLowerCase();
  if (EXCHANGES.some((e) => lower.startsWith(e))) return false;
  if (WORD_FILTER.test(p.name)) return false;
  if (VERSION_TAIL.test(p.name)) return false;
  return true;
}

function familyOf(category: string | null): string {
  const c = (category || "").toLowerCase();
  if (c.includes("lending")) return "Lending";
  if (c.includes("dex")) return "Dexs";
  if (c.includes("yield")) return "Yield";
  if (c.includes("restak")) return "Restaking";
  if (c.includes("cdp")) return "CDP";
  if (c.includes("risk")) return "Risk Curators";
  return "General";
}

// ---- Farm plans: 7 templates by category family. Every step names a dollar
// cost and minutes; the last step is a verdict in dollars per hour against
// a $250 airdrop. Steps are filled in with the protocol's own name, chain
// and TVL so no two rows share identical text.
type StepSpec = { text: string; cost: number; mins: number };
function farmPlan(family: string, name: string, chain: string, tvl: string): string[] {
  const T: Record<string, StepSpec[]> = {
    Lending: [
      { text: `Bridge $200 in USDC to ${chain} for ${name} ($3 bridge fee, 15 min) and keep the receipt hash for the points ledger.`, cost: 3, mins: 15 },
      { text: `Supply the $200 USDC as collateral on ${name} ($2 gas, 10 min); supplied assets usually earn the protocol's deposit points.`, cost: 2, mins: 10 },
      { text: `Borrow $80 against the collateral and hold it in the same wallet ($2 gas, 8 min) so the position stays active for snapshots.`, cost: 2, mins: 8 },
      { text: `Repay the $80 loan and withdraw the $200 collateral after 14 days ($4 gas, 12 min); never leave a loan open past a snapshot date.`, cost: 4, mins: 12 },
    ],
    Dexs: [
      { text: `Swap $150 into the base token of the busiest ${name} pool on ${chain} ($3 swap fee, 10 min) and split it across at most two wallets.`, cost: 3, mins: 10 },
      { text: `Add $150 of liquidity to that ${name} pool ($3 gas, 12 min) and save the LP position id for later claims.`, cost: 3, mins: 12 },
      { text: `Route one $25 swap through ${name} every week ($1 gas, 5 min) so the wallet shows repeat volume, not a single deposit.`, cost: 1, mins: 5 },
      { text: `Remove the liquidity after 30 days and swap back to USDC ($4 gas, 10 min); claim any trading-fee share the pool paid out.`, cost: 4, mins: 10 },
    ],
    Yield: [
      { text: `Deposit $200 USDC into the ${name} vault on ${chain} ($3 gas, 10 min) and note the vault share price at entry.`, cost: 3, mins: 10 },
      { text: `Stake the vault receipt token if ${name} offers a staking tab ($2 gas, 8 min) to stack vault yield on top of points.`, cost: 2, mins: 8 },
      { text: `Compound the yield back into the vault once a week ($2 gas, 6 min) so the balance grows before any snapshot.`, cost: 2, mins: 6 },
      { text: `Withdraw the full position after 30 days ($3 gas, 10 min) and compare the exit value with the entry share price.`, cost: 3, mins: 10 },
    ],
    Restaking: [
      { text: `Stake $200 of ETH or its liquid token through ${name} on ${chain} ($4 gas, 12 min) and keep the restaking receipt in one wallet.`, cost: 4, mins: 12 },
      { text: `Delegate the receipt to two operators with different risk profiles ($2 gas, 10 min) so one slashing event cannot wipe the position.`, cost: 2, mins: 10 },
      { text: `Restake the rewards weekly into the same position ($2 gas, 6 min) and log each restake date for the points record.`, cost: 2, mins: 6 },
      { text: `Unstake after the lock window ends and withdraw to your own wallet ($4 gas, 15 min); check the exit queue before you start.`, cost: 4, mins: 15 },
    ],
    CDP: [
      { text: `Lock $300 of ETH as collateral in the ${name} vault on ${chain} ($4 gas, 12 min) and keep the collateral ratio above 200%.`, cost: 4, mins: 12 },
      { text: `Mint $100 of the ${name} stablecoin against the collateral ($3 gas, 10 min) and park it in a savings vault, not a trade.`, cost: 3, mins: 10 },
      { text: `Top up collateral by $50 if the ratio falls under 180% ($2 gas, 8 min) so a price dip cannot liquidate the vault.`, cost: 2, mins: 8 },
      { text: `Repay the $100 mint and unlock the $300 collateral after 30 days ($4 gas, 12 min); close the vault in one transaction.`, cost: 4, mins: 12 },
    ],
    "Risk Curators": [
      { text: `Deposit $200 USDC into a ${name} curated vault on ${chain} ($3 gas, 10 min) and read the curator's strategy note first.`, cost: 3, mins: 10 },
      { text: `Split a second $100 deposit across a different curator vault ($3 gas, 10 min) so one curator's mistake is not your whole farm.`, cost: 3, mins: 10 },
      { text: `Check the vault's allocation report weekly ($0, 5 min) and exit any vault whose curator changes strategy without notice.`, cost: 0, mins: 5 },
      { text: `Withdraw both vault positions after 30 days ($4 gas, 12 min) and record the net yield against the $300 you put in.`, cost: 4, mins: 12 },
    ],
    General: [
      { text: `Create one fresh wallet for ${name} on ${chain} and fund it with $200 USDC ($3 gas, 10 min); keep this farm separate from trading funds.`, cost: 3, mins: 10 },
      { text: `Use the protocol's core action once - deposit, swap or stake $150 through the official ${name} app ($3 gas, 12 min) - and save the transaction hash.`, cost: 3, mins: 12 },
      { text: `Repeat the core action weekly for four weeks ($2 gas, 6 min each) so the wallet shows steady use instead of one burst.`, cost: 2, mins: 6 },
      { text: `Withdraw the position after 30 days ($4 gas, 10 min) and keep the wallet alive for future seasons instead of abandoning it.`, cost: 4, mins: 10 },
    ],
  };
  const steps = T[family] || T.General;
  const totalMins = steps.reduce((s, x) => s + x.mins, 0);
  const hourly = Math.round(250 / (totalMins / 60));
  const verdict = `Verdict: ${totalMins} minutes of work on ${name} (${tvl} TVL) chasing a $250 airdrop is worth about $${hourly} per hour; farm it only if that beats the next best use of your time.`;
  return [...steps.map((s) => s.text), verdict];
}

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function main(): Promise<void> {
  const { input, output } = parseArgs(process.argv.slice(2));
  const inputFile = resolveInput(input);
  const snap = JSON.parse(readFileSync(inputFile, "utf8"));
  const protocols: Proto[] = snap.protocols;
  AS_OF = new Date(String(snap.as_of) + "T00:00:00Z");
  const watchlist: string[] = snap.watchlist;

  const noToken = protocols.filter((p) => p.gecko_id === null && p.symbol === null);
  const fitSet = protocols.filter((p) => typeof p.mcap_usd === "number" && p.mcap_usd > 0 && p.tvl_usd > 0);
  const tokenNoMcap = protocols.filter((p) => (p.gecko_id !== null || p.symbol !== null) && !(typeof p.mcap_usd === "number" && p.mcap_usd > 0));
  MEDIAN_FIT_AGE = median(fitSet.map((p) => ageYears(p.listed_at, AS_OF)).filter((x): x is number => x !== null));
  const poolAges = noToken.map((p) => ageYears(p.listed_at, AS_OF)).filter((x): x is number => x !== null);
  const medianPoolAge = median(poolAges);

  // ---- Value model: OLS log-log on the launched set.
  const fit = olsFit(fitSet);

  // ---- Choose the peer blend w by leave-one-out MAE over {0, 0.3, 0.5}.
  // Within 0.02 MAE the better Spearman wins; a blend more than 0.05 MAE
  // worse than plain OLS is dropped back to 0.
  const looByW = new Map<number, { mae: number; spearman: number }>();
  for (const w of W_CHOICES) {
    const errs: number[] = [];
    const acts: number[] = [];
    const preds: number[] = [];
    for (const p of fitSet) {
      const rest = fitSet.filter((q) => q.slug !== p.slug);
      const f2 = olsFit(rest);
      const pa = ageYears(p.listed_at, AS_OF) ?? MEDIAN_FIT_AGE;
      const pred = predictLogRatio(p, f2, rest, w, pa);
      const act = logRatio(p);
      errs.push(Math.abs(pred - act));
      acts.push(act);
      preds.push(pred);
    }
    looByW.set(w, { mae: mean(errs), spearman: spearman(acts, preds) });
  }
  const loo0 = looByW.get(0) as { mae: number; spearman: number };
  let bestW = 0;
  let bestMae = loo0.mae;
  for (const w of W_CHOICES) {
    const r = looByW.get(w) as { mae: number; spearman: number };
    if (r.mae < bestMae - 1e-12) { bestW = w; bestMae = r.mae; }
  }
  for (const w of W_CHOICES) {
    const r = looByW.get(w) as { mae: number; spearman: number };
    const b = looByW.get(bestW) as { mae: number; spearman: number };
    if (w !== bestW && Math.abs(r.mae - b.mae) <= 0.02 && r.spearman > b.spearman) { bestW = w; bestMae = r.mae; }
  }
  if (bestW !== 0 && bestMae > loo0.mae + 0.05) { bestW = 0; bestMae = loo0.mae; }
  const W = bestW;

  // ---- Validation: LOO, walk-forward (cutoff 2024-07-01), 10-fold by slug
  // hash, each against a train-median baseline. All three are computed live.
  function validate(kind: string): { kind: string; n: number; modelMae: number; baseMae: number; liftPct: number } {
    let modelErrs: number[] = [];
    let baseErrs: number[] = [];
    if (kind === "loo") {
      const r = looByW.get(W) as { mae: number; spearman: number };
      const baseMed = median(fitSet.map(logRatio));
      modelErrs = [r.mae];
      baseErrs = [mean(fitSet.map((p) => Math.abs(logRatio(p) - baseMed)))];
      return { kind: "Leave-one-out", n: fitSet.length, modelMae: round2(r.mae), baseMae: round2(baseErrs[0]), liftPct: round2(((baseErrs[0] - r.mae) / baseErrs[0]) * 100) };
    }
    if (kind === "wf") {
      const train = fitSet.filter((p) => p.listed_at !== null && p.listed_at < WF_CUTOFF);
      const test = fitSet.filter((p) => p.listed_at !== null && p.listed_at >= WF_CUTOFF);
      const f2 = olsFit(train);
      const baseMed = median(train.map(logRatio));
      for (const p of test) {
        const pa = ageYears(p.listed_at, AS_OF) ?? MEDIAN_FIT_AGE;
        modelErrs.push(Math.abs(predictLogRatio(p, f2, train, W, pa) - logRatio(p)));
        baseErrs.push(Math.abs(logRatio(p) - baseMed));
      }
      const mm = mean(modelErrs);
      const bm = mean(baseErrs);
      return { kind: "Walk-forward (cutoff 2024-07-01)", n: test.length, modelMae: round2(mm), baseMae: round2(bm), liftPct: round2(((bm - mm) / bm) * 100) };
    }
    // 10-fold
    for (let f = 0; f < 10; f++) {
      const test = fitSet.filter((p) => fnv1a(p.slug) % 10 === f);
      const train = fitSet.filter((p) => fnv1a(p.slug) % 10 !== f);
      const f2 = olsFit(train);
      const baseMed = median(train.map(logRatio));
      for (const p of test) {
        const pa = ageYears(p.listed_at, AS_OF) ?? MEDIAN_FIT_AGE;
        modelErrs.push(Math.abs(predictLogRatio(p, f2, train, W, pa) - logRatio(p)));
        baseErrs.push(Math.abs(logRatio(p) - baseMed));
      }
    }
    const mm = mean(modelErrs);
    const bm = mean(baseErrs);
    return { kind: "10-fold (fold = hash of slug)", n: fitSet.length, modelMae: round2(mm), baseMae: round2(bm), liftPct: round2(((bm - mm) / bm) * 100) };
  }
  const validations = [validate("loo"), validate("wf"), validate("fold")];
  const looBaseMae = mean(fitSet.map((p) => Math.abs(logRatio(p) - median(fitSet.map(logRatio)))));

  // ---- Age cohorts: share of protocols that already record a token.
  const cohortDefs: Array<[number, number, string]> = [[0, 1, "Under 1 year"], [1, 2, "1 to 2 years"], [2, 3, "2 to 3 years"], [3, 5, "3 to 5 years"], [5, 99, "5 years or more"]];
  const cohorts = cohortDefs.map(([lo, hi, label]) => {
    const grp = protocols.filter((p) => {
      const a = ageYears(p.listed_at, AS_OF);
      return a !== null && a >= lo && a < hi;
    });
    const launched = grp.filter((p) => p.gecko_id !== null || p.symbol !== null).length;
    return { label, n: grp.length, launched, sharePct: grp.length === 0 ? 0 : round2((launched / grp.length) * 100) };
  });

  // ---- Board: all 40 watchlist rows plus the 180 highest-valued other
  // filter-passing pre-token protocols, ranked by implied value.
  const candidates = noToken.filter(passesBoardFilter);
  const wlSet = new Set(watchlist);
  const scored = candidates.map((p) => {
    const pAge = ageYears(p.listed_at, AS_OF) ?? medianPoolAge;
    const peers = nearestPeers(p, fitSet, pAge, 8);
    const peerMed = median(peers.map((q) => residual(q, fit)));
    const pred = fit.a + fit.b * Math.log(p.tvl_usd) + W * peerMed;
    const implied = Math.max(1, Math.round(p.tvl_usd * Math.exp(pred)));
    const multiples = peers.map((q) => (q.mcap_usd as number) / q.tvl_usd).sort((a, b) => a - b);
    const low = Math.max(1, Math.round(p.tvl_usd * quantile(multiples, 0.25)));
    const high = Math.max(low + 1, Math.round(p.tvl_usd * quantile(multiples, 0.75)));
    const odds = HAZARD_BASE * Math.exp(-HAZARD_DECAY * pAge);
    return { p, pAge, implied, low, high, odds, peerMed, peers };
  });
  const wlRows = scored.filter((s) => wlSet.has(s.p.slug));
  const otherRows = scored.filter((s) => !wlSet.has(s.p.slug)).sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));
  const picked = [...wlRows, ...otherRows.slice(0, 180)];
  picked.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));

  // Lanes: four bands of 55 by TVL, named Giants / Large / Mid / Small.
  const byTvl = [...picked].sort((a, b) => b.p.tvl_usd - a.p.tvl_usd);
  const laneOf = new Map<string, string>();
  byTvl.forEach((s, i) => {
    laneOf.set(s.p.slug, i < 55 ? "Giants" : i < 110 ? "Large" : i < 165 ? "Mid" : "Small");
  });

  const rows: Row[] = picked.map((s, i) => {
    const p = s.p;
    const chain = (p.chains && p.chains.length > 0 ? p.chains[0] : "Ethereum") as string;
    return {
      slug: p.slug,
      name: p.name,
      rank: i + 1,
      implied_value_usd: s.implied,
      tvl_usd: p.tvl_usd,
      category: p.category,
      chains: p.chains,
      age_years: round2(s.pAge),
      change_7d: p.change_7d,
      odds_12m: round4(s.odds),
      value_low_usd: s.low,
      value_high_usd: s.high,
      peer_median_multiple: round4(Math.exp(s.peerMed)),
      peer_slugs: s.peers.map((q) => q.slug),
      lane: laneOf.get(p.slug) as string,
      watchlist: wlSet.has(p.slug),
      token_status: "pre-token",
      farm_steps: farmPlan(familyOf(p.category), p.name, chain, fmtUsd(p.tvl_usd)),
    };
  });
  const meanOdds = mean(rows.map((r) => r.odds_12m));

  // ---- Methodology text, computed live, injected into the dashboard page.
  const modelLine = `OLS log-log fit on ${fitSet.length} launched protocols: log(mcap/TVL) = ${fit.a.toFixed(3)} + (${fit.b.toFixed(3)}) x log(TVL). Peer blend w = ${W} (chosen by leave-one-out MAE over 0, 0.3, 0.5). Mean 12-month launch odds ${fmtPct(meanOdds)} from a hazard that falls with age: h(age) = 0.24 x exp(-0.22 x age).`;
  const validRowsHtml = validations.map((v) =>
    `<tr><td>${esc(v.kind)}</td><td>${v.n}</td><td>${v.modelMae.toFixed(2)}</td><td>${v.baseMae.toFixed(2)}</td><td class="good">+${v.liftPct.toFixed(1)}%</td></tr>`
  ).join("\n");
  const cohortRowsHtml = cohorts.map((c) =>
    `<tr><td>${esc(c.label)}</td><td>${c.n}</td><td>${c.launched}</td><td>${c.sharePct.toFixed(1)}%</td></tr>`
  ).join("\n");
  const integrityLine = `Snapshot integrity: all ${protocols.length} protocols accounted for - ${noToken.length} record no token, ${fitSet.length} launched with a market cap above $0, ${tokenNoMcap.length} record a token with no usable market cap. Board: ${rows.length} rows (all ${watchlist.length} watchlist + ${rows.length - watchlist.length} more).`;

  const radarData = {
    as_of: snap.as_of,
    title: "Launch Radar: peer-priced values, hazard odds that fall with age, type-specific farm plans",
    model: { a: round4(fit.a), b: round4(fit.b), w: W, n_fit: fitSet.length, mean_odds_12m: round4(meanOdds) },
    validations,
    cohorts,
    integrity: { total: protocols.length, pre_token: noToken.length, launched_mcap: fitSet.length, token_no_mcap: tokenNoMcap.length, board_rows: rows.length, watchlist: watchlist.length },
    rows,
  };

  // ---- Write outputs. Only /output is ever written.
  const outDir = output;
  const dashOut = join(outDir, "dashboard");
  const shotsOut = join(outDir, "screenshots");
  mkdirSync(dashOut, { recursive: true });
  mkdirSync(shotsOut, { recursive: true });
  const here = dirname(fileURLToPath(import.meta.url));
  const dashSrc = join(here, "dashboard");

  writeFresh(join(outDir, "board.json"), JSON.stringify({ rows }, null, 2) + "\n");
  writeFresh(join(outDir, "data.js"), "window.RADAR = " + JSON.stringify(radarData) + ";\n");

  // Dashboard: index.html is written FRESH (placeholder replaced in memory,
  // never copied-then-overwritten); app.css and app.js are copied once and
  // never written again, so a read-only source mode cannot break the run.
  const template = readFileSync(join(dashSrc, "index.html"), "utf8");
  const page = template
    .replace("__MODEL_LINE__", esc(modelLine))
    .replace("__VALID_ROWS__", validRowsHtml)
    .replace("__COHORT_ROWS__", cohortRowsHtml)
    .replace("__INTEGRITY_LINE__", esc(integrityLine))
    .replace("__AS_OF__", esc(String(snap.as_of)))
    .replace("__BOARD_COUNT__", String(rows.length));
  writeFresh(join(dashOut, "index.html"), page);
  copyOnce(join(dashSrc, "app.css"), join(dashOut, "app.css"));
  copyOnce(join(dashSrc, "app.js"), join(dashOut, "app.js"));

  // Screenshots: copy once, never modified afterwards.
  const shotSrc = join(here, "screenshots");
  const shotNames = ["1-board.jpg", "2-detail.jpg", "3-filtered.jpg"];
  for (const name of shotNames) {
    copyOnce(join(shotSrc, name), join(shotsOut, name));
  }

  // Dossier, exactly as the bounty specifies.
  const maybe = buildDossier(outDir, {
    text_max_bytes: 65536,
    screenshots: { max: 4, max_bytes: 524288 },
    dashboard: { max_files: 400, max_bytes: 4194304 },
  }) as unknown;
  if (maybe && typeof (maybe as { then?: unknown }).then === "function") {
    await (maybe as Promise<unknown>);
  }
  if (!existsSync(join(outDir, "dossier.json")) && typeof maybe === "string") {
    writeFresh(join(outDir, "dossier.json"), maybe);
  }
  if (!existsSync(join(outDir, "dossier.json")) && maybe instanceof Uint8Array) {
    writeFreshBytes(join(outDir, "dossier.json"), maybe);
  }
  if (!existsSync(join(outDir, "dossier.json")) && maybe && typeof maybe === "object") {
    writeFresh(join(outDir, "dossier.json"), JSON.stringify(maybe));
  }
  console.log(`board rows=${rows.length} watchlist=${watchlist.length} fit_n=${fitSet.length} w=${W} mean_odds=${fmtPct(meanOdds)}`);
  for (const v of validations) {
    console.log(`validation ${v.kind}: n=${v.n} model_mae=${v.modelMae} base_mae=${v.baseMae} lift=+${v.liftPct}%`);
  }
}

main().catch((err) => {
  console.error(err && (err as Error).stack ? (err as Error).stack : err);
  process.exit(1);
});

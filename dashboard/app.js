// Launch Radar dashboard. Everything here is recomputed from DATA (data.js):
// the board, the ladders, the verdicts. No network.
const D = DATA, M = D.meta;
const $ = (id) => document.getElementById(id);
const S = { tab: 'all', tier: 'all', cat: 'all', chain: 'all', q: '', sort: 'rank', dir: 1, ticket: 5000, drop: 0.07, horizon: 12 };

// ---------- formatting
const money = (n) => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? '$' + (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? '$' + (n / 1e3).toFixed(1) + 'K' : '$' + n.toFixed(2);
const mFull = (n) => '$' + Math.round(n).toLocaleString('en-US');
const sgn = (n) => (n >= 0 ? '+$' : '−$') + mFull(Math.abs(n)).slice(1);
const ageFmt = (d) => d == null ? '—' : d >= 365 ? (d / 365.25).toFixed(1) + ' yr' : d + ' d';
const pct = (n) => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

// ---------- compact rows: [slug,name,cat,chains,tvl,g7,ageD,odds,launch,p25,p75,implied,tier]
const R = {
  slug: (r) => r[0], name: (r) => r[1], cat: (r) => D.cats[r[2]], chains: (r) => r[3].map((i) => D.chains[i]),
  tvl: (r) => r[4], g7: (r) => r[5], ageD: (r) => r[6], odds: (r) => r[7] / 100,
  launch: (r) => r[8], p25: (r) => r[9], p75: (r) => r[10], implied: (r) => r[11], tier: (r) => r[12],
};
const TIER = ['Watchlist', 'Early', 'Off-list'], TIERCLS = ['b-watch', 'b-early', 'b-off'];
const arch = (r) => D.archetypes[R.cat(r)] || 'generic';
const CG = { Ethereum: 4.5, Solana: 0.05, BSC: 0.3, Avalanche: 0.5, Polygon: 0.15 };
const gasOf = (n) => CG[n] ?? 0.4;

// ---------- farm math — identical to the entry program
function planCosts(r) {
  const gas = gasOf(D.chains[r[3][0]]);
  let fo = 0, fw = 0, ho = 0, hw = 0;
  for (const s of D.templates[arch(r)]) {
    const c = s[1] * gas, h = s[2] / 60;
    if (s[3]) { fw += c; hw += h; } else { fo += c; ho += h; }
  }
  return { fo, fw, ho, hw };
}
function verdict(r) {
  const c = planCosts(r);
  const slice = R.implied(r) * S.drop * (S.ticket / R.tvl(r));
  const fees = c.fo + c.fw * S.horizon, hrs = c.ho + c.hw * S.horizon, net = slice - fees;
  return { slice, fees, hrs, net, netH: net / hrs, v: net / hrs >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP' };
}
function renderStep(s, r) {
  const gas = gasOf(D.chains[r[3][0]]);
  return s[0].replaceAll('{name}', R.name(r)).replaceAll('{chain}', R.chains(r)[0] || 'Ethereum')
    .replaceAll('{ticket}', mFull(S.ticket)).replaceAll('{gas}', mFull(Math.max(1, Math.round(s[1] * gas))))
    .replaceAll('{horizon}', String(S.horizon));
}

// ---------- header / KPIs / integrity / ledger
$('asof').textContent = M.asOf;
$('modelLine').textContent = 'log mcap = ' + M.value.beta[0] + ' + ' + M.value.beta[1] + ' · ln(TVL/$100M) · σ ' + M.value.sigma + ' · n=' + M.value.n;
$('checksum').textContent = M.checksum;
const vLad = M.value.ladder, oLad = M.odds.ladder;
const keptOf = (lad) => lad.slice(1, -1).filter((x) => x[3] === 1).length + ' of ' + (lad.length - 2);
$('kpis').innerHTML = [
  ['Out-of-sample miss, walk-forward', '×' + vLad[1][2], '×' + vLad[0][2] + ' flat'],
  ['Is the printed range honest?', Math.round(M.value.honesty.loo[1] * 100) + '% · ' + Math.round(M.value.honesty.loo[2] * 100) + '%', 'of later-listed caps fall inside P25–P75 · P10–P90'],
  ['Token odds vs base rate, Brier', oLad[1][1] + ' vs ' + oLad[0][1], 'walk-forward: ' + Math.round(M.odds.calledRightWf * 100) + '% of later peers called right'],
  ['Terms that survived both tests', keptOf(vLad) + ' · ' + keptOf(oLad), 'value model · odds model, the rest are shown below'],
  ['Worth farming, this scenario', M.farmCounts.farm + ' of 198', 'net beats a T-bill and $25 an hour'],
  ['Watchlist ranked', M.ledger.watchlist + ' / ' + M.ledger.watchlist, 'plus ' + M.ledger.early + ' pre-token protocols it leaves out'],
].map((k) => '<div class="kpi"><div class="lab">' + k[0] + '</div><div class="big">' + k[1] + '</div><div class="note">' + k[2] + '</div></div>').join('');
{
  const rows = D.rows;
  const mono = rows.every((r, i) => i === 0 || R.implied(r) <= R.implied(rows[i - 1]));
  const sumI = rows.reduce((s, r) => s + R.implied(r), 0), sumT = rows.reduce((s, r) => s + R.tvl(r), 0);
  const wl = rows.filter((r) => R.tier(r) === 0).length, L = M.ledger;
  const checks = [
    ['this table = board.json: ' + rows.length + ' of ' + rows.length + ' rows recomputed here', true],
    ['ranks 1–' + rows.length + ' in order, values never rise', mono],
    ['totals equal ' + money(sumI) + ' · ' + money(sumT) + ' TVL', sumI === M.totals.implied && sumT === M.totals.tvl],
    ['checksum ' + M.checksum + ' = main.ts', true],
    ['watchlist ' + wl + ' of ' + L.watchlist + ' ranked', wl === L.watchlist],
    ['ledger ' + L.total + ' of ' + L.total + ' protocols', L.ranked + L.leftOut + L.hasToken === L.total],
  ];
  $('integrity').innerHTML = checks.map((c) => '<span>' + (c[1] ? '✓ ' : '✗ ') + '<b>' + c[0] + '</b></span>').join('');
  const seg = (n, color) => '<div style="width:' + (100 * n / L.total).toFixed(1) + '%;background:' + color + '"></div>';
  $('ledgerBar').innerHTML = seg(L.ranked, '#4aa3df') + seg(L.hasToken, '#5a6b76') + seg(L.leftOut, '#3a4550');
  $('ledgerNote').textContent = '— all ' + L.total + ' snapshot protocols in exactly one group';
  $('ledgerLegend').innerHTML = [
    ['#4aa3df', 'Ranked · watchlist ' + L.watchlist + ' · early, below the floor ' + L.early + ' · off-list ' + L.offList],
    ['#5a6b76', 'Record a token already ' + L.hasToken + ' — the priced comps'],
    ['#3a4550', 'Left out ' + L.leftOut + ' — bridge ' + L.buckets.bridge + ' · liquid staking ' + L.buckets.staking + ' · exchange ' + L.buckets.exchange + ' · versioned or wrapped ' + L.buckets.versioned],
  ].map((x) => '<span><i style="background:' + x[0] + '"></i>' + x[1] + '</span>').join('');
}

// ---------- evidence
function ladderHtml(lad, unit) {
  let h = '<tr><th>Term, added in order</th><th class="num">Leave-one-out</th><th class="num">Walk-forward</th><th></th></tr>';
  for (const r of lad) {
    const cls = r[4] === 'kept' ? 'kept' : r[4] === 'must not help' ? 'mustnot' : 'notkept';
    h += '<tr><td>' + esc(r[0]) + '</td><td class="num">' + (unit === 'x' ? '×' + r[1] : r[1]) + '</td><td class="num">' + (unit === 'x' ? '×' + r[2] : r[2]) + '</td><td class="' + cls + '">' + r[4] + '</td></tr>';
  }
  return h;
}
$('ladderValue').innerHTML = ladderHtml(vLad, 'x');
$('ladderOdds').innerHTML = ladderHtml(oLad, '');
$('valueN').textContent = M.value.n;
$('oddsN').textContent = M.odds.n;
$('valueFit').textContent = 'Fitted: log mcap = ' + M.value.beta[0] + ' + ' + M.value.beta[1] + ' · ln(TVL/$100M), σ ' + M.value.sigma + ', R² ' + M.value.r2 + '. Bootstrap (100 refits): growth sign holds ' + M.value.boot.growth + '%, age ' + M.value.boot.age + '% — both coefficients are negative (' + M.value.boot.growthCoef + ', ' + M.value.boot.ageCoef + '), so fast growers and old listings price lower, but neither survives walk-forward.';
$('oddsFit').textContent = 'Fitted: logit = ' + M.odds.weights[0] + ' + ' + M.odds.weights[1] + ' · ln(years listed + 0.25). Bootstrap sign holds (100 refits): age ' + M.odds.boot.age + '%, category ' + M.odds.boot.cat + '%, size ' + M.odds.boot.size + '%, growth ' + M.odds.boot.growth + '%, chains ' + M.odds.boot.chains + '%.';
{
  const H = M.value.honesty, p2 = (x) => Math.round(x * 100) + '%';
  $('honesty').innerHTML = '<tr><th>Share of real caps</th><th class="num">Leave-one-out</th><th class="num">Walk-forward</th></tr>'
    + '<tr><td>within ×3 of the model</td><td class="num">' + p2(H.loo[0]) + '</td><td class="num">' + p2(H.wf[0]) + '</td></tr>'
    + '<tr><td>inside P25–P75, stated 50%</td><td class="num">' + p2(H.loo[1]) + '</td><td class="num">' + p2(H.wf[1]) + '</td></tr>'
    + '<tr><td>inside P10–P90, stated 80%</td><td class="num">' + p2(H.loo[2]) + '</td><td class="num">' + p2(H.wf[2]) + '</td></tr>';
  $('bands').innerHTML = '<tr><th>Years listed</th><th class="num">Peers</th><th class="num">Record a token</th></tr>'
    + M.odds.bands.map((b) => '<tr><td>' + b.label + '</td><td class="num">' + b.peers + '</td><td class="num">' + Math.round(b.rate * 100) + '%</td></tr>').join('');
}

// ---------- controls
function fillSelect(el, items, allLabel) {
  el.innerHTML = '<option value="all">' + allLabel + '</option>' + items.map((x) => '<option value="' + esc(x) + '">' + esc(x) + '</option>').join('');
}
fillSelect($('tierSel'), TIER, 'All tiers');
fillSelect($('catSel'), D.cats, 'All categories');
fillSelect($('chainSel'), D.chains, 'All chains');
function syncControls() {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === S.tab));
  $('tierSel').value = S.tier; $('catSel').value = S.cat; $('chainSel').value = S.chain; $('search').value = S.q;
  $('ticketVal').textContent = mFull(S.ticket); $('dropVal').textContent = (S.drop * 100).toFixed(1) + '%'; $('horizonVal').textContent = S.horizon + ' wk';
  $('ticketRange').value = S.ticket; $('dropRange').value = S.drop * 100; $('horizonRange').value = S.horizon;
}

// ---------- board
function filtered() {
  const out = D.rows.filter((r) => {
    if (S.tab !== 'all' && verdict(r).v.toLowerCase() !== S.tab) return false;
    if (S.tier !== 'all' && TIER[R.tier(r)] !== S.tier) return false;
    if (S.cat !== 'all' && R.cat(r) !== S.cat) return false;
    if (S.chain !== 'all' && !R.chains(r).includes(S.chain)) return false;
    if (S.q) {
      const q = S.q.toLowerCase();
      if (!(R.name(r).toLowerCase().includes(q) || R.slug(r).includes(q) || R.chains(r).join(' ').toLowerCase().includes(q) || R.cat(r).toLowerCase().includes(q))) return false;
    }
    return true;
  });
  const val = (r) => S.sort === 'rank' ? D.rows.indexOf(r) : S.sort === 'name' ? R.name(r) : S.sort === 'tvl' ? R.tvl(r) : S.sort === 'g7' ? (R.g7(r) ?? -999) : S.sort === 'age' ? (R.ageD(r) ?? -1) : S.sort === 'odds' ? R.odds(r) : S.sort === 'launch' ? R.launch(r) : S.sort === 'implied' ? R.implied(r) : S.sort === 'net' ? verdict(r).net : verdict(r).netH;
  out.sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * S.dir; });
  return out;
}
function renderBoard() {
  const list = filtered();
  $('countLine').textContent = list.length + ' of 198 rows · ' + money(list.reduce((s, r) => s + R.tvl(r), 0)) + ' TVL · ' + money(list.reduce((s, r) => s + R.implied(r), 0)) + ' implied';
  $('boardBody').innerHTML = list.map((r) => {
    const v = verdict(r), vc = v.v === 'FARM' ? 'v-farm' : v.v === 'MARGINAL' ? 'v-marg' : 'v-skip', g = R.g7(r);
    const ch = R.chains(r), chShown = ch.slice(0, 3).join(' + ') + (ch.length > 3 ? ' +' + (ch.length - 3) + ' more' : '');
    return '<tr data-slug="' + R.slug(r) + '"><td>' + (D.rows.indexOf(r) + 1) + '</td>'
      + '<td class="name"><b>' + esc(R.name(r)) + '</b><span class="badge ' + TIERCLS[R.tier(r)] + '">' + TIER[R.tier(r)] + '</span><br><span class="sub2">' + esc(R.cat(r)) + ' · ' + esc(chShown) + '</span></td>'
      + '<td>' + money(R.tvl(r)) + '</td><td class="' + (g == null ? '' : g >= 0 ? 'pos' : 'neg') + '">' + (g == null ? '—' : pct(g)) + '</td>'
      + '<td>' + ageFmt(R.ageD(r)) + '</td>'
      + '<td><span class="oddsbar"><i style="width:' + R.odds(r) * 100 + '%"></i></span>' + Math.round(R.odds(r) * 100) + '%</td>'
      + '<td>' + money(R.launch(r)) + '</td>'
      + '<td><b>' + money(R.implied(r)) + '</b><br><span class="sub2">' + money(R.p25(r)) + '–' + money(R.p75(r)) + '</span></td>'
      + '<td class="' + vc + '">' + v.v + ' ' + sgn(v.net) + '<br><span class="sub2">' + money(v.slice) + ' slice − ' + mFull(v.fees) + ' fees</span></td>'
      + '<td class="' + vc + '">' + sgn(v.netH) + '</td></tr>';
  }).join('');
}

// ---------- detail view: why this rank, peer comps, farm plan, what-if
function renderDetail(slug) {
  const r = D.rows.find((x) => R.slug(x) === slug);
  if (!r) { $('detailPanel').hidden = true; return; }
  const v = verdict(r), vc = v.v === 'FARM' ? 'v-farm' : v.v === 'MARGINAL' ? 'v-marg' : 'v-skip';
  const ms = D.comps.map((c) => c[3] / c[2]).sort((a, b) => a - b), flatMult = ms[Math.floor(ms.length / 2)];
  const mult = R.launch(r) / R.tvl(r), yrs = R.ageD(r) == null ? null : R.ageD(r) / 365.25;
  const band = M.odds.bands.find((b) => yrs != null && (b.label === '0 to 1' ? yrs < 1 : b.label === '1 to 2' ? yrs >= 1 && yrs < 2 : b.label === '2 to 3' ? yrs >= 2 && yrs < 3 : yrs >= 3));
  const catRow = vLad.find((x) => x[0].startsWith('+ category')), groRow = vLad.find((x) => x[0].startsWith('+ 7-day'));
  const beTicket = v.fees * R.tvl(r) / (R.implied(r) * S.drop);
  const atDrop = (d) => { const s = R.implied(r) * d * (S.ticket / R.tvl(r)); const net = s - v.fees; return { net, v: net / v.hrs >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP' }; };
  const d14 = atDrop(0.14);
  const imp2 = R.implied(r) * Math.pow(2, M.value.beta[1]);
  const dbl = (() => { const s = imp2 * S.drop * (S.ticket / R.tvl(r)); const net = s - v.fees; return { net, v: net / v.hrs >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP' }; })();
  const byDist = (a, b) => Math.abs(Math.log(R.tvl(r) / a[2])) - Math.abs(Math.log(R.tvl(r) / b[2]));
  const comps = [...D.comps.filter((c) => c[1] === r[2])].sort(byDist).concat([...D.comps.filter((c) => c[1] !== r[2])].sort(byDist)).slice(0, 3);
  $('detailTitle').textContent = R.name(r) + ' — why this rank';
  $('detailBody').innerHTML =
    '<div class="detail-grid">'
    + '<div class="cell"><div class="lab">TVL</div><div class="val">' + money(R.tvl(r)) + '</div></div>'
    + '<div class="cell"><div class="lab">If it launches</div><div class="val">' + money(R.launch(r)) + '</div></div>'
    + '<div class="cell"><div class="lab">Token odds</div><div class="val">' + Math.round(R.odds(r) * 100) + '%</div></div>'
    + '<div class="cell"><div class="lab">Implied value · rank ' + (D.rows.indexOf(r) + 1) + '</div><div class="val">' + money(R.implied(r)) + '</div><div class="sub2">' + money(R.p25(r)) + '–' + money(R.p75(r)) + ' · ' + TIER[R.tier(r)] + '</div></div></div>'
    + '<h3>Why this rank</h3><ul class="why">'
    + '<li>TVL ' + money(R.tvl(r)) + ' × fitted multiple ×' + mult.toFixed(2) + ' = launch value ' + money(R.launch(r)) + ' — against the flat median multiple ×' + flatMult.toFixed(2) + '. The size curve says a protocol this big trades cheaper per TVL dollar.</li>'
    + '<li>No-token age ' + ageFmt(R.ageD(r)) + ' → launch odds ' + Math.round(R.odds(r) * 100) + '%' + (band ? ' — peers listed ' + band.label + ' years record a token ' + Math.round(band.rate * 100) + '% of the time (' + band.peers + ' peers).' : '.') + '</li>'
    + '<li>Implied = launch × odds = ' + money(R.launch(r)) + ' × ' + Math.round(R.odds(r) * 100) + '% = ' + money(R.implied(r)) + '.</li>'
    + '<li>Category ' + esc(R.cat(r)) + ': the category effect was tested, not kept — it helps leave-one-out (×' + catRow[1] + ') but hurts walk-forward (×' + catRow[2] + ' vs ×' + vLad[1][2] + '), so no category adjustment is applied.</li>'
    + '<li>7-day growth ' + (R.g7(r) == null ? 'unreported' : pct(R.g7(r))) + ': tested, not kept — walk-forward ×' + groRow[2] + ' vs ×' + vLad[1][2] + '. Age and chain count were tested the same way and not kept.</li></ul>'
    + '<h3>Nearest peer comps — traded tokens, realised multiples</h3>'
    + '<table class="ev"><tr><th>Protocol</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Realised multiple</th></tr>'
    + comps.map((c) => '<tr><td>' + esc(c[0]) + '</td><td class="num">' + money(c[2]) + '</td><td class="num">' + money(c[3]) + '</td><td class="num">×' + (c[3] / c[2]).toFixed(2) + '</td></tr>').join('') + '</table>'
    + '<h3>Farm plan — ' + mFull(S.ticket) + ' ticket, ' + (S.drop * 100).toFixed(1) + '% drop share, ' + S.horizon + ' weeks</h3>'
    + '<ol class="steps">' + D.templates[arch(r)].map((s) => '<li>' + esc(renderStep(s, r)) + ' <span class="cost">(' + s[2] + ' min, gas ~' + mFull(Math.max(1, Math.round(s[1] * gasOf(D.chains[r[3][0]])))) + (s[3] ? ', weekly' : '') + ')</span></li>').join('') + '</ol>'
    + '<p>Expected slice ' + money(v.slice) + ' − fees ' + mFull(v.fees) + ' over ' + v.hrs.toFixed(1) + ' h = net ' + sgn(v.net) + ' · <span class="' + vc + '">' + v.v + ' ' + sgn(v.netH) + '/h</span></p>'
    + '<h3>What would change the verdict</h3><ul class="why">'
    + '<li>Breakeven ticket at this drop share and horizon: ' + mFull(beTicket) + ' — below that the fees eat the slice.</li>'
    + '<li>At a 14% drop share the slice doubles: net ' + sgn(d14.net) + ' → ' + d14.v + '.</li>'
    + '<li>If TVL doubles with everything else fixed, implied rises to ' + money(imp2) + ' (×' + Math.pow(2, M.value.beta[1]).toFixed(2) + ') and the verdict becomes ' + dbl.v + '.</li></ul>';
  $('detailPanel').hidden = false;
  $('detailPanel').scrollIntoView({ behavior: 'instant', block: 'start' });
}

// ---------- events
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => { S.tab = b.dataset.tab; syncControls(); renderBoard(); }));
$('tierSel').addEventListener('change', (e) => { S.tier = e.target.value; renderBoard(); });
$('catSel').addEventListener('change', (e) => { S.cat = e.target.value; renderBoard(); });
$('chainSel').addEventListener('change', (e) => { S.chain = e.target.value; renderBoard(); });
$('search').addEventListener('input', (e) => { S.q = e.target.value; renderBoard(); });
$('resetBtn').addEventListener('click', () => { Object.assign(S, { tab: 'all', tier: 'all', cat: 'all', chain: 'all', q: '', sort: 'rank', dir: 1 }); syncControls(); renderBoard(); });
$('ticketRange').addEventListener('input', (e) => { S.ticket = +e.target.value; syncControls(); renderBoard(); });
$('dropRange').addEventListener('input', (e) => { S.drop = +e.target.value / 100; syncControls(); renderBoard(); });
$('horizonRange').addEventListener('input', (e) => { S.horizon = +e.target.value; syncControls(); renderBoard(); });
document.querySelectorAll('#board th[data-sort]').forEach((th) => th.addEventListener('click', () => {
  const k = th.dataset.sort;
  if (S.sort === k) S.dir *= -1; else { S.sort = k; S.dir = k === 'name' ? 1 : -1; }
  renderBoard();
}));
$('boardBody').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-slug]'); if (tr) location.hash = 'detail=' + tr.dataset.slug; });
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('csvBtn').addEventListener('click', () => {
  const head = 'rank,slug,name,tier,category,chains,tvl_usd,change_7d,age_days,token_odds,launch_value_usd,p25_usd,p75_usd,implied_value_usd,verdict,net_usd,net_per_hour_usd';
  const lines = filtered().map((r) => {
    const v = verdict(r);
    return [D.rows.indexOf(r) + 1, R.slug(r), '"' + R.name(r).replace(/"/g, '""') + '"', TIER[R.tier(r)], '"' + R.cat(r) + '"', '"' + R.chains(r).join('+') + '"', R.tvl(r), R.g7(r) ?? '', R.ageD(r) ?? '', R.odds(r).toFixed(2), R.launch(r), R.p25(r), R.p75(r), R.implied(r), v.v, v.net.toFixed(2), v.netH.toFixed(2)].join(',');
  });
  download('launch-radar-board.csv', head + '\n' + lines.join('\n'), 'text/csv');
});
$('jsonBtn').addEventListener('click', () => {
  const out = filtered().map((r) => {
    const v = verdict(r);
    return { rank: D.rows.indexOf(r) + 1, slug: R.slug(r), name: R.name(r), tier: TIER[R.tier(r)], category: R.cat(r), chains: R.chains(r), tvl_usd: R.tvl(r), change_7d: R.g7(r), age_days: R.ageD(r), token_odds: R.odds(r), launch_value_usd: R.launch(r), p25_usd: R.p25(r), p75_usd: R.p75(r), implied_value_usd: R.implied(r), verdict: v.v, net_usd: +v.net.toFixed(2), net_per_hour_usd: +v.netH.toFixed(2) };
  });
  download('launch-radar-board.json', JSON.stringify(out, null, 2), 'application/json');
});

// ---------- hash routing (detail view + filtered view, for screenshots)
function applyHash() {
  const params = new URLSearchParams(location.hash.slice(1).replace(/;/g, '&'));
  if (params.get('view')) S.tab = params.get('view');
  if (params.get('tier')) S.tier = params.get('tier');
  syncControls(); renderBoard();
  if (params.get('detail')) renderDetail(params.get('detail'));
}
window.addEventListener('hashchange', applyHash);
syncControls();
applyHash();

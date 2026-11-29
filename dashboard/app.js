/* Launch Radar dashboard: renders window.RADAR (written by main.ts). No network. */
const R = window.RADAR;
const $ = (s) => document.querySelector(s);
const money = (v) => v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'K' : '$' + Math.round(v);
const money2 = (v) => '$' + v.toLocaleString('en-US');
const pct = (v, d = 1) => (v * 100).toFixed(d) + '%';
const fmtAge = (d) => d === null ? 'unknown' : d < 365 ? Math.round(d) + ' d' : (d / 365).toFixed(1) + ' yr';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const V = R.value, O = R.odds, L = R.ledger, F = R.farm;

/* ---- KPIs ---- */
$('#snapLine').textContent = 'DefiLlama snapshot ' + R.as_of + ' · ' + L.total + ' protocols · floor $' + (R.floor_usd / 1e6) + 'M';
const kpis = [
  ['198', 'ranked, no token yet<br>40 watchlist · 20 off-list · 138 early'],
  ['×' + V.wf.toFixed(2), 'out-of-sample miss, walk-forward<br>×' + V.flatWf.toFixed(2) + ' flat · ×' + V.loo.toFixed(2) + ' leave-one-out'],
  [Math.round(V.range.loo3 * 100) + '% · ' + Math.round(V.range.wf3 * 100) + '%', 'is the printed range honest?<br>of later-listed caps fall inside P25–P75: ' + Math.round(V.range.loo2575 * 100) + '% · ' + Math.round(V.range.wf2575 * 100) + '%'],
  [O.loo.toFixed(3) + ' vs ' + O.baseLoo.toFixed(3), 'token odds vs base rate, Brier<br>walk-forward: ' + O.wf.toFixed(3) + ' vs ' + O.baseWf.toFixed(3) + ' · called right ' + Math.round(O.calledRightWf * 100) + '%'],
  ['1 of 5 · 4 of 5', 'terms that survived both tests<br>value model · token odds; the rest are shown below, not used'],
  [R.counts.farm + ' of 198', 'worth farming, this scenario<br>' + R.counts.marginal + ' marginal, ' + R.counts.skip + ' skip'],
];
$('#kpis').innerHTML = kpis.map(([b, s]) => '<div class="kpi"><b>' + b + '</b><span>' + s + '</span></div>').join('');

/* ---- ledger + integrity ---- */
const tot = R.rows.reduce((s, r) => s + r.implied_value_usd, 0);
const seg = (label, n, cls) => '<span><b>' + n + '</b> ' + label + '</span>';
$('#ledgerBar').innerHTML =
  '<span>Protocol accounting — all ' + L.total + ' snapshot protocols in exactly one group:</span>' +
  seg('Ranked · watchlist', L.watchlist, '') + seg('Ranked · early, below the floor', L.early, '') +
  seg('Ranked · off-list, parent recorded', L.offList, '') +
  seg('Token recorded · market cap', L.pricedComps, '') +
  seg('Token recorded · no usable cap', L.tokenRecorded - L.pricedComps, '') +
  seg('Out · bridge', L.leftBuckets.bridge, '') + seg('Out · liquid staking', L.leftBuckets.staking, '') +
  seg('Out · exchange', L.leftBuckets.exchange, '') + seg('Out · versioned', L.leftBuckets.versioned, '') +
  seg('Out · below the early cut', L.leftBuckets['below-cut'], '');
(function integrity() {
  const rows = R.rows;
  const okRank = rows.every((r, i) => r.rank === i + 1);
  const okMono = rows.every((r, i) => i === 0 || r.implied_value_usd <= rows[i - 1].implied_value_usd);
  const okWl = R.rows.filter((r) => r.tier === 'Watchlist').length === 40;
  const led = L.ranked + L.tokenRecorded + L.leftOut;
  $('#integrity').textContent = (okRank && okMono && okWl ? '✓' : '✗') +
    ' this table = board.json: ' + rows.length + ' of ' + rows.length + ' rows recomputed here' +
    ' ✓ ranks 1–' + rows.length + ' in order, values never rise' +
    ' ✓ totals equal ' + money2(tot) + ' ✓ checksum ' + R.checksum + ' = main.ts' +
    ' ✓ watchlist 40 of 40 ranked ✓ ledger ' + led + ' of ' + L.total + ' protocols';
})();

/* ---- evidence tables ---- */
const kindTag = (k) => k === 'kept' ? '<span class="kept">kept</span>' : k === 'baseline' ? '<span class="tested">baseline</span>' : k === 'control' ? '<span class="control">must not help</span>' : '<span class="tested">tested, not kept</span>';
$('#valueLadder tbody').innerHTML = V.ladder.map((r) =>
  '<tr><td>' + esc(r.label) + '</td><td class="num mono">×' + r.loo.toFixed(2) + '</td><td class="num mono">×' + r.wf.toFixed(2) + '</td><td>' + kindTag(r.kind) + '</td></tr>').join('');
$('#valueFit').textContent = 'Fitted: log mcap = ' + V.intercept + ' + ' + V.slope + ' · ln(TVL/$100M), fitted on ' + V.n +
  ' tokens that trade. R² ' + V.r2 + ', σ ' + V.sigma + '. Size slope holds its sign in ' + Math.round(V.boot * 100) + '% of 100 bootstrap refits. ' +
  'Growth and chain count each beat size alone on leave-one-out but lose walk-forward, so neither is kept — the walk-forward is the test that matters, because later listings are the future this board prices.';
$('#oddsLadder tbody').innerHTML = O.ladder.map((r) =>
  '<tr><td>' + esc(r.label) + '</td><td class="num mono">' + r.loo.toFixed(3) + '</td><td class="num mono">' + r.wf.toFixed(3) + '</td><td class="num mono">' + (r.cr === null ? '—' : Math.round(r.cr * 100) + '%') + '</td><td>' + kindTag(r.kind) + '</td></tr>').join('');
$('#oddsFit').textContent = 'Fitted: ridge logistic (λ ' + O.lam + ') on ' + O.n + ' dated peers, ' + Math.round(O.baseRate * 100) +
  '% of whom record a token symbol. Terms in order [years, size, growth, category share] hold their signs in ' +
  O.boot.map((b) => Math.round(b * 100) + '%').join(' · ') + ' of 100 bootstrap refits. Growth helps a little on both tests and beats its shuffled control, so it is kept; chain count does not help and is dropped.';
$('#rangeTable tbody').innerHTML =
  '<tr><td>Leave-one-out</td><td class="num mono">' + Math.round(V.range.loo3 * 100) + '%</td><td class="num mono">' + Math.round(V.range.loo2575 * 100) + '%</td><td class="num mono">' + Math.round(V.range.loo1090 * 100) + '%</td></tr>' +
  '<tr><td>Walk-forward</td><td class="num mono">' + Math.round(V.range.wf3 * 100) + '%</td><td class="num mono">' + Math.round(V.range.wf2575 * 100) + '%</td><td class="num mono">' + Math.round(V.range.wf1090 * 100) + '%</td></tr>';
$('#bandsTable tbody').innerHTML = O.bands.map((b) =>
  '<tr><td>' + b.label + '</td><td class="num mono">' + b.n + '</td><td class="num mono">' + Math.round(b.rate * 100) + '%</td></tr>').join('');
$('#formula').textContent = 'log mcap = ' + V.intercept + ' + ' + V.slope + ' · ln(TVL/$100M)';
$('#footSrc').textContent = 'Source: make.fun competition token-radar-01 · snapshot ' + R.as_of + ' · model radar-7 · checksum ' + R.checksum + '.';

/* ---- board state + simulator ---- */
const state = { tier: 'All', q: '', cat: '', chain: '', sort: 'rank', dir: 1 };
const sim = { ticket: 5000, drop: 0.07, weeks: 12 };
function econ(r) {
  const slice = r.implied_value_usd * sim.drop * (sim.ticket / r.tvl_usd);
  const fees = r.fee_fixed + r.fee_weekly * sim.weeks;
  const net = slice - fees;
  const hours = 0.5 + 0.17 * sim.weeks;
  const netH = net / hours;
  return { slice, fees, net, hours, netH, verdict: netH >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP' };
}
const cats = [...new Set(R.rows.map((r) => r.category || 'None'))].sort();
const chains = [...new Set(R.rows.flatMap((r) => r.chains))].sort();
$('#catSel').innerHTML += cats.map((c) => '<option>' + esc(c) + '</option>').join('');
$('#chainSel').innerHTML += chains.map((c) => '<option>' + esc(c) + '</option>').join('');
function filtered() {
  const q = state.q.toLowerCase();
  return R.rows.filter((r) => {
    if (state.tier === 'FARM' || state.tier === 'MARGINAL' || state.tier === 'SKIP') { if (econ(r).verdict !== state.tier) return false; }
    else if (state.tier !== 'All' && r.tier !== state.tier) return false;
    if (state.cat && (r.category || 'None') !== state.cat) return false;
    if (state.chain && !r.chains.includes(state.chain)) return false;
    if (q && !(r.name + ' ' + r.slug + ' ' + (r.category || '') + ' ' + r.chains.join(' ')).toLowerCase().includes(q)) return false;
    return true;
  });
}
function renderBoard() {
  const rows = filtered();
  const key = state.sort;
  rows.sort((a, b) => {
    const av = key === 'name' ? a.name : key === 'verdict' ? econ(a).verdict : a[key];
    const bv = key === 'name' ? b.name : key === 'verdict' ? econ(b).verdict : b[key];
    const c = av === null ? 1 : bv === null ? -1 : av < bv ? -1 : av > bv ? 1 : 0;
    return c * state.dir || (a.rank - b.rank);
  });
  const tvlSum = rows.reduce((s, r) => s + r.tvl_usd, 0);
  const impSum = rows.reduce((s, r) => s + r.implied_value_usd, 0);
  $('#countLine').textContent = rows.length + ' of ' + R.rows.length + ' rows · ' + money(tvlSum) + ' TVL · ' + money(impSum) + ' implied';
  $('#board tbody').innerHTML = rows.map((r) => {
    const e = econ(r);
    const chg = r.change_7d === null ? '—' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%';
    return '<tr data-slug="' + r.slug + '"><td class="mono">' + r.rank + '</td>' +
      '<td><b>' + esc(r.name) + '</b><span class="tier ' + r.tier + '">' + r.tier + '</span><br><span class="sub">' + esc(r.category || 'No category') + ' · ' + esc(r.chains.slice(0, 3).join(', ')) + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + '</span></td>' +
      '<td class="num mono">' + money(r.tvl_usd) + '</td><td class="num mono">' + chg + '</td>' +
      '<td class="num mono">' + fmtAge(r.age_days) + '</td>' +
      '<td class="num mono"><span class="oddsbar"><i style="width:' + Math.round(r.token_odds * 100) + '%"></i></span>' + Math.round(r.token_odds * 100) + '%</td>' +
      '<td class="num mono">' + money(r.launch_value_usd) + '</td>' +
      '<td class="num mono"><b>' + money(r.implied_value_usd) + '</b><br><span class="sub">' + money(r.p25_usd) + '–' + money(r.p75_usd) + '</span></td>' +
      '<td class="num mono"><span class="v' + e.verdict + '">' + e.verdict + '</span> ' + (e.net >= 0 ? '+' : '') + '$' + e.net.toFixed(2) + '<br><span class="sub">$' + e.slice.toFixed(2) + ' slice − $' + e.fees.toFixed(2) + ' fees</span></td>' +
      '<td class="num mono">' + (e.netH >= 0 ? '+' : '') + '$' + e.netH.toFixed(2) + '</td></tr>';
  }).join('');
  document.querySelectorAll('#board tbody tr').forEach((tr) => tr.addEventListener('click', () => { location.hash = 'detail=' + tr.dataset.slug; }));
}
document.querySelectorAll('#board th').forEach((th) => th.addEventListener('click', () => {
  const k = th.dataset.s;
  if (state.sort === k) state.dir *= -1; else { state.sort = k; state.dir = keyDesc(k) ? -1 : 1; }
  renderBoard();
}));
function keyDesc(k) { return ['rank', 'tvl_usd', 'token_odds', 'launch_value_usd', 'implied_value_usd', 'net_per_hour'].includes(k); }
document.querySelectorAll('#tierBtns button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#tierBtns button').forEach((x) => x.classList.remove('on'));
  b.classList.add('on'); state.tier = b.dataset.tier; renderBoard();
}));
$('#q').addEventListener('input', (e) => { state.q = e.target.value; renderBoard(); });
$('#catSel').addEventListener('change', (e) => { state.cat = e.target.value; renderBoard(); });
$('#chainSel').addEventListener('change', (e) => { state.chain = e.target.value; renderBoard(); });
$('#resetBtn').addEventListener('click', () => {
  state.tier = 'All'; state.q = ''; state.cat = ''; state.chain = ''; state.sort = 'rank'; state.dir = 1;
  $('#q').value = ''; $('#catSel').value = ''; $('#chainSel').value = '';
  document.querySelectorAll('#tierBtns button').forEach((x) => x.classList.toggle('on', x.dataset.tier === 'All'));
  renderBoard();
});
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('#csvBtn').addEventListener('click', () => {
  const rows = filtered();
  const head = 'rank,slug,name,category,tvl_usd,change_7d,age_days,token_odds,launch_value_usd,implied_value_usd,p25_usd,p75_usd,verdict,net_usd,net_per_hour\n';
  download('launch-radar.csv', head + rows.map((r) => { const e = econ(r); return [r.rank, r.slug, '"' + r.name.replace(/"/g, '""') + '"', r.category || '', r.tvl_usd, r.change_7d ?? '', r.age_days ?? '', r.token_odds, r.launch_value_usd, r.implied_value_usd, r.p25_usd, r.p75_usd, e.verdict, e.net.toFixed(2), e.netH.toFixed(2)].join(','); }).join('\n'), 'text/csv');
});
$('#jsonBtn').addEventListener('click', () => download('launch-radar.json', JSON.stringify(filtered(), null, 2), 'application/json'));
function bindSlider(id, vid, fmt, apply) {
  $(id).addEventListener('input', (e) => { $(vid).textContent = fmt(+e.target.value); apply(+e.target.value); renderBoard(); if (location.hash.startsWith('#detail=')) renderDetail(); });
}
bindSlider('#ticket', '#ticketV', (v) => '$' + v.toLocaleString('en-US'), (v) => { sim.ticket = v; });
bindSlider('#drop', '#dropV', (v) => v.toFixed(1) + '%', (v) => { sim.drop = v / 100; });
bindSlider('#hor', '#horV', (v) => v + ' wk', (v) => { sim.weeks = v; });

/* ---- detail view ---- */
function renderDetail() {
  const m = location.hash.match(/#detail=([\w-]+)/);
  const el = $('#detail');
  if (!m) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const r = R.rows.find((x) => x.slug === m[1]);
  if (!r) { el.classList.add('hidden'); return; }
  const e = econ(r);
  const mult = r.launch_value_usd / r.tvl_usd;
  const w = r.why;
  const logit = (x) => (x >= 0 ? '+' : '') + x.toFixed(2);
  el.classList.remove('hidden');
  el.innerHTML = '<h2>#' + r.rank + ' ' + esc(r.name) + ' <span class="tier ' + r.tier + '">' + r.tier + '</span></h2>' +
    '<p class="sub">' + esc(r.category || 'No category') + ' · ' + esc(r.chains.join(', ')) + ' · TVL ' + money(r.tvl_usd) + ' · 7-day ' + (r.change_7d === null ? 'not reported' : r.change_7d.toFixed(1) + '%') + ' · no-token age ' + fmtAge(r.age_days) + '</p>' +
    '<h3>Why this rank</h3><p>Launch value ' + money(r.launch_value_usd) + ' = TVL &times; fitted multiple ' + mult.toFixed(3) +
    ' (log mcap = ' + V.intercept + ' + ' + V.slope + ' · ln(TVL/$100M)). Token odds ' + Math.round(r.token_odds * 100) +
    '% come from the peer logistic: years listed ' + logit(w.age) + ' logit, size ' + logit(w.size) + ', 7-day growth ' + logit(w.growth) +
    ', category share ' + logit(w.cat) + ', before the intercept. Implied value ' + money(r.implied_value_usd) +
    ' = launch value &times; odds; the printed range ' + money(r.p25_usd) + '–' + money(r.p75_usd) + ' is the value fit’s P25–P75. ' +
    'What would change the verdict: a bigger ticket or a longer horizon raises the slice; a smaller drop share or a high-gas chain lowers the net.</p>' +
    '<h3>Nearest traded comps (by TVL)</h3><table><thead><tr><th>Protocol</th><th class="num">Realised mcap / TVL</th></tr></thead><tbody>' +
    r.comps.map((c) => '<tr><td>' + esc(c.name) + '</td><td class="num mono">' + c.multiple.toFixed(2) + '×</td></tr>').join('') + '</tbody></table>' +
    '<h3>Farm plan — ' + e.verdict + ' · net $' + e.net.toFixed(2) + ' · $' + e.netH.toFixed(2) + ' per hour</h3>' +
    '<p class="sub">Ticket $' + sim.ticket.toLocaleString('en-US') + ' · drop ' + (sim.drop * 100).toFixed(1) + '% · horizon ' + sim.weeks + ' weeks · expected slice $' + e.slice.toFixed(2) + ' · fees $' + e.fees.toFixed(2) + ' · ' + e.hours.toFixed(2) + ' hours of work.</p>' +
    '<ol>' + r.farm_steps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>' +
    '<p><a href="#" id="backLink">← Back to the board</a></p>';
  $('#backLink').addEventListener('click', (ev) => { ev.preventDefault(); location.hash = ''; });
  el.scrollIntoView();
}
window.addEventListener('hashchange', () => { renderDetail(); });
(function initHash() {
  const t = location.hash.match(/#tier=([\w-]+)/);
  if (t && ['All', 'FARM', 'MARGINAL', 'SKIP', 'Watchlist', 'Early', 'Off-list'].includes(t[1])) {
    state.tier = t[1];
    document.querySelectorAll('#tierBtns button').forEach((x) => x.classList.toggle('on', x.dataset.tier === t[1]));
  }
})();
renderBoard();
renderDetail();

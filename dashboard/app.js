// LAUNCH RADAR — dashboard logic. Reads window.RADAR (written by main.ts
// into data.js beside this page). No network, no external fonts.
(function () {
  var D = window.RADAR;
  if (!D) { document.body.innerHTML = '<p style="padding:30px">Data failed to load (data.js missing).</p>'; return; }
  var rows = D.rows, model = D.model, meta = D.meta, cov = D.coverage;

  function money(n) {
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function pct(x) { return (x >= 0 ? '+' : '') + x.toFixed(1) + '%'; }
  function ageFmt(d) {
    if (d === null) return '—';
    if (d >= 365) return (d / 365).toFixed(1) + 'y';
    return d + 'd';
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  // ---- header meta + model cards
  document.getElementById('meta').innerHTML =
    'Snapshot <b>' + esc(meta.as_of) + '</b> · <b>' + meta.n_protocols + '</b> protocols · ' +
    'watchlist <b>' + meta.n_watchlist + '</b> · board <b>' + meta.n_board + '</b> rows';
  var wf = model.walk_forward, cv = model.cv10;
  var keptNames = model.ablation.filter(function (a) { return a.kept; }).map(function (a) { return a.label; });
  document.getElementById('modelCards').innerHTML = [
    ['Walk-forward lift', '+' + wf.lift_pct + '%', 'full-model RMSE ' + wf.rmse_full + ' vs TVL-only ' + wf.rmse_tvl_only + ' (train ' + wf.train_n + ', test ' + wf.test_n + ', cutoff ' + model.cutoff + ')'],
    ['10-fold CV RMSE', String(cv.rmse), 'log10(mcap) units · folds by slug hash · n = ' + model.n_fit + ' fitted protocols'],
    ['Terms kept', keptNames.length + ' of ' + (model.ablation.length + 1), keptNames.join(' · ')],
    ['Coverage', String(meta.n_protocols), 'protocols scored in full below — board shows the top 200 pre-token rows'],
    ['Implied value', money(rows[0].implied_value_usd), 'rank 1: ' + esc(rows[0].name) + ' · rank 200: ' + money(rows[rows.length - 1].implied_value_usd)]
  ].map(function (c) {
    return '<div class="card"><div class="k">' + c[0] + '</div><div class="v">' + c[1] + '</div><div class="d">' + esc(c[2]) + '</div></div>';
  }).join('');

  // ---- terms table (kept / dropped with reasons)
  var termsHtml = '<h2>Model terms — what stayed in, what was cut, and why</h2><table><thead><tr><th>Term</th><th>Status</th><th>Evidence (held-out RMSE)</th></tr></thead><tbody>';
  termsHtml += '<tr><td>log10(TVL)</td><td class="kept">KEPT</td><td>Core predictor — the TVL-only baseline itself. Never ablated.</td></tr>';
  model.ablation.forEach(function (a) {
    termsHtml += '<tr><td>' + esc(a.label) + '</td><td class="' + (a.kept ? 'kept' : 'dropped') + '">' + (a.kept ? 'KEPT' : 'DROPPED') + '</td><td>' + esc(a.reason) + '</td></tr>';
  });
  termsHtml += '</tbody></table><p class="hint">Target: log10(mcap_usd), fitted by OLS from scratch on ' + model.n_fit +
    ' protocols with a positive recorded market cap. ' + model.n_excluded_nonpositive_mcap +
    ' protocols record a market cap of zero or less and were excluded from fitting; ' + model.n_token_recorded_no_mcap +
    ' record a token but no market cap, so they cannot train the value model either. Coefficients: ' +
    model.coefficients.map(function (c) { return c.term + ' ' + (c.coef >= 0 ? '+' : '') + c.coef; }).join(' · ') + '.</p>';
  document.getElementById('termsBox').innerHTML = termsHtml;

  // ---- coverage
  var covHtml = '<h2>Coverage — all ' + cov.total + ' snapshot protocols accounted for</h2><div class="cov">';
  covHtml += '<span><b>' + cov.by_status.token_recorded + '</b> record a token</span>';
  covHtml += '<span><b>' + cov.by_status.pretoken_watchlist + '</b> pre-token on the watchlist</span>';
  covHtml += '<span><b>' + cov.by_status.pretoken_board_below_floor + '</b> pre-token below the floor, on the board</span>';
  covHtml += '<span><b>' + cov.by_status.pretoken_other + '</b> pre-token, off the board</span></div>';
  covHtml += '<p class="hint">By category: ' + cov.by_category.map(function (c) { return esc(c.category) + ' ' + c.count; }).join(' · ') + '.</p>';
  document.getElementById('coverageBox').innerHTML = covHtml;

  // ---- footer
  document.getElementById('method').textContent =
    'The value model is an OLS regression (written from scratch, normal equations + Gaussian elimination) of log10(market cap) on log10(TVL), 7-day TVL change (median-filled, clipped to -80…+300%), log10(age in days + 1, median-filled), chain count, and category effects for the eight most common categories among fitted protocols. ' +
    'Token odds come from the peer record: the share of protocols in the same category and TVL band that already record a token, Laplace-smoothed (+2/+4), falling back to the category alone, then to all protocols. ' +
    'Implied value = 10^(predicted log10 mcap) × token odds. The board ranks the 40 watchlist protocols plus the 160 largest pre-token protocols below the $50M floor; those 160 pass the house watchlist rule (no wrapped, staked or bridged product of a token that already trades, no risky category, no exchange-named product), with the last two slots filled by the largest protocols failing that rule on a version marker alone, since a versioned deployment is the same protocol, not another token\u2019s product. ' +
    'A protocol is "pre-token" here when it records no token at all (both gecko_id and symbol null) — never a claim that it has none.';
  document.getElementById('assumption').textContent = model.assumption;
  document.getElementById('source').textContent = 'Source: ' + meta.source + '.';

  // ---- filters + sort
  var cats = [], chains = [];
  rows.forEach(function (r) {
    if (cats.indexOf(r.category || 'Uncategorized') < 0) cats.push(r.category || 'Uncategorized');
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();
  var fCat = document.getElementById('fCat'), fChain = document.getElementById('fChain');
  cats.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; fCat.appendChild(o); });
  chains.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; fChain.appendChild(o); });

  var state = { sortK: 'rank', sortDir: 1, cat: '', chain: '', pre: true, watch: false, q: '' };
  var tbody = document.getElementById('rows');

  function visible() {
    var q = state.q.trim().toLowerCase();
    return rows.filter(function (r) {
      if (state.cat && (r.category || 'Uncategorized') !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.pre && r.has_token) return false;
      if (state.watch && D.meta && !isWatch(r.slug)) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  var watchSet = null;
  function isWatch(slug) {
    if (!watchSet) { watchSet = {}; rows.forEach(function (r) { if (r.on_watchlist) watchSet[r.slug] = true; }); }
    return !!watchSet[slug];
  }
  function val(r, k) {
    if (k === 'flags') return r.flags.length;
    if (k === 'chains') return r.chains.length;
    if (k === 'change_7d' || k === 'age_days') return r[k] === null ? -1e9 : r[k];
    return r[k];
  }
  function render() {
    var list = visible().slice();
    list.sort(function (a, b) {
      var va = val(a, state.sortK), vb = val(b, state.sortK);
      if (va < vb) return -1 * state.sortDir;
      if (va > vb) return 1 * state.sortDir;
      return a.rank - b.rank;
    });
    document.getElementById('rowCount').textContent = list.length + ' of ' + rows.length + ' rows';
    tbody.innerHTML = list.map(function (r) {
      var chg = r.change_7d === null ? '<span class="slug">—</span>' :
        '<span class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '">' + pct(r.change_7d) + '</span>';
      var net = r.net_usd_per_hour;
      var netHtml = '<span class="' + (net >= 0 ? 'pos' : 'neg') + '">' + (net >= 0 ? '+' : '−') + money(Math.abs(net)) + '</span>';
      var chainsShown = r.chains.slice(0, 2).join(', ') + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '');
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td class="c-rank">' + r.rank + '</td>' +
        '<td class="c-name"><div class="name">' + esc(r.name) + '</div><div class="slug">' + esc(r.slug) + '</div></td>' +
        '<td class="c-category">' + esc(r.category || 'Uncategorized') + '</td>' +
        '<td class="c-chains" title="' + esc(r.chains.join(', ')) + '">' + esc(chainsShown) + '</td>' +
        '<td class="num c-tvl_usd">' + money(r.tvl_usd) + '</td>' +
        '<td class="num c-change_7d">' + chg + '</td>' +
        '<td class="num c-age_days">' + ageFmt(r.age_days) + '</td>' +
        '<td class="num c-token_odds">' + (r.token_odds * 100).toFixed(0) + '%</td>' +
        '<td class="num big c-implied_value_usd">' + money(r.implied_value_usd) + '</td>' +
        '<td class="num c-net_usd_per_hour">' + netHtml + '</td>' +
        '<td class="num c-flags">' + (r.flags.length ? '<span class="badge">' + r.flags.length + '</span>' : '<span class="ok">0</span>') + '</td></tr>';
    }).join('');
    document.querySelectorAll('th[data-k]').forEach(function (th) {
      th.classList.toggle('sorted', th.getAttribute('data-k') === state.sortK);
      th.textContent = th.textContent.replace(/ [▲▼]$/, '') + (th.getAttribute('data-k') === state.sortK ? (state.sortDir > 0 ? ' ▲' : ' ▼') : '');
    });
  }

  // ---- detail panel
  var detail = document.getElementById('detail');
  function showDetail(slug) {
    var r = null;
    rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) { detail.hidden = true; document.body.classList.remove('has-detail'); return; }
    document.body.classList.add('has-detail');
    var termsRows = r.terms.map(function (t) {
      return '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.value + '</td><td class="num">' + (t.coef >= 0 ? '+' : '') + t.coef + '</td><td class="num">' + (t.contrib >= 0 ? '+' : '') + t.contrib + '</td></tr>';
    }).join('');
    var steps = r.farm_steps.map(function (s, i) {
      return '<li><b>Step ' + (i + 1) + '.</b> ' + esc(s) + '</li>';
    }).join('');
    var flags = r.flags.length
      ? '<h3>Integrity flags (' + r.flags.length + ')</h3><ul class="flaglist">' + r.flags.map(function (f) { return '<li>' + esc(f) + '</li>'; }).join('') + '</ul>'
      : '<h3>Integrity flags</h3><p class="ok">None — no flag on this row.</p>';
    detail.innerHTML =
      '<h2>' + esc(r.name) + '</h2><p class="dsub">Rank #' + r.rank + ' · ' + esc(r.slug) + ' · ' + esc(r.category || 'Uncategorized') + ' · ' + esc(r.chains.join(', ')) + '</p>' +
      '<dl><dt>TVL</dt><dd>' + money(r.tvl_usd) + '</dd>' +
      '<dt>7-day change</dt><dd>' + (r.change_7d === null ? 'not reported' : pct(r.change_7d)) + '</dd>' +
      '<dt>Age</dt><dd>' + ageFmt(r.age_days) + '</dd>' +
      '<dt>Predicted mcap</dt><dd>' + money(r.pred_mcap_usd) + '</dd>' +
      '<dt>Token odds</dt><dd>' + (r.token_odds * 100).toFixed(1) + '% (' + r.odds_tokenized_peers + ' of ' + r.odds_peers + ' peers tokenized, ' + esc(r.odds_scope) + ')</dd>' +
      '<dt>Implied value</dt><dd><b>' + money(r.implied_value_usd) + '</b></dd></dl>' +
      '<h3>Model terms — log10(mcap) contributions</h3><table><thead><tr><th>Term</th><th class="num">Value</th><th class="num">Coef</th><th class="num">Contrib</th></tr></thead><tbody>' + termsRows + '</tbody></table>' +
      '<h3>Farm plan — est. cost ' + '$' + r.farm_cost_usd.toFixed(2) + ' · ' + r.farm_hours + 'h</h3><ol>' + steps + '</ol>' +
      '<h3>Verdict</h3><dl><dt>Est. cost</dt><dd>$' + r.farm_cost_usd.toFixed(2) + '</dd>' +
      '<dt>Est. time</dt><dd>' + r.farm_hours + 'h</dd>' +
      '<dt>Net $/hour</dt><dd><b>' + (r.net_usd_per_hour >= 0 ? '+' : '−') + money(Math.abs(r.net_usd_per_hour)) + '</b></dd></dl>' +
      '<p class="hint">Net $/hour = (implied value × 7% airdrop share × token odds − cost) ÷ hours. The 7% is a modelling assumption, not a promise.</p>' +
      flags;
    detail.hidden = false;
    tbody.querySelectorAll('tr').forEach(function (tr) { tr.classList.toggle('sel', tr.getAttribute('data-slug') === slug); });
  }

  tbody.addEventListener('click', function (e) {
    var tr = e.target.closest('tr');
    if (!tr) return;
    location.hash = '#/protocol/' + tr.getAttribute('data-slug');
  });
  document.querySelectorAll('th[data-k]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-k');
      if (state.sortK === k) state.sortDir *= -1; else { state.sortK = k; state.sortDir = 1; }
      render();
    });
  });
  fCat.addEventListener('change', function () { state.cat = fCat.value; render(); });
  fChain.addEventListener('change', function () { state.chain = fChain.value; render(); });
  document.getElementById('fPre').addEventListener('change', function (e) { state.pre = e.target.checked; render(); });
  document.getElementById('fWatch').addEventListener('change', function (e) { state.watch = e.target.checked; render(); });
  document.getElementById('fQ').addEventListener('input', function (e) { state.q = e.target.value; render(); });

  // ---- hash routing: #/protocol/<slug> and #/filter/<category|watchlist>
  function route() {
    var h = location.hash || '';
    var m = h.match(/^#\/protocol\/([\w.-]+)$/);
    if (m) { showDetail(m[1]); return; }
    var f = h.match(/^#\/filter\/(.+)$/);
    if (f) {
      var v = decodeURIComponent(f[1]);
      if (v === 'watchlist') { state.watch = true; document.getElementById('fWatch').checked = true; }
      else if (cats.indexOf(v) >= 0) { state.cat = v; fCat.value = v; }
      render();
      return;
    }
    detail.hidden = true;
    document.body.classList.remove('has-detail');
  }
  window.addEventListener('hashchange', route);

  render();
  route();
})();

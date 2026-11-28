// Launch Radar v3 dashboard: renders window.RADAR (written by main.ts).
// Sortable, filterable by lane and category, searchable, with a detail view
// per protocol. Initial state comes from the URL hash, so each screenshot
// state (#detail=slug, #lane=Giants, #cat=Dexs) is a real render.
(function () {
  var D = window.RADAR;
  var rows = D.rows;
  var $ = function (id) { return document.getElementById(id); };
  var fmt$ = function (n) {
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'K';
    return '$' + Math.round(n);
  };
  var fmtTvl = fmt$;
  var pct = function (g) {
    if (g === null || g === undefined) return '&mdash;';
    var c = g >= 0 ? 'up' : 'down';
    return '<span class="' + c + '">' + (g >= 0 ? '+' : '') + g.toFixed(1) + '%</span>';
  };
  var esc = function (s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  };

  // Category filter options, most common first.
  var cats = {};
  rows.forEach(function (r) { if (r.category) cats[r.category] = (cats[r.category] || 0) + 1; });
  Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; }).forEach(function (c) {
    var o = document.createElement('option');
    o.textContent = c + ' (' + cats[c] + ')';
    o.value = c;
    $('cat').appendChild(o);
  });

  function hashState() {
    var h = {};
    location.hash.slice(1).split('&').forEach(function (kv) {
      var p = kv.split('=');
      if (p[0]) h[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || '');
    });
    return h;
  }

  var state = { q: '', lane: '', cat: '', sort: 'value' };
  var hs = hashState();
  if (hs.lane) { state.lane = hs.lane; $('lane').value = hs.lane; }
  if (hs.cat) { state.cat = hs.cat; $('cat').value = hs.cat; }
  if (hs.sort) { state.sort = hs.sort; $('sort').value = hs.sort; }

  function visible() {
    var list = rows.filter(function (r) {
      if (state.lane && r.lane !== state.lane) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.q && r.name.toLowerCase().indexOf(state.q) < 0) return false;
      return true;
    });
    var by = {
      value: function (a, b) { return b.implied_value_usd - a.implied_value_usd; },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
      odds: function (a, b) { return b.odds_12m - a.odds_12m; },
      age: function (a, b) { return b.age_years - a.age_years; },
    }[state.sort];
    return list.sort(by);
  }

  function renderBoard() {
    var list = visible();
    var tb = $('rows');
    tb.innerHTML = list.map(function (r) {
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td>' + r.rank + '</td>' +
        '<td><span class="nm">' + esc(r.name) + '</span><br><span class="sub2">' +
        esc(r.category || 'Uncategorised') + ' &middot; ' + esc(r.chains.slice(0, 2).join(', ')) +
        (r.watchlist ? ' &middot; watchlist' : '') + '</span></td>' +
        '<td>' + esc(r.lane) + '</td>' +
        '<td>' + fmtTvl(r.tvl_usd) + '</td>' +
        '<td>' + pct(r.change_7d) + '</td>' +
        '<td>' + r.age_years.toFixed(1) + 'y</td>' +
        '<td class="val">' + fmt$(r.implied_value_usd) + '</td>' +
        '<td>' + fmt$(r.implied_lo_usd) + '&ndash;' + fmt$(r.implied_hi_usd) + '</td>' +
        '<td class="odds">' + r.odds_12m.toFixed(1) + '%</td></tr>';
    }).join('');
    $('count').textContent = list.length + ' of ' + rows.length + ' rows';
    tb.querySelectorAll('tr').forEach(function (tr) {
      tr.addEventListener('click', function () { showDetail(tr.getAttribute('data-slug')); });
    });
  }

  function showDetail(slug) {
    var r = rows.filter(function (x) { return x.slug === slug; })[0];
    if (!r) return;
    document.querySelectorAll('.board tbody tr').forEach(function (tr) {
      tr.classList.toggle('sel', tr.getAttribute('data-slug') === slug);
    });
    var d = $('detail');
    var peerRows = r.peers.map(function (p) {
      return '<tr><td>' + esc(p.name) + '</td><td>' + p.multiple.toFixed(2) + '&times;</td></tr>';
    }).join('');
    var steps = r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    d.innerHTML =
      '<h2>' + esc(r.name) + ' <span style="color:var(--muted);font-size:16px">#' + r.rank + ' &middot; ' + esc(r.plan_type) + ' plan</span></h2>' +
      '<p class="meta">' + esc(r.category || 'Uncategorised') + ' &middot; ' + esc(r.chains.join(', ')) +
      ' &middot; Lane ' + esc(r.lane) + (r.watchlist ? ' &middot; on the watchlist' : '') +
      ' &middot; records no token in the snapshot</p>' +
      '<div class="grid">' +
      '<div class="cell"><span>Implied value</span><b>' + fmt$(r.implied_value_usd) + '</b></div>' +
      '<div class="cell"><span>80% range</span><b>' + fmt$(r.implied_lo_usd) + ' &ndash; ' + fmt$(r.implied_hi_usd) + '</b></div>' +
      '<div class="cell"><span>TVL</span><b>' + fmtTvl(r.tvl_usd) + '</b></div>' +
      '<div class="cell"><span>7-day growth</span><b>' + (r.change_7d === null ? 'n/a' : (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') + '</b></div>' +
      '<div class="cell"><span>Age, no token</span><b>' + r.age_years.toFixed(1) + ' years</b></div>' +
      '<div class="cell"><span>12-month odds</span><b>' + r.odds_12m.toFixed(1) + '%</b></div>' +
      '</div>' +
      '<h3>Why this value</h3><p>Regression base from TVL, corrected by the median residual of the 8 nearest launched peers below (blend weight ' + D.model.blendWeight + '). The range is the peers&rsquo; interquartile multiple &times; TVL.</p>' +
      '<table class="peer"><thead><tr><th>Nearest launched peer</th><th>Its market-cap / TVL</th></tr></thead><tbody>' + peerRows + '</tbody></table>' +
      '<h3>Farm plan — ' + esc(r.plan_type) + '</h3><ol class="steps">' + steps + '</ol>';
    d.hidden = false;
    d.scrollIntoView({ block: 'nearest' });
  }

  function renderTrading() {
    $('withMcap').innerHTML = D.tradingWithMcap.map(function (p) {
      return '<li><b>' + esc(p.name) + '</b> — ' + fmt$(p.mcap_usd) + ' market cap, ' + fmtTvl(p.tvl_usd) + ' TVL</li>';
    }).join('');
    $('noMcap').innerHTML = D.tradingNoMcap.map(function (p) {
      return '<li><b>' + esc(p.name) + '</b>' + (p.symbol ? ' (' + esc(p.symbol) + ')' : '') + ' — token exists, ' + fmtTvl(p.tvl_usd) + ' TVL</li>';
    }).join('');
  }

  $('q').addEventListener('input', function (e) { state.q = e.target.value.trim().toLowerCase(); renderBoard(); });
  $('lane').addEventListener('change', function (e) { state.lane = e.target.value; renderBoard(); });
  $('cat').addEventListener('change', function (e) { state.cat = e.target.value; renderBoard(); });
  $('sort').addEventListener('change', function (e) { state.sort = e.target.value; renderBoard(); });

  renderBoard();
  renderTrading();
  if (hs.detail) showDetail(hs.detail);
})();

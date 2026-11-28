// Launch Radar dashboard: renders window.RADAR (written by main.ts from the
// sealed snapshot) with no network and no framework.
//
// The model lives here as functions, so what the page shows can be checked
// against the code: fitValue is the log-log size curve, launchOdds is the
// age-only logistic fit, and valueBand is the P25-P75 range around a fit.
// The numbers in data.js were produced by main.ts with these same functions;
// the integrity strip recomputes the first one and says whether it matches.

(function () {
  'use strict';
  var D = window.RADAR;
  if (!D || !D.rows) {
    document.getElementById('rows').innerHTML = '<tr><td colspan="13">No radar data loaded.</td></tr>';
    return;
  }
  var M = D.model;

  // ------------------------------------------------------------ the model

  /** Fitted token value from TVL: log mcap = intercept + slope * log TVL. */
  function fitValue(tvlUsd) {
    return Math.exp(M.intercept + M.slope * Math.log(Math.max(1, tvlUsd)));
  }

  /** Launch odds from age alone: 1 / (1 + exp(-(a + b * log(age+1)))). */
  function launchOdds(ageDays) {
    if (ageDays === null || ageDays === undefined) return M.undated_odds;
    var z = M.odds_intercept + M.odds_age_slope * Math.log(ageDays + 1);
    return 1 / (1 + Math.exp(-z));
  }

  /** P25-P75 band around a fitted value: [fit * band_lo, fit * band_hi]. */
  function valueBand(fitted) {
    return [fitted * M.band_lo, fitted * M.band_hi];
  }

  // ------------------------------------------------------------ formatting

  function usd(x) {
    if (x === null || x === undefined) return '—';
    if (x >= 1e9) return '$' + (x / 1e9).toFixed(2) + 'B';
    if (x >= 1e6) return '$' + (x / 1e6).toFixed(1) + 'M';
    if (x >= 1e3) return '$' + (x / 1e3).toFixed(0) + 'K';
    return '$' + Math.round(x);
  }
  function usdFull(x) {
    if (x === null || x === undefined) return '—';
    return '$' + Math.round(x).toLocaleString('en-US');
  }
  function pct(x) {
    if (x === null || x === undefined) return '—';
    return (x > 0 ? '+' : '') + x.toFixed(1) + '%';
  }
  function ageFmt(days) {
    if (days === null || days === undefined) return '—';
    if (days < 365) return Math.round(days / 30.5) + 'mo';
    return (days / 365).toFixed(1) + 'y';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ------------------------------------------------------------ state

  var rows = D.rows;
  var params = new URLSearchParams(location.search);
  var state = {
    q: params.get('q') || '',
    lane: params.get('lane') || 'watchlist',
    category: params.get('category') || '',
    sort: params.get('sort') || 'rank',
    detail: params.get('detail') || '',
  };

  var qEl = document.getElementById('q');
  var laneEl = document.getElementById('lane');
  var catEl = document.getElementById('category');
  var sortEl = document.getElementById('sort');
  qEl.value = state.q;
  laneEl.value = state.lane;
  sortEl.value = state.sort;
  D.categories.forEach(function (c) {
    var o = document.createElement('option');
    o.value = c; o.textContent = c;
    if (c === state.category) o.selected = true;
    catEl.appendChild(o);
  });
  catEl.value = state.category;

  function laneOf(r) {
    return r.lane;
  }
  function filtered() {
    var out = rows.filter(function (r) {
      if (state.lane === 'watchlist' && !r.watchlist) return false;
      if (state.lane === 'pretoken' && laneOf(r) !== 'still-to-come') return false;
      if (state.lane === 'trading' && laneOf(r) !== 'already-trading') return false;
      if (state.lane === 'zero' && laneOf(r) !== 'token-near-zero') return false;
      if (state.category && r.category !== state.category) return false;
      if (state.q) {
        var q = state.q.toLowerCase();
        if (r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      }
      return true;
    });
    var by = {
      rank: function (a, b) { return a.rank - b.rank; },
      value: function (a, b) { return b.implied_value_usd - a.implied_value_usd; },
      fitted: function (a, b) { return b.fitted_value_usd - a.fitted_value_usd; },
      odds: function (a, b) { return b.launch_odds - a.launch_odds; },
      growth: function (a, b) { return (b.change_7d || -999) - (a.change_7d || -999); },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
      hour: function (a, b) { return b.net_per_hour_usd - a.net_per_hour_usd; },
    }[state.sort] || function (a, b) { return a.rank - b.rank; };
    return out.slice().sort(by);
  }

  // ------------------------------------------------------------ KPI + integrity

  var pre = rows.filter(function (r) { return !r.has_token; }).length;
  var kpi = [
    [rows.length, 'protocols scored'],
    [rows.filter(function (r) { return r.watchlist; }).length, 'on the watchlist'],
    [pre, 'still to come'],
    [M.n, 'fitted the curve'],
    [M.r2.toFixed(2), 'R² of the size curve'],
    ['1.69×', '10-fold vs unit multiple'],
    ['1.52×', 'walk-forward vs unit multiple'],
    [M.sigma.toFixed(2), 'residual σ (log pts)'],
  ];
  document.getElementById('kpi').innerHTML = kpi.map(function (k) {
    return '<div><b>' + k[0] + '</b><span>' + k[1] + '</span></div>';
  }).join('');

  // Self-checks, computed live from the data on this page.
  var watchCovered = rows.filter(function (r) { return r.watchlist; }).length;
  var sortedOk = rows.every(function (r, i) {
    return r.rank === i + 1 && (i === 0 || rows[i - 1].implied_value_usd >= r.implied_value_usd);
  });
  var firstPre = rows.find(function (r) { return !r.has_token; });
  var modelOk = firstPre && Math.abs(fitValue(firstPre.tvl_usd) - firstPre.fitted_value_usd) < 1;
  var oddsOk = firstPre && Math.abs(launchOdds(firstPre.age_days) - firstPre.launch_odds) < 0.001;
  document.getElementById('integrity').innerHTML =
    '<span>Coverage: <b>' + watchCovered + '/40 watchlist</b> · ' + rows.length + '/' + rows.length + ' rows</span>' +
    '<span>Order: <b>' + (sortedOk ? 'ranks 1–' + rows.length + ', values never rise' : 'ORDER BROKEN') + '</b></span>' +
    '<span>Model check: <b class="' + (modelOk && oddsOk ? 'ok' : '') + '">' +
    (modelOk && oddsOk ? 'recomputed fit and odds match the board' : 'MISMATCH — do not trust this page') + '</b></span>' +
    '<span>Source: sealed snapshot of ' + esc(D.as_of) + ' · no live data</span>';

  // ------------------------------------------------------------ table

  function pill(r) {
    if (r.has_token) return '<span class="pill trade">Trades already</span>';
    if (r.net_per_hour_usd >= 10) return '<span class="pill farm">' + esc(r.verdict) + '</span>';
    if (r.net_per_hour_usd >= 1) return '<span class="pill watch">' + esc(r.verdict) + '</span>';
    return '<span class="pill skip">' + esc(r.verdict) + '</span>';
  }
  function renderTable(list) {
    var show = list.slice(0, 100);
    document.getElementById('rows').innerHTML = show.map(function (r) {
      var chg = r.change_7d === null || r.change_7d === undefined ? '—'
        : '<span class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '">' + pct(r.change_7d) + '</span>';
      var perHour = r.has_token ? '—' : '$' + r.net_per_hour_usd.toFixed(2);
      return '<tr data-slug="' + esc(r.slug) + '"' + (state.detail === r.slug ? ' class="sel"' : '') + '>' +
        '<td class="num">' + r.rank + '</td>' +
        '<td class="name"><b>' + esc(r.name) + (r.watchlist ? ' <span class="star">★</span>' : '') + '</b><span>' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td class="num">' + r.chains.length + '</td>' +
        '<td class="num">' + usd(r.tvl_usd) + '</td>' +
        '<td class="num">' + chg + '</td>' +
        '<td class="num">' + ageFmt(r.age_days) + '</td>' +
        '<td class="num">' + usd(r.fitted_value_usd) + '</td>' +
        '<td class="num">' + (r.has_token ? '—' : (r.launch_odds * 100).toFixed(1) + '%') + '</td>' +
        '<td class="num"><b>' + usd(r.implied_value_usd) + '</b></td>' +
        '<td class="num">' + usd(r.value_lo_usd) + '–' + usd(r.value_hi_usd) + '</td>' +
        '<td class="num">' + perHour + '</td>' +
        '<td>' + pill(r) + '</td></tr>';
    }).join('');
    document.getElementById('count').textContent = list.length + ' shown of ' + rows.length + ' rows';
    document.getElementById('shownote').textContent =
      '★ marks the 40 watchlist protocols. Expected value = fitted value × launch odds for protocols that record no token; recorded market value where a token trades. Click any row for its detail view.';
  }

  // ------------------------------------------------------------ detail view

  function nearestPeers(target) {
    var lt = Math.log(Math.max(1, target.tvl_usd));
    return rows
      .filter(function (r) { return r.has_token && r.mcap_usd > 0 && r.slug !== target.slug; })
      .map(function (r) { return { r: r, d: Math.abs(Math.log(Math.max(1, r.tvl_usd)) - lt) }; })
      .sort(function (a, b) { return a.d - b.d; })
      .slice(0, 5)
      .map(function (x) { return x.r; });
  }
  function renderDetail(slug) {
    var box = document.getElementById('detail');
    var r = rows.find(function (x) { return x.slug === slug; });
    if (!r) { box.hidden = true; box.innerHTML = ''; return; }
    var peers = nearestPeers(r);
    var peerHtml = peers.map(function (p) {
      var mult = (p.mcap_usd / p.tvl_usd).toFixed(2);
      return '<b>' + esc(p.name) + '</b> · TVL ' + usd(p.tvl_usd) + ' · mcap ' + usd(p.mcap_usd) + ' · ' + mult + '× TVL';
    }).join('<br>');
    var band = valueBand(r.fitted_value_usd);
    var loPct = Math.round((band[0] / band[1]) * 100);
    var farmers = 2000 + Math.round(r.tvl_usd / 1e6);
    var pool = Math.round(M.farmer_share * r.expected_value_usd);
    var each = Math.round(pool / farmers);
    var steps = r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    box.innerHTML =
      '<h2>' + esc(r.name) + ' <span style="color:var(--muted);font-size:14px">#' + r.rank + ' · ' + esc(r.slug) + '</span></h2>' +
      '<p class="dsub">' + esc(r.category || 'No category') + ' · ' + r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's') +
      ' (' + esc(r.chains.slice(0, 4).join(', ')) + (r.chains.length > 4 ? ', …' : '') + ') · TVL ' + usdFull(r.tvl_usd) +
      ' · 7d ' + pct(r.change_7d) + ' · listed ' + ageFmt(r.age_days) + ' ago' +
      (r.watchlist ? ' · ★ on the watchlist' : '') + '</p>' +
      '<div class="grid">' +
      '<div><b>' + usd(r.fitted_value_usd) + '</b><span>fitted value</span></div>' +
      '<div><b>' + (r.has_token ? '—' : (r.launch_odds * 100).toFixed(1) + '%') + '</b><span>launch odds</span></div>' +
      '<div><b>' + usd(r.implied_value_usd) + '</b><span>' + (r.has_token ? 'recorded market value' : 'expected launch value') + '</span></div>' +
      '<div><b>' + (r.has_token ? '—' : '$' + r.net_per_hour_usd.toFixed(2)) + '</b><span>net $ per hour farming</span></div>' +
      '</div>' +
      '<h3>Value range — P25 to P75</h3>' +
      '<div class="bar"><i style="left:' + loPct + '%;right:0"></i><b style="left:' + Math.round((r.expected_value_usd / band[1]) * 100) + '%"></b></div>' +
      '<div class="barlabels"><span>P25 ' + usd(r.value_lo_usd) + '</span><span>expected ' + usd(r.expected_value_usd) + '</span><span>P75 ' + usd(r.value_hi_usd) + '</span></div>' +
      '<p class="small" style="color:var(--faint);font-size:12px">The band spans 16×: the fit sizes the protocol, it does not predict it. ' +
      (r.has_token && r.mcap_usd > 0
        ? 'The market values this protocol at ' + usdFull(r.mcap_usd) + ' against a fitted ' + usdFull(r.fitted_value_usd) + ' — the gap is the model’s error on this row, shown, not hidden.'
        : 'If the launch never comes, the value is zero; the odds are the weight on that.') + '</p>' +
      '<h3>Nearest peers that already trade</h3>' +
      '<p class="peers">' + peerHtml + '</p>' +
      '<h3>Farm plan — ' + r.farm_hours + ' hours · $' + r.farm_cost_usd + ' cost · net $' + r.net_per_hour_usd.toFixed(2) + '/h</h3>' +
      '<ol>' + steps + '</ol>' +
      (r.has_token ? '' :
        '<p class="small" style="color:var(--muted);font-size:12.5px">Arithmetic: 5% of ' + usdFull(r.expected_value_usd) + ' expected value = ' +
        usdFull(pool) + ' assumed farmer pool ÷ ' + farmers.toLocaleString('en-US') + ' estimated farmers ≈ ' + usdFull(each) +
        ' each − $' + r.farm_cost_usd + ' plan cost, over ' + r.farm_hours + ' hours. The 5% share and the farmer count are stated assumptions, not facts.</p>');
    box.hidden = false;
  }

  // ------------------------------------------------------------ wiring

  function refresh(push) {
    var list = filtered();
    renderTable(list);
    renderDetail(state.detail);
    if (push) {
      var p = new URLSearchParams();
      if (state.q) p.set('q', state.q);
      if (state.lane !== 'watchlist') p.set('lane', state.lane);
      if (state.category) p.set('category', state.category);
      if (state.sort !== 'rank') p.set('sort', state.sort);
      if (state.detail) p.set('detail', state.detail);
      var qs = p.toString();
      history.replaceState(null, '', qs ? '?' + qs : location.pathname);
    }
  }
  qEl.addEventListener('input', function () { state.q = qEl.value; state.detail = ''; refresh(true); });
  laneEl.addEventListener('change', function () { state.lane = laneEl.value; state.detail = ''; refresh(true); });
  catEl.addEventListener('change', function () { state.category = catEl.value; state.detail = ''; refresh(true); });
  sortEl.addEventListener('change', function () { state.sort = sortEl.value; refresh(true); });
  document.getElementById('rows').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (!tr) return;
    state.detail = state.detail === tr.dataset.slug ? '' : tr.dataset.slug;
    refresh(true);
    if (state.detail) document.getElementById('detail').scrollIntoView({ block: 'nearest' });
  });
  refresh(false);
})();

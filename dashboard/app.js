// Launch Radar board: sortable, filterable table with a detail view.
// Reads window.RADAR from data.js (written beside the dashboard folder).
(function () {
  var R = window.RADAR;
  var tbody = document.getElementById("rows");
  var countEl = document.getElementById("count");
  if (!R || !R.rows) {
    tbody.innerHTML = '<tr><td colspan="8">Board data did not load.</td></tr>';
    return;
  }
  var rows = R.rows.slice();
  var sortKey = "rank";
  var sortDir = 1;
  var cats = [];
  rows.forEach(function (r) { if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category); });
  cats.sort();
  var catSel = document.getElementById("cat");
  cats.forEach(function (c) {
    var o = document.createElement("option");
    o.textContent = c;
    catSel.appendChild(o);
  });
  function money(n) {
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
    return "$" + Math.round(n / 1e3) + "K";
  }
  function filtered() {
    var q = document.getElementById("q").value.trim().toLowerCase();
    var lane = document.getElementById("lane").value;
    var cat = catSel.value;
    var wl = document.getElementById("wl").checked;
    var out = rows.filter(function (r) {
      if (lane && r.lane !== lane) return false;
      if (cat && r.category !== cat) return false;
      if (wl && !r.watchlist) return false;
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      return true;
    });
    out.sort(function (a, b) {
      var x = a[sortKey], y = b[sortKey];
      if (typeof x === "string") return sortDir * (x < y ? -1 : x > y ? 1 : 0);
      return sortDir * (x - y);
    });
    return out;
  }
  function render() {
    var list = filtered();
    countEl.textContent = list.length + " of " + rows.length + " rows";
    var html = "";
    list.forEach(function (r) {
      html += '<tr data-slug="' + r.slug + '"><td class="num">' + r.rank + '</td>'
        + "<td><b>" + r.name + "</b> " + (r.watchlist ? '<span class="badge wl">watchlist</span>' : "")
        + ' <span class="badge">' + (r.category || "no category") + "</span></td>"
        + '<td class="num">' + money(r.tvl_usd) + "</td>"
        + '<td class="num"><b>' + money(r.implied_value_usd) + "</b></td>"
        + '<td class="num">' + money(r.value_low_usd) + " – " + money(r.value_high_usd) + "</td>"
        + '<td class="num">' + (r.odds_12m * 100).toFixed(1) + "%</td>"
        + '<td class="num">' + r.age_years.toFixed(1) + "y</td>"
        + "<td>" + r.lane + "</td></tr>";
    });
    tbody.innerHTML = html || '<tr><td colspan="8">No rows match the filter.</td></tr>';
  }
  function showDetail(slug) {
    var r = null;
    rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) return;
    var box = document.getElementById("detail");
    document.getElementById("d-name").textContent = "#" + r.rank + " " + r.name + " (" + r.lane + " lane)";
    document.getElementById("d-meta").textContent =
      "TVL " + money(r.tvl_usd) + " · " + (r.category || "no category") + " · " +
      (r.chains || []).join(", ") + " · age " + r.age_years.toFixed(1) + " years · 12-month odds " +
      (r.odds_12m * 100).toFixed(1) + "%" + (r.watchlist ? " · on the watchlist" : "");
    document.getElementById("d-range").innerHTML =
      "Implied value <b>" + money(r.implied_value_usd) + "</b> · peer range " +
      money(r.value_low_usd) + " – " + money(r.value_high_usd);
    var ol = document.getElementById("d-steps");
    ol.innerHTML = "";
    r.farm_steps.forEach(function (s) {
      var li = document.createElement("li");
      li.textContent = s;
      ol.appendChild(li);
    });
    document.getElementById("d-peers").textContent =
      "Nearest launched peers used for the peer median: " + (r.peer_slugs || []).join(", ") + ".";
    box.hidden = false;
    box.scrollIntoView();
  }
  tbody.addEventListener("click", function (ev) {
    var tr = ev.target.closest("tr[data-slug]");
    if (tr) showDetail(tr.getAttribute("data-slug"));
  });
  document.querySelectorAll("#board th[data-k]").forEach(function (th) {
    th.addEventListener("click", function () {
      var k = th.getAttribute("data-k");
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
      render();
    });
  });
  ["q", "lane", "cat", "wl"].forEach(function (id) {
    document.getElementById(id).addEventListener("input", render);
    document.getElementById(id).addEventListener("change", render);
  });
  document.getElementById("d-close").addEventListener("click", function () {
    document.getElementById("detail").hidden = true;
  });
  render();
})();

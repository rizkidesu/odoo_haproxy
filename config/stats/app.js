(function () {
  "use strict";

  var ROLES = {
    odoo_http_front: "User :18080",
    odoo_http_back: "User Web :8069",
    odoo_ws_back: "User WS :8072",
    odoo_dev_front: "Dev :18081",
    odoo_dev_back: "Dev Web :8069",
    odoo_ws_dev_back: "Dev WS :8072",
    db_infra: "PG17 & Pooler :5432",
    stats: "NOC :17000"
  };

  var MAX_HIST = 30;
  var AUTH_KEY = "haproxy_noc_auth";
  var state = {
    authToken: null,
    rows: [],
    filter: "all",
    query: "",
    showSummary: true,
    paused: false,
    intervalMs: 2000,
    timerId: null,
    hasLoaded: false,
    prevSample: null,
    history: []
  };

  function $(id) { return document.getElementById(id); }

  function h(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  var els = {
    html: document.documentElement,
    loginView: $("login-view"),
    loginForm: $("login-form"),
    loginUser: $("login-user"),
    loginPass: $("login-pass"),
    loginErr: $("login-error"),
    loginBtn: $("login-submit"),
    togglePass: $("toggle-pass"),
    loginTheme: $("login-theme-btn"),
    appShell: $("app-shell"),
    logoutBtn: $("logout-btn"),
    dlCsv: $("dl-csv"),
    dlJson: $("dl-json"),
    theme: $("theme-toggle"),
    badge: $("cluster-badge"),
    updated: $("last-updated"),
    errBox: $("error-banner"),
    errTxt: $("error-detail"),
    retry: $("retry-btn"),
    loading: $("loading-state"),
    empty: $("empty-state"),
    reset: $("reset-filter-btn"),
    groups: $("groups-container"),
    search: $("search-input"),
    showSummary: $("show-summary"),
    interval: $("refresh-interval"),
    pause: $("toggle-pause"),
    refresh: $("refresh-now"),
    cAll: $("count-all"),
    cUp: $("count-up"),
    cWarn: $("count-warn"),
    cDown: $("count-down"),
    liveChart: $("live-chart"),
    rateIn: $("rate-in"),
    rateOut: $("rate-out"),
    rateSess: $("rate-sess")
  };

  function applyTheme(theme) {
    els.html.setAttribute("data-theme", theme);
    var light = theme === "light";
    els.theme.setAttribute("aria-pressed", light ? "true" : "false");
    els.theme.textContent = light ? "Gelap" : "Terang";
    if (els.loginTheme) els.loginTheme.textContent = light ? "Tema: Gelap" : "Tema: Terang";
    try { localStorage.setItem("haproxy_noc_theme", theme); } catch (e) {}
  }

  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem("haproxy_noc_theme"); } catch (e) {}
    applyTheme(saved === "light" ? "light" : "dark");
  }

  function parseCsv(text) {
    var lines = text.trim().split(/\r?\n/);
    if (lines.length < 2) return [];
    var headers = lines[0].replace(/^#\s*/, "").split(",");
    var out = [];
    for (var i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      var cols = lines[i].split(",");
      var obj = {};
      for (var j = 0; j < headers.length; j++) {
        if (headers[j]) obj[headers[j]] = cols[j] !== undefined ? cols[j] : "";
      }
      if (obj.pxname && obj.svname) out.push(obj);
    }
    return out;
  }

  function fmtBytes(raw) {
    var n = Number(raw || 0);
    if (!isFinite(n) || n <= 0) return "0 B";
    var u = ["B", "KB", "MB", "GB", "TB"];
    var idx = 0;
    while (n >= 1024 && idx < u.length - 1) { n /= 1024; idx++; }
    return (idx === 0 ? String(n) : n.toFixed(1)) + " " + u[idx];
  }

  function fmtDur(secRaw) {
    var s = parseInt(secRaw, 10);
    if (isNaN(s) || s < 0) return "-";
    if (s < 60) return s + "d";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m " + (s % 60) + "d";
    var hr = Math.floor(m / 60);
    if (hr < 24) return hr + "j " + (m % 60) + "m";
    return Math.floor(hr / 24) + "h " + (hr % 24) + "j";
  }

  function classifyRow(row) {
    var raw = (row.status || "").trim();
    var up = raw.toUpperCase();
    var isSum = row.svname === "FRONTEND" || row.svname === "BACKEND";
    var errS = (parseInt(row.ereq || "0", 10) || 0) + (parseInt(row.econ || "0", 10) || 0) + (parseInt(row.eresp || "0", 10) || 0);

    if (up.indexOf("DOWN") === 0) {
      return { bucket: "down", tone: "status-down", rowCls: "row-down", label: raw, critDown: !isSum, note: "", errS: errS };
    }
    if (up.indexOf("UP ") === 0 || up.indexOf("DRAIN") === 0 || up.indexOf("NOLB") === 0 || up.indexOf("MAINT") === 0) {
      return {
        bucket: "warn", tone: "status-warn", rowCls: "row-warn", label: raw, critDown: false,
        note: up.indexOf("DRAIN") === 0 ? "(menguras sesi)" : "", errS: errS
      };
    }
    if (up === "OPEN" || up === "UP") {
      var hasNodeErr = !isSum && errS > 0;
      return {
        bucket: "up",
        tone: hasNodeErr ? "status-warn" : "status-up",
        rowCls: hasNodeErr ? "row-warn" : "row-up",
        label: up,
        critDown: false,
        note: hasNodeErr ? "(" + errS + " err)" : "",
        errS: errS
      };
    }
    return { bucket: "warn", tone: "status-neutral", rowCls: "row-warn", label: raw || "NO CHECK", critDown: false, note: "", errS: errS };
  }

  function setTag(target, tone, label) {
    target.className = "status-tag " + tone;
    target.textContent = "";
    var dot = h("span", "dot");
    dot.setAttribute("aria-hidden", "true");
    target.appendChild(dot);
    target.appendChild(h("span", "", label));
  }

  function renderGaugeSvg(containerId, pct, colorVar, centerText) {
    var el = $(containerId);
    if (!el) return;
    var r = 21;
    var circ = 2 * Math.PI * r;
    var clamped = Math.max(0, Math.min(100, pct));
    var dash = (clamped / 100) * circ;
    el.innerHTML =
      '<svg viewBox="0 0 54 54" aria-hidden="true">' +
      '<circle cx="27" cy="27" r="' + r + '" fill="none" stroke="var(--bar-track)" stroke-width="5"></circle>' +
      '<circle cx="27" cy="27" r="' + r + '" fill="none" stroke="' + colorVar + '" stroke-width="5" ' +
      'stroke-linecap="round" stroke-dasharray="' + dash.toFixed(1) + ' ' + circ.toFixed(1) + '" ' +
      'transform="rotate(-90 27 27)"></circle>' +
      '<text x="27" y="30" text-anchor="middle" fill="var(--text)" font-size="11" font-weight="700" ' +
      'font-family="JetBrains Mono, ui-monospace, monospace">' + centerText + '</text>' +
      '</svg>';
  }

  function updateCard(prefix, servers) {
    var card = $("card-" + prefix);
    var pill = $("card-" + prefix + "-pill");
    var metric = $("card-" + prefix + "-metric");
    var detail = $("card-" + prefix + "-detail");
    if (!servers.length) {
      setTag(pill, "status-neutral", "0");
      metric.textContent = "0 / 0";
      detail.textContent = "Proxy tidak ditemukan";
      renderGaugeSvg("gauge-" + prefix, 0, "var(--neutral-fg)", "0%");
      card.classList.remove("is-down", "is-warn");
      return;
    }
    var upNodes = [], drainNodes = [], scur = 0, latSum = 0, latCnt = 0;
    for (var i = 0; i < servers.length; i++) {
      scur += parseInt(servers[i].scur || "0", 10) || 0;
      var st = (servers[i].status || "").toUpperCase();
      if (st === "UP") upNodes.push(servers[i].svname);
      else if (st.indexOf("DRAIN") === 0 || st.indexOf("MAINT") === 0) drainNodes.push(servers[i].svname);
      var dur = parseInt(servers[i].check_duration, 10);
      if (!isNaN(dur) && st === "UP") { latSum += dur; latCnt++; }
    }
    var pct = Math.round((upNodes.length / servers.length) * 100);
    metric.textContent = upNodes.length + " / " + servers.length + " UP";
    card.classList.remove("is-down", "is-warn");
    var stroke = "var(--up)";
    if (upNodes.length === servers.length) {
      setTag(pill, "status-up", "OK");
    } else if (upNodes.length >= 1) {
      setTag(pill, "status-warn", drainNodes.length ? "DRAIN" : "PARSIAL");
      card.classList.add("is-warn");
      stroke = "var(--warn)";
    } else {
      setTag(pill, "status-down", "DOWN");
      card.classList.add("is-down");
      stroke = "var(--down)";
    }
    renderGaugeSvg("gauge-" + prefix, pct, stroke, pct + "%");
    var latTxt = latCnt ? " · " + Math.round(latSum / latCnt) + "ms" : "";
    detail.textContent = scur + " sesi" + latTxt + " · " + (upNodes.join(", ") || "tidak ada");
  }

  function updateTrafficAndChart(rows) {
    var bin = 0, bout = 0, err = 0, sess = 0;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (r.svname === "FRONTEND" || (r.pxname === "db_infra" && r.svname === "BACKEND")) {
        bin += Number(r.bin || 0) || 0;
        bout += Number(r.bout || 0) || 0;
      }
      if (r.svname === "FRONTEND") {
        sess += parseInt(r.scur || "0", 10) || 0;
      }
      err += (parseInt(r.ereq || "0", 10) || 0) + (parseInt(r.econ || "0", 10) || 0) + (parseInt(r.eresp || "0", 10) || 0);
    }

    var nowMs = Date.now();
    var rateIn = 0, rateOut = 0;
    if (state.prevSample && nowMs > state.prevSample.ts) {
      var dt = (nowMs - state.prevSample.ts) / 1000;
      rateIn = Math.max(0, (bin - state.prevSample.bin) / dt);
      rateOut = Math.max(0, (bout - state.prevSample.bout) / dt);
    }
    state.prevSample = { ts: nowMs, bin: bin, bout: bout };
    state.history.push({ rIn: rateIn, rOut: rateOut, sess: sess });
    if (state.history.length > MAX_HIST) state.history.shift();

    var cardNet = $("card-net");
    var pill = $("card-net-pill");
    $("card-net-metric").textContent = fmtBytes(bin) + " / " + fmtBytes(bout);
    $("card-net-detail").textContent = err + " error · " + sess + " sesi";
    cardNet.classList.remove("is-down", "is-warn");
    if (err > 0) {
      setTag(pill, "status-warn", err + " ERR");
      cardNet.classList.add("is-warn");
      renderGaugeSvg("gauge-net", Math.min(100, err * 5), "var(--warn)", String(err));
    } else {
      setTag(pill, "status-up", "0 ERR");
      renderGaugeSvg("gauge-net", 100, "var(--up)", "0");
    }

    els.rateIn.textContent = fmtBytes(Math.round(rateIn)) + "/s";
    els.rateOut.textContent = fmtBytes(Math.round(rateOut)) + "/s";
    els.rateSess.textContent = String(sess);
    renderLiveChart();
  }

  function renderLiveChart() {
    var w = 360, ht = 56;
    var pts = state.history;
    if (!pts.length) return;
    var maxRate = 1024;
    var maxSess = 5;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].rIn > maxRate) maxRate = pts[i].rIn;
      if (pts[i].rOut > maxRate) maxRate = pts[i].rOut;
      if (pts[i].sess > maxSess) maxSess = pts[i].sess;
    }

    function buildPath(getter, maxVal) {
      var d = "";
      for (var k = 0; k < pts.length; k++) {
        var x = pts.length === 1 ? w : (k / (MAX_HIST - 1)) * w;
        var y = ht - 4 - (Math.min(1, getter(pts[k]) / maxVal) * (ht - 8));
        d += (k === 0 ? "M" : "L") + x.toFixed(1) + "," + y.toFixed(1) + " ";
      }
      return d.trim();
    }

    var pIn = buildPath(function (p) { return p.rIn; }, maxRate);
    var pOut = buildPath(function (p) { return p.rOut; }, maxRate);
    var pSess = buildPath(function (p) { return p.sess; }, maxSess);

    els.liveChart.innerHTML =
      '<svg viewBox="0 0 ' + w + ' ' + ht + '" preserveAspectRatio="none" aria-hidden="true">' +
      '<line x1="0" y1="' + (ht / 2) + '" x2="' + w + '" y2="' + (ht / 2) + '" stroke="var(--border)" stroke-dasharray="3 3" stroke-width="1"/>' +
      '<path d="' + pIn + '" fill="none" stroke="var(--chart-in)" stroke-width="1.8"/>' +
      '<path d="' + pOut + '" fill="none" stroke="var(--chart-out)" stroke-width="1.8"/>' +
      '<path d="' + pSess + '" fill="none" stroke="var(--chart-sess)" stroke-width="1.5" stroke-dasharray="3 2"/>' +
      '</svg>';
  }

  function render() {
    if (!state.hasLoaded) return;
    var pgSrv = [], httpSrv = [], wsSrv = [];
    for (var i = 0; i < state.rows.length; i++) {
      var r = state.rows[i];
      if (r.svname === "FRONTEND" || r.svname === "BACKEND") continue;
      if (r.pxname === "db_infra") pgSrv.push(r);
      else if (r.pxname === "odoo_http_back") httpSrv.push(r);
      else if (r.pxname === "odoo_ws_back") wsSrv.push(r);
    }
    updateCard("http", httpSrv);
    updateCard("ws", wsSrv);
    updateCard("pg", pgSrv);
    updateTrafficAndChart(state.rows);

    var counts = { all: 0, up: 0, warn: 0, down: 0 };
    var critDown = false;
    var hasWarn = false;
    var visible = [];
    var q = state.query.toLowerCase();

    for (var k = 0; k < state.rows.length; k++) {
      var row = state.rows[k];
      var inf = classifyRow(row);
      var isNode = row.svname !== "FRONTEND" && row.svname !== "BACKEND";
      if (isNode) {
        counts.all++;
        counts[inf.bucket]++;
        if (inf.critDown) critDown = true;
        if (inf.bucket === "warn") hasWarn = true;
      }
      if (!state.showSummary && !isNode) continue;
      var matchQ = !q || row.pxname.toLowerCase().indexOf(q) !== -1 ||
        row.svname.toLowerCase().indexOf(q) !== -1 || inf.label.toLowerCase().indexOf(q) !== -1;
      var matchF = state.filter === "all" || inf.bucket === state.filter;
      if (matchQ && matchF) visible.push({ row: row, inf: inf, isNode: isNode });
    }

    els.cAll.textContent = String(counts.all);
    els.cUp.textContent = String(counts.up);
    els.cWarn.textContent = String(counts.warn);
    els.cDown.textContent = String(counts.down);

    if (critDown) setTag(els.badge, "status-down", "GANGGUAN NODE");
    else if (hasWarn) setTag(els.badge, "status-warn", "PEMELIHARAAN");
    else setTag(els.badge, "status-up", "KLUSTER SEHAT");

    els.loading.hidden = true;
    els.groups.textContent = "";
    if (!visible.length) {
      els.groups.hidden = true;
      els.empty.hidden = false;
      return;
    }
    els.empty.hidden = true;
    els.groups.hidden = false;

    var tbl = h("table");
    var thead = h("thead");
    var htr = h("tr");
    var cols = [
      ["Proxy / Jalur", ""], ["Node / Peran", ""], ["Status", ""], ["Healthcheck", ""],
      ["Sesi (Aktif/Maks)", "num"], ["Total", "num"],
      ["Traffic (In / Out)", "num"], ["Err / Retry", "num"], ["Durasi", "num"]
    ];
    for (var c = 0; c < cols.length; c++) htr.appendChild(h("th", cols[c][1], cols[c][0]));
    thead.appendChild(htr);
    tbl.appendChild(thead);

    var tbody = h("tbody");
    var prevPx = "";
    for (var m = 0; m < visible.length; m++) {
      var it = visible[m], r2 = it.row, inf2 = it.inf;
      var isNewGroup = r2.pxname !== prevPx;
      prevPx = r2.pxname;

      var rowCls = [inf2.rowCls];
      if (isNewGroup) rowCls.push("group-start");
      if (!it.isNode) rowCls.push("row-summary");
      var tr = h("tr", rowCls.join(" "));

      var tdPx = h("td");
      if (isNewGroup) {
        var pxWrap = h("div", "proxy-cell");
        pxWrap.appendChild(h("span", "mono proxy-name", r2.pxname));
        if (ROLES[r2.pxname]) pxWrap.appendChild(h("span", "role-chip", ROLES[r2.pxname]));
        tdPx.appendChild(pxWrap);
      }

      var tdName = h("td");
      tdName.appendChild(h("span", "mono node-name", r2.svname));
      if (inf2.note) tdName.appendChild(h("span", "node-note", inf2.note));

      var tdSt = h("td");
      var pill = h("span");
      setTag(pill, inf2.tone, inf2.label);
      tdSt.appendChild(pill);

      var tdHc = h("td", "mono");
      var cp = [];
      if (r2.check_status) cp.push(r2.check_status);
      if (r2.check_code) cp.push("HTTP " + r2.check_code);
      if (cp.length) {
        tdHc.appendChild(document.createTextNode(cp.join(" · ")));
        if (r2.check_duration !== "" && r2.check_duration !== undefined) {
          var ms = parseInt(r2.check_duration, 10);
          var latCls = "hc-lat " + (ms < 50 ? "hc-fast" : ms < 200 ? "hc-mid" : "hc-slow");
          tdHc.appendChild(h("span", latCls, ms + "ms"));
        }
      } else {
        tdHc.textContent = "-";
      }

      var scurN = parseInt(r2.scur || "0", 10) || 0;
      var slimN = parseInt(r2.slim || "0", 10) || 0;
      var tdSess = h("td", "num mono");
      var sw = h("div", "sess-wrap");
      var slimTxt = r2.slim ? " (" + r2.slim + ")" : "";
      sw.appendChild(h("span", "", scurN + " / " + (r2.smax || "0") + slimTxt));
      if (slimN > 0 && it.isNode) {
        var bar = h("span", "sess-bar");
        var fill = h("span", "sess-fill");
        var pct = Math.min(100, Math.round((scurN / slimN) * 100));
        fill.style.width = (scurN > 0 && pct < 6 ? 6 : pct) + "%";
        bar.appendChild(fill);
        sw.appendChild(bar);
      }
      tdSess.appendChild(sw);

      var retS = (parseInt(r2.wretr || "0", 10) || 0) + (parseInt(r2.wredis || "0", 10) || 0);
      var tdErr = h("td", "num mono" + (inf2.errS > 0 ? " err-bad" : ""), inf2.errS + " / " + retS);

      tr.appendChild(tdPx);
      tr.appendChild(tdName);
      tr.appendChild(tdSt);
      tr.appendChild(tdHc);
      tr.appendChild(tdSess);
      tr.appendChild(h("td", "num mono", r2.stot || "0"));
      tr.appendChild(h("td", "num mono", fmtBytes(r2.bin) + " / " + fmtBytes(r2.bout)));
      tr.appendChild(tdErr);
      tr.appendChild(h("td", "num mono", r2.lastchg !== "" && r2.lastchg !== undefined ? fmtDur(r2.lastchg) : "-"));
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    els.groups.appendChild(tbl);
  }

  function showLogin(msg) {
    if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }
    state.authToken = null;
    try { sessionStorage.removeItem(AUTH_KEY); } catch (e) {}
    els.appShell.hidden = true;
    els.loginView.hidden = false;
    if (msg) {
      els.loginErr.textContent = msg;
      els.loginErr.hidden = false;
    } else {
      els.loginErr.hidden = true;
    }
  }

  function showDashboard() {
    els.loginView.hidden = true;
    els.appShell.hidden = false;
  }

  function authHeaders() {
    return state.authToken ? { "Authorization": "Basic " + state.authToken } : {};
  }

  function fetchStats() {
    if (!state.authToken) return;
    fetch("/stats;csv;norefresh", { cache: "no-store", headers: authHeaders() })
      .then(function (res) {
        if (res.status === 401) throw new Error("AUTH_REQUIRED");
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      })
      .then(function (txt) {
        var parsed = parseCsv(txt);
        if (!parsed.length) throw new Error("Respons CSV kosong");
        state.rows = parsed;
        state.hasLoaded = true;
        els.errBox.hidden = true;
        var now = new Date().toLocaleTimeString("id-ID", { hour12: false });
        els.updated.textContent = "Update " + now + (state.paused ? " (jeda)" : "");
        render();
      })
      .catch(function (err) {
        if (err && err.message === "AUTH_REQUIRED") {
          showLogin("Sesi berakhir atau kredensial tidak valid.");
          return;
        }
        els.loading.hidden = true;
        els.errBox.hidden = false;
        els.errTxt.textContent = "Penyebab: " + (err && err.message ? err.message : "Koneksi terputus") + ".";
      });
  }

  function downloadExport(url, filename) {
    if (!state.authToken) return;
    fetch(url, { cache: "no-store", headers: authHeaders() })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.blob();
      })
      .then(function (blob) {
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      })
      .catch(function () {});
  }

  function scheduleTimer() {
    if (state.timerId) clearInterval(state.timerId);
    if (!state.paused) state.timerId = setInterval(fetchStats, state.intervalMs);
  }

  function setActiveFilter(val, chips) {
    state.filter = val;
    for (var j = 0; j < chips.length; j++) {
      var act = chips[j].getAttribute("data-filter") === val;
      chips[j].classList.toggle("is-active", act);
      chips[j].setAttribute("aria-pressed", act ? "true" : "false");
    }
  }

  function togglePause() {
    state.paused = !state.paused;
    els.pause.setAttribute("aria-pressed", state.paused ? "true" : "false");
    els.pause.textContent = state.paused ? "Lanjut" : "Jeda";
    els.pause.classList.toggle("ctrl-accent", state.paused);
    scheduleTimer();
    if (!state.paused) fetchStats();
  }

  function bindEvents() {
    els.loginForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var u = (els.loginUser.value || "").trim();
      var p = els.loginPass.value || "";
      if (!u || !p) return;
      els.loginBtn.disabled = true;
      var btnSpan = els.loginBtn.querySelector("span");
      if (btnSpan) btnSpan.textContent = "MEMERIKSA...";
      els.loginErr.hidden = true;
      var tok = btoa(u + ":" + p);
      fetch("/stats;csv;norefresh", { cache: "no-store", headers: { "Authorization": "Basic " + tok } })
        .then(function (res) {
          if (res.status === 401) throw new Error("Username atau kata sandi salah.");
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.text();
        })
        .then(function (txt) {
          var parsed = parseCsv(txt);
          if (!parsed.length) throw new Error("Respons CSV kosong.");
          state.authToken = tok;
          try { sessionStorage.setItem(AUTH_KEY, tok); } catch (err) {}
          state.rows = parsed;
          state.hasLoaded = true;
          els.loginPass.value = "";
          showDashboard();
          var now = new Date().toLocaleTimeString("id-ID", { hour12: false });
          els.updated.textContent = "Update " + now;
          render();
          scheduleTimer();
        })
        .catch(function (err) {
          els.loginErr.textContent = err && err.message ? err.message : "Gagal login.";
          els.loginErr.hidden = false;
        })
        .finally(function () {
          els.loginBtn.disabled = false;
          var btnSpan = els.loginBtn.querySelector("span");
          if (btnSpan) btnSpan.textContent = "MASUK";
        });
    });

    els.togglePass.addEventListener("click", function () {
      var show = els.loginPass.type === "password";
      els.loginPass.type = show ? "text" : "password";
      els.togglePass.setAttribute("aria-pressed", show ? "true" : "false");
    });

    els.loginTheme.addEventListener("click", function () {
      applyTheme(els.html.getAttribute("data-theme") === "light" ? "dark" : "light");
    });

    els.logoutBtn.addEventListener("click", function () {
      showLogin("");
      els.loginUser.focus();
    });

    els.dlCsv.addEventListener("click", function () { downloadExport("/stats;csv;norefresh", "haproxy-stats.csv"); });
    els.dlJson.addEventListener("click", function () { downloadExport("/stats;json", "haproxy-stats.json"); });

    els.theme.addEventListener("click", function () {
      applyTheme(els.html.getAttribute("data-theme") === "light" ? "dark" : "light");
    });
    els.search.addEventListener("input", function (e) {
      state.query = e.target.value || "";
      render();
    });
    els.showSummary.addEventListener("change", function (e) {
      state.showSummary = !!e.target.checked;
      render();
    });
    var chips = document.querySelectorAll(".seg-btn[data-filter]");
    for (var i = 0; i < chips.length; i++) {
      chips[i].addEventListener("click", function (e) {
        setActiveFilter(e.currentTarget.getAttribute("data-filter") || "all", chips);
        render();
      });
    }
    els.reset.addEventListener("click", function () {
      state.query = "";
      els.search.value = "";
      setActiveFilter("all", chips);
      render();
    });
    els.interval.addEventListener("change", function (e) {
      state.intervalMs = parseInt(e.target.value, 10) || 2000;
      scheduleTimer();
    });
    els.pause.addEventListener("click", togglePause);
    els.refresh.addEventListener("click", fetchStats);
    els.retry.addEventListener("click", fetchStats);

    document.addEventListener("keydown", function (e) {
      var tag = e.target && e.target.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
        if (e.key === "Escape") e.target.blur();
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        els.search.focus();
      } else if (e.key === " ") {
        e.preventDefault();
        togglePause();
      } else if (e.key === "r" || e.key === "R") {
        fetchStats();
      }
    });
  }

  initTheme();
  bindEvents();
  try { state.authToken = sessionStorage.getItem(AUTH_KEY); } catch (e) {}
  if (state.authToken) {
    showDashboard();
    fetchStats();
    scheduleTimer();
  } else {
    showLogin("");
  }
})();

(function () {
  "use strict";

  var ROLES = {
    odoo_http_front: "HTTP/WS :80",
    odoo_http_back: "Web :8069",
    odoo_ws_back: "WS :8072",
    db_infra: "PG17 & Pooler :5432",
    stats: "Stats :7000"
  };

  var state = {
    rows: [],
    filter: "all",
    query: "",
    paused: false,
    intervalMs: 5000,
    timerId: null,
    hasLoaded: false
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
    interval: $("refresh-interval"),
    pause: $("toggle-pause"),
    refresh: $("refresh-now"),
    cAll: $("count-all"),
    cUp: $("count-up"),
    cWarn: $("count-warn"),
    cDown: $("count-down")
  };

  function applyTheme(theme) {
    els.html.setAttribute("data-theme", theme);
    var light = theme === "light";
    els.theme.setAttribute("aria-pressed", light ? "true" : "false");
    els.theme.textContent = light ? "Tema: Terang" : "Tema: Gelap";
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

  function classifyRow(row, pgHasPrimary) {
    var raw = (row.status || "").trim();
    var up = raw.toUpperCase();
    var isSum = row.svname === "FRONTEND" || row.svname === "BACKEND";

    if (up === "OPEN" || up === "UP") {
      return {
        bucket: "up", tone: "status-up", shape: "shape-dot",
        label: row.pxname === "pg_primary" && !isSum ? "PRIMARY · UP" : up,
        critDown: false, note: ""
      };
    }
    if (up.indexOf("UP ") === 0 || up.indexOf("DRAIN") === 0 || up.indexOf("NOLB") === 0 || up.indexOf("MAINT") === 0) {
      return {
        bucket: "warn", tone: "status-warn", shape: "shape-diamond",
        label: raw, critDown: false,
        note: up.indexOf("DRAIN") === 0 ? "(menguras sesi)" : ""
      };
    }
    if (up.indexOf("DOWN") === 0) {
      if (row.pxname === "pg_primary" && !isSum && row.check_code === "503" && pgHasPrimary) {
        return {
          bucket: "down", tone: "status-neutral", shape: "shape-ring",
          label: "STANDBY · 503", critDown: false,
          note: "(Bukan Primary)"
        };
      }
      return {
        bucket: "down", tone: "status-down", shape: "shape-square",
        label: raw, critDown: !isSum, note: ""
      };
    }
    return {
      bucket: "warn", tone: "status-neutral", shape: "shape-ring",
      label: raw || "NO CHECK", critDown: false, note: ""
    };
  }

  function setPill(target, tone, shapeCls, label) {
    target.className = "status-pill " + tone;
    target.textContent = "";
    var sh = h("span", "shape " + shapeCls);
    sh.setAttribute("aria-hidden", "true");
    target.appendChild(sh);
    target.appendChild(h("span", "", label));
  }

  function updateCard(prefix, servers, isPg) {
    var pill = $("card-" + prefix + "-pill");
    var metric = $("card-" + prefix + "-metric");
    var detail = $("card-" + prefix + "-detail");
    if (!servers.length) {
      metric.textContent = "0 Node";
      detail.textContent = "Proxy tidak ditemukan";
      return;
    }
    var upNodes = [], drainNodes = [], scur = 0;
    for (var i = 0; i < servers.length; i++) {
      scur += parseInt(servers[i].scur || "0", 10) || 0;
      var st = (servers[i].status || "").toUpperCase();
      if (st === "UP") upNodes.push(servers[i].svname);
      else if (st.indexOf("DRAIN") === 0 || st.indexOf("MAINT") === 0) drainNodes.push(servers[i].svname);
    }
    if (isPg) {
      if (upNodes.length >= 1) {
        setPill(pill, "status-up", "shape-dot", "PRIMARY");
        metric.textContent = upNodes[0];
        detail.textContent = scur + " koneksi SQL aktif";
      } else {
        setPill(pill, "status-down", "shape-square", "DOWN");
        metric.textContent = "0 / " + servers.length;
        detail.textContent = "Failover / DB berhenti";
      }
      return;
    }
    metric.textContent = upNodes.length + " / " + servers.length + " UP";
    if (upNodes.length === servers.length) {
      setPill(pill, "status-up", "shape-dot", "OPTIMAL");
    } else if (upNodes.length >= 1) {
      setPill(pill, "status-warn", "shape-diamond", drainNodes.length ? "DRAIN" : "PARSIAL");
    } else {
      setPill(pill, "status-down", "shape-square", "DOWN");
    }
    detail.textContent = scur + " sesi · " + (upNodes.join(", ") || "tidak ada");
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
    var pgHasPrimary = pgSrv.length === 0 || pgSrv.every(function (s) { return (s.status || "").toUpperCase() === "UP"; });
    updateCard("http", httpSrv, false);
    updateCard("ws", wsSrv, false);
    updateCard("pg", pgSrv, false);

    var counts = { all: 0, up: 0, warn: 0, down: 0 };
    var critDown = !pgHasPrimary && pgSrv.length > 0;
    var hasWarn = false;
    var visible = [];
    var q = state.query.toLowerCase();

    for (var k = 0; k < state.rows.length; k++) {
      var row = state.rows[k];
      var inf = classifyRow(row, pgHasPrimary);
      var isNode = row.svname !== "FRONTEND" && row.svname !== "BACKEND";
      if (isNode) {
        counts.all++;
        counts[inf.bucket]++;
        if (inf.critDown) critDown = true;
        if (inf.bucket === "warn") hasWarn = true;
      }
      var matchQ = !q || row.pxname.toLowerCase().indexOf(q) !== -1 ||
        row.svname.toLowerCase().indexOf(q) !== -1 || inf.label.toLowerCase().indexOf(q) !== -1;
      var matchF = state.filter === "all" || inf.bucket === state.filter;
      if (matchQ && matchF) visible.push({ row: row, inf: inf, isNode: isNode });
    }

    els.cAll.textContent = String(counts.all);
    els.cUp.textContent = String(counts.up);
    els.cWarn.textContent = String(counts.warn);
    els.cDown.textContent = String(counts.down);

    if (critDown) setPill(els.badge, "status-down", "shape-square", "GANGGUAN NODE");
    else if (hasWarn) setPill(els.badge, "status-warn", "shape-diamond", "DRAIN / PEMELIHARAAN");
    else setPill(els.badge, "status-up", "shape-dot", "KLUSTER SEHAT");

    els.loading.hidden = true;
    els.groups.textContent = "";
    if (!visible.length) {
      els.groups.hidden = true;
      els.empty.hidden = false;
      return;
    }
    els.empty.hidden = true;
    els.groups.hidden = false;

    var sc = h("div", "table-scroll");
    sc.setAttribute("role", "region");
    sc.setAttribute("aria-label", "Matriks telemetri seluruh proxy HAProxy");
    sc.setAttribute("tabindex", "0");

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

      var rowCls = [];
      if (isNewGroup) rowCls.push("group-start");
      if (!it.isNode) rowCls.push("row-summary");
      else if (inf2.critDown) rowCls.push("row-down");
      var tr = h("tr", rowCls.join(" "));

      var tdPx = h("td");
      var pxWrap = h("div", "proxy-cell");
      if (isNewGroup) {
        pxWrap.appendChild(h("span", "mono proxy-name", r2.pxname));
        if (ROLES[r2.pxname]) pxWrap.appendChild(h("span", "role-tag", ROLES[r2.pxname]));
      } else {
        pxWrap.appendChild(h("span", "mono proxy-repeat", r2.pxname));
      }
      tdPx.appendChild(pxWrap);

      var tdName = h("td");
      var nw = h("div", "node-inline");
      nw.appendChild(h("span", "mono node-name", r2.svname));
      if (inf2.note) nw.appendChild(h("span", "node-sub", inf2.note));
      tdName.appendChild(nw);

      var tdSt = h("td");
      var pill = h("span");
      setPill(pill, inf2.tone, inf2.shape, inf2.label);
      tdSt.appendChild(pill);

      var cp = [];
      if (r2.check_status) cp.push(r2.check_status);
      if (r2.check_code) cp.push("HTTP " + r2.check_code);
      if (r2.check_duration !== "" && r2.check_duration !== undefined) cp.push(r2.check_duration + "ms");

      var errS = (parseInt(r2.ereq || "0", 10) || 0) + (parseInt(r2.econ || "0", 10) || 0) + (parseInt(r2.eresp || "0", 10) || 0);
      var retS = (parseInt(r2.wretr || "0", 10) || 0) + (parseInt(r2.wredis || "0", 10) || 0);
      var slim = r2.slim ? " (" + r2.slim + ")" : "";

      tr.appendChild(tdPx);
      tr.appendChild(tdName);
      tr.appendChild(tdSt);
      tr.appendChild(h("td", "mono", cp.length ? cp.join(" · ") : "-"));
      tr.appendChild(h("td", "num mono", (r2.scur || "0") + " / " + (r2.smax || "0") + slim));
      tr.appendChild(h("td", "num mono", r2.stot || "0"));
      tr.appendChild(h("td", "num mono", fmtBytes(r2.bin) + " / " + fmtBytes(r2.bout)));
      tr.appendChild(h("td", "num mono", errS + " / " + retS));
      tr.appendChild(h("td", "num mono", r2.lastchg !== "" && r2.lastchg !== undefined ? fmtDur(r2.lastchg) : "-"));
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    sc.appendChild(tbl);
    els.groups.appendChild(sc);
  }

  function fetchStats() {
    fetch("/stats;csv;norefresh", { cache: "no-store" })
      .then(function (res) {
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
        els.loading.hidden = true;
        els.errBox.hidden = false;
        els.errTxt.textContent = "Penyebab: " + (err && err.message ? err.message : "Koneksi terputus") + ".";
      });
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

  function bindEvents() {
    els.theme.addEventListener("click", function () {
      applyTheme(els.html.getAttribute("data-theme") === "light" ? "dark" : "light");
    });
    els.search.addEventListener("input", function (e) {
      state.query = e.target.value || "";
      render();
    });
    var chips = document.querySelectorAll(".chip[data-filter]");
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
      state.intervalMs = parseInt(e.target.value, 10) || 5000;
      scheduleTimer();
    });
    els.pause.addEventListener("click", function () {
      state.paused = !state.paused;
      els.pause.setAttribute("aria-pressed", state.paused ? "true" : "false");
      els.pause.textContent = state.paused ? "Lanjutkan" : "Jeda";
      els.pause.classList.toggle("btn-accent", state.paused);
      scheduleTimer();
      if (!state.paused) fetchStats();
    });
    els.refresh.addEventListener("click", fetchStats);
    els.retry.addEventListener("click", fetchStats);
  }

  initTheme();
  bindEvents();
  fetchStats();
  scheduleTimer();
})();

/* ============================================================
   CHRONO QUANT · LIVE BRIDGE
   对接 /api/v1 真实后端 · 请求竞态取消 · DOM 池复用 · 离线优雅降级
   ============================================================ */
(function () {
  "use strict";

  var CQ = window.CQ;
  if (!CQ) return;

  var API = "/api/v1";
  var TOKEN_KEY = "cq.jwt";
  var token = "";
  var started = false;
  var timers = [];
  var liveSignal = null;
  var factorItems = [];
  var factorSelection = {};
  var showMhdMarkers = true;
  var ui = { symbol: "BTC", tf: "4H" };

  // 每个数据通道独立 AbortController + 递增序号，彻底消除切币/切周期竞态覆盖
  var controllers = {};
  var seqMap = { candles: 0, ticker: 0, book: 0, tape: 0, mhd: 0 };

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---------------- HTTP (with AbortController & timeout) ---------------- */
  function http(path, options) {
    var opts = options || {};
    var headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    var signal = opts.signal;
    if (opts.channel && typeof AbortController !== "undefined") {
      if (controllers[opts.channel]) {
        try { controllers[opts.channel].abort(); } catch (e) {}
      }
      var ctrl = new AbortController();
      controllers[opts.channel] = ctrl;
      signal = ctrl.signal;
    }
    return fetch(API + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: signal
    }).then(function (res) {
      if (res.status === 401) {
        token = "";
        localStorage.removeItem(TOKEN_KEY);
        throw { code: "UNAUTHORIZED", status: 401 };
      }
      if (res.status === 204) return null;
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        if (!res.ok) {
          throw {
            code: (data && data.code) || "HTTP_" + res.status,
            status: res.status,
            message: (data && data.message) || "请求失败"
          };
        }
        return data;
      });
    });
  }

  /* ---------------- 账户与认证 ---------------- */
  var account = { username: "", connected: false, balance: null, positions: [] };
  var authMode = "login";

  function buildAuth() {
    if (document.getElementById("cqLogin")) return;
    var wrap = document.createElement("div");
    wrap.id = "cqLogin";
    wrap.innerHTML =
      '<div class="cql-card">' +
      '  <button type="button" class="cql-close" id="cqlClose" aria-label="关闭登录框">' +
      '    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>' +
      "  </button>" +
      '  <div class="cql-brand"><span>CQ</span> CHRONO QUANT · 账户</div>' +
      '  <div class="cql-tabs">' +
      '    <button type="button" class="cql-tab is-active" data-auth-mode="login">登录</button>' +
      '    <button type="button" class="cql-tab" data-auth-mode="register">注册</button>' +
      "  </div>" +
      '  <p class="cql-hint" id="cqlHint">登录后可绑定自己的交易所账户</p>' +
      '  <label>用户名<input id="cqlUser" autocomplete="username" spellcheck="false" /></label>' +
      '  <label>密码<input id="cqlPass" type="password" autocomplete="current-password" /></label>' +
      '  <label id="cqlConfirmWrap" style="display:none">确认密码<input id="cqlPass2" type="password" autocomplete="new-password" /></label>' +
      '  <div class="cql-err" id="cqlErr"></div>' +
      '  <button class="cql-btn" id="cqlSubmit" type="button">登录</button>' +
      '  <p class="cql-foot">' +
      (location.protocol === "http:"
        ? "当前为 HTTP 连接；正式使用请先配置 HTTPS 再填写真实密钥"
        : "密钥加密保存在服务器，仅用于读取你自己的账户") +
      "</p>" +
      "</div>";
    document.body.appendChild(wrap);

    wrap.querySelectorAll("[data-auth-mode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        setAuthMode(btn.getAttribute("data-auth-mode"));
      });
    });
    document.getElementById("cqlSubmit").addEventListener("click", submitAuth);
    document.getElementById("cqlClose").addEventListener("click", hideLogin);
    wrap.addEventListener("click", function (e) {
      if (e.target === wrap) hideLogin();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") hideLogin();
    });
    ["cqlPass", "cqlPass2"].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.addEventListener("keydown", function (e) {
        if (e.key === "Enter") submitAuth();
      });
    });
  }

  function setAuthMode(mode) {
    authMode = mode === "register" ? "register" : "login";
    var wrap = document.getElementById("cqLogin");
    if (!wrap) return;
    var reg = authMode === "register";
    wrap.querySelectorAll("[data-auth-mode]").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-auth-mode") === authMode);
    });
    document.getElementById("cqlHint").textContent = reg
      ? "用户名 3–32 位，密码至少 8 位；注册后自动登录"
      : "登录后可绑定自己的交易所账户";
    document.getElementById("cqlConfirmWrap").style.display = reg ? "" : "none";
    document.getElementById("cqlSubmit").textContent = reg ? "注册并进入" : "登录";
    document.getElementById("cqlPass").setAttribute("autocomplete", reg ? "new-password" : "current-password");
    document.getElementById("cqlErr").textContent = "";
  }

  function openAuth(message, mode) {
    buildAuth();
    setAuthMode(mode || "login");
    var box = document.getElementById("cqLogin");
    box.classList.add("is-open");
    if (message) document.getElementById("cqlErr").textContent = message;
    setTimeout(function () {
      var f = document.getElementById("cqlUser");
      if (f) f.focus();
    }, 90);
  }
  function showLogin(message) { openAuth(message, "login"); }
  function hideLogin() {
    var box = document.getElementById("cqLogin");
    if (box) box.classList.remove("is-open");
  }

  function submitAuth() {
    var user = document.getElementById("cqlUser").value.trim();
    var pass = document.getElementById("cqlPass").value;
    var pass2 = document.getElementById("cqlPass2").value;
    var err = document.getElementById("cqlErr");
    var btn = document.getElementById("cqlSubmit");
    if (!user || !pass) {
      err.textContent = "请填写用户名与密码";
      return;
    }
    if (authMode === "register" && pass !== pass2) {
      err.textContent = "两次输入的密码不一致";
      return;
    }
    btn.disabled = true;
    btn.textContent = authMode === "register" ? "注册中…" : "登录中…";
    var path = authMode === "register" ? "/auth/register" : "/auth/login";
    http(path, { method: "POST", body: { username: user, password: pass } })
      .then(function (data) {
        token = data.access_token;
        localStorage.setItem(TOKEN_KEY, token);
        account.username = data.username || user;
        hideLogin();
        applyAuthUI();
        refreshAccount();
        refreshFactors().catch(function () {});
        CQ.toast(authMode === "register" ? "注册成功 · 已登录" : "已登录 · " + account.username);
      })
      .catch(function (e) {
        err.textContent = e && e.message ? e.message : "操作失败，请稍后重试";
      })
      .then(function () {
        btn.disabled = false;
        btn.textContent = authMode === "register" ? "注册并进入" : "登录";
      });
  }

  function applyAuthUI() {
    var loginBtn = document.getElementById("loginBtn");
    if (loginBtn) loginBtn.style.display = account.username ? "none" : "";
    var avatar = document.querySelector(".avatar");
    if (!avatar) return;
    if (account.username) {
      avatar.textContent = account.username.charAt(0).toUpperCase();
      avatar.title = account.username + " · 点击管理账户";
      avatar.classList.add("is-authed");
    } else {
      avatar.textContent = "Q";
      avatar.title = "登录 / 注册";
      avatar.classList.remove("is-authed");
    }
  }

  function loadMe() {
    if (!token) return Promise.resolve();
    return http("/auth/me")
      .then(function (u) {
        account.username = u.username || "";
        applyAuthUI();
      })
      .catch(function () {
        token = "";
        localStorage.removeItem(TOKEN_KEY);
        account.username = "";
        applyAuthUI();
      });
  }

  function updateAccountDrawer() {
    var u = document.getElementById("acctUser");
    if (!u) return;
    u.textContent = account.username || "未登录";
    var st = document.getElementById("acctStatus");
    if (st) st.textContent = account.connected ? "已连接" : token ? "未绑定密钥" : "未登录";
    var bal = document.getElementById("acctBalance");
    if (bal) {
      bal.textContent = account.connected && account.balance != null ? CQ.fmt(account.balance, 2) + " USDT" : "—";
    }
    var dc = document.getElementById("acctDisconnect");
    if (dc) dc.disabled = !account.connected;
    var positionsEl = document.getElementById("acctPositions");
    if (positionsEl) {
      var list = account.positions || [];
      if (!list.length) {
        positionsEl.innerHTML = '<div class="agent-loading">暂无持仓</div>';
      } else {
        var html = "";
        list.forEach(function (p) {
          var up = Number(p.upl) >= 0;
          html += '<div class="acct-position">' +
            "<span>" + esc(p.inst_id) + "</span>" +
            '<span class="' + (p.pos_side === "long" ? "up" : "down") + '">' + esc(p.pos_side) + "</span>" +
            "<span>" + Number(p.size).toFixed(2) + " 张</span>" +
            "<span>" + Number(p.avg_price).toFixed(2) + "</span>" +
            '<span class="' + (up ? "up" : "down") + '">' + Number(p.upl).toFixed(2) + " USDT</span>" +
            "</div>";
        });
        positionsEl.innerHTML = html;
      }
    }
  }

  function refreshAccount() {
    if (!token) {
      account.connected = false;
      updateAccountDrawer();
      return Promise.resolve();
    }
    return http("/account/summary")
      .then(function (a) {
        account.connected = !!a.connected;
        account.balance = a.balance_usdt;
        account.positions = a.positions || [];
        if (a.connected) {
          var nav = CQ.el("navValue");
          if (nav) nav.textContent = CQ.fmt(a.balance_usdt || 0, 2);
          var chip = CQ.el("navChange");
          if (chip) {
            chip.textContent = "已连接";
            chip.className = "chip num chip-up";
          }
          var sub = document.querySelector(".nav-panel .nav-sub");
          if (sub) {
            sub.innerHTML =
              '<span>OKX 模拟盘</span><b class="num">可用 ' +
              (a.available_usdt != null ? CQ.fmt(a.available_usdt, 2) : "—") +
              " USDT</b>";
          }
          var foot = document.querySelector(".nav-panel .nav-foot");
          if (foot) {
            foot.innerHTML =
              '<div><span class="micro">持仓</span><b class="num">' +
              (a.positions ? a.positions.length : 0) +
              '</b></div><div><span class="micro">账户</span><b>' +
              esc(account.username) +
              '</b></div><div><span class="micro">模式</span><b class="num">DEMO</b></div>';
          }
        }
        updateAccountDrawer();
      })
      .catch(function () {
        updateAccountDrawer();
      });
  }

  function openAccountDrawer() {
    if (!token) {
      openAuth();
      return;
    }
    if (CQ.closeOverlays) CQ.closeOverlays();
    updateAccountDrawer();
    var d = document.getElementById("accountDrawer");
    if (!d) return;
    d.classList.add("is-open");
    document.getElementById("scrim").classList.add("is-open");
    refreshAccount();
  }
  function closeAccountDrawer() {
    var d = document.getElementById("accountDrawer");
    if (d) d.classList.remove("is-open");
    var scrim = document.getElementById("scrim");
    if (scrim) scrim.classList.remove("is-open");
  }

  var accountBound = false;
  function bindAccount() {
    if (accountBound) return;
    accountBound = true;
    if (location.protocol !== "http:") {
      var warn = document.getElementById("acctWarn");
      if (warn) warn.style.display = "none";
    }
    applyAuthUI();
    var loginBtn = document.getElementById("loginBtn");
    if (loginBtn) loginBtn.addEventListener("click", function () { openAuth(); });
    var avatar = document.querySelector(".avatar");
    if (avatar) {
      avatar.addEventListener("click", function () {
        if (token) openAccountDrawer();
        else openAuth();
      });
    }
    var close = document.getElementById("accountClose");
    if (close) close.addEventListener("click", closeAccountDrawer);

    var logout = document.getElementById("acctLogout");
    if (logout) {
      logout.addEventListener("click", function () {
        token = "";
        localStorage.removeItem(TOKEN_KEY);
        account.username = "";
        account.connected = false;
        account.balance = null;
        account.positions = [];
        applyAuthUI();
        closeAccountDrawer();
        var nav = CQ.el("navValue");
        if (nav) nav.textContent = "—";
        var chip = CQ.el("navChange");
        if (chip) {
          chip.textContent = "模拟盘未连接";
          chip.className = "chip num";
        }
        CQ.toast("已退出登录");
        refreshOverview().catch(function () {});
        refreshFactors().catch(function () {});
      });
    }

    var save = document.getElementById("acctSave");
    if (save) {
      save.addEventListener("click", function () {
        var key = (document.getElementById("acctKey").value || "").trim();
        var secret = (document.getElementById("acctSecret").value || "").trim();
        var pass = (document.getElementById("acctPass").value || "").trim();
        if (!key || !secret || !pass) {
          CQ.toast("请填写 API Key、Secret 和 Passphrase", true);
          return;
        }
        save.disabled = true;
        save.textContent = "验证中…";
        http("/exchange/test", {
          method: "POST",
          body: { api_key: key, api_secret: secret, passphrase: pass }
        })
          .then(function (r) {
            if (r.private_api) {
              CQ.toast("交易所已绑定 · 余额 " + CQ.fmt(r.balance_usdt || 0, 2) + " USDT");
              ["acctKey", "acctSecret", "acctPass"].forEach(function (id) {
                document.getElementById(id).value = "";
              });
              refreshAccount();
            } else {
              CQ.toast("绑定失败：" + (r.message || "私有接口校验未通过"), true);
            }
          })
          .catch(function (e) {
            CQ.toast("绑定失败：" + (e && e.message ? e.message : "网络错误"), true);
          })
          .then(function () {
            save.disabled = false;
            save.textContent = "保存并测试";
          });
      });
    }

    var disc = document.getElementById("acctDisconnect");
    if (disc) {
      disc.addEventListener("click", function () {
        http("/exchange/status", { method: "DELETE" })
          .then(function () {
            CQ.toast("已断开当前账户的交易所连接");
            account.connected = false;
            account.balance = null;
            updateAccountDrawer();
            refreshAccount();
            refreshOverview().catch(function () {});
          })
          .catch(function (e) {
            CQ.toast("断开失败：" + (e && e.message ? e.message : "网络错误"), true);
          });
      });
    }
  }

  /* ---------------- 标的注册 ---------------- */
  function decFor(price) {
    if (price >= 1000) return 2;
    if (price >= 100) return 3;
    if (price >= 1) return 4;
    if (price >= 0.01) return 5;
    return 7;
  }
  function keyOf(instId) { return String(instId || "").split("-")[0]; }

  function registerInstrument(instId, price) {
    var key = keyOf(instId);
    if (!key) return null;
    var existing = CQ.SYMBOLS[key];
    var dec = decFor(price || (existing && existing.base) || 1);
    if (existing) {
      existing.dec = dec;
      existing.inst = instId;
      return existing;
    }
    CQ.SYMBOLS[key] = {
      key: key,
      inst: instId,
      pair: key + "/USDT",
      base: price || 1,
      dec: dec,
      tick: 1 / Math.pow(10, dec),
      vol: 0.004,
      dayChg: 0,
      sizeDec: 3,
      sizeScale: 1,
      bullet: key.charAt(0),
      vol24: "—",
      funding: "—"
    };
    return CQ.SYMBOLS[key];
  }

  function rebuildSymMenu(instruments) {
    var menu = document.getElementById("symMenu");
    if (!menu || !instruments.length) return;
    var html = "";
    instruments.slice(0, 14).forEach(function (instId) {
      var key = keyOf(instId);
      html +=
        '<button class="sym-option' + (key === ui.symbol ? " is-active" : "") + '" type="button" data-symbol="' +
        esc(key) + '" role="menuitem"><span><i class="sym-bullet">' + esc(key.charAt(0)) + "</i>" + esc(key) +
        '/USDT</span><b class="num" data-menu-price="' + esc(key) + '">—</b></button>';
    });
    menu.innerHTML = html;
  }

  /* ---------------- 市场构建 (O(N) 滑动均线) ---------------- */
  function buildMarket(rows) {
    var n = rows.length;
    var candles = new Array(n);
    var volumes = new Array(n);
    var closes = new Array(n);
    for (var i = 0; i < n; i++) {
      var r = rows[i];
      var time = Math.floor(r.ts_ms / 1000);
      candles[i] = { time: time, open: r.open, high: r.high, low: r.low, close: r.close };
      volumes[i] = { time: time, value: r.vol || 0, color: "" };
      closes[i] = r.close;
    }
    var ma = { 7: [], 25: [], 99: [] };
    [7, 25, 99].forEach(function (p) {
      var rolling = 0;
      for (var k = 0; k < n; k++) {
        rolling += closes[k];
        if (k >= p) rolling -= closes[k - p];
        if (k >= p - 1) ma[p].push({ time: candles[k].time, value: rolling / p });
      }
    });
    var win = candles.slice(-24);
    var high = -Infinity;
    var low = Infinity;
    for (var w = 0; w < win.length; w++) {
      if (win[w].high > high) high = win[w].high;
      if (win[w].low < low) low = win[w].low;
    }
    return {
      candles: candles,
      volumes: volumes,
      closes: closes,
      ma: ma,
      markers: [],
      stats: { high: high, low: low },
      last: candles[n - 1]
    };
  }

  /* ---------------- 各面板刷新 (带竞态防抖 + DOM 池复用) ---------------- */
  function refreshMhdMarkers() {
    if (!showMhdMarkers || ui.tf !== "1H" || !CQ.setTradeMarkers) {
      if (CQ.clearTradeMarkers) CQ.clearTradeMarkers();
      return Promise.resolve();
    }
    var seq = ++seqMap.mhd;
    var inst = (CQ.SYMBOLS[ui.symbol] || {}).inst || ui.symbol + "-USDT-SWAP";
    return http("/mhd/trades?timeframe=1H&mode=mhd", { channel: "mhd" }).then(function (data) {
      if (seq !== seqMap.mhd) return;
      var trades = (data && data.trades) || [];
      var times = {};
      (CQ.state.market && CQ.state.market.candles ? CQ.state.market.candles : []).forEach(function (c) {
        times[c.time] = true;
      });
      var markers = [];
      var isDark = document.documentElement.getAttribute("data-theme") !== "ice";
      var cUp = isDark ? "#00f5a0" : "#059669";
      var cDown = isDark ? "#ff4d5e" : "#e11d48";
      trades.forEach(function (t) {
        if (t.inst_id !== inst) return;
        var entryTime = Math.floor(Number(t.entry_ts_ms) / 1000);
        var exitTime = Math.floor(Number(t.exit_ts_ms) / 1000);
        var long = t.side === "long";
        if (times[entryTime]) {
          markers.push({
            time: entryTime,
            position: long ? "belowBar" : "aboveBar",
            color: long ? cUp : cDown,
            shape: "circle",
            text: long ? "开多" : "开空"
          });
        }
        if (times[exitTime]) {
          markers.push({
            time: exitTime,
            position: long ? "aboveBar" : "belowBar",
            color: Number(t.return_pct) >= 0 ? cUp : cDown,
            shape: "circle",
            text: (Number(t.return_pct) >= 0 ? "+" : "") + Number(t.return_pct).toFixed(2) + "%"
          });
        }
      });
      markers.sort(function (a, b) { return a.time - b.time; });
      CQ.setTradeMarkers(markers);
    }).catch(function () {
      if (seq === seqMap.mhd && CQ.clearTradeMarkers) CQ.clearTradeMarkers();
    });
  }

  function refreshCandles() {
    var seq = ++seqMap.candles;
    var stage = document.querySelector(".chart-stage");
    if (stage) stage.classList.add("is-loading");
    var inst = (CQ.SYMBOLS[ui.symbol] || {}).inst || ui.symbol + "-USDT-SWAP";
    return http("/market/candles?inst_id=" + encodeURIComponent(inst) + "&bar=" + ui.tf + "&limit=280", { channel: "candles" })
      .then(function (data) {
        if (seq !== seqMap.candles) return null;
        if (!data || !data.candles || data.candles.length < 20) {
          CQ.toast(keyOf(inst) + " 暂无采集数据，等引擎下一轮采集", true);
          return null;
        }
        var marketObj = buildMarket(data.candles);
        if (marketObj.last && CQ.state.prices[ui.symbol] == null) {
          registerInstrument(inst, marketObj.last.close);
        }
        CQ.state.symbol = ui.symbol;
        CQ.state.tf = ui.tf;
        CQ.applyMarket(marketObj);
        refreshMhdMarkers().catch(function () {});
        if (CQ.state.prices[ui.symbol] == null) {
          CQ.updateQuote(marketObj.last.close, 0);
        }
        CQ.updateSymbolUI();
        CQ.updateTfUI();
        return data;
      })
      .finally(function () {
        if (seq === seqMap.candles && stage) stage.classList.remove("is-loading");
      });
  }

  function refreshTicker() {
    var seq = ++seqMap.ticker;
    var inst = (CQ.SYMBOLS[ui.symbol] || {}).inst || ui.symbol + "-USDT-SWAP";
    return http("/market/ticker?inst_id=" + encodeURIComponent(inst), { channel: "ticker" }).then(function (t) {
      if (seq !== seqMap.ticker || !t) return;
      var s = CQ.SYMBOLS[ui.symbol];
      if (!s) return;
      if (t.last) s.dec = decFor(t.last);
      if (t.open24h) CQ.state.dayOpen = t.open24h;
      s.vol24 = t.vol24h ? (t.vol24h / 1e6).toFixed(2) + "M" : s.vol24;
      if (t.funding_rate != null) {
        s.funding = (t.funding_rate * 100 >= 0 ? "+" : "") + (t.funding_rate * 100).toFixed(4) + "%";
      }
      CQ.updateQuote(t.last, 0);
      CQ.updateStats({ stats: { high: t.high24h, low: t.low24h } });
      CQ.updateTickerDom(ui.symbol);
    });
  }

  function refreshTopTickers() {
    var keys = ["BTC", "ETH", "SOL"];
    return Promise.all(
      keys.map(function (key) {
        var priceEl = document.querySelector('[data-tick-price="' + key + '"]');
        var chgEl = document.querySelector('[data-tick-chg="' + key + '"]');
        var s = CQ.SYMBOLS[key];
        if (!s || !s.inst) {
          if (priceEl) priceEl.textContent = "—";
          if (chgEl) {
            chgEl.textContent = "未采集";
            chgEl.className = "tick-chg num";
          }
          return Promise.resolve();
        }
        return http("/market/ticker?inst_id=" + encodeURIComponent(s.inst))
          .then(function (t) {
            if (!t) return;
            s.base = t.last;
            s.dec = decFor(t.last);
            CQ.state.prices[key] = t.last;
            CQ.state.changes[key] = t.open24h ? (t.last / t.open24h - 1) * 100 : 0;
            CQ.updateTickerDom(key);
            var mp = document.querySelector('[data-menu-price="' + key + '"]');
            if (mp) mp.textContent = CQ.fmt(t.last, s.dec);
          })
          .catch(function () {});
      })
    );
  }

  function refreshBook() {
    var seq = ++seqMap.book;
    var inst = (CQ.SYMBOLS[ui.symbol] || {}).inst || ui.symbol + "-USDT-SWAP";
    return http("/market/depth?inst_id=" + encodeURIComponent(inst) + "&sz=20", { channel: "book" }).then(function (book) {
      if (seq !== seqMap.book || !book || !book.asks || !book.asks.length || !book.bids || !book.bids.length) return;
      var s = CQ.SYMBOLS[ui.symbol] || { dec: 2, sizeDec: 3, key: ui.symbol };
      var asks = book.asks.map(function (r) { return { price: Number(r[0]), size: Number(r[1]) }; });
      var bids = book.bids.map(function (r) { return { price: Number(r[0]), size: Number(r[1]) }; });
      CQ.renderBookData(asks, bids, { symbol: s });
    });
  }

  var lastTradeTs = 0;
  function refreshTape() {
    var seq = ++seqMap.tape;
    var inst = (CQ.SYMBOLS[ui.symbol] || {}).inst || ui.symbol + "-USDT-SWAP";
    return http("/market/trades?inst_id=" + encodeURIComponent(inst) + "&limit=30", { channel: "tape" }).then(function (data) {
      if (seq !== seqMap.tape || !data || !data.trades || !data.trades.length) return;
      var s = CQ.SYMBOLS[ui.symbol] || { dec: 2, sizeDec: 3 };
      var newestTs = Number(data.trades[0].ts_ms) || 0;
      var fresh = newestTs > lastTradeTs && lastTradeTs > 0;
      lastTradeTs = newestTs;
      var mapped = data.trades.map(function (t) {
        return {
          side: t.side === "sell" ? "sell" : "buy",
          price: Number(t.price),
          size: Number(t.size),
          ts_ms: Number(t.ts_ms)
        };
      });
      CQ.renderTapeData(mapped, { symbol: s, fresh: fresh });
    });
  }

  function factorIsSelected(id) { return !!factorSelection[id]; }

  function renderFactorCards() {
    var list = CQ.el("agentList");
    if (!list) return;
    if (!factorItems.length) {
      list.innerHTML = '<div class="agent-loading">还没有注册因子。登录后可在策略面板查看。</div>';
      return;
    }
    var html = "";
    factorItems.forEach(function (f) {
      var p = f.params || {};
      var selected = factorIsSelected(f.strategy_id);
      var pct = p.position_pct != null ? Math.round(Number(p.position_pct) * 100) + "%" : "—";
      var lev = p.leverage != null ? Number(p.leverage).toFixed(0) + "x" : "—";
      var dd = p.min_d != null ? Number(p.min_d).toFixed(2) : "—";
      var tf = p.timeframe || "1H";
      html +=
        '<article class="agent' + (selected ? " is-selected" : "") + '" data-factor-id="' + esc(f.strategy_id) + '">' +
        '<div class="agent-top"><i class="breath-dot' + (selected ? "" : " is-idle") + '"></i>' +
        '<span class="agent-name">' + esc(f.name) + "</span>" +
        '<span class="agent-state">' + (selected ? "已选" : "未选") + "</span></div>" +
        '<div class="agent-mid"><span class="agent-pair">' + esc(f.strategy_id) + "</span>" +
        '<span class="dir ' + (selected ? "dir-long" : "dir-flat") + '">' + (selected ? "RUN" : "IDLE") + "</span></div>" +
        '<div class="agent-metrics"><span><em>TF</em><b class="num">' + esc(tf) + "</b></span>" +
        '<span><em>POS</em><b class="num">' + esc(pct) + "</b></span>" +
        '<span><em>LEV</em><b class="num">' + esc(lev) + "</b></span>" +
        '<span><em>D</em><b class="num">' + esc(dd) + "</b></span></div></article>";
    });
    list.innerHTML = html;
    var count = Object.keys(factorSelection).filter(function (k) { return factorSelection[k]; }).length;
    var cnt = CQ.el("activeAgentCount");
    if (cnt) cnt.textContent = count;
    var run = CQ.el("runAgents");
    if (run) run.textContent = count;
  }

  function refreshFactors() {
    var list = CQ.el("agentList");
    return http("/strategies").then(function (rows) {
      factorItems = (rows || []).filter(function (item) { return !!item.formula; });
      factorSelection = {};
      factorItems.forEach(function (item) {
        if (item.enabled) factorSelection[item.strategy_id] = true;
      });
      renderFactorCards();
    }).catch(function () {
      if (list) list.innerHTML = '<div class="agent-loading">因子列表加载失败，请稍后重试。</div>';
    });
  }

  function applyFactorSelection() {
    var active = Object.keys(factorSelection).filter(function (key) { return factorSelection[key]; });
    if (!token) { openAuth(); return; }
    if (!active.length) { CQ.toast("请至少选择一个因子", true); return; }
    http("/strategies/active", {
      method: "PUT",
      body: { active: active, reason: "人工确认因子组合" }
    }).then(function (res) {
      CQ.toast((res && res.message) || "因子组合已确认");
      refreshFactors().catch(function () {});
    }).catch(function (err) {
      CQ.toast((err && err.message) || "因子组合保存失败", true);
    });
  }

  function refreshSignals() {
    return http("/signals/pending").then(function (rows) {
      var chip = CQ.el("pendingCount");
      var card = document.querySelector(".signal-panel");
      liveSignal = rows && rows.length ? rows[0] : null;
      if (chip) {
        chip.textContent = rows && rows.length ? rows.length + " 待确认" : "无待确认";
        chip.className = "chip num " + (rows && rows.length ? "chip-warn" : "chip-up");
      }
      if (!card) return;
      if (!liveSignal) {
        var title0 = card.querySelector(".signal-title");
        var sub0 = card.querySelector(".signal-sub");
        var met0 = card.querySelector(".signal-metrics");
        if (title0) title0.innerHTML = '<span class="signal-time num">--:--</span><span>引擎暂无待确认信号</span>';
        if (sub0) sub0.textContent = "策略在等待新的背离确认，不会追旧信号";
        if (met0) met0.innerHTML = '<span><em>ENTRY</em><b class="num">—</b></span><span><em>SL</em><b class="num">—</b></span><span><em>TP</em><b class="num">—</b></span><span><em>CONF</em><b class="num">—</b></span>';
        return;
      }
      var key = keyOf(liveSignal.inst_id);
      var dirCls = liveSignal.side === "long" ? "dir-long" : "dir-short";
      var tp = (liveSignal.take_profits && liveSignal.take_profits[0] && liveSignal.take_profits[0].price) || null;
      var at = new Date(liveSignal.created_ts_ms);
      var title = card.querySelector(".signal-title");
      if (title) {
        title.innerHTML = '<span class="signal-time num">' + esc(CQ.bjTime(at).slice(0, 5)) + "</span><span>" +
          esc(liveSignal.strategy_name) + " · " + esc(key) + "/USDT · " + esc(ui.tf) + '</span><span class="dir ' +
          dirCls + '">' + esc(String(liveSignal.side || "").toUpperCase()) + "</span>";
      }
      var sub = card.querySelector(".signal-sub");
      if (sub) sub.textContent = liveSignal.reason || "";
      var met = card.querySelector(".signal-metrics");
      if (met) {
        var dec = decFor(liveSignal.price || 100);
        met.innerHTML = '<span><em>ENTRY</em><b class="num">' + CQ.fmt(liveSignal.price, dec) + "</b></span>" +
          '<span><em>SL</em><b class="num down">' + (liveSignal.stop_loss ? CQ.fmt(liveSignal.stop_loss, dec) : "—") + "</b></span>" +
          '<span><em>TP</em><b class="num up">' + (tp ? CQ.fmt(tp, dec) : "—") + "</b></span>" +
          '<span><em>TOKEN</em><b class="num">' + (liveSignal.confirmation_token ? "已签发" : "—") + "</b></span>";
      }
    });
  }

  function setEngineState(online, labelOverride) {
    var node = document.getElementById("engineState");
    if (!node) return;
    node.innerHTML =
      '<i class="breath-dot xs' + (online ? "" : " is-idle") + '"></i>' +
      esc(labelOverride || (online ? "引擎在线" : "引擎离线"));
  }

  function refreshOverview() {
    return http("/overview").then(function (o) {
      if (!o) return;
      setEngineState(true);
      if (account.connected) return;
      var navValue = CQ.el("navValue");
      if (navValue) navValue.textContent = "—";
      var chip = CQ.el("navChange");
      if (chip) {
        chip.textContent = "模拟盘未连接";
        chip.className = "chip num chip-flat";
      }
      var spark = CQ.el("navSpark");
      if (spark && !spark.dataset.cleared) {
        spark.innerHTML = "";
        spark.dataset.cleared = "1";
      }
      var sub = document.querySelector(".nav-panel .nav-sub");
      if (sub && o.last_candle_ts_ms) {
        var age = Math.max(0, Math.round((Date.now() - o.last_candle_ts_ms) / 60000));
        sub.innerHTML =
          '<span>引擎</span><b class="num">' + Number(o.instruments || 0) + ' 合约</b>' +
          '<span class="dot-sep"></span><span>最新 K 线</span><b class="num">' + age + " 分钟前</b>";
      }
      var foot = document.querySelector(".nav-panel .nav-foot");
      if (foot) {
        foot.innerHTML =
          '<div><span class="micro">信号总数</span><b class="num">' + Number(o.signals || 0) + "</b></div>" +
          '<div><span class="micro">待确认</span><b class="num">' + Number(o.pending_signals || 0) + "</b></div>" +
          '<div><span class="micro">持仓</span><b class="num">' + Number(o.positions || 0) + "</b></div>";
      }

      var exp = document.querySelector(".exposure-body");
      if (exp) {
        var holder = exp.closest("section");
        var chip2 = holder ? holder.querySelector(".panel-head .chip") : null;
        if (chip2) {
          chip2.textContent = o.positions ? "净敞口计算中" : "无持仓";
          chip2.className = "chip chip-flat num";
        }
        Array.prototype.forEach.call(exp.querySelectorAll(".exp-labels b"), function (b) {
          b.textContent = "0.0%";
        });
        var bar = exp.querySelector(".exp-bar");
        if (bar) {
          bar.innerHTML = '<span class="exp-long" style="width:0%"></span><span class="exp-short" style="width:0%"></span><i class="exp-tick"></i>';
        }
        Array.prototype.forEach.call(exp.querySelectorAll(".exp-stats b"), function (b) {
          b.textContent = "—";
        });
        var track = exp.querySelector(".risk-track");
        if (track) {
          track.innerHTML = '<span style="width:0%"></span><em>未开仓 · 熔断阈值 15%</em>';
        }
      }
    });
  }

  /* ---------------- 信号按钮 ---------------- */
  function bindSignalActions() {
    var panel = document.querySelector(".signal-panel");
    if (!panel || panel.dataset.liveBound) return;
    panel.dataset.liveBound = "1";
    var confirmBtn = CQ.el("confirmBtn");
    var rejectBtn = CQ.el("rejectBtn");
    if (confirmBtn) {
      var fresh = confirmBtn.cloneNode(true);
      confirmBtn.parentNode.replaceChild(fresh, confirmBtn);
      fresh.addEventListener("click", function () {
        if (!liveSignal) { CQ.toast("当前没有可确认的信号", true); return; }
        fresh.disabled = true;
        http("/signals/" + encodeURIComponent(liveSignal.signal_id) + "/confirm", {
          method: "POST",
          body: { confirmation_token: liveSignal.confirmation_token, current_price: String(CQ.state.mid) }
        })
          .then(function (r) { CQ.toast(r.message || ("信号状态：" + (r.status || "OK"))); })
          .catch(function (e) {
            if (e.code === "UNAUTHORIZED") showLogin("下单需要登录，请先登录或注册");
            else CQ.toast("下单失败：" + (e.message || e.code || "未知错误"), true);
          })
          .then(function () { fresh.disabled = false; refreshSignals(); });
      });
    }
    if (rejectBtn) {
      var freshR = rejectBtn.cloneNode(true);
      rejectBtn.parentNode.replaceChild(freshR, rejectBtn);
      freshR.addEventListener("click", function () {
        if (!liveSignal) { CQ.toast("当前没有可拒绝的信号", true); return; }
        http("/signals/" + encodeURIComponent(liveSignal.signal_id) + "/reject", {
          method: "POST",
          body: { reason: "控制台人工驳回" }
        })
          .then(function () { CQ.toast("已拒绝该信号"); refreshSignals(); })
          .catch(function (e) {
            if (e.code === "UNAUTHORIZED") showLogin("该操作需要登录，请先登录或注册");
            else CQ.toast("拒绝失败：" + (e.message || e.code || "未知错误"), true);
          });
      });
    }
  }

  /* ---------------- 启动遮罩 ---------------- */
  function dismissBoot() {
    var bootEl = document.getElementById("cqBoot");
    if (!bootEl || bootEl.classList.contains("is-done")) return;
    bootEl.classList.add("is-done");
    setTimeout(function () {
      if (bootEl.parentNode) bootEl.parentNode.removeChild(bootEl);
    }, 400);
  }

  /* ---------------- 单一导航事件绑定（无重复请求） ---------------- */
  var navBound = false;
  function bindNav() {
    if (navBound) return;
    navBound = true;
    document.addEventListener("cq:symbolchange", function (e) {
      var key = e.detail && e.detail.symbol;
      if (!key || key === ui.symbol) return;
      ui.symbol = key;
      lastTradeTs = 0;
      if (!CQ.isLive) return;
      refreshCandles().catch(function () {});
      refreshTicker().catch(function () {});
      refreshBook().catch(function () {});
      refreshTape().catch(function () {});
    });
    document.addEventListener("cq:tfchange", function (e) {
      var tf = e.detail && e.detail.tf;
      if (!tf || tf === ui.tf) return;
      ui.tf = tf;
      if (!CQ.isLive) return;
      refreshCandles().catch(function () {});
    });

    // 因子矩阵事件委托，避免每次重绘重新绑定监听
    var listEl = CQ.el("agentList");
    if (listEl) {
      listEl.addEventListener("click", function (event) {
        var card = event.target.closest && event.target.closest("[data-factor-id]");
        if (!card) return;
        var id = card.getAttribute("data-factor-id");
        factorSelection[id] = !factorSelection[id];
        renderFactorCards();
      });
    }
  }

  /* ---------------- 实时轮询 ---------------- */
  function loop(fn, ms) {
    timers.push(setInterval(function () {
      if (document.hidden || !CQ.isLive) return;
      fn().catch(function () {});
    }, ms));
  }

  function startOfflinePreview() {
    if (started) return;
    started = true;
    CQ.isLive = false;
    bindNav();
    bindAccount();
    setEngineState(false, "离线预览模式");
    var conn = document.querySelector(".conn-pill");
    if (conn) {
      conn.classList.add("is-demo");
      conn.innerHTML = '<i class="breath-dot xs is-idle"></i><span>DEMO</span>';
      conn.title = "未检测到后端 /api/v1，当前为交互预览模式";
    }
    CQ.startDemoLoop();
    requestAnimationFrame(dismissBoot);
    CQ.toast("未检测到后端 API，已切入离线交互预览模式", true);
  }

  function startLive() {
    if (started) return;
    started = true;
    CQ.stopDemoLoop();
    CQ.isLive = true;
    bindNav();
    bindAccount();

    var listEl = CQ.el("agentList");
    if (listEl) listEl.innerHTML = '<div class="agent-loading">正在加载因子矩阵…</div>';
    var sigTitle = document.querySelector(".signal-title");
    if (sigTitle) sigTitle.innerHTML = '<span class="signal-time num">--:--</span><span>正在加载信号…</span>';

    refreshOverview().catch(function () { setEngineState(false); });
    refreshSignals().catch(function () {});

    http("/market/universe")
      .then(function (u) {
        if (!u || !u.instruments || !u.instruments.length) return;
        u.instruments.forEach(function (inst) { registerInstrument(inst); });
        rebuildSymMenu(u.instruments);
        var has = u.instruments.some(function (i) { return keyOf(i) === ui.symbol; });
        if (!has) ui.symbol = keyOf(u.instruments[0]);
      })
      .catch(function () {})
      .then(function () {
        ["BTC", "ETH", "SOL"].forEach(function (k) {
          var sym = CQ.SYMBOLS[k];
          if (sym && !sym.inst) sym.inst = k + "-USDT-SWAP";
        });
        bindSignalActions();
        return Promise.all([
          refreshFactors().catch(function () {}),
          refreshCandles().catch(function () {}),
          refreshSignals().catch(function () {}),
          refreshOverview().catch(function () {})
        ]);
      })
      .then(function () { requestAnimationFrame(dismissBoot); })
      .then(function () {
        return Promise.all([
          refreshTicker().catch(function () {}),
          refreshTopTickers().catch(function () {}),
          refreshBook().catch(function () {}),
          refreshTape().catch(function () {})
        ]);
      });

    loop(refreshBook, 4000);
    loop(refreshTape, 6000);
    loop(refreshTicker, 5000);
    loop(refreshTopTickers, 12000);
    loop(refreshCandles, 60000);
    loop(refreshFactors, 60000);
    loop(refreshSignals, 15000);
    loop(refreshOverview, 30000);
    loop(refreshAccount, 60000);

    setTimeout(dismissBoot, 2200);
  }

  CQ.openAuth = openAuth;
  CQ.openAccount = openAccountDrawer;

  /* ---------------- 入口探测 ---------------- */
  function boot() {
    token = localStorage.getItem(TOKEN_KEY) || "";
    var applyFactorsBtn = CQ.el("applyFactors");
    if (applyFactorsBtn) applyFactorsBtn.addEventListener("click", applyFactorSelection);
    var markToggle = CQ.el("markToggle");
    if (markToggle) {
      markToggle.addEventListener("click", function () {
        showMhdMarkers = !showMhdMarkers;
        markToggle.classList.toggle("is-on", showMhdMarkers);
        markToggle.setAttribute("aria-pressed", String(showMhdMarkers));
        if (showMhdMarkers && CQ.isLive) refreshMhdMarkers().catch(function () {});
        else if (CQ.clearTradeMarkers) CQ.clearTradeMarkers();
      });
    }

    http("/health")
      .then(function () {
        startLive();
        loadMe().then(refreshAccount);
      })
      .catch(function (e) {
        if (e && e.code === "UNAUTHORIZED") {
          startLive();
          showLogin("该服务要求登录后才能查看数据");
        } else {
          // 静态预览或后端未启动：自动降级为丝滑离线交互预览，而非全屏横杠空窗
          startOfflinePreview();
        }
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
